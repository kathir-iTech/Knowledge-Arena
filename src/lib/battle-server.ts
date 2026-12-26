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
} from '@/lib/constants';
import { logSecurityViolation } from '@/lib/security-log';
import { notificationService } from '@/services/notification.service';
import {
  assertQuizTransition,
  normalizeScoringConfig,
  computeCorrectScore,
  computeStreakBonus,
  type ScoringConfig,
} from '@/lib/battle-machine';
import { estimateAbility, selectNextQuestion, type CatItem } from '@/lib/cat-engine';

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

export async function writeQuestionStats(quizId: string, questionId: string): Promise<void> {
  const db = getAdminDb();
  try {
    const akSnap = await db
      .collection(COLLECTIONS.QUIZZES).doc(quizId)
      .collection(COLLECTIONS.ANSWER_KEYS).doc(questionId)
      .get();
    const correctIndex = typeof akSnap.data()?.correct_option_index === 'number'
      ? akSnap.data()!.correct_option_index
      : null;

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
    for (const d of subsSnap.docs) {
      const data = d.data();
      if (typeof data.selected_option !== 'number' || data.selected_option < 0) continue;
      submittedCount++;
      const idx = data.selected_option;
      while (optionCounts.length <= idx) optionCounts.push(0);
      optionCounts[idx]++;
      if (correctIndex !== null && idx === correctIndex) correctCount++;
      const ts = getMs(data.submittedAt);
      timestamps.push(ts);
      userTimes[d.id] = typeof data.clientTime === 'number' ? data.clientTime : ts;
    }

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
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.PARTICIPANTS).get(),
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.QUESTIONS).get(),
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
      const subs = await qDoc.ref.collection(COLLECTIONS.SUBMISSIONS).get();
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
      .get();
    await Promise.all(qSnap.docs.map(d => writeQuestionStats(quizId, d.id)));
  } catch (err) {
    console.error('[finishBattle] question stats collection failed:', err);
  }

  await Promise.allSettled([
    notifyBattleCompleted(quizId),
    awardBattleAchievements(quizId),
  ]);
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

    const partsCol = quizRef.collection(COLLECTIONS.PARTICIPANTS);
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
}

export async function advanceQuestion(quizId: string, expectedFromIndex: number): Promise<AdvanceOutcome> {
  const db = getAdminDb();
  let nextIndex = 0;
  let ended = false;
  let alreadyAdvanced = false;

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
    if (ended) {
      const partsCol = quizRef.collection(COLLECTIONS.PARTICIPANTS);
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
    }

    const quizUpdate: DocumentData = {
      current_question_index: nextIndex,
      question_start_at: ended ? null : now,
      question_paused_ms: 0,
      commander_absent_since: null,
    };
    if (quiz.status === QUIZ_PAUSED && !ended) {
      quizUpdate.paused_at = now;
    }
    if (ended) {
      quizUpdate.status = QUIZ_FINISHED;
      quizUpdate.ended_at = now;
      quizUpdate.paused_at = null;
    }
    tx.update(quizRef, quizUpdate);
    for (const pf of pendingFinishes) {
      tx.update(pf.ref, pf.data);
    }
  });

  if (ended) {
    await runPostFinishSideEffects(quizId);
  }

  return { nextIndex, ended, alreadyAdvanced };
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
    for (const plan of plans) {
      const update: DocumentData = {
        current_streak: plan.newStreak,
        best_streak: plan.bestStreak,
      };
      if (plan.scoreToAdd !== 0) {
        update.score = FieldValue.increment(plan.scoreToAdd);
      }
      tx.update(plan.ref, update);
    }
    tx.update(questionRef, { scored: true });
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

    const partsSnap = await tx.get(quizRef.collection(COLLECTIONS.PARTICIPANTS));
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
