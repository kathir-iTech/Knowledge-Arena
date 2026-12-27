import { getAdminDb } from '@/lib/firebase-admin';
import { Timestamp, FieldValue, type DocumentData, type DocumentReference } from 'firebase-admin/firestore';
import { NextResponse } from 'next/server';
import {
  COLLECTIONS,
  QUIZ_CONFIG_SETTINGS_DOC,
  QUIZ_LIVE,
  QUIZ_PAUSED,
  QUIZ_FINISHED,
  QUIZ_ARCHIVED,
  QUIZ_ABANDONED,
  QUIZ_ABANDONED_AFTER_MS,
  PS_FINISHED,
  PS_BLOCKED,
  BATTLE_MODE_INDEPENDENT,
  BATTLE_MODE_SYNCHRONIZED,
  ANSWER_GRACE_MS,
  ANSWER_VIOLATION_MARGIN_MS,
  SUBMIT_CLOCK_SKEW_TOLERANCE_MS,
  PARTICIPANT_SHARD_COUNT,
} from '@/lib/constants';
import type { LeaderboardSnapshot, LeaderboardSnapshotEntry } from '@/lib/schemas';
import { logSecurityViolation } from '@/lib/security-log';
import { notificationService } from '@/services/notification.service';
import {
  assertQuizTransition,
  normalizeScoringConfig,
  computeCorrectScore,
  computeStreakBonus,
  type ScoringConfig,
} from '@/lib/battle-machine';
import { estimateAbility, selectNextQuestion, IRT_MIN_N, type CatItem } from '@/lib/cat-engine';

export type BattleLogEvent =
  | 'battle_started'
  | 'battle_activated'
  | 'battle_paused'
  | 'battle_resumed'
  | 'question_advanced'
  | 'question_skipped'
  | 'battle_finished'
  | 'battle_archived'
  | 'battle_abandoned'
  | 'reconnect'
  | 'ownership_transferred'
  | 'gladiator_joined'
  | 'gladiator_left'
  | 'gladiator_ready'
  | 'gladiator_blocked'
  | 'gladiator_unblocked'
  | 'violation_recorded'
  | 'unexpected_error';

export type BattleRole = 'commander' | 'gladiator' | 'executive';

export function getMsOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Timestamp) return value.toMillis();
  if (value && typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    const ms = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function getMs(value: unknown): number {
  return getMsOrNull(value) ?? Date.now();
}

export async function loadQuizDoc(quizId: string) {
  const db = getAdminDb();
  const ref = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
  const snap = await ref.get();
  if (!snap.exists) throw new Error('Arena not found');
  return { ref, data: snap.data() as DocumentData, exists: true };
}

export function isCreator(quiz: DocumentData, uid: string): boolean {
  return !!quiz.created_by && quiz.created_by === uid;
}

export function toCatBank(
  qDocs: ReadonlyArray<{ id: string; data: () => DocumentData | undefined }>
): CatItem[] {
  return qDocs.map((qDoc) => {
    const d = qDoc.data() ?? {};
    const stats = d.questionStats as {
      submittedCount?: number;
      correctCount?: number;
      irtDifficulty?: number;
      irtDiscrimination?: number;
    } | undefined;
    const submittedCount =
      typeof stats?.submittedCount === 'number' && Number.isFinite(stats.submittedCount)
        ? stats.submittedCount
        : 0;
    const correctCount =
      typeof stats?.correctCount === 'number' && Number.isFinite(stats.correctCount)
        ? stats.correctCount
        : 0;
    const pValue = submittedCount > 0 ? correctCount / submittedCount : 0.5;
    return {
      questionId: qDoc.id,
      a: typeof stats?.irtDiscrimination === 'number' ? stats.irtDiscrimination : null,
      b: typeof stats?.irtDifficulty === 'number' ? stats.irtDifficulty : null,
      pValue,
      submittedCount,
    };
  });
}

export function quizConfigRef(quizId: string) {
  return getAdminDb()
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.QUIZ_CONFIG).doc(QUIZ_CONFIG_SETTINGS_DOC);
}

/**
 * Deterministic shard bucket ('0'..'9') for a participant UID so concurrent
 * joins spread writes across `PARTICIPANT_SHARD_COUNT` shard docs instead of
 * hammering `quizzes/{quizId}` (1 write/sec hot-doc limit).
 */
export function participantShardId(uid: string): string {
  let hash = 2166136261;
  for (let i = 0; i < uid.length; i++) {
    hash ^= uid.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return String((hash >>> 0) % PARTICIPANT_SHARD_COUNT);
}

export function participantShardRef(quizId: string, shardId: string) {
  return getAdminDb()
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.META_SHARDS).doc(shardId);
}

export function sumParticipantShards(
  docs: ReadonlyArray<{ data: () => DocumentData | undefined }>,
): number {
  let total = 0;
  for (const d of docs) {
    const c = d.data()?.count;
    if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
      total += Math.floor(c);
    }
  }
  return total;
}

/**
 * Reads participant count from `quizzes/{quizId}/meta_shards/*` (at most 11
 * tiny docs including optional `legacy` baseline), falling back to legacy
 * `quizData.participantCount` when shards have not been initialized yet.
 */
export async function getShardedParticipantCount(
  quizId: string,
  quizData?: DocumentData | null,
): Promise<number> {
  const db = getAdminDb();
  const shardsSnap = await db
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.META_SHARDS)
    .get();
  if (!shardsSnap.empty) {
    return sumParticipantShards(shardsSnap.docs);
  }
  const legacy = quizData?.participantCount;
  return typeof legacy === 'number' && Number.isFinite(legacy) && legacy >= 0
    ? Math.floor(legacy)
    : 0;
}

/**
 * Looks up a single question document by `sort_index` (1 read on the normal
 * contiguous path). Falls back to scanning `orderBy('sort_index')` only when
 * no document matches directly (legacy quizzes with gaps/missing sort_index).
 */
export async function findQuestionDocByIndex(
  quizRef: FirebaseFirestore.DocumentReference,
  index: number,
  tx?: FirebaseFirestore.Transaction,
): Promise<FirebaseFirestore.QueryDocumentSnapshot | null> {
  const indexedQuery = quizRef
    .collection(COLLECTIONS.QUESTIONS)
    .where('sort_index', '==', index)
    .limit(1);
  const directSnap = tx ? await tx.get(indexedQuery) : await indexedQuery.get();
  if (!directSnap.empty) {
    return directSnap.docs[0] ?? null;
  }
  const fallbackQuery = quizRef
    .collection(COLLECTIONS.QUESTIONS)
    .orderBy('sort_index');
  const fallbackSnap = tx ? await tx.get(fallbackQuery) : await fallbackQuery.get();
  return fallbackSnap.docs[index] ?? null;
}

export const LEADERBOARD_SNAPSHOT_MAX_ENTRIES = 50;

export function buildLeaderboardSnapshot(
  participants: ReadonlyArray<{ id: string; data: DocumentData }>,
  creatorId?: string,
  maxEntries: number = LEADERBOARD_SNAPSHOT_MAX_ENTRIES,
  updatedAt: number = Date.now(),
): LeaderboardSnapshot {
  const eligible = participants
    .filter((p) => (!creatorId || p.id !== creatorId) && p.data?.status !== PS_BLOCKED)
    .map((p) => {
      const rawScore = Number(p.data?.score ?? 0);
      const score = Number.isFinite(rawScore) ? rawScore : 0;
      const statusRaw = String(p.data?.status ?? 'playing');
      const status: LeaderboardSnapshotEntry['status'] =
        statusRaw === 'finished' || statusRaw === 'blocked' || statusRaw === 'flagged'
          ? statusRaw
          : 'playing';
      const entry: LeaderboardSnapshotEntry = {
        user_id: p.id,
        score,
        status,
        rank: 0,
      };
      if (typeof p.data?.name === 'string' && p.data.name.trim()) {
        entry.name = p.data.name.trim().slice(0, 80);
      }
      if (typeof p.data?.avatar === 'string' && p.data.avatar.trim()) {
        entry.avatar = p.data.avatar.trim().slice(0, 32);
      }
      return entry;
    })
    .sort((a, b) => b.score - a.score || a.user_id.localeCompare(b.user_id));

  const total = eligible.length;
  let scoreSum = 0;
  let maxScore = 0;
  for (let i = 0; i < eligible.length; i++) {
    eligible[i].rank = i + 1;
    scoreSum += eligible[i].score;
    if (i === 0 || eligible[i].score > maxScore) {
      maxScore = eligible[i].score;
    }
  }

  return {
    entries: eligible.slice(0, Math.max(1, maxEntries)),
    total,
    avgScore: total > 0 ? Math.round(scoreSum / total) : 0,
    maxScore: total > 0 ? maxScore : 0,
    updatedAt,
  };
}

/**
 * Persists final `leaderboard_snapshot` and exact non-blocked `participantCount`
 * onto `quizzes/{quizId}` once a battle reaches a finished state.
 */
export async function writeFinalQuizSummary(quizId: string): Promise<string[]> {
  const db = getAdminDb();
  const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
  const [quizSnap, partsSnap] = await Promise.all([
    quizRef.get(),
    quizRef.collection(COLLECTIONS.PARTICIPANTS).select('status', 'score', 'name', 'avatar').get(),
  ]);
  const creatorId = typeof quizSnap.data()?.created_by === 'string'
    ? (quizSnap.data()!.created_by as string)
    : undefined;
  const rows = partsSnap.docs.map((d) => ({ id: d.id, data: d.data() as DocumentData }));
  const snapshot = buildLeaderboardSnapshot(rows, creatorId);
  if (quizSnap.exists) {
    await quizRef.update({
      participantCount: snapshot.total,
      leaderboard_snapshot: snapshot,
    });
  }
  return rows
    .filter((p) => (!creatorId || p.id !== creatorId) && p.data?.status !== PS_BLOCKED)
    .map((p) => p.id);
}

export function scoringConfigFrom(doc: DocumentData | undefined, legacyQuiz?: DocumentData): DocumentData | null | undefined {
  if (doc && typeof doc.scoring_config !== 'undefined' && doc.scoring_config !== null) {
    return doc.scoring_config;
  }
  return legacyQuiz?.scoring_config ?? null;
}

export type GovernanceConfig = {
  reveal_timing: 'after_timer' | 'never_during_battle';
  show_live_leaderboard: boolean;
  allow_late_join: boolean;
  negative_marking: boolean;
  anti_cheat_strictness: 'warn_only' | 'auto_flag';
};

export const DEFAULT_GOVERNANCE_CONFIG: GovernanceConfig = {
  reveal_timing: 'after_timer',
  show_live_leaderboard: true,
  allow_late_join: true,
  negative_marking: false,
  anti_cheat_strictness: 'warn_only',
};

export function normalizeGovernanceConfig(raw?: DocumentData | null): GovernanceConfig {
  if (!raw) return { ...DEFAULT_GOVERNANCE_CONFIG };
  return {
    reveal_timing: raw.reveal_timing === 'never_during_battle' ? 'never_during_battle' : 'after_timer',
    show_live_leaderboard: typeof raw.show_live_leaderboard === 'boolean' ? raw.show_live_leaderboard : true,
    allow_late_join: typeof raw.allow_late_join === 'boolean' ? raw.allow_late_join : true,
    negative_marking: typeof raw.negative_marking === 'boolean' ? raw.negative_marking : false,
    anti_cheat_strictness: raw.anti_cheat_strictness === 'auto_flag' ? 'auto_flag' : 'warn_only',
  };
}

export function extractEmailDomain(email: unknown): string {
  if (typeof email !== 'string') return '';
  const trimmed = email.trim().toLowerCase();
  const parts = trimmed.split('@');
  return parts.length === 2 && parts[0].length > 0 && parts[1].length > 0 ? parts[1] : '';
}

export function canGladiatorAccessArena(
  quizData: Record<string, unknown>,
  uid: string,
  userEmail: unknown,
): { allowed: boolean; reason: string | null } {
  const creatorId = typeof quizData.created_by === 'string' ? quizData.created_by : '';
  if (creatorId && creatorId === uid) return { allowed: true, reason: null };

  const targetUid = typeof quizData.target_uid === 'string' ? quizData.target_uid.trim() : '';
  if (targetUid && targetUid !== uid) {
    return { allowed: false, reason: 'This private practice arena belongs to another student.' };
  }

  const allowedDomainRaw = quizData.allowed_gladiator_domain;
  const allowedDomain = typeof allowedDomainRaw === 'string' ? allowedDomainRaw.trim().toLowerCase() : '';
  if (allowedDomain) {
    const emailDomain = extractEmailDomain(userEmail);
    if (emailDomain !== allowedDomain) {
      return {
        allowed: false,
        reason: `Your domain ${emailDomain || 'unknown'} doesn't match ${allowedDomain}. This battle is only open to @${allowedDomain} students.`,
      };
    }
  }

  return { allowed: true, reason: null };
}

export const VIOLATION_MAX_STRIKES = 2;
export const VIOLATION_DEBOUNCE_MS = 1500;

/**
 * Maps `governance_config.anti_cheat_strictness` to server-authoritative strike outcomes.
 * Preserves the legacy Phase 107 enum keys used by existing Firestore `config/settings` docs:
 * - `'warn_only'` (default / standard): strike 1 warns, strike >= maxViolations blocks.
 * - `'auto_flag'`: strike 1 warns, strike >= maxViolations flags for Commander review (no auto-block).
 */
export function resolveViolationOutcome(
  strictness: GovernanceConfig['anti_cheat_strictness'],
  nextCount: number,
  maxViolations: number = VIOLATION_MAX_STRIKES,
): { action: 'warn' | 'flag' | 'block'; status: 'playing' | 'flagged' | 'blocked' } {
  if (nextCount >= maxViolations) {
    if (strictness === 'auto_flag') {
      return { action: 'flag', status: 'flagged' };
    }
    return { action: 'block', status: 'blocked' };
  }
  return { action: 'warn', status: 'playing' };
}

export function governanceConfigFrom(doc: DocumentData | undefined): DocumentData | null | undefined {
  if (doc && typeof doc.governance_config !== 'undefined' && doc.governance_config !== null) {
    return doc.governance_config;
  }
  return null;
}

const DOMAIN_ERROR_STATUS: Array<[RegExp, number]> = [
  [/Arena not found|Question not found|Answer key not found|Participant not found/, 404],
  [/Only the Commander can|You are not a member of this arena|not a participant in this arena|blocked from this arena/, 403],
  [/not a registered user|Cannot .+ in independent mode|not your current question|All gladiators must be ready|no questions|has not expired/i, 400],
  [/already owns this arena|Cannot (activate|start|pause|resume|skip|advance|archive|end|transfer)|Invalid battle state transition|Battle is not live|Battle can only end|Question timer has not expired|Battle has not finished|grace window/i, 409],
];

export function battleErrorResponse(err: unknown): NextResponse {
  const message = err instanceof Error ? err.message : '';
  for (const [pattern, status] of DOMAIN_ERROR_STATUS) {
    if (pattern.test(message)) {
      return NextResponse.json({ error: message }, { status });
    }
  }
  console.error('[Battle] Unhandled error:', err);
  return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
}

export function normalizeSkipConfig(
  scoringConfig?: DocumentData | null
): { skip_penalty: number } {
  const raw = scoringConfig as { skip_penalty?: unknown } | null | undefined;
  const val = typeof raw?.skip_penalty === 'number' && Number.isFinite(raw.skip_penalty)
    ? Math.max(0, raw.skip_penalty)
    : 0;
  return { skip_penalty: val };
}

export async function writeBattleLog(entry: {
  quizId: string;
  event: BattleLogEvent;
  actor: string;
  actorRole: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    await getAdminDb().collection(COLLECTIONS.BATTLE_LOGS).add({
      quizId: entry.quizId,
      event: entry.event,
      actor: entry.actor,
      actorRole: entry.actorRole,
      timestamp: Date.now(),
      metadata: entry.metadata ?? null,
      createdAt: Timestamp.now(),
    });
  } catch (err) {
    console.error('[BattleLog] write failed:', err);
  }
}

function participantRef(quizId: string, userId: string) {
  return getAdminDb()
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.PARTICIPANTS).doc(userId);
}

function submissionRef(quizId: string, questionId: string, userId: string) {
  return getAdminDb()
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.QUESTIONS).doc(questionId)
    .collection(COLLECTIONS.SUBMISSIONS).doc(userId);
}

/**
 * Computes effective start and elapsed timing accounting for any accumulated
 * `questionPausedMs` added when `resume` shifts `question_start_at` forward.
 */
function resolveSubmissionTiming(
  rawSubmittedAt: number,
  questionStartAt: number,
  questionPausedMs: number,
  timeLimitMs: number
): { elapsed: number; lateBy: number; clockSkewed: boolean } {
  const originalStartAt = questionStartAt - Math.max(0, questionPausedMs);
  const clockSkewed = rawSubmittedAt < originalStartAt - SUBMIT_CLOCK_SKEW_TOLERANCE_MS;
  const effectiveStart = rawSubmittedAt < questionStartAt ? originalStartAt : questionStartAt;
  const clampedSubmitted = Math.max(rawSubmittedAt, effectiveStart);
  const elapsed = clampedSubmitted - effectiveStart;
  const lateBy = clampedSubmitted - (effectiveStart + timeLimitMs);
  return { elapsed, lateBy, clockSkewed };
}

export interface ItemPsychometricsInput {
  userCorrect: Readonly<Record<string, boolean>>;
  participantTotalScores?: Readonly<Record<string, number>>;
  submittedCount: number;
  correctCount: number;
}

export interface ItemPsychometrics {
  pValue: number;
  discrimination: number | null;
  irtDifficulty: number | null;
  irtDiscrimination: number | null;
}

const DISCRIMINATION_MIN_N = 10;

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function clamp(min: number, max: number, value: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * Pure psychometric estimator for a single quiz item:
 * - Classical `pValue` (always computed; 0 when no submissions).
 * - Point-biserial `discrimination` gated at N >= 10 paired observations.
 * - 2PL IRT parameters `irtDifficulty` (b in [-3, 3]) and `irtDiscrimination`
 *   (a in [0.2, 2.5]) gated at N >= IRT_MIN_N (30); null below threshold so
 *   `cat-engine.ts` activates calibration cleanly once N >= 30.
 */
export function computeItemPsychometrics(input: ItemPsychometricsInput): ItemPsychometrics {
  const submittedCount = Number.isFinite(input.submittedCount) ? Math.max(0, Math.floor(input.submittedCount)) : 0;
  const correctCount = Number.isFinite(input.correctCount)
    ? clamp(0, submittedCount, Math.floor(input.correctCount))
    : 0;
  const pValue = submittedCount > 0 ? round4(correctCount / submittedCount) : 0;

  let discrimination: number | null = null;
  if (submittedCount >= DISCRIMINATION_MIN_N && input.participantTotalScores) {
    const xs: number[] = [];
    const ys: number[] = [];
    for (const [uid, isCorrect] of Object.entries(input.userCorrect)) {
      const totalScore = input.participantTotalScores[uid];
      if (typeof totalScore !== 'number' || !Number.isFinite(totalScore)) continue;
      xs.push(isCorrect ? 1 : 0);
      ys.push(totalScore);
    }

    if (xs.length >= DISCRIMINATION_MIN_N) {
      const n = xs.length;
      const meanX = xs.reduce((acc, v) => acc + v, 0) / n;
      const meanY = ys.reduce((acc, v) => acc + v, 0) / n;
      let cov = 0;
      let varX = 0;
      let varY = 0;
      for (let i = 0; i < n; i++) {
        const dx = xs[i] - meanX;
        const dy = ys[i] - meanY;
        cov += dx * dy;
        varX += dx * dx;
        varY += dy * dy;
      }
      const denom = Math.sqrt(varX * varY);
      if (denom > 0 && Number.isFinite(denom)) {
        discrimination = round4(clamp(-1, 1, cov / denom));
      }
    }
  }

  if (submittedCount < IRT_MIN_N) {
    return {
      pValue,
      discrimination,
      irtDifficulty: null,
      irtDiscrimination: null,
    };
  }

  const pClamped = clamp(0.01, 0.99, correctCount / submittedCount);
  const irtDifficulty = round4(clamp(-3, 3, Math.log((1 - pClamped) / pClamped) / 1.7));

  let irtDiscrimination = 1.0;
  if (discrimination !== null) {
    if (discrimination <= 0) {
      irtDiscrimination = 0.2;
    } else {
      const scaled = (1.7 * discrimination) / Math.sqrt(Math.max(0.05, 1 - discrimination * discrimination));
      irtDiscrimination = round4(clamp(0.2, 2.5, scaled));
    }
  }

  return {
    pValue,
    discrimination,
    irtDifficulty,
    irtDiscrimination,
  };
}

export interface UserStatsSummary {
  version: 1;
  totalBattles: number;
  finishedCount: number;
  wins: number;
  averageScore: number;
  accuracy: number;
  answersRecorded: number;
  recentBattles: Array<{
    quizId: string;
    title: string;
    score: number;
    status: string;
    created_at: number;
  }>;
  activeBattle: { id: string; title: string | null } | null;
  updatedAt: number;
}

export async function updatePlatformStatsOnFinish(quizId: string): Promise<void> {
  const db = getAdminDb();
  try {
    const statsRef = db.collection('platform_stats').doc('global');
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);

    const [statsSnap, quizSnap, partsSnap] = await Promise.all([
      statsRef.get(),
      quizRef.get(),
      quizRef.collection(COLLECTIONS.PARTICIPANTS).select('score', 'status').get(),
    ]);

    if (!statsSnap.exists || statsSnap.data()?.version !== 1) return;
    if (!quizSnap.exists) return;

    const quizData = quizSnap.data() as DocumentData;
    if (quizData.stats_aggregated === true) return;

    const creatorId = typeof quizData.created_by === 'string' ? quizData.created_by : '';
    let quizScoreSum = 0;
    let quizScoredParticipants = 0;
    for (const pDoc of partsSnap.docs) {
      if (creatorId && pDoc.id === creatorId) continue;
      if (pDoc.data()?.status === PS_BLOCKED) continue;
      const score = Number(pDoc.data()?.score || 0);
      quizScoreSum += Number.isFinite(score) ? score : 0;
      quizScoredParticipants++;
    }

    const createdAt = getMsOrNull(quizData.created_at);
    const finishedAt = getMsOrNull(quizData.finished_at ?? quizData.ended_at);
    const durationMs =
      createdAt !== null && finishedAt !== null && finishedAt >= createdAt
        ? finishedAt - createdAt
        : 0;

    await db.runTransaction(async (tx) => {
      const [freshStatsSnap, freshQuizSnap] = await Promise.all([
        tx.get(statsRef),
        tx.get(quizRef),
      ]);
      if (!freshStatsSnap.exists || freshStatsSnap.data()?.version !== 1) return;
      if (!freshQuizSnap.exists || freshQuizSnap.data()?.stats_aggregated === true) return;

      const s = freshStatsSnap.data() as DocumentData;
      const nextCompleted = (Number(s.completedBattles) || 0) + 1;
      const nextScoreSum = (Number(s.totalScoreSum) || 0) + quizScoreSum;
      const nextScoredParticipants = (Number(s.totalScoredParticipants) || 0) + quizScoredParticipants;
      const nextDurationMs = (Number(s.totalDurationMs) || 0) + durationMs;
      const nextDurationCount = (Number(s.durationCount) || 0) + (durationMs > 0 ? 1 : 0);

      tx.update(statsRef, {
        completedBattles: nextCompleted,
        totalScoreSum: nextScoreSum,
        totalScoredParticipants: nextScoredParticipants,
        averageBattleScore:
          nextScoredParticipants > 0 ? Math.round(nextScoreSum / nextScoredParticipants) : 0,
        totalDurationMs: nextDurationMs,
        durationCount: nextDurationCount,
        averageBattleDuration:
          nextDurationCount > 0 ? Math.round(nextDurationMs / nextDurationCount / 60000) : 0,
      });
      tx.update(quizRef, { stats_aggregated: true });
    });
  } catch (err) {
    console.error('[battle-server] updatePlatformStatsOnFinish failed:', err);
  }
}

export async function updateUserStatsSummary(
  uid: string,
  precomputed?: UserStatsSummary,
): Promise<void> {
  if (!uid) return;
  const db = getAdminDb();
  const summaryRef = db.collection(COLLECTIONS.USERS).doc(uid).collection('stats').doc('summary');
  try {
    if (precomputed) {
      await summaryRef.set(precomputed, { merge: true });
      return;
    }

    const participantsSnap = await db
      .collectionGroup(COLLECTIONS.PARTICIPANTS)
      .where('user_id', '==', uid)
      .select('user_id', 'score', 'status')
      .get();

    const totalBattles = participantsSnap.docs.length;
    if (totalBattles === 0) {
      await summaryRef.set({
        version: 1,
        totalBattles: 0,
        finishedCount: 0,
        wins: 0,
        averageScore: 0,
        accuracy: 0,
        answersRecorded: 0,
        recentBattles: [],
        activeBattle: null,
        updatedAt: Date.now(),
      } satisfies UserStatsSummary);
      return;
    }

    const participantData = participantsSnap.docs.map((d) => ({
      id: d.id,
      data: d.data(),
      ref: d.ref,
    }));
    const quizIds = [
      ...new Set(participantData.map((p) => p.ref.parent.parent?.id).filter(Boolean) as string[]),
    ];

    const quizMap = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < quizIds.length; i += 30) {
      const chunk = quizIds.slice(i, i + 30);
      const snap = await db.getAll(...chunk.map((id) => db.collection(COLLECTIONS.QUIZZES).doc(id)));
      for (const d of snap) {
        if (d.exists) quizMap.set(d.id, d.data()!);
      }
    }

    let totalScore = 0;
    let finishedCount = 0;
    let activeBattle: { id: string; title: string | null } | null = null;
    const recentBattles: UserStatsSummary['recentBattles'] = [];

    for (const p of participantData) {
      const quizId = p.ref.parent.parent?.id;
      if (!quizId) continue;
      const quizData = quizMap.get(quizId);
      if (!quizData) continue;

      const isFinished = p.data.status === PS_FINISHED || quizData.status === QUIZ_FINISHED;
      if (isFinished) {
        totalScore += (p.data.score as number) || 0;
        finishedCount++;
      }
      recentBattles.push({
        quizId,
        title: (quizData.title as string) || 'Untitled',
        score: (p.data.score as number) || 0,
        status: (quizData.status as string) || 'unknown',
        created_at: (quizData.created_at as number) || 0,
      });
      if (!activeBattle && quizData.status === QUIZ_LIVE) {
        activeBattle = {
          id: quizId,
          title: (quizData.title as string) || 'Active Battle',
        };
      }
    }

    recentBattles.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    const avgScore = finishedCount > 0 ? Math.round(totalScore / finishedCount) : 0;

    const finishedBattles = recentBattles.filter((b) => b.status === QUIZ_FINISHED).slice(0, 10);
    let wins = 0;
    let totalAnswered = 0;
    let totalCorrect = 0;

    if (finishedBattles.length > 0) {
      const [participantSnaps, answerKeySnaps] = await Promise.all([
        Promise.allSettled(
          finishedBattles.map((b) =>
            db
              .collection(COLLECTIONS.QUIZZES)
              .doc(b.quizId)
              .collection(COLLECTIONS.PARTICIPANTS)
              .select('user_id', 'score')
              .get(),
          ),
        ),
        Promise.allSettled(
          finishedBattles.map((b) =>
            db
              .collection(COLLECTIONS.QUIZZES)
              .doc(b.quizId)
              .collection(COLLECTIONS.ANSWER_KEYS)
              .get(),
          ),
        ),
      ]);

      const submissionRefs: Array<{ ref: DocumentReference; correctIdx: number }> = [];

      finishedBattles.forEach((battle, idx) => {
        const quizData = quizMap.get(battle.quizId);
        const creatorId = typeof quizData?.created_by === 'string' ? quizData.created_by : '';

        const pSnap = participantSnaps[idx];
        if (pSnap?.status === 'fulfilled' && !pSnap.value.empty) {
          let maxScore = 0;
          let myScore = 0;
          for (const doc of pSnap.value.docs) {
            const pData = doc.data();
            const pUid = typeof pData.user_id === 'string' && pData.user_id ? pData.user_id : doc.id;
            if (creatorId && pUid === creatorId) continue;
            const score = typeof pData.score === 'number' && Number.isFinite(pData.score) ? pData.score : 0;
            if (score > maxScore) maxScore = score;
            if (pUid === uid) myScore = score;
          }
          if (myScore > 0 && myScore >= maxScore) {
            wins++;
          }
        }

        const kSnap = answerKeySnaps[idx];
        if (kSnap?.status === 'fulfilled' && !kSnap.value.empty) {
          for (const kDoc of kSnap.value.docs) {
            const correctIdx = kDoc.data()?.correct_option_index;
            if (typeof correctIdx !== 'number') continue;
            submissionRefs.push({
              ref: db
                .collection(COLLECTIONS.QUIZZES)
                .doc(battle.quizId)
                .collection(COLLECTIONS.QUESTIONS)
                .doc(kDoc.id)
                .collection(COLLECTIONS.SUBMISSIONS)
                .doc(uid),
              correctIdx,
            });
          }
        }
      });

      for (let i = 0; i < submissionRefs.length; i += 100) {
        const chunk = submissionRefs.slice(i, i + 100);
        const snaps = await db.getAll(...chunk.map((item) => item.ref)).catch(() => []);
        snaps.forEach((snap, idx) => {
          if (!snap.exists) return;
          const selected = snap.data()?.selected_option;
          if (typeof selected !== 'number') return;
          totalAnswered++;
          if (selected === chunk[idx].correctIdx) totalCorrect++;
        });
      }
    }

    await summaryRef.set({
      version: 1,
      totalBattles,
      finishedCount,
      wins,
      averageScore: avgScore,
      accuracy: totalAnswered > 0 ? Math.round((totalCorrect / totalAnswered) * 100) : 0,
      answersRecorded: totalAnswered,
      recentBattles: recentBattles.slice(0, 10),
      activeBattle,
      updatedAt: Date.now(),
    } satisfies UserStatsSummary);
  } catch (err) {
    console.error('[battle-server] updateUserStatsSummary failed:', err);
  }
}

export async function writeQuestionStats(quizId: string, questionId: string): Promise<void> {
  const db = getAdminDb();
  try {
    const akSnap = await db
      .collection(COLLECTIONS.QUIZZES).doc(quizId)
      .collection(COLLECTIONS.ANSWER_KEYS).doc(questionId)
      .get();
    const akData = akSnap.data() ?? {};
    const correctIndex = typeof akData.correct_option_index === 'number'
      ? akData.correct_option_index
      : null;
    const correctIndices = Array.isArray(akData.correct_option_indices)
      ? (akData.correct_option_indices as unknown[]).filter((v): v is number => typeof v === 'number' && Number.isInteger(v))
      : correctIndex !== null
        ? [correctIndex]
        : [];
    const correctKeySorted = [...new Set(correctIndices)].sort((a, b) => a - b);

    const subsSnap = await db
      .collection(COLLECTIONS.QUIZZES).doc(quizId)
      .collection(COLLECTIONS.QUESTIONS).doc(questionId)
      .collection(COLLECTIONS.SUBMISSIONS)
      .get();

    const optionCounts: number[] = [];
    let submittedCount = 0;
    let correctCount = 0;
    const timestamps: number[] = [];
    const userTimes: Record<string, number> = {};
    const userCorrect: Record<string, boolean> = {};
    for (const d of subsSnap.docs) {
      const data = d.data();
      const rawMulti = Array.isArray(data.selected_option_indices)
        ? (data.selected_option_indices as unknown[]).filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0)
        : null;
      const hasSingle = typeof data.selected_option === 'number' && data.selected_option >= 0;
      if (!hasSingle && (!rawMulti || rawMulti.length === 0)) continue;

      submittedCount++;
      let isCorrect = false;
      if (rawMulti && rawMulti.length > 0) {
        const picked = [...new Set(rawMulti)].sort((a, b) => a - b);
        for (const idx of picked) {
          while (optionCounts.length <= idx) optionCounts.push(0);
          optionCounts[idx]++;
        }
        isCorrect =
          correctKeySorted.length > 0 &&
          picked.length === correctKeySorted.length &&
          picked.every((v, i) => v === correctKeySorted[i]);
      } else if (hasSingle) {
        const idx = data.selected_option as number;
        while (optionCounts.length <= idx) optionCounts.push(0);
        optionCounts[idx]++;
        isCorrect = correctKeySorted.length === 1 && idx === correctKeySorted[0];
      }

      if (isCorrect) correctCount++;
      userCorrect[d.id] = isCorrect;
      const ts = getMs(data.submittedAt);
      timestamps.push(ts);
      userTimes[d.id] = typeof data.clientTime === 'number' ? data.clientTime : ts;
    }

    let participantTotalScores: Record<string, number> | undefined;
    if (submittedCount >= DISCRIMINATION_MIN_N) {
      const partsSnap = await db
        .collection(COLLECTIONS.QUIZZES).doc(quizId)
        .collection(COLLECTIONS.PARTICIPANTS)
        .select('score')
        .get()
        .catch(() => null);
      if (partsSnap) {
        participantTotalScores = {};
        for (const pDoc of partsSnap.docs) {
          const score = pDoc.data()?.score;
          if (typeof score === 'number' && Number.isFinite(score)) {
            participantTotalScores[pDoc.id] = score;
          }
        }
      }
    }

    const psychometrics = computeItemPsychometrics({
      userCorrect,
      participantTotalScores,
      submittedCount,
      correctCount,
    });

    await db
      .collection(COLLECTIONS.QUIZZES).doc(quizId)
      .collection(COLLECTIONS.QUESTIONS).doc(questionId)
      .set(
        {
          questionStats: {
            submittedCount,
            optionCounts,
            correctCount,
            correctOptionIndex: correctIndex,
            timestamps: timestamps.slice(0, 500),
            userTimes,
            userCorrect,
            pValue: psychometrics.pValue,
            discrimination: psychometrics.discrimination,
            irtDifficulty: psychometrics.irtDifficulty,
            irtDiscrimination: psychometrics.irtDiscrimination,
          },
        },
        { merge: true }
      );
  } catch (err) {
    console.error('[battle-server] writeQuestionStats failed:', err);
  }
}

export async function awardBattleAchievements(quizId: string): Promise<void> {
  try {
    const db = getAdminDb();
    const quizSnap = await db.collection(COLLECTIONS.QUIZZES).doc(quizId).get();
    if (!quizSnap.exists) return;
    const quizData = quizSnap.data() as DocumentData;
    const creatorId = typeof quizData.created_by === 'string' ? quizData.created_by : undefined;
    const questionCount = typeof quizData.question_count === 'number' ? quizData.question_count : 0;

    const [partsSnap, qSnap] = await Promise.all([
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.PARTICIPANTS).select('score', 'status', 'best_streak').get(),
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.QUESTIONS).select('questionStats').get(),
    ]);

    const gladiators = partsSnap.docs
      .map(d => ({ id: d.id, data: d.data() as DocumentData }))
      .filter(p => p.id !== creatorId && p.data.status !== PS_BLOCKED);
    if (gladiators.length === 0) return;

    gladiators.sort((a, b) => (Number(b.data.score) || 0) - (Number(a.data.score) || 0));
    const topScore = Number(gladiators[0]?.data.score) || 0;
    const now = Date.now();

    // Check aggregate correct submissions across questions for high-accuracy badge
    const totalCorrectByUid: Record<string, number> = {};
    for (const qDoc of qSnap.docs) {
      const qs = qDoc.data()?.questionStats as { correctOptionIndex?: number | null } | undefined;
      if (typeof qs?.correctOptionIndex !== 'number') continue;
      const subs = await qDoc.ref.collection(COLLECTIONS.SUBMISSIONS).select('selected_option').get();
      for (const s of subs.docs) {
        if (s.data()?.selected_option === qs.correctOptionIndex) {
          totalCorrectByUid[s.id] = (totalCorrectByUid[s.id] || 0) + 1;
        }
      }
    }

    const batch = db.batch();
    let ops = 0;

    for (let i = 0; i < gladiators.length; i++) {
      const g = gladiators[i];
      const score = Number(g.data.score) || 0;
      const bestStreak = Number(g.data.best_streak) || 0;
      const correctCount = totalCorrectByUid[g.id] || 0;
      const earned: Array<{ id: string; title: string; description: string; icon: string }> = [
        {
          id: 'first_blood',
          title: 'Arena Contender',
          description: 'Completed a live Quorena battle.',
          icon: 'swords',
        },
      ];

      if (i === 0 && score > 0 && gladiators.length >= 2) {
        earned.push({
          id: 'arena_champion',
          title: 'Arena Champion',
          description: `Placed #1 with ${topScore} pts.`,
          icon: 'crown',
        });
      }
      if (bestStreak >= 3) {
        earned.push({
          id: 'streak_master',
          title: 'Streak Master',
          description: 'Hit a 3+ correct answer streak in one battle.',
          icon: 'flame',
        });
      }
      if (questionCount >= 3 && correctCount === questionCount) {
        earned.push({
          id: 'sharpshooter',
          title: 'Sharpshooter',
          description: 'Answered 100% of arena questions accurately.',
          icon: 'target',
        });
      }
      if (score >= Math.max(1500, questionCount * 750)) {
        earned.push({
          id: 'speed_demon',
          title: 'Speed Demon',
          description: 'Achieved elite time-decay scoring velocity.',
          icon: 'zap',
        });
      }

      for (const badge of earned) {
        const ref = db
          .collection(COLLECTIONS.USERS).doc(g.id)
          .collection(COLLECTIONS.ACHIEVEMENTS).doc(badge.id);
        batch.set(
          ref,
          {
            id: badge.id,
            title: badge.title,
            description: badge.description,
            icon: badge.icon,
            quizId,
            unlockedAt: now,
          },
          { merge: true }
        );
        ops++;
        if (ops >= 400) break;
      }
      if (ops >= 400) break;
    }

    if (ops > 0) {
      await batch.commit();
    }
  } catch (err) {
    console.error('[awardBattleAchievements] failed:', err);
  }
}

async function runPostFinishSideEffects(quizId: string): Promise<void> {
  try {
    const qSnap = await getAdminDb()
      .collection(COLLECTIONS.QUIZZES).doc(quizId)
      .collection(COLLECTIONS.QUESTIONS)
      .select()
      .get();
    await Promise.all(qSnap.docs.map(d => writeQuestionStats(quizId, d.id)));
  } catch (err) {
    console.error('[finishBattle] question stats collection failed:', err);
  }

  let participantUids: string[] = [];
  try {
    participantUids = await writeFinalQuizSummary(quizId);
  } catch (err) {
    console.error('[finishBattle] final quiz summary update failed:', err);
  }

  await Promise.allSettled([
    notifyBattleCompleted(quizId),
    awardBattleAchievements(quizId),
    updatePlatformStatsOnFinish(quizId),
  ]);

  if (participantUids.length > 0) {
    const CHUNK = 10;
    for (let i = 0; i < participantUids.length; i += CHUNK) {
      const slice = participantUids.slice(i, i + CHUNK);
      await Promise.allSettled(slice.map((uid) => updateUserStatsSummary(uid)));
    }
  }
}

export async function finishBattle(
  quizId: string,
  actor: string,
  actorRole: string,
  metadata?: Record<string, unknown>
): Promise<void> {
  const db = getAdminDb();
  let didTransition = false;
  await db.runTransaction(async (tx) => {
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const quizSnap = await tx.get(quizRef);
    if (!quizSnap.exists) throw new Error('Arena not found');
    const quiz = quizSnap.data() as DocumentData;
    const status = String(quiz.status ?? '');
    if (status === QUIZ_FINISHED || status === QUIZ_ARCHIVED) return;

    assertQuizTransition(status, QUIZ_FINISHED);

    const partsCol = quizRef.collection(COLLECTIONS.PARTICIPANTS).select('status');
    const partsSnap = await tx.get(partsCol);
    const now = Date.now();
    const pendingFinishes: Array<{ ref: DocumentReference; data: DocumentData }> = [];
    for (const pSnap of partsSnap.docs) {
      const pData = pSnap.data();
      if (pSnap.id === quiz.created_by || pData?.status === PS_BLOCKED || pData?.status === PS_FINISHED) {
        continue;
      }
      pendingFinishes.push({
        ref: pSnap.ref,
        data: { status: PS_FINISHED, finished_at: now },
      });
    }

    didTransition = true;
    tx.update(quizRef, {
      status: QUIZ_FINISHED,
      ended_at: now,
      question_start_at: null,
      paused_at: null,
      question_paused_ms: 0,
      commander_absent_since: null,
    });
    for (const pf of pendingFinishes) {
      tx.update(pf.ref, pf.data);
    }
  });
  if (!didTransition) return;

  await writeBattleLog({ quizId, event: 'battle_finished', actor, actorRole, metadata });
  await runPostFinishSideEffects(quizId);
}

export async function abandonBattle(
  quizId: string,
  actor: string,
  actorRole: string,
  metadata?: Record<string, unknown>
): Promise<void> {
  const db = getAdminDb();
  let didTransition = false;
  await db.runTransaction(async (tx) => {
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const snap = await tx.get(quizRef);
    if (!snap.exists) return;
    const status = String(snap.data()?.status ?? '');
    if (status !== QUIZ_LIVE && status !== QUIZ_PAUSED) return;
    assertQuizTransition(status, QUIZ_ABANDONED);

    didTransition = true;
    const now = Date.now();
    tx.update(quizRef, {
      status: QUIZ_ABANDONED,
      abandoned_at: now,
      question_start_at: null,
      paused_at: null,
      question_paused_ms: 0,
      commander_absent_since: null,
    });
  });
  if (!didTransition) return;
  await writeBattleLog({ quizId, event: 'battle_abandoned', actor, actorRole, metadata });
}

export async function sweepStaleLiveArena(
  quizId: string,
  quiz: DocumentData
): Promise<boolean> {
  if (quiz.status !== QUIZ_LIVE) return false;
  const lastActivityMs = getMsOrNull(quiz.question_start_at);
  if (lastActivityMs === null || lastActivityMs <= 0) return false;
  if (Date.now() - lastActivityMs < QUIZ_ABANDONED_AFTER_MS) return false;

  await abandonBattle(quizId, 'system', 'system', { reason: 'stale_live_arena' });
  return true;
}

export async function notifyBattleCompleted(quizId: string): Promise<void> {
  const db = getAdminDb();
  const quizSnap = await db.collection(COLLECTIONS.QUIZZES).doc(quizId).get();
  const quizData = quizSnap.data() as DocumentData | undefined;
  const title: string = typeof quizData?.title === 'string' ? quizData.title : quizId;
  const creatorId: string | undefined = typeof quizData?.created_by === 'string' ? quizData.created_by : undefined;

  const partsSnap = await db
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.PARTICIPANTS)
    .select('score', 'status', 'name')
    .get();

  const gladiators = partsSnap.docs
    .map(d => ({ id: d.id, data: d.data() as DocumentData }))
    .filter(p => p.id !== creatorId && p.data.status !== PS_BLOCKED);

  gladiators.sort((a, b) => (Number(b.data.score) || 0) - (Number(a.data.score) || 0));
  const total = gladiators.length;
  const now = Date.now();
  const link = `/battle/${quizId}`;

  type PendingEntry = { type: 'battle_completed'; title: string; description: string; createdAt: number; userId: string; link: string; metadata: Record<string, unknown> };
  const pending: PendingEntry[] = [];

  for (let i = 0; i < gladiators.length; i++) {
    const p = gladiators[i];
    const rank = i + 1;
    const score = Number(p.data.score) || 0;
    pending.push({
      type: 'battle_completed' as const,
      title: `Battle Finished — Rank #${rank}`,
      description: `You finished #${rank} of ${total} with ${score} pts in "${title}"`,
      createdAt: now,
      userId: p.id,
      link,
      metadata: { quizId, rank, total, score, title },
    });
  }

  if (creatorId) {
    const winner = gladiators[0];
    const winnerText = winner
      ? `${(winner.data.name as string) || winner.id.slice(0, 6)} (${Number(winner.data.score) || 0} pts)`
      : 'no participants';
    pending.push({
      type: 'battle_completed' as const,
      title: 'Battle Completed',
      description: `Arena "${title}" finished — ${total} gladiator${total !== 1 ? 's' : ''}, winner: ${winnerText}`,
      createdAt: now,
      userId: creatorId,
      link,
      metadata: { quizId, total, title, winnerId: winner?.id ?? null },
    });
  }

  if (pending.length === 0) return;
  const CHUNK = 20;
  for (let i = 0; i < pending.length; i += CHUNK) {
    const slice = pending.slice(i, i + CHUNK);
    await Promise.all(slice.map(entry => notificationService.create(entry)));
  }
}

export interface AdvanceOutcome {
  nextIndex: number;
  ended: boolean;
  alreadyAdvanced: boolean;
  questionStartAtMs?: number | null;
  status?: 'live' | 'paused';
}

export async function advanceQuestion(quizId: string, expectedFromIndex: number): Promise<AdvanceOutcome> {
  const db = getAdminDb();
  let nextIndex = 0;
  let ended = false;
  let alreadyAdvanced = false;
  let questionStartAtMs: number | null = null;
  let nextStatus: 'live' | 'paused' = 'live';

  await db.runTransaction(async (tx) => {
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const snap = await tx.get(quizRef);
    if (!snap.exists) throw new Error('Arena not found');
    const quiz = snap.data() as DocumentData;
    if (quiz.battle_mode === BATTLE_MODE_INDEPENDENT) {
      throw new Error('Cannot advance questions in independent mode');
    }
    if (quiz.status !== QUIZ_LIVE && quiz.status !== QUIZ_PAUSED) {
      throw new Error(`Cannot advance a question in state: ${quiz.status}`);
    }

    const index = quiz.current_question_index ?? 0;
    if (index !== expectedFromIndex) {
      alreadyAdvanced = true;
      nextIndex = index;
      ended = false;
      return;
    }

    const questionCount = quiz.question_count ?? 0;
    const now = Date.now();
    nextIndex = index + 1;
    ended = nextIndex >= questionCount;

    if (ended) {
      assertQuizTransition(String(quiz.status), QUIZ_FINISHED);
    }

    const pendingFinishes: Array<{ ref: DocumentReference; data: DocumentData }> = [];
    let nextQuestionRef: DocumentReference | null = null;
    if (ended) {
      const partsCol = quizRef.collection(COLLECTIONS.PARTICIPANTS).select('status');
      const partsSnap = await tx.get(partsCol);
      for (const pSnap of partsSnap.docs) {
        if (pSnap.id === quiz.created_by || pSnap.data()?.status === PS_BLOCKED || pSnap.data()?.status === PS_FINISHED) {
          continue;
        }
        pendingFinishes.push({
          ref: pSnap.ref,
          data: { status: PS_FINISHED, finished_at: now },
        });
      }
    } else {
      const nextQuestionDoc = await findQuestionDocByIndex(quizRef, nextIndex, tx);
      nextQuestionRef = nextQuestionDoc?.ref ?? null;
    }

    const quizUpdate: DocumentData = {
      current_question_index: nextIndex,
      question_start_at: ended ? null : now,
      question_paused_ms: 0,
      commander_absent_since: null,
    };
    questionStartAtMs = ended ? null : now;
    nextStatus = quiz.status === QUIZ_PAUSED ? 'paused' : 'live';
    if (quiz.status === QUIZ_PAUSED && !ended) {
      quizUpdate.paused_at = now;
    }
    if (ended) {
      quizUpdate.status = QUIZ_FINISHED;
      quizUpdate.ended_at = now;
      quizUpdate.paused_at = null;
    }
    tx.update(quizRef, quizUpdate);
    if (nextQuestionRef) {
      tx.update(nextQuestionRef, { started_at: now, question_paused_ms: 0 });
    }
    for (const pf of pendingFinishes) {
      tx.update(pf.ref, pf.data);
    }
  });

  if (ended) {
    await runPostFinishSideEffects(quizId);
  }

  return { nextIndex, ended, alreadyAdvanced, questionStartAtMs, status: nextStatus };
}

export async function evaluateQuestionForUser(
  quizId: string,
  questionId: string,
  targetUserId: string
): Promise<{ status: string; allFinished: boolean }> {
  const db = getAdminDb();

  let quizStatus = '';
  let quizMode = BATTLE_MODE_SYNCHRONIZED;
  let allFinished = false;
  let alreadyEvaluated = false;

  await db.runTransaction(async (tx) => {
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const quizSnap = await tx.get(quizRef);
    if (!quizSnap.exists) throw new Error('Arena not found');
    const quiz = quizSnap.data() as DocumentData;
    if (quiz.status !== QUIZ_LIVE) {
      throw new Error(`Battle is not live (${quiz.status})`);
    }
    quizStatus = quiz.status;
    quizMode = quiz.battle_mode || BATTLE_MODE_SYNCHRONIZED;
    const questionStartAt = getMs(quiz.question_start_at);
    const questionCount = quiz.question_count || 0;

    const questionRef = db
      .collection(COLLECTIONS.QUIZZES).doc(quizId)
      .collection(COLLECTIONS.QUESTIONS).doc(questionId);
    const qSnap = await tx.get(questionRef);
    if (!qSnap.exists) throw new Error('Question not found');
    const questionData = qSnap.data() as DocumentData;
    const questionTimer = questionData.timer || 30;

    const akRef = db
      .collection(COLLECTIONS.QUIZZES).doc(quizId)
      .collection(COLLECTIONS.ANSWER_KEYS).doc(questionId);
    const akSnap = await tx.get(akRef);
    if (!akSnap.exists) throw new Error('Answer key not found for question');
    const correctIndex = akSnap.data()?.correct_option_index as number;

    const cfgSnap = await tx.get(quizConfigRef(quizId));
    const rawGov = governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined);
    const governance = normalizeGovernanceConfig(rawGov);
    const rawConfig = normalizeScoringConfig(
      scoringConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined, quiz) as ScoringConfig
    );
    const config = governance.negative_marking ? rawConfig : { ...rawConfig, wrong_penalty: 0 };
    const timeLimit = questionTimer * 1000;

    const partRef = participantRef(quizId, targetUserId);
    const partSnap = await tx.get(partRef);
    if (!partSnap.exists) throw new Error('Participant not found');
    const participant = partSnap.data() as DocumentData;
    if (participant.status === PS_BLOCKED) {
      throw new Error('Participant is blocked from this arena');
    }

    const skipped = Array.isArray(participant.skipped_question_ids)
      ? (participant.skipped_question_ids as string[])
      : [];
    const answered = Array.isArray(participant.answered_question_ids)
      ? (participant.answered_question_ids as string[])
      : [];
    const timedOut = Array.isArray(participant.timed_out_question_ids)
      ? (participant.timed_out_question_ids as string[])
      : [];

    if (
      answered.includes(questionId) ||
      timedOut.includes(questionId) ||
      skipped.includes(questionId)
    ) {
      alreadyEvaluated = true;
      return;
    }

    const idx = typeof participant.current_question_index === 'number'
      ? participant.current_question_index
      : 0;

    // Enforce sequential progression in independent mode: caller can only evaluate
    // their current question (`question_order[idx]` or `sort_index === idx`).
    const qOrder = Array.isArray(participant.question_order)
      ? (participant.question_order as string[])
      : null;
    if (qOrder && qOrder.length > 0) {
      if (qOrder[idx] !== questionId) {
        throw new Error('That is not your current question');
      }
    } else if (typeof questionData.sort_index === 'number' && questionData.sort_index !== idx) {
      throw new Error('That is not your current question');
    }

    const participantStart =
      typeof participant.question_start_at !== 'undefined' && participant.question_start_at !== null
        ? getMs(participant.question_start_at)
        : questionStartAt;
    const partPausedMs =
      typeof participant.question_paused_ms === 'number' && Number.isFinite(participant.question_paused_ms)
        ? Math.max(0, participant.question_paused_ms)
        : 0;

    const subRef = submissionRef(quizId, questionId, targetUserId);
    const isAdaptiveCat =
      quizMode === BATTLE_MODE_INDEPENDENT && quiz.start_config?.adaptive_cat === true;
    const [subSnap, qBankSnap] = await Promise.all([
      tx.get(subRef),
      isAdaptiveCat ? tx.get(quizRef.collection(COLLECTIONS.QUESTIONS)) : Promise.resolve(null),
    ]);

    let scoreToAdd = 0;
    const currentStreak = typeof participant.current_streak === 'number' ? participant.current_streak : 0;
    const bestStreak = typeof participant.best_streak === 'number' ? participant.best_streak : 0;
    let newStreak = currentStreak;
    let isCorrectForStreak = false;
    const nextAnswered = [...answered];
    const nextTimedOut = [...timedOut];

    if (subSnap.exists) {
      const sub = subSnap.data() as DocumentData;
      const rawSubmittedAt = getMs(sub.submittedAt);
      const timing = resolveSubmissionTiming(rawSubmittedAt, participantStart, partPausedMs, timeLimit);

      if (timing.clockSkewed) {
        logSecurityViolation(targetUserId, 'submission_clock_skew', `question=${questionId}`, {
          quizId,
          submittedAt: rawSubmittedAt,
          questionStartAt: participantStart,
          questionPausedMs: partPausedMs,
        });
      }

      if (timing.lateBy > ANSWER_GRACE_MS) {
        nextTimedOut.push(questionId);
        newStreak = 0;
        if (timing.lateBy > ANSWER_VIOLATION_MARGIN_MS) {
          logSecurityViolation(
            targetUserId,
            'answer_after_timeout',
            `question=${questionId} lateBy=${timing.lateBy}ms`,
            { quizId }
          );
        }
      } else {
        nextAnswered.push(questionId);
        if (sub.selected_option === correctIndex) {
          const baseScore = computeCorrectScore(config, timing.elapsed, timeLimit);
          newStreak = currentStreak + 1;
          isCorrectForStreak = true;
          const streakBonus = computeStreakBonus(newStreak, config.streak_multiplier);
          scoreToAdd = baseScore + streakBonus;
        } else {
          scoreToAdd = config.wrong_penalty > 0 ? -config.wrong_penalty : 0;
          newStreak = 0;
        }
      }
    } else {
      // Timeout path: ensure the question timer actually elapsed before letting
      // a client force-advance past an unanswered question.
      const now = Date.now();
      if (now + 1500 < participantStart + timeLimit) {
        throw new Error('Question timer has not expired yet');
      }
      nextTimedOut.push(questionId);
      newStreak = 0;
    }

    const nextIdx = idx + 1;
    const finishedNow = nextIdx >= questionCount;

    const update: DocumentData = {
      current_question_index: nextIdx,
      question_start_at: finishedNow ? null : Date.now(),
      question_paused_ms: 0,
      answered_question_ids: nextAnswered,
      timed_out_question_ids: nextTimedOut,
      current_streak: newStreak,
      best_streak: Math.max(bestStreak, newStreak),
    };
    if (scoreToAdd !== 0) {
      update.score = FieldValue.increment(scoreToAdd);
    }
    if (isCorrectForStreak && config.streak_multiplier > 0) {
      update.last_streak_bonus = computeStreakBonus(newStreak, config.streak_multiplier);
    }
    if (isAdaptiveCat && qBankSnap && !finishedNow) {
      const prevAdaptiveCorrect =
        typeof participant.adaptive_correct_count === 'number' &&
        Number.isFinite(participant.adaptive_correct_count)
          ? participant.adaptive_correct_count
          : 0;
      const nextAdaptiveCorrect = prevAdaptiveCorrect + (isCorrectForStreak ? 1 : 0);
      const nextTheta = estimateAbility(nextAdaptiveCorrect, nextIdx);
      const excluded = new Set<string>([
        ...(qOrder ?? []),
        ...nextAnswered,
        ...nextTimedOut,
        ...skipped,
        questionId,
      ]);
      const nextCat = selectNextQuestion(nextTheta, excluded, toCatBank(qBankSnap.docs));
      if (nextCat) {
        const updatedOrder = Array.isArray(qOrder) ? [...qOrder] : [questionId];
        updatedOrder[nextIdx] = nextCat.questionId;
        update.question_order = updatedOrder;
      }
      update.cat_theta = nextTheta;
      update.adaptive_correct_count = nextAdaptiveCorrect;
    }
    if (finishedNow) {
      update.status = PS_FINISHED;
      update.finished_at = Date.now();
    }
    tx.update(partRef, update);
  });

  if (!alreadyEvaluated) {
    await writeQuestionStats(quizId, questionId);
  }

  if (quizMode === BATTLE_MODE_INDEPENDENT) {
    const [quizSnap2, partsSnap] = await Promise.all([
      getAdminDb().collection(COLLECTIONS.QUIZZES).doc(quizId).get(),
      getAdminDb()
        .collection(COLLECTIONS.QUIZZES).doc(quizId)
        .collection(COLLECTIONS.PARTICIPANTS)
        .get(),
    ]);
    const creatorId = quizSnap2.data()?.created_by;
    const students = partsSnap.docs.filter(d => d.id !== creatorId && d.data()?.status !== PS_BLOCKED);
    const finishedCount = students.filter(d => d.data()?.status === PS_FINISHED).length;
    allFinished = students.length > 0 && finishedCount >= students.length;
  }

  return { status: quizStatus, allFinished };
}

export async function evaluateQuestionForAll(
  quizId: string,
  questionId: string,
  actor: string,
  actorRole: string
): Promise<void> {
  const db = getAdminDb();
  const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);

  const quizSnap = await quizRef.get();
  if (!quizSnap.exists) throw new Error('Arena not found');
  const quiz = quizSnap.data() as DocumentData;
  if (![QUIZ_LIVE, QUIZ_PAUSED].includes(quiz.status)) {
    throw new Error(`Battle is not live (${quiz.status})`);
  }

  const questionRef = db
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.QUESTIONS).doc(questionId);
  const questionSnap = await questionRef.get();
  if (!questionSnap.exists) throw new Error('Question not found');
  if (questionSnap.data()?.scored === true) return;

  const akSnap = await db
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.ANSWER_KEYS).doc(questionId)
    .get();
  if (!akSnap.exists) throw new Error('Answer key not found');
  const correctIndex = akSnap.data()?.correct_option_index as number;

  const cfgSnap = await db
    .collection(COLLECTIONS.QUIZZES).doc(quizId)
    .collection(COLLECTIONS.QUIZ_CONFIG).doc(QUIZ_CONFIG_SETTINGS_DOC)
    .get();
  const rawGov2 = governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined);
  const gov2 = normalizeGovernanceConfig(rawGov2);
  const rawConfig2 = normalizeScoringConfig(
    scoringConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined, quiz) as ScoringConfig
  );
  const config = gov2.negative_marking ? rawConfig2 : { ...rawConfig2, wrong_penalty: 0 };
  const questionStartAt = getMs(quiz.question_start_at);
  const questionPausedMs =
    typeof quiz.question_paused_ms === 'number' && Number.isFinite(quiz.question_paused_ms)
      ? Math.max(0, quiz.question_paused_ms)
      : 0;
  const timeLimit = (questionSnap.data()?.timer || 30) * 1000;

  let didScore = false;

  await db.runTransaction(async (tx) => {
    const scoredSnap = await tx.get(questionRef);
    if (scoredSnap.data()?.scored === true) return;

    const partsSnap = await tx.get(
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.PARTICIPANTS)
    );

    const plans: Array<{ ref: DocumentReference; scoreToAdd: number; newStreak: number; bestStreak: number }> = [];
    for (const pSnap of partsSnap.docs) {
      if (pSnap.data()?.status === PS_BLOCKED) continue;
      const participant = pSnap.data() as DocumentData;
      const skipped = Array.isArray(participant.skipped_question_ids)
        ? (participant.skipped_question_ids as string[])
        : [];
      if (skipped.includes(questionId)) continue;

      const currentStreak = typeof participant.current_streak === 'number' ? participant.current_streak : 0;
      const bestStreak = typeof participant.best_streak === 'number' ? participant.best_streak : 0;

      const subSnap = await tx.get(submissionRef(quizId, questionId, pSnap.id));
      if (!subSnap.exists) continue;

      const sub = subSnap.data() as DocumentData;
      const rawSubmittedAt = getMs(sub.submittedAt);
      const timing = resolveSubmissionTiming(rawSubmittedAt, questionStartAt, questionPausedMs, timeLimit);

      if (timing.clockSkewed) {
        logSecurityViolation(pSnap.id, 'submission_clock_skew', `question=${questionId}`, {
          quizId,
          submittedAt: rawSubmittedAt,
          questionStartAt,
          questionPausedMs,
        });
      }

      if (timing.lateBy > ANSWER_GRACE_MS) {
        if (timing.lateBy > ANSWER_VIOLATION_MARGIN_MS) {
          logSecurityViolation(
            pSnap.id,
            'answer_after_timeout',
            `question=${questionId} lateBy=${timing.lateBy}ms`,
            { quizId }
          );
        }
        if (currentStreak !== 0) {
          plans.push({ ref: pSnap.ref, scoreToAdd: 0, newStreak: 0, bestStreak });
        }
        continue;
      }

      const isCorrect = sub.selected_option === correctIndex;
      if (!isCorrect) {
        const score = config.wrong_penalty > 0 ? -config.wrong_penalty : 0;
        if (score !== 0 || currentStreak !== 0) {
          plans.push({ ref: pSnap.ref, scoreToAdd: score, newStreak: 0, bestStreak });
        }
        continue;
      }
      const newStreak = currentStreak + 1;
      const streakBonus = computeStreakBonus(newStreak, config.streak_multiplier);
      const baseScore = computeCorrectScore(config, timing.elapsed, timeLimit);
      const scoreToAdd = baseScore + streakBonus;
      plans.push({ ref: pSnap.ref, scoreToAdd, newStreak, bestStreak: Math.max(bestStreak, newStreak) });
    }
    const deltaByUid = new Map<string, { scoreToAdd: number; newStreak: number; bestStreak: number }>();
    for (const plan of plans) {
      deltaByUid.set(plan.ref.id, {
        scoreToAdd: plan.scoreToAdd,
        newStreak: plan.newStreak,
        bestStreak: plan.bestStreak,
      });
      const update: DocumentData = {
        current_streak: plan.newStreak,
        best_streak: plan.bestStreak,
      };
      if (plan.scoreToAdd !== 0) {
        update.score = FieldValue.increment(plan.scoreToAdd);
      }
      tx.update(plan.ref, update);
    }
    const creatorId = typeof quiz.created_by === 'string' ? quiz.created_by : undefined;
    const snapshotRows = partsSnap.docs.map((pSnap) => {
      const rawData = (pSnap.data() ?? {}) as DocumentData;
      const plan = deltaByUid.get(pSnap.id);
      if (!plan) return { id: pSnap.id, data: rawData };
      const baseScore = Number(rawData.score ?? 0);
      return {
        id: pSnap.id,
        data: {
          ...rawData,
          score: (Number.isFinite(baseScore) ? baseScore : 0) + plan.scoreToAdd,
        },
      };
    });
    const leaderboardSnapshot = buildLeaderboardSnapshot(snapshotRows, creatorId);
    tx.update(questionRef, { scored: true });
    tx.update(quizRef, { leaderboard_snapshot: leaderboardSnapshot });
    didScore = true;
  });

  if (didScore) {
    await writeQuestionStats(quizId, questionId);
    await writeBattleLog({ quizId, event: 'question_advanced', actor, actorRole, metadata: { questionId } });
  }
}

export async function endBattleIfAllFinished(quizId: string): Promise<boolean> {
  const db = getAdminDb();
  let alreadyFinished = false;
  let didTransition = false;

  await db.runTransaction(async (tx) => {
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const quizSnap = await tx.get(quizRef);
    if (!quizSnap.exists) return;
    const quiz = quizSnap.data() as DocumentData;
    if (quiz.status === QUIZ_FINISHED || quiz.status === QUIZ_ARCHIVED) {
      alreadyFinished = true;
      return;
    }
    if (quiz.status !== QUIZ_LIVE && quiz.status !== QUIZ_PAUSED) return;

    const partsSnap = await tx.get(quizRef.collection(COLLECTIONS.PARTICIPANTS).select('status'));
    const creatorId = quiz.created_by;
    const students = partsSnap.docs.filter(d => d.id !== creatorId && d.data()?.status !== PS_BLOCKED);
    if (students.length === 0) return;
    const allDone = students.every(d => d.data()?.status === PS_FINISHED);
    if (!allDone) return;

    assertQuizTransition(String(quiz.status), QUIZ_FINISHED);
    const now = Date.now();
    tx.update(quizRef, {
      status: QUIZ_FINISHED,
      ended_at: now,
      question_start_at: null,
      paused_at: null,
      question_paused_ms: 0,
      commander_absent_since: null,
    });
    didTransition = true;
  });

  if (didTransition) {
    await writeBattleLog({
      quizId,
      event: 'battle_finished',
      actor: 'system',
      actorRole: 'system',
      metadata: { reason: 'all_gladiators_finished' },
    });
    await runPostFinishSideEffects(quizId);
    return true;
  }
  return alreadyFinished;
}
