import { createHmac } from 'node:crypto';
import type { DocumentData } from 'firebase-admin/firestore';
import { getAdminDb } from '@/lib/firebase-admin';
import { normalizeScoringConfig, type ScoringConfig } from '@/lib/battle-machine';
import {
  BATTLE_MODE_INDEPENDENT,
  COLLECTIONS,
  PS_BLOCKED,
  QUIZ_CONFIG_SETTINGS_DOC,
  QUIZ_FINISHED,
  QUIZ_LIVE,
  QUIZ_PAUSED,
} from '@/lib/constants';

export interface RealtimeRoomQuestion {
  id: string;
  correctOptionIndex: number;
  timerSeconds: number;
}

export interface RealtimeRoomScoringConfig {
  scoreMax: number;
  scoreMin: number;
  wrongPenalty: number;
  timeDecay: boolean;
  streakMultiplier: number;
  timeLimitSeconds: number;
}

export interface RealtimeRoomInitPayload {
  battleId: string;
  title: string;
  creatorUid: string;
  questions: RealtimeRoomQuestion[];
  scoring: RealtimeRoomScoringConfig;
  currentQuestionIndex?: number;
  questionStartAtMs?: number | null;
  status?: 'waiting' | 'live' | 'paused' | 'finished';
  allowedDomains?: string[];
  targetUid?: string | null;
  blockedUids?: string[];
  allowLateJoin?: boolean;
  maxParticipants?: number | null;
}

export interface RealtimeSyncConfig {
  workerUrl: string;
  secret: string;
}

export interface RealtimeSyncOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  nowMs?: number;
}

export interface RealtimeSyncResult {
  ok: boolean;
  skipped?: boolean;
  reason?:
    | 'not_configured'
    | 'invalid_battle_id'
    | 'independent_mode'
    | 'quiz_not_found'
    | 'http_error'
    | 'network_error';
  status?: number;
}

const BATTLE_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const DEFAULT_SYNC_TIMEOUT_MS = 2500;

export function getRealtimeSyncConfig(
  env: Record<string, string | undefined> = process.env,
): RealtimeSyncConfig | null {
  const rawUrl = env.REALTIME_WORKER_URL?.trim();
  const secret = env.INTERNAL_SYNC_SECRET?.trim();
  if (!rawUrl || !secret) return null;

  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return {
      workerUrl: rawUrl.replace(/\/+$/, ''),
      secret,
    };
  } catch {
    return null;
  }
}

export function isRealtimeSyncConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return getRealtimeSyncConfig(env) !== null;
}

export function signRealtimeSyncPayload(
  secret: string,
  rawBody: string,
  timestampMs: number,
): string {
  return createHmac('sha256', secret)
    .update(`${timestampMs}.${rawBody}`)
    .digest('hex');
}

function toMsOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.floor(value);
  if (value && typeof (value as { toMillis?: () => number }).toMillis === 'function') {
    const ms = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? Math.floor(ms) : null;
  }
  return null;
}

function mapQuizStatus(raw: unknown): 'waiting' | 'live' | 'paused' | 'finished' {
  if (raw === QUIZ_LIVE) return 'live';
  if (raw === QUIZ_PAUSED) return 'paused';
  if (raw === QUIZ_FINISHED || raw === 'archived' || raw === 'abandoned') return 'finished';
  return 'waiting';
}

export function buildRoomInitPayloadFromQuiz(
  battleId: string,
  quizData: DocumentData,
  cfgData: DocumentData | undefined,
  questions: ReadonlyArray<{
    id: string;
    timerSeconds: number;
    correctOptionIndex: number;
  }>,
  blockedUids: readonly string[] = [],
): RealtimeRoomInitPayload {
  const rawScoring = (cfgData?.scoring_config ?? quizData.scoring_config) as
    | Partial<ScoringConfig>
    | null
    | undefined;
  const scoring = normalizeScoringConfig(rawScoring);

  const gov = (cfgData?.governance_config ?? null) as Record<string, unknown> | null;
  const allowLateJoin =
    typeof gov?.allow_late_join === 'boolean' ? gov.allow_late_join : true;

  const domainRaw =
    typeof quizData.allowed_gladiator_domain === 'string'
      ? quizData.allowed_gladiator_domain.trim().toLowerCase().replace(/^@+/, '')
      : '';
  const targetUid =
    typeof quizData.target_uid === 'string' && quizData.target_uid.trim()
      ? quizData.target_uid.trim()
      : null;
  const maxPartsRaw = quizData.max_participants;
  const maxParticipants =
    typeof maxPartsRaw === 'number' && Number.isFinite(maxPartsRaw) && maxPartsRaw > 0
      ? Math.floor(maxPartsRaw)
      : null;

  return {
    battleId,
    title: typeof quizData.title === 'string' && quizData.title.trim() ? quizData.title.trim() : battleId,
    creatorUid: typeof quizData.created_by === 'string' ? quizData.created_by : '',
    questions: questions.map((q) => ({
      id: q.id,
      correctOptionIndex:
        Number.isInteger(q.correctOptionIndex) && q.correctOptionIndex >= 0 ? q.correctOptionIndex : 0,
      timerSeconds:
        typeof q.timerSeconds === 'number' && Number.isFinite(q.timerSeconds) && q.timerSeconds >= 5
          ? Math.floor(q.timerSeconds)
          : scoring.time_limit_seconds,
    })),
    scoring: {
      scoreMax: scoring.score_max,
      scoreMin: scoring.score_min,
      wrongPenalty: scoring.wrong_penalty,
      timeDecay: scoring.time_decay,
      streakMultiplier: scoring.streak_multiplier,
      timeLimitSeconds: scoring.time_limit_seconds,
    },
    currentQuestionIndex:
      typeof quizData.current_question_index === 'number' && Number.isFinite(quizData.current_question_index)
        ? Math.max(0, Math.floor(quizData.current_question_index))
        : 0,
    questionStartAtMs: toMsOrNull(quizData.question_start_at),
    status: mapQuizStatus(quizData.status),
    allowedDomains: domainRaw ? [domainRaw] : [],
    targetUid,
    blockedUids: [...new Set(blockedUids.filter((u) => typeof u === 'string' && u.trim().length > 0))],
    allowLateJoin,
    maxParticipants,
  };
}

async function postRealtimeAction(
  battleId: string,
  action: 'init' | 'advance' | 'pause' | 'resume' | 'end' | 'block',
  payload: Record<string, unknown>,
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  const config = getRealtimeSyncConfig(options?.env);
  if (!config) {
    return { ok: false, skipped: true, reason: 'not_configured' };
  }
  if (!BATTLE_ID_RE.test(battleId)) {
    return { ok: false, skipped: true, reason: 'invalid_battle_id' };
  }

  const rawBody = JSON.stringify(payload);
  const timestampMs = options?.nowMs ?? Date.now();
  const signature = signRealtimeSyncPayload(config.secret, rawBody, timestampMs);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${config.workerUrl}/api/room/${battleId}/${action}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.secret}`,
        'x-quorena-sync-timestamp': String(timestampMs),
        'x-quorena-sync-signature': signature,
      },
      body: rawBody,
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) {
      return { ok: false, reason: 'http_error', status: res.status };
    }
    return { ok: true, status: res.status };
  } catch {
    return { ok: false, reason: 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

export function syncRoomInit(
  battleId: string,
  payload: RealtimeRoomInitPayload,
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  return postRealtimeAction(battleId, 'init', payload as unknown as Record<string, unknown>, options);
}

export function syncRoomAdvance(
  battleId: string,
  payload: {
    questionIndex?: number;
    questionStartAtMs?: number;
    status?: 'live' | 'paused';
    actorUid?: string;
    actorRole?: 'commander' | 'gladiator' | 'executive';
  },
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  return postRealtimeAction(battleId, 'advance', payload, options);
}

export function syncRoomPause(
  battleId: string,
  payload: {
    pausedAtMs?: number;
    actorUid?: string;
    actorRole?: 'commander' | 'gladiator' | 'executive';
  } = {},
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  return postRealtimeAction(battleId, 'pause', payload, options);
}

export function syncRoomResume(
  battleId: string,
  payload: {
    pausedMs?: number;
    questionStartAtMs?: number;
    actorUid?: string;
    actorRole?: 'commander' | 'gladiator' | 'executive';
  } = {},
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  return postRealtimeAction(battleId, 'resume', payload, options);
}

export function syncRoomEnd(
  battleId: string,
  payload: {
    reason?: string;
    actorUid?: string;
    actorRole?: 'commander' | 'gladiator' | 'executive';
  } = {},
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  return postRealtimeAction(battleId, 'end', payload, options);
}

export function syncRoomBlock(
  battleId: string,
  payload: {
    uid: string;
    blocked?: boolean;
    reason?: string;
    actorUid?: string;
    actorRole?: 'commander' | 'gladiator' | 'executive';
  },
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  return postRealtimeAction(battleId, 'block', payload, options);
}

/**
 * Loads arena state from Firestore and pushes `/init` to the Cloudflare DO
 * worker. Strictly returns `{ skipped: true, reason: 'not_configured' }` with
 * zero Firestore reads when `REALTIME_WORKER_URL` or `INTERNAL_SYNC_SECRET` is unset.
 */
export async function syncRoomInitFromFirestore(
  battleId: string,
  options?: RealtimeSyncOptions,
): Promise<RealtimeSyncResult> {
  if (!isRealtimeSyncConfigured(options?.env)) {
    return { ok: false, skipped: true, reason: 'not_configured' };
  }
  if (!BATTLE_ID_RE.test(battleId)) {
    return { ok: false, skipped: true, reason: 'invalid_battle_id' };
  }

  try {
    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(battleId);
    const [quizSnap, cfgSnap, qSnap, akSnap, blockedSnap] = await Promise.all([
      quizRef.get(),
      quizRef.collection(COLLECTIONS.QUIZ_CONFIG).doc(QUIZ_CONFIG_SETTINGS_DOC).get(),
      quizRef.collection(COLLECTIONS.QUESTIONS).orderBy('sort_index').select('timer', 'questionStats').get(),
      quizRef.collection(COLLECTIONS.ANSWER_KEYS).select('correct_option_index').get(),
      quizRef.collection(COLLECTIONS.PARTICIPANTS).where('status', '==', PS_BLOCKED).select().get(),
    ]);

    if (!quizSnap.exists) {
      return { ok: false, skipped: true, reason: 'quiz_not_found' };
    }
    const quizData = (quizSnap.data() ?? {}) as DocumentData;
    if (quizData.battle_mode === BATTLE_MODE_INDEPENDENT) {
      return { ok: false, skipped: true, reason: 'independent_mode' };
    }

    const keyByQid = new Map<string, number>();
    for (const kDoc of akSnap.docs) {
      const idx = kDoc.data()?.correct_option_index;
      if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) {
        keyByQid.set(kDoc.id, idx);
      }
    }

    const questions = qSnap.docs.map((qDoc) => {
      const d = qDoc.data() ?? {};
      const statsCorrect = (d.questionStats as { correctOptionIndex?: unknown } | undefined)?.correctOptionIndex;
      const fallbackCorrect =
        typeof statsCorrect === 'number' && Number.isInteger(statsCorrect) && statsCorrect >= 0
          ? statsCorrect
          : 0;
      return {
        id: qDoc.id,
        timerSeconds: typeof d.timer === 'number' && Number.isFinite(d.timer) ? d.timer : 30,
        correctOptionIndex: keyByQid.get(qDoc.id) ?? fallbackCorrect,
      };
    });

    const payload = buildRoomInitPayloadFromQuiz(
      battleId,
      quizData,
      cfgSnap.exists ? (cfgSnap.data() as DocumentData) : undefined,
      questions,
      blockedSnap.docs.map((d) => d.id),
    );
    return syncRoomInit(battleId, payload, options);
  } catch {
    return { ok: false, reason: 'network_error' };
  }
}

export function dispatchRealtimeSync(task: Promise<RealtimeSyncResult>): void {
  void task.catch(() => {
    // Non-blocking best-effort sync; Firestore remains authoritative.
  });
}
