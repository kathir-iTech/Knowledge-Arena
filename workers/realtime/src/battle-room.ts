import { parseClientMessage, type ServerMessage } from './protocol';
import {
  flushBattleArchiveToFirestore,
  type ArchiveFlushPayload,
  type ArchiveFlushResult,
} from './firestore-flush';
import type {
  DurableObjectStateLike,
  HibernatableWebSocket,
  LeaderboardEntry,
  RoomAdvancePayload,
  RoomBlockPayload,
  RoomEndPayload,
  RoomInitPayload,
  RoomPausePayload,
  RoomResumePayload,
  RoomScoringConfig,
  SocketAttachment,
  WorkerEnv,
} from './types';

export const LEADERBOARD_COALESCE_MS = 1000;
export const LEADERBOARD_TOP_N = 50;
export const MAX_FLUSH_RETRIES = 3;
export const FLUSH_RETRY_BASE_MS = 5000;
export const ANSWER_GRACE_MS = 3000;

type RoomStatus = 'waiting' | 'live' | 'paused' | 'finished';

type AuthCheckResult =
  | { allowed: true }
  | { allowed: false; status: 401 | 403 | 404 | 409; code: string; closeCode: number; reason: string };

const ROOM_META_MIGRATIONS: ReadonlyArray<{ column: string; ddl: string }> = [
  { column: 'paused_at_ms', ddl: 'ALTER TABLE room_meta ADD COLUMN paused_at_ms INTEGER' },
  { column: 'allowed_domains_json', ddl: "ALTER TABLE room_meta ADD COLUMN allowed_domains_json TEXT NOT NULL DEFAULT '[]'" },
  { column: 'target_uid', ddl: 'ALTER TABLE room_meta ADD COLUMN target_uid TEXT' },
  { column: 'blocked_uids_json', ddl: "ALTER TABLE room_meta ADD COLUMN blocked_uids_json TEXT NOT NULL DEFAULT '[]'" },
  { column: 'allow_late_join', ddl: 'ALTER TABLE room_meta ADD COLUMN allow_late_join INTEGER NOT NULL DEFAULT 1' },
  { column: 'max_participants', ddl: 'ALTER TABLE room_meta ADD COLUMN max_participants INTEGER' },
  { column: 'next_flush_at_ms', ddl: 'ALTER TABLE room_meta ADD COLUMN next_flush_at_ms INTEGER' },
];

function normalizeStatus(raw: unknown): RoomStatus {
  if (raw === 'live' || raw === 'paused' || raw === 'finished') return raw;
  return 'waiting';
}

function normalizeAllowedDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase().replace(/^@+/, '');
    if (cleaned) seen.add(cleaned);
  }
  return [...seen];
}

function normalizeUidList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim();
    if (cleaned && cleaned.length <= 128) seen.add(cleaned);
  }
  return [...seen];
}

function normalizeTargetUid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim();
  return cleaned.length > 0 && cleaned.length <= 128 ? cleaned : null;
}

function normalizeMaxParticipants(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.floor(raw);
}

function extractEmailDomain(email: unknown): string {
  if (typeof email !== 'string') return '';
  const parts = email.trim().toLowerCase().split('@');
  return parts.length === 2 && parts[0].length > 0 && parts[1].length > 0 ? parts[1] : '';
}

function parseJsonStringArray(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function computeScore(
  scoring: RoomScoringConfig,
  isCorrect: boolean,
  elapsedMs: number,
  timeLimitMs: number,
  nextStreak: number,
): number {
  if (!isCorrect) {
    return scoring.wrongPenalty > 0 ? -Math.round(scoring.wrongPenalty) : 0;
  }
  const safeMax = Math.max(0, scoring.scoreMax);
  const safeMin = Math.min(Math.max(0, scoring.scoreMin), safeMax);
  const fraction =
    timeLimitMs > 0 ? Math.min(1, Math.max(0, 1 - Math.max(0, elapsedMs) / timeLimitMs)) : 1;
  const base =
    !scoring.timeDecay || safeMax <= safeMin
      ? Math.round(safeMax)
      : Math.round(safeMax - (1 - fraction) * (safeMax - safeMin));
  const streakBonus = nextStreak > 0 && scoring.streakMultiplier > 0
    ? Math.round(nextStreak * scoring.streakMultiplier)
    : 0;
  return base + streakBonus;
}

type FlushImplFn = (
  env: Pick<WorkerEnv, 'FIREBASE_PROJECT_ID' | 'FIREBASE_CLIENT_EMAIL' | 'FIREBASE_PRIVATE_KEY'>,
  payload: ArchiveFlushPayload,
  fetchImpl?: typeof fetch,
) => Promise<ArchiveFlushResult>;

export class BattleRoom {
  private readonly ctx: DurableObjectStateLike;
  private readonly env: WorkerEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly flushImpl: FlushImplFn;
  private readonly nowFn: () => number;
  private schemaReady = false;

  constructor(
    ctx: DurableObjectStateLike,
    env: WorkerEnv,
    options?: { fetchImpl?: typeof fetch; flushImpl?: FlushImplFn; nowFn?: () => number },
  ) {
    this.ctx = ctx;
    this.env = env;
    this.fetchImpl = options?.fetchImpl ?? fetch;
    this.flushImpl = options?.flushImpl ?? flushBattleArchiveToFirestore;
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS room_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        battle_id TEXT NOT NULL,
        title TEXT NOT NULL,
        creator_uid TEXT NOT NULL,
        status TEXT NOT NULL,
        current_question_index INTEGER NOT NULL DEFAULT 0,
        question_start_at_ms INTEGER,
        paused_at_ms INTEGER,
        questions_json TEXT NOT NULL,
        scoring_json TEXT NOT NULL,
        allowed_domains_json TEXT NOT NULL DEFAULT '[]',
        target_uid TEXT,
        blocked_uids_json TEXT NOT NULL DEFAULT '[]',
        allow_late_join INTEGER NOT NULL DEFAULT 1,
        max_participants INTEGER,
        leaderboard_dirty INTEGER NOT NULL DEFAULT 0,
        flush_pending INTEGER NOT NULL DEFAULT 0,
        flush_attempts INTEGER NOT NULL DEFAULT 0,
        next_flush_at_ms INTEGER,
        archived INTEGER NOT NULL DEFAULT 0,
        finished_at_ms INTEGER
      );
      CREATE TABLE IF NOT EXISTS participants (
        uid TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        score INTEGER NOT NULL DEFAULT 0,
        streak INTEGER NOT NULL DEFAULT 0,
        session_nonce TEXT NOT NULL,
        joined_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS answers (
        question_id TEXT NOT NULL,
        uid TEXT NOT NULL,
        selected_option INTEGER NOT NULL,
        is_correct INTEGER NOT NULL,
        score_delta INTEGER NOT NULL,
        submitted_at_ms INTEGER NOT NULL,
        PRIMARY KEY (question_id, uid)
      );
    `);

    const cols = new Set(
      sql.exec('PRAGMA table_info(room_meta)').toArray().map((row) => String(row.name ?? '')),
    );
    for (const mig of ROOM_META_MIGRATIONS) {
      if (!cols.has(mig.column)) {
        sql.exec(mig.ddl);
      }
    }
    this.schemaReady = true;
  }

  private getMeta(): Record<string, unknown> | null {
    this.ensureSchema();
    const rows = this.ctx.storage.sql.exec('SELECT * FROM room_meta WHERE id = 1').toArray();
    return rows.length > 0 ? rows[0] : null;
  }

  private getQuestions(meta: Record<string, unknown>): Array<{ id: string; correctOptionIndex: number; timerSeconds: number }> {
    try {
      const parsed = JSON.parse(String(meta.questions_json ?? '[]'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private getScoring(meta: Record<string, unknown>): RoomScoringConfig {
    try {
      return JSON.parse(String(meta.scoring_json ?? '{}')) as RoomScoringConfig;
    } catch {
      return {
        scoreMax: 1000,
        scoreMin: 100,
        wrongPenalty: 0,
        timeDecay: true,
        streakMultiplier: 50,
        timeLimitSeconds: 30,
      };
    }
  }

  private getBlockedSet(meta: Record<string, unknown>): Set<string> {
    return new Set(parseJsonStringArray(meta.blocked_uids_json));
  }

  private getAllowedDomains(meta: Record<string, unknown>): string[] {
    return normalizeAllowedDomains(parseJsonStringArray(meta.allowed_domains_json));
  }

  private getRankedParticipants(meta: Record<string, unknown> | null): {
    all: LeaderboardEntry[];
    rankByUid: Map<string, number>;
    total: number;
  } {
    const creatorUid = meta ? String(meta.creator_uid ?? '') : '';
    const blocked = meta ? this.getBlockedSet(meta) : new Set<string>();
    const rows = this.ctx.storage.sql
      .exec(
        'SELECT uid, name, score, streak FROM participants WHERE role != ? AND role != ? AND uid != ? ORDER BY score DESC, joined_at_ms ASC, uid ASC',
        'commander',
        'executive',
        creatorUid,
      )
      .toArray();

    const all: LeaderboardEntry[] = [];
    const rankByUid = new Map<string, number>();
    for (const row of rows) {
      const uid = String(row.uid);
      if (blocked.has(uid)) continue;
      const rank = all.length + 1;
      all.push({
        uid,
        name: String(row.name),
        score: Number(row.score ?? 0),
        streak: Number(row.streak ?? 0),
        rank,
      });
      rankByUid.set(uid, rank);
    }
    return { all, rankByUid, total: all.length };
  }

  private getLeaderboard(limit = LEADERBOARD_TOP_N, meta?: Record<string, unknown> | null): LeaderboardEntry[] {
    const resolvedMeta = meta === undefined ? this.getMeta() : meta;
    return this.getRankedParticipants(resolvedMeta).all.slice(0, limit);
  }

  private getParticipantCount(meta?: Record<string, unknown> | null): number {
    const resolvedMeta = meta === undefined ? this.getMeta() : meta;
    return this.getRankedParticipants(resolvedMeta).total;
  }

  private getParticipantRank(uid: string, meta: Record<string, unknown>): number | null {
    return this.getRankedParticipants(meta).rankByUid.get(uid) ?? null;
  }

  private send(ws: HibernatableWebSocket, msg: ServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Closed socket during fan-out is ignored; hibernation runtime cleans it up.
    }
  }

  private broadcast(msg: ServerMessage): void {
    const encoded = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(encoded);
      } catch {
        // Ignore broken peer sockets.
      }
    }
  }

  private closeBlockedSockets(uid: string, reason: string): number {
    let closedCount = 0;
    for (const ws of this.ctx.getWebSockets(uid)) {
      this.send(ws, {
        type: 'ERROR',
        code: 'BLOCKED',
        message: reason,
      });
      try {
        ws.close(4003, 'BLOCKED');
      } catch {
        // Already closed.
      }
      closedCount++;
    }
    return closedCount;
  }

  private async setAlarmIfSooner(targetMs: number): Promise<void> {
    const existing = await this.ctx.storage.getAlarm();
    if (existing === null || existing > targetMs) {
      await this.ctx.storage.setAlarm(targetMs);
    }
  }

  private async scheduleLeaderboardAlarm(): Promise<void> {
    this.ctx.storage.sql.exec('UPDATE room_meta SET leaderboard_dirty = 1 WHERE id = 1');
    await this.setAlarmIfSooner(this.nowFn() + LEADERBOARD_COALESCE_MS);
  }

  private buildArchivePayload(meta: Record<string, unknown>): ArchiveFlushPayload {
    const statsRows = this.ctx.storage.sql
      .exec(
        'SELECT question_id, COUNT(*) AS submitted_count, SUM(is_correct) AS correct_count FROM answers GROUP BY question_id',
      )
      .toArray();
    const ranked = this.getRankedParticipants(meta);

    return {
      battleId: String(meta.battle_id),
      title: String(meta.title),
      finishedAtMs: Number(meta.finished_at_ms ?? this.nowFn()),
      participantCount: ranked.total,
      leaderboard: ranked.all.slice(0, 250),
      questionStats: statsRows.map((r) => ({
        questionId: String(r.question_id),
        submittedCount: Number(r.submitted_count ?? 0),
        correctCount: Number(r.correct_count ?? 0),
      })),
      integrityEventsCount: 0,
    };
  }

  private checkInternalActor(
    meta: Record<string, unknown>,
    actorUid?: string,
    actorRole?: string,
  ): { ok: true } | { ok: false; status: 403; code: 'FORBIDDEN'; error: string } {
    if (actorUid === undefined && actorRole === undefined) {
      return { ok: true };
    }
    if (actorRole === 'executive' || (typeof actorUid === 'string' && actorUid === String(meta.creator_uid))) {
      return { ok: true };
    }
    return {
      ok: false,
      status: 403,
      code: 'FORBIDDEN',
      error: 'Only the arena creator or an executive can perform this action.',
    };
  }

  authorizeConnection(attachment: SocketAttachment, meta?: Record<string, unknown> | null): AuthCheckResult {
    const uid = attachment.uid.trim();
    if (!uid) {
      return {
        allowed: false,
        status: 401,
        code: 'UNAUTHENTICATED',
        closeCode: 4002,
        reason: 'Missing socket identity.',
      };
    }

    const resolvedMeta = meta === undefined ? this.getMeta() : meta;
    if (!resolvedMeta) {
      return {
        allowed: false,
        status: 404,
        code: 'ROOM_NOT_INITIALIZED',
        closeCode: 4004,
        reason: 'Battle room has not been initialized yet.',
      };
    }

    const creatorUid = String(resolvedMeta.creator_uid ?? '');
    const isPrivileged = uid === creatorUid || attachment.role === 'executive';
    if (isPrivileged) {
      return { allowed: true };
    }

    const blocked = this.getBlockedSet(resolvedMeta);
    if (blocked.has(uid)) {
      return {
        allowed: false,
        status: 403,
        code: 'BLOCKED',
        closeCode: 4003,
        reason: 'You have been removed from this arena by the Commander.',
      };
    }

    const targetUid = normalizeTargetUid(resolvedMeta.target_uid);
    if (targetUid && targetUid !== uid) {
      return {
        allowed: false,
        status: 403,
        code: 'PRIVATE_ARENA',
        closeCode: 4003,
        reason: 'This private practice arena belongs to another student.',
      };
    }

    const allowedDomains = this.getAllowedDomains(resolvedMeta);
    if (allowedDomains.length > 0) {
      const emailDomain = extractEmailDomain(attachment.email);
      if (!emailDomain || !allowedDomains.includes(emailDomain)) {
        return {
          allowed: false,
          status: 403,
          code: 'DOMAIN_NOT_ALLOWED',
          closeCode: 4003,
          reason: `This battle is restricted to permitted email domains (${allowedDomains.join(', ')}).`,
        };
      }
    }

    const existingRows = this.ctx.storage.sql
      .exec('SELECT session_nonce FROM participants WHERE uid = ?', uid)
      .toArray();
    if (existingRows.length === 0) {
      const status = normalizeStatus(resolvedMeta.status);
      const allowLateJoin = Number(resolvedMeta.allow_late_join ?? 1) !== 0;
      if (status === 'finished') {
        return {
          allowed: false,
          status: 409,
          code: 'ARENA_FINISHED',
          closeCode: 4009,
          reason: 'This arena is no longer accepting participants.',
        };
      }
      if ((status === 'live' || status === 'paused') && !allowLateJoin) {
        return {
          allowed: false,
          status: 409,
          code: 'LATE_JOIN_DISABLED',
          closeCode: 4009,
          reason: 'This battle has already started. Late joining is not permitted.',
        };
      }

      const maxParticipants = normalizeMaxParticipants(
        resolvedMeta.max_participants === null || resolvedMeta.max_participants === undefined
          ? null
          : Number(resolvedMeta.max_participants),
      );
      if (
        maxParticipants !== null &&
        attachment.role !== 'commander' &&
        this.getParticipantCount(resolvedMeta) >= maxParticipants
      ) {
        return {
          allowed: false,
          status: 409,
          code: 'ARENA_FULL',
          closeCode: 4009,
          reason: 'This arena has reached its maximum participant limit.',
        };
      }
    }

    return { allowed: true };
  }

  async initRoom(payload: RoomInitPayload): Promise<{ ok: true; battleId: string }> {
    this.ensureSchema();
    const now = this.nowFn();
    const status = normalizeStatus(payload.status);
    const currentIdx = Math.max(0, Math.floor(payload.currentQuestionIndex ?? 0));
    const questionStartAtMs =
      payload.questionStartAtMs !== undefined
        ? typeof payload.questionStartAtMs === 'number' && Number.isFinite(payload.questionStartAtMs)
          ? Math.floor(payload.questionStartAtMs)
          : null
        : status === 'live'
          ? now
          : null;
    const pausedAtMs = status === 'paused' ? now : null;
    const allowedDomains = normalizeAllowedDomains(payload.allowedDomains);
    const targetUid = normalizeTargetUid(payload.targetUid);
    const blockedUids = normalizeUidList(payload.blockedUids).filter((uid) => uid !== payload.creatorUid);
    const allowLateJoin = payload.allowLateJoin === false ? 0 : 1;
    const maxParticipants = normalizeMaxParticipants(payload.maxParticipants);

    this.ctx.storage.sql.exec(
      `INSERT INTO room_meta (
         id, battle_id, title, creator_uid, status, current_question_index,
         question_start_at_ms, paused_at_ms, questions_json, scoring_json,
         allowed_domains_json, target_uid, blocked_uids_json, allow_late_join, max_participants,
         leaderboard_dirty, flush_pending, flush_attempts, next_flush_at_ms, archived, finished_at_ms
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, NULL, 0, NULL)
       ON CONFLICT(id) DO UPDATE SET
         battle_id = excluded.battle_id,
         title = excluded.title,
         creator_uid = excluded.creator_uid,
         status = excluded.status,
         current_question_index = excluded.current_question_index,
         question_start_at_ms = excluded.question_start_at_ms,
         paused_at_ms = excluded.paused_at_ms,
         questions_json = excluded.questions_json,
         scoring_json = excluded.scoring_json,
         allowed_domains_json = excluded.allowed_domains_json,
         target_uid = excluded.target_uid,
         blocked_uids_json = excluded.blocked_uids_json,
         allow_late_join = excluded.allow_late_join,
         max_participants = excluded.max_participants`,
      payload.battleId,
      payload.title,
      payload.creatorUid,
      status,
      currentIdx,
      questionStartAtMs,
      pausedAtMs,
      JSON.stringify(payload.questions),
      JSON.stringify(payload.scoring),
      JSON.stringify(allowedDomains),
      targetUid,
      JSON.stringify(blockedUids),
      allowLateJoin,
      maxParticipants,
    );

    if (blockedUids.length > 0) {
      for (const uid of blockedUids) {
        this.closeBlockedSockets(uid, 'You have been removed from this arena by the Commander.');
      }
    }

    return { ok: true, battleId: payload.battleId };
  }

  async advanceRoom(payload: RoomAdvancePayload): Promise<{
    ok: boolean;
    status: number;
    code?: string;
    error?: string;
    ended?: boolean;
    currentQuestionIndex?: number;
    currentQuestionId?: string | null;
    questionStartAtMs?: number | null;
    flushed?: boolean;
  }> {
    const meta = this.getMeta();
    if (!meta) {
      return { ok: false, status: 404, code: 'ROOM_NOT_INITIALIZED', error: 'Battle room not initialized' };
    }
    const actorCheck = this.checkInternalActor(meta, payload.actorUid, payload.actorRole);
    if (!actorCheck.ok) return actorCheck;

    const currentStatus = normalizeStatus(meta.status);
    if (currentStatus === 'finished') {
      return { ok: false, status: 409, code: 'ARENA_FINISHED', error: 'Battle has already finished' };
    }

    const questions = this.getQuestions(meta);
    const hasExplicitIndex = payload.questionIndex !== undefined;
    const nextIndex = hasExplicitIndex
      ? Math.floor(payload.questionIndex!)
      : Number(meta.current_question_index ?? 0) + 1;

    if (!Number.isInteger(nextIndex) || nextIndex < 0) {
      return { ok: false, status: 400, code: 'INVALID_INDEX', error: 'Invalid questionIndex' };
    }
    if (nextIndex >= questions.length) {
      if (!hasExplicitIndex) {
        const res = await this.finishAndFlush();
        return { ok: true, status: 200, ended: true, flushed: res.flushed };
      }
      return { ok: false, status: 400, code: 'OUT_OF_RANGE', error: 'Question index out of range' };
    }

    const now = this.nowFn();
    const startAt =
      typeof payload.questionStartAtMs === 'number' && Number.isFinite(payload.questionStartAtMs)
        ? Math.floor(payload.questionStartAtMs)
        : now;
    const targetStatus: 'live' | 'paused' = payload.status === 'paused' ? 'paused' : 'live';
    const pausedAtMs = targetStatus === 'paused' ? now : null;
    const questionId = questions[nextIndex]?.id ?? null;

    this.ctx.storage.sql.exec(
      'UPDATE room_meta SET status = ?, current_question_index = ?, question_start_at_ms = ?, paused_at_ms = ? WHERE id = 1',
      targetStatus,
      nextIndex,
      startAt,
      pausedAtMs,
    );
    this.broadcast({
      type: 'QUESTION_ADVANCED',
      currentQuestionIndex: nextIndex,
      currentQuestionId: questionId,
      questionStartAtMs: startAt,
      status: targetStatus,
    });

    return {
      ok: true,
      status: 200,
      ended: false,
      currentQuestionIndex: nextIndex,
      currentQuestionId: questionId,
      questionStartAtMs: startAt,
    };
  }

  async pauseRoom(payload: RoomPausePayload): Promise<{
    ok: boolean;
    status: number;
    code?: string;
    error?: string;
    alreadyPaused?: boolean;
    pausedAtMs?: number;
  }> {
    const meta = this.getMeta();
    if (!meta) {
      return { ok: false, status: 404, code: 'ROOM_NOT_INITIALIZED', error: 'Battle room not initialized' };
    }
    const actorCheck = this.checkInternalActor(meta, payload.actorUid, payload.actorRole);
    if (!actorCheck.ok) return actorCheck;

    const currentStatus = normalizeStatus(meta.status);
    if (currentStatus === 'paused') {
      return {
        ok: true,
        status: 200,
        alreadyPaused: true,
        pausedAtMs: meta.paused_at_ms === null ? undefined : Number(meta.paused_at_ms),
      };
    }
    if (currentStatus === 'finished' || currentStatus === 'waiting') {
      return { ok: false, status: 409, code: 'INVALID_STATE', error: `Cannot pause battle in state: ${currentStatus}` };
    }

    const now = this.nowFn();
    const pausedAtMs =
      typeof payload.pausedAtMs === 'number' && Number.isFinite(payload.pausedAtMs)
        ? Math.floor(payload.pausedAtMs)
        : now;
    this.ctx.storage.sql.exec(
      'UPDATE room_meta SET status = ?, paused_at_ms = ? WHERE id = 1',
      'paused',
      pausedAtMs,
    );
    this.broadcast({
      type: 'BATTLE_PAUSED',
      battleId: String(meta.battle_id),
      pausedAtMs,
      serverTs: now,
    });
    return { ok: true, status: 200, alreadyPaused: false, pausedAtMs };
  }

  async resumeRoom(payload: RoomResumePayload): Promise<{
    ok: boolean;
    status: number;
    code?: string;
    error?: string;
    alreadyResumed?: boolean;
    pausedMs?: number;
    questionStartAtMs?: number | null;
  }> {
    const meta = this.getMeta();
    if (!meta) {
      return { ok: false, status: 404, code: 'ROOM_NOT_INITIALIZED', error: 'Battle room not initialized' };
    }
    const actorCheck = this.checkInternalActor(meta, payload.actorUid, payload.actorRole);
    if (!actorCheck.ok) return actorCheck;

    const currentStatus = normalizeStatus(meta.status);
    if (currentStatus === 'live') {
      return {
        ok: true,
        status: 200,
        alreadyResumed: true,
        pausedMs: 0,
        questionStartAtMs: meta.question_start_at_ms === null ? null : Number(meta.question_start_at_ms),
      };
    }
    if (currentStatus !== 'paused') {
      return { ok: false, status: 409, code: 'INVALID_STATE', error: `Cannot resume battle in state: ${currentStatus}` };
    }

    const now = this.nowFn();
    const storedPausedAt = meta.paused_at_ms === null ? null : Number(meta.paused_at_ms);
    const appliedPausedMs =
      typeof payload.pausedMs === 'number' && Number.isFinite(payload.pausedMs) && payload.pausedMs >= 0
        ? Math.floor(payload.pausedMs)
        : storedPausedAt !== null
          ? Math.max(0, now - storedPausedAt)
          : 0;
    const prevStartAt = meta.question_start_at_ms === null ? null : Number(meta.question_start_at_ms);
    const nextStartAt =
      typeof payload.questionStartAtMs === 'number' && Number.isFinite(payload.questionStartAtMs)
        ? Math.floor(payload.questionStartAtMs)
        : prevStartAt !== null
          ? prevStartAt + appliedPausedMs
          : now;
    const qIdx = Number(meta.current_question_index ?? 0);
    const questions = this.getQuestions(meta);

    this.ctx.storage.sql.exec(
      'UPDATE room_meta SET status = ?, question_start_at_ms = ?, paused_at_ms = NULL WHERE id = 1',
      'live',
      nextStartAt,
    );
    this.broadcast({
      type: 'BATTLE_RESUMED',
      battleId: String(meta.battle_id),
      currentQuestionIndex: qIdx,
      currentQuestionId: questions[qIdx]?.id ?? null,
      questionStartAtMs: nextStartAt,
      pausedMs: appliedPausedMs,
      serverTs: now,
    });
    return { ok: true, status: 200, alreadyResumed: false, pausedMs: appliedPausedMs, questionStartAtMs: nextStartAt };
  }

  async endRoom(payload: RoomEndPayload): Promise<{
    ok: boolean;
    status: number;
    code?: string;
    error?: string;
    flushed?: boolean;
    skipped?: boolean;
    reason?: string;
  }> {
    const meta = this.getMeta();
    if (!meta) {
      return { ok: false, status: 404, code: 'ROOM_NOT_INITIALIZED', error: 'Battle room not initialized' };
    }
    const actorCheck = this.checkInternalActor(meta, payload.actorUid, payload.actorRole);
    if (!actorCheck.ok) return actorCheck;

    const result = await this.finishAndFlush();
    return { ok: true, status: 200, ...result };
  }

  async blockParticipant(payload: RoomBlockPayload): Promise<{
    ok: boolean;
    status: number;
    code?: string;
    error?: string;
    uid?: string;
    blocked?: boolean;
    closedSockets?: number;
  }> {
    const meta = this.getMeta();
    if (!meta) {
      return { ok: false, status: 404, code: 'ROOM_NOT_INITIALIZED', error: 'Battle room not initialized' };
    }
    const actorCheck = this.checkInternalActor(meta, payload.actorUid, payload.actorRole);
    if (!actorCheck.ok) return actorCheck;

    const targetUid = typeof payload.uid === 'string' ? payload.uid.trim() : '';
    if (!targetUid || targetUid.length > 128) {
      return { ok: false, status: 400, code: 'INVALID_UID', error: 'Invalid participant uid' };
    }
    if (targetUid === String(meta.creator_uid)) {
      return { ok: false, status: 400, code: 'CANNOT_BLOCK_CREATOR', error: 'Cannot block the arena creator' };
    }

    const shouldBlock = payload.blocked !== false;
    const blockedSet = this.getBlockedSet(meta);
    if (shouldBlock) {
      blockedSet.add(targetUid);
    } else {
      blockedSet.delete(targetUid);
    }

    this.ctx.storage.sql.exec(
      'UPDATE room_meta SET blocked_uids_json = ? WHERE id = 1',
      JSON.stringify([...blockedSet]),
    );

    const closedSockets = shouldBlock
      ? this.closeBlockedSockets(
          targetUid,
          payload.reason?.trim() || 'You have been removed from this arena by the Commander.',
        )
      : 0;

    await this.scheduleLeaderboardAlarm();

    return { ok: true, status: 200, uid: targetUid, blocked: shouldBlock, closedSockets };
  }

  async acceptAuthenticatedSocket(
    ws: HibernatableWebSocket,
    attachment: SocketAttachment,
    skipAuthCheck = false,
  ): Promise<{ accepted: boolean; code?: string; reason?: string }> {
    this.ensureSchema();
    const meta = this.getMeta();
    if (!skipAuthCheck) {
      const check = this.authorizeConnection(attachment, meta);
      if (!check.allowed) {
        this.send(ws, { type: 'ERROR', code: check.code, message: check.reason });
        try {
          ws.close(check.closeCode, check.code);
        } catch {
          // Already closed.
        }
        return { accepted: false, code: check.code, reason: check.reason };
      }
    }

    const sql = this.ctx.storage.sql;
    const now = this.nowFn();

    // Enforce single-session lock per UID via sessionNonce (never IP).
    const existingRows = sql
      .exec('SELECT session_nonce FROM participants WHERE uid = ?', attachment.uid)
      .toArray();
    if (existingRows.length > 0 && String(existingRows[0].session_nonce) !== attachment.sessionNonce) {
      for (const oldWs of this.ctx.getWebSockets(attachment.uid)) {
        const oldAtt = oldWs.deserializeAttachment() as SocketAttachment | null;
        if (oldAtt && oldAtt.sessionNonce !== attachment.sessionNonce) {
          this.send(oldWs, {
            type: 'SESSION_SUPERSEDED',
            reason: 'Your account joined this battle from another tab or device.',
          });
          try {
            oldWs.close(4001, 'SESSION_SUPERSEDED');
          } catch {
            // Already closed.
          }
        }
      }
      sql.exec(
        'UPDATE participants SET session_nonce = ?, name = ? WHERE uid = ?',
        attachment.sessionNonce,
        attachment.displayName,
        attachment.uid,
      );
    } else if (existingRows.length === 0) {
      sql.exec(
        'INSERT INTO participants (uid, name, role, score, streak, session_nonce, joined_at_ms) VALUES (?, ?, ?, 0, 0, ?, ?)',
        attachment.uid,
        attachment.displayName,
        attachment.role,
        attachment.sessionNonce,
        now,
      );
    }

    ws.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(ws, [attachment.uid]);

    const pRow = sql
      .exec('SELECT score, streak FROM participants WHERE uid = ?', attachment.uid)
      .toArray()[0];

    if (!meta) {
      this.send(ws, {
        type: 'ERROR',
        code: 'ROOM_NOT_INITIALIZED',
        message: 'Battle room has not been initialized yet.',
      });
      return { accepted: true };
    }

    const questions = this.getQuestions(meta);
    const qIdx = Number(meta.current_question_index ?? 0);
    const ranked = this.getRankedParticipants(meta);
    this.send(ws, {
      type: 'STATE_SNAPSHOT',
      battleId: String(meta.battle_id),
      status: normalizeStatus(meta.status),
      currentQuestionIndex: qIdx,
      currentQuestionId: questions[qIdx]?.id ?? null,
      questionStartAtMs: meta.question_start_at_ms === null ? null : Number(meta.question_start_at_ms),
      participantCount: ranked.total,
      yourScore: Number(pRow?.score ?? 0),
      yourStreak: Number(pRow?.streak ?? 0),
      yourRank: ranked.rankByUid.get(attachment.uid) ?? null,
      leaderboard: ranked.all.slice(0, LEADERBOARD_TOP_N),
      serverTs: now,
    });
    return { accepted: true };
  }

  async webSocketMessage(ws: HibernatableWebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const text =
      typeof rawMessage === 'string'
        ? rawMessage
        : new TextDecoder().decode(rawMessage);
    const parsed = parseClientMessage(text);
    if (!parsed.ok) {
      this.send(ws, { type: 'ERROR', code: 'BAD_FRAME', message: parsed.error });
      return;
    }

    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) {
      this.send(ws, { type: 'ERROR', code: 'UNAUTHENTICATED', message: 'Missing socket identity' });
      ws.close(4002, 'UNAUTHENTICATED');
      return;
    }

    const msg = parsed.message;
    const now = this.nowFn();
    if (msg.type === 'PING') {
      this.send(ws, { type: 'PONG', serverTs: now, ...(msg.ts !== undefined ? { clientTs: msg.ts } : {}) });
      return;
    }

    const meta = this.getMeta();
    if (!meta) {
      this.send(ws, { type: 'ERROR', code: 'ROOM_NOT_INITIALIZED', message: 'Battle room not initialized' });
      return;
    }

    const isController = att.uid === String(meta.creator_uid) || att.role === 'executive';
    if (!isController && this.getBlockedSet(meta).has(att.uid)) {
      this.send(ws, { type: 'ERROR', code: 'BLOCKED', message: 'You have been removed from this arena by the Commander.' });
      try {
        ws.close(4003, 'BLOCKED');
      } catch {
        // Already closed.
      }
      return;
    }

    const sql = this.ctx.storage.sql;
    const pRow = sql
      .exec('SELECT session_nonce, score, streak FROM participants WHERE uid = ?', att.uid)
      .toArray()[0];
    if (!pRow || String(pRow.session_nonce) !== att.sessionNonce) {
      this.send(ws, { type: 'SESSION_SUPERSEDED', reason: 'Session superseded by another device' });
      ws.close(4001, 'SESSION_SUPERSEDED');
      return;
    }

    if (msg.type === 'ADVANCE') {
      if (!isController) {
        this.send(ws, { type: 'ERROR', code: 'FORBIDDEN', message: 'Only the creator can advance questions' });
        return;
      }
      const res = await this.advanceRoom({
        questionIndex: msg.questionIndex,
        actorUid: att.uid,
        actorRole: att.role,
      });
      if (!res.ok) {
        this.send(ws, { type: 'ERROR', code: res.code ?? 'ERROR', message: res.error ?? 'Failed to advance' });
      }
      return;
    }

    if (msg.type === 'END') {
      if (!isController) {
        this.send(ws, { type: 'ERROR', code: 'FORBIDDEN', message: 'Only the creator can end the battle' });
        return;
      }
      await this.finishAndFlush();
      return;
    }

    // msg.type === 'ANSWER'
    if (normalizeStatus(meta.status) !== 'live') {
      this.send(ws, {
        type: 'ACK',
        questionId: msg.questionId,
        accepted: false,
        reason: 'NOT_LIVE',
        yourRank: this.getParticipantRank(att.uid, meta),
      });
      return;
    }
    const questions = this.getQuestions(meta);
    const qIdx = Number(meta.current_question_index ?? 0);
    const currentQ = questions[qIdx];
    if (!currentQ || currentQ.id !== msg.questionId) {
      this.send(ws, { type: 'ERROR', code: 'WRONG_QUESTION', message: 'Not the active question' });
      return;
    }

    const dup = sql
      .exec('SELECT 1 FROM answers WHERE question_id = ? AND uid = ?', msg.questionId, att.uid)
      .toArray();
    if (dup.length > 0) {
      this.send(ws, {
        type: 'ACK',
        questionId: msg.questionId,
        accepted: true,
        duplicate: true,
        totalScore: Number(pRow.score ?? 0),
        streak: Number(pRow.streak ?? 0),
        yourRank: this.getParticipantRank(att.uid, meta),
      });
      return;
    }

    if (meta.question_start_at_ms === null || meta.question_start_at_ms === undefined) {
      this.send(ws, {
        type: 'ACK',
        questionId: msg.questionId,
        accepted: false,
        reason: 'QUESTION_NOT_STARTED',
        yourRank: this.getParticipantRank(att.uid, meta),
      });
      return;
    }

    const startAt = Number(meta.question_start_at_ms);
    if (!Number.isFinite(startAt)) {
      this.send(ws, {
        type: 'ACK',
        questionId: msg.questionId,
        accepted: false,
        reason: 'QUESTION_NOT_STARTED',
        yourRank: this.getParticipantRank(att.uid, meta),
      });
      return;
    }

    const scoring = this.getScoring(meta);
    const timeLimitMs = Math.max(5, currentQ.timerSeconds || scoring.timeLimitSeconds) * 1000;
    const elapsedMs = Math.max(0, now - startAt);
    if (elapsedMs > timeLimitMs + ANSWER_GRACE_MS) {
      this.send(ws, {
        type: 'ACK',
        questionId: msg.questionId,
        accepted: false,
        reason: 'TIME_EXPIRED',
        totalScore: Number(pRow.score ?? 0),
        streak: Number(pRow.streak ?? 0),
        yourRank: this.getParticipantRank(att.uid, meta),
      });
      return;
    }

    const isCorrect = msg.selectedOption === currentQ.correctOptionIndex;
    const nextStreak = isCorrect ? Number(pRow.streak ?? 0) + 1 : 0;
    const delta = computeScore(scoring, isCorrect, elapsedMs, timeLimitMs, nextStreak);
    const nextScore = Math.max(0, Number(pRow.score ?? 0) + delta);

    sql.exec(
      'INSERT INTO answers (question_id, uid, selected_option, is_correct, score_delta, submitted_at_ms) VALUES (?, ?, ?, ?, ?, ?)',
      msg.questionId,
      att.uid,
      msg.selectedOption,
      isCorrect ? 1 : 0,
      delta,
      now,
    );
    sql.exec(
      'UPDATE participants SET score = ?, streak = ? WHERE uid = ?',
      nextScore,
      nextStreak,
      att.uid,
    );

    this.send(ws, {
      type: 'ACK',
      questionId: msg.questionId,
      accepted: true,
      scoreDelta: delta,
      totalScore: nextScore,
      streak: nextStreak,
      yourRank: this.getParticipantRank(att.uid, meta),
    });

    await this.scheduleLeaderboardAlarm();
  }

  private async attemptArchiveFlush(
    meta: Record<string, unknown>,
    now: number,
  ): Promise<{ flushed: boolean; skipped?: boolean; reason?: string }> {
    const sql = this.ctx.storage.sql;
    const priorAttempts = Number(meta.flush_attempts ?? 0);
    if (priorAttempts >= MAX_FLUSH_RETRIES) {
      sql.exec(
        'UPDATE room_meta SET flush_pending = 0, next_flush_at_ms = NULL WHERE id = 1',
      );
      return { flushed: false, reason: 'max_retries_exceeded' };
    }

    try {
      const res = await this.flushImpl(
        this.env,
        this.buildArchivePayload(meta),
        this.fetchImpl,
      );
      if (res.flushed) {
        sql.exec(
          'UPDATE room_meta SET flush_pending = 0, archived = 1, flush_attempts = ?, next_flush_at_ms = NULL WHERE id = 1',
          priorAttempts + 1,
        );
        return { flushed: true };
      }
      if (res.skipped && res.reason === 'missing_credentials') {
        sql.exec(
          'UPDATE room_meta SET flush_pending = 0, archived = 0, next_flush_at_ms = NULL WHERE id = 1',
        );
        return { flushed: false, skipped: true, reason: res.reason };
      }

      // Non-skipped failure returned without throwing — treat as transient and schedule retry.
      const attempts = priorAttempts + 1;
      const shouldRetry = attempts < MAX_FLUSH_RETRIES;
      const nextFlushAt = shouldRetry ? now + FLUSH_RETRY_BASE_MS * attempts : null;
      sql.exec(
        'UPDATE room_meta SET flush_pending = ?, flush_attempts = ?, next_flush_at_ms = ? WHERE id = 1',
        shouldRetry ? 1 : 0,
        attempts,
        nextFlushAt,
      );
      if (nextFlushAt !== null) {
        await this.setAlarmIfSooner(nextFlushAt);
      }
      return { flushed: false, reason: res.reason ?? 'flush_failed' };
    } catch {
      const attempts = priorAttempts + 1;
      const shouldRetry = attempts < MAX_FLUSH_RETRIES;
      const nextFlushAt = shouldRetry ? now + FLUSH_RETRY_BASE_MS * attempts : null;
      sql.exec(
        'UPDATE room_meta SET flush_pending = ?, flush_attempts = ?, next_flush_at_ms = ? WHERE id = 1',
        shouldRetry ? 1 : 0,
        attempts,
        nextFlushAt,
      );
      if (nextFlushAt !== null) {
        await this.setAlarmIfSooner(nextFlushAt);
      }
      return { flushed: false, reason: 'transient_error' };
    }
  }

  async finishAndFlush(): Promise<{ flushed: boolean; skipped?: boolean; reason?: string }> {
    const meta = this.getMeta();
    if (!meta) return { flushed: false, skipped: true, reason: 'room_not_initialized' };
    const sql = this.ctx.storage.sql;
    const now = this.nowFn();

    if (normalizeStatus(meta.status) !== 'finished') {
      sql.exec(
        'UPDATE room_meta SET status = ?, finished_at_ms = ?, paused_at_ms = NULL, flush_pending = 1 WHERE id = 1',
        'finished',
        now,
      );
    }

    const freshMeta = this.getMeta()!;
    let result: { flushed: boolean; skipped?: boolean; reason?: string } = {
      flushed: Number(freshMeta.archived ?? 0) === 1,
    };
    if (!result.flushed) {
      result = await this.attemptArchiveFlush(freshMeta, now);
    }

    this.broadcast({
      type: 'BATTLE_ENDED',
      battleId: String(freshMeta.battle_id),
      flushed: result.flushed,
      serverTs: now,
    });
    return result;
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    const meta = this.getMeta();
    if (!meta) return;
    const sql = this.ctx.storage.sql;
    const now = this.nowFn();

    if (Number(meta.leaderboard_dirty ?? 0) === 1) {
      sql.exec('UPDATE room_meta SET leaderboard_dirty = 0 WHERE id = 1');
      const ranked = this.getRankedParticipants(meta);
      const topEntries = ranked.all.slice(0, LEADERBOARD_TOP_N);
      const battleId = String(meta.battle_id);
      for (const ws of this.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment() as SocketAttachment | null;
        const yourRank = att ? (ranked.rankByUid.get(att.uid) ?? null) : null;
        this.send(ws, {
          type: 'LEADERBOARD_DELTA',
          battleId,
          participantCount: ranked.total,
          entries: topEntries,
          yourRank,
          serverTs: now,
        });
      }
    }

    const freshMeta = this.getMeta();
    if (freshMeta && Number(freshMeta.flush_pending ?? 0) === 1 && Number(freshMeta.archived ?? 0) === 0) {
      const nextFlushAt =
        freshMeta.next_flush_at_ms === null || freshMeta.next_flush_at_ms === undefined
          ? null
          : Number(freshMeta.next_flush_at_ms);
      if (nextFlushAt !== null && Number.isFinite(nextFlushAt) && now < nextFlushAt) {
        await this.setAlarmIfSooner(nextFlushAt);
        return;
      }
      await this.attemptArchiveFlush(freshMeta, now);
    }
  }

  async webSocketClose(ws: HibernatableWebSocket): Promise<void> {
    try {
      ws.close(1000, 'closed');
    } catch {
      // Already closed.
    }
  }

  async webSocketError(ws: HibernatableWebSocket): Promise<void> {
    try {
      ws.close(1011, 'error');
    } catch {
      // Already closed.
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'POST') {
      if (url.pathname.endsWith('/init')) {
        const payload = (await request.json()) as RoomInitPayload;
        const result = await this.initRoom(payload);
        return Response.json(result);
      }
      if (url.pathname.endsWith('/advance')) {
        const payload = ((await request.json().catch(() => ({}))) ?? {}) as RoomAdvancePayload;
        const { status, ...body } = await this.advanceRoom(payload);
        return Response.json(body, { status });
      }
      if (url.pathname.endsWith('/pause')) {
        const payload = ((await request.json().catch(() => ({}))) ?? {}) as RoomPausePayload;
        const { status, ...body } = await this.pauseRoom(payload);
        return Response.json(body, { status });
      }
      if (url.pathname.endsWith('/resume')) {
        const payload = ((await request.json().catch(() => ({}))) ?? {}) as RoomResumePayload;
        const { status, ...body } = await this.resumeRoom(payload);
        return Response.json(body, { status });
      }
      if (url.pathname.endsWith('/end')) {
        const payload = ((await request.json().catch(() => ({}))) ?? {}) as RoomEndPayload;
        const { status, ...body } = await this.endRoom(payload);
        return Response.json(body, { status });
      }
      if (url.pathname.endsWith('/block')) {
        const payload = ((await request.json().catch(() => ({}))) ?? {}) as RoomBlockPayload;
        const { status, ...body } = await this.blockParticipant(payload);
        return Response.json(body, { status });
      }
    }

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const uid = (request.headers.get('x-quorena-uid') ?? '').trim();
      const displayName = (request.headers.get('x-quorena-name') ?? uid.slice(0, 12)).trim();
      const emailHeader = request.headers.get('x-quorena-email');
      const email = emailHeader && emailHeader.trim().length > 0 ? emailHeader.trim() : null;
      const roleHeader = request.headers.get('x-quorena-role') ?? 'gladiator';
      const role =
        roleHeader === 'executive' || roleHeader === 'commander' ? roleHeader : 'gladiator';
      const sessionNonce = request.headers.get('x-quorena-nonce') ?? crypto.randomUUID();
      const selectedProtocol = (request.headers.get('x-quorena-ws-protocol') ?? '').trim() || null;

      const attachment: SocketAttachment = {
        uid,
        displayName,
        email,
        role,
        sessionNonce,
        connectedAtMs: this.nowFn(),
      };

      const check = this.authorizeConnection(attachment);
      if (!check.allowed) {
        return Response.json({ error: check.reason, code: check.code }, { status: check.status });
      }

      const pairCtor = (globalThis as unknown as {
        WebSocketPair: new () => { 0: WebSocket; 1: HibernatableWebSocket };
      }).WebSocketPair;
      const pair = new pairCtor();
      const [client, server] = [pair[0], pair[1]];

      await this.acceptAuthenticatedSocket(server, attachment, true);

      const responseHeaders = new Headers();
      if (selectedProtocol) {
        responseHeaders.set('Sec-WebSocket-Protocol', selectedProtocol);
      }

      return new Response(null, {
        status: 101,
        ...(selectedProtocol ? { headers: responseHeaders } : {}),
        webSocket: client,
      } as ResponseInit);
    }

    return new Response('Not Found', { status: 404 });
  }
}
