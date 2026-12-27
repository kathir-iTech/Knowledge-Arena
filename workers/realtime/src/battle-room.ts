import { parseClientMessage, type ServerMessage } from './protocol';
import { flushBattleArchiveToFirestore, type ArchiveFlushPayload } from './firestore-flush';
import type {
  DurableObjectStateLike,
  HibernatableWebSocket,
  LeaderboardEntry,
  RoomInitPayload,
  RoomScoringConfig,
  SocketAttachment,
  WorkerEnv,
} from './types';

const LEADERBOARD_COALESCE_MS = 1000;
const LEADERBOARD_TOP_N = 50;
const MAX_FLUSH_RETRIES = 3;
const FLUSH_RETRY_BASE_MS = 5000;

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

export class BattleRoom {
  private readonly ctx: DurableObjectStateLike;
  private readonly env: WorkerEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly nowFn: () => number;
  private schemaReady = false;

  constructor(
    ctx: DurableObjectStateLike,
    env: WorkerEnv,
    options?: { fetchImpl?: typeof fetch; nowFn?: () => number },
  ) {
    this.ctx = ctx;
    this.env = env;
    this.fetchImpl = options?.fetchImpl ?? fetch;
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
        questions_json TEXT NOT NULL,
        scoring_json TEXT NOT NULL,
        leaderboard_dirty INTEGER NOT NULL DEFAULT 0,
        flush_pending INTEGER NOT NULL DEFAULT 0,
        flush_attempts INTEGER NOT NULL DEFAULT 0,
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

  private getLeaderboard(limit = LEADERBOARD_TOP_N): LeaderboardEntry[] {
    const rows = this.ctx.storage.sql
      .exec(
        'SELECT uid, name, score, streak FROM participants WHERE role != ? ORDER BY score DESC, joined_at_ms ASC LIMIT ?',
        'commander',
        limit,
      )
      .toArray();
    return rows.map((row, idx) => ({
      uid: String(row.uid),
      name: String(row.name),
      score: Number(row.score ?? 0),
      streak: Number(row.streak ?? 0),
      rank: idx + 1,
    }));
  }

  private getParticipantCount(): number {
    const rows = this.ctx.storage.sql
      .exec('SELECT COUNT(*) AS cnt FROM participants WHERE role != ?', 'commander')
      .toArray();
    return Number(rows[0]?.cnt ?? 0);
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

  private async scheduleLeaderboardAlarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec('UPDATE room_meta SET leaderboard_dirty = 1 WHERE id = 1');
    const existing = await this.ctx.storage.getAlarm();
    const target = this.nowFn() + LEADERBOARD_COALESCE_MS;
    if (existing === null || existing > target) {
      await this.ctx.storage.setAlarm(target);
    }
  }

  private buildArchivePayload(meta: Record<string, unknown>): ArchiveFlushPayload {
    const statsRows = this.ctx.storage.sql
      .exec(
        'SELECT question_id, COUNT(*) AS submitted_count, SUM(is_correct) AS correct_count FROM answers GROUP BY question_id',
      )
      .toArray();

    return {
      battleId: String(meta.battle_id),
      title: String(meta.title),
      finishedAtMs: Number(meta.finished_at_ms ?? this.nowFn()),
      participantCount: this.getParticipantCount(),
      leaderboard: this.getLeaderboard(250),
      questionStats: statsRows.map((r) => ({
        questionId: String(r.question_id),
        submittedCount: Number(r.submitted_count ?? 0),
        correctCount: Number(r.correct_count ?? 0),
      })),
      integrityEventsCount: 0,
    };
  }

  async initRoom(payload: RoomInitPayload): Promise<{ ok: true; battleId: string }> {
    this.ensureSchema();
    const now = this.nowFn();
    const status = payload.status ?? 'waiting';
    const currentIdx = Math.max(0, Math.floor(payload.currentQuestionIndex ?? 0));
    this.ctx.storage.sql.exec(
      `INSERT INTO room_meta (
         id, battle_id, title, creator_uid, status, current_question_index,
         question_start_at_ms, questions_json, scoring_json, leaderboard_dirty,
         flush_pending, flush_attempts, archived, finished_at_ms
       ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 0, NULL)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         status = excluded.status,
         questions_json = excluded.questions_json,
         scoring_json = excluded.scoring_json`,
      payload.battleId,
      payload.title,
      payload.creatorUid,
      status,
      currentIdx,
      status === 'live' ? now : null,
      JSON.stringify(payload.questions),
      JSON.stringify(payload.scoring),
    );
    return { ok: true, battleId: payload.battleId };
  }

  async acceptAuthenticatedSocket(
    ws: HibernatableWebSocket,
    attachment: SocketAttachment,
  ): Promise<void> {
    this.ensureSchema();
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
      sql.exec('UPDATE participants SET session_nonce = ?, name = ? WHERE uid = ?', attachment.sessionNonce, attachment.displayName, attachment.uid);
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

    const meta = this.getMeta();
    const pRow = sql
      .exec('SELECT score, streak FROM participants WHERE uid = ?', attachment.uid)
      .toArray()[0];

    if (!meta) {
      this.send(ws, {
        type: 'ERROR',
        code: 'ROOM_NOT_INITIALIZED',
        message: 'Battle room has not been initialized yet.',
      });
      return;
    }

    const questions = this.getQuestions(meta);
    const qIdx = Number(meta.current_question_index ?? 0);
    this.send(ws, {
      type: 'STATE_SNAPSHOT',
      battleId: String(meta.battle_id),
      status: String(meta.status) as 'waiting' | 'live' | 'paused' | 'finished',
      currentQuestionIndex: qIdx,
      currentQuestionId: questions[qIdx]?.id ?? null,
      questionStartAtMs: meta.question_start_at_ms === null ? null : Number(meta.question_start_at_ms),
      participantCount: this.getParticipantCount(),
      yourScore: Number(pRow?.score ?? 0),
      yourStreak: Number(pRow?.streak ?? 0),
      leaderboard: this.getLeaderboard(),
      serverTs: now,
    });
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
      const isController = att.uid === String(meta.creator_uid) || att.role === 'executive';
      if (!isController) {
        this.send(ws, { type: 'ERROR', code: 'FORBIDDEN', message: 'Only the creator can advance questions' });
        return;
      }
      const questions = this.getQuestions(meta);
      if (msg.questionIndex >= questions.length) {
        this.send(ws, { type: 'ERROR', code: 'OUT_OF_RANGE', message: 'Question index out of range' });
        return;
      }
      sql.exec(
        'UPDATE room_meta SET status = ?, current_question_index = ?, question_start_at_ms = ? WHERE id = 1',
        'live',
        msg.questionIndex,
        now,
      );
      this.broadcast({
        type: 'QUESTION_ADVANCED',
        currentQuestionIndex: msg.questionIndex,
        currentQuestionId: questions[msg.questionIndex].id,
        questionStartAtMs: now,
      });
      return;
    }

    if (msg.type === 'END') {
      const isController = att.uid === String(meta.creator_uid) || att.role === 'executive';
      if (!isController) {
        this.send(ws, { type: 'ERROR', code: 'FORBIDDEN', message: 'Only the creator can end the battle' });
        return;
      }
      await this.finishAndFlush();
      return;
    }

    // msg.type === 'ANSWER'
    if (String(meta.status) !== 'live') {
      this.send(ws, { type: 'ACK', questionId: msg.questionId, accepted: false });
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
      });
      return;
    }

    const scoring = this.getScoring(meta);
    const startAt = Number(meta.question_start_at_ms ?? now);
    const timeLimitMs = Math.max(5, currentQ.timerSeconds || scoring.timeLimitSeconds) * 1000;
    const isCorrect = msg.selectedOption === currentQ.correctOptionIndex;
    const nextStreak = isCorrect ? Number(pRow.streak ?? 0) + 1 : 0;
    const delta = computeScore(scoring, isCorrect, now - startAt, timeLimitMs, nextStreak);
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
    });

    await this.scheduleLeaderboardAlarm();
  }

  async finishAndFlush(): Promise<{ flushed: boolean }> {
    const meta = this.getMeta();
    if (!meta) return { flushed: false };
    const sql = this.ctx.storage.sql;
    const now = this.nowFn();

    if (String(meta.status) !== 'finished') {
      sql.exec(
        'UPDATE room_meta SET status = ?, finished_at_ms = ?, flush_pending = 1 WHERE id = 1',
        'finished',
        now,
      );
    }

    const freshMeta = this.getMeta()!;
    let flushed = Number(freshMeta.archived ?? 0) === 1;
    if (!flushed) {
      const attempts = Number(freshMeta.flush_attempts ?? 0) + 1;
      try {
        const res = await flushBattleArchiveToFirestore(
          this.env,
          this.buildArchivePayload(freshMeta),
          this.fetchImpl,
        );
        flushed = res.flushed;
        sql.exec(
          'UPDATE room_meta SET flush_pending = 0, archived = ?, flush_attempts = ? WHERE id = 1',
          res.flushed ? 1 : 0,
          attempts,
        );
      } catch {
        sql.exec(
          'UPDATE room_meta SET flush_pending = ?, flush_attempts = ? WHERE id = 1',
          attempts < MAX_FLUSH_RETRIES ? 1 : 0,
          attempts,
        );
        if (attempts < MAX_FLUSH_RETRIES) {
          await this.ctx.storage.setAlarm(now + FLUSH_RETRY_BASE_MS * attempts);
        }
      }
    }

    this.broadcast({
      type: 'BATTLE_ENDED',
      battleId: String(freshMeta.battle_id),
      flushed,
      serverTs: now,
    });
    return { flushed };
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    const meta = this.getMeta();
    if (!meta) return;
    const sql = this.ctx.storage.sql;
    const now = this.nowFn();

    if (Number(meta.leaderboard_dirty ?? 0) === 1) {
      sql.exec('UPDATE room_meta SET leaderboard_dirty = 0 WHERE id = 1');
      this.broadcast({
        type: 'LEADERBOARD_DELTA',
        battleId: String(meta.battle_id),
        participantCount: this.getParticipantCount(),
        entries: this.getLeaderboard(),
        serverTs: now,
      });
    }

    if (Number(meta.flush_pending ?? 0) === 1 && Number(meta.archived ?? 0) === 0) {
      const attempts = Number(meta.flush_attempts ?? 0) + 1;
      try {
        const res = await flushBattleArchiveToFirestore(
          this.env,
          this.buildArchivePayload(meta),
          this.fetchImpl,
        );
        sql.exec(
          'UPDATE room_meta SET flush_pending = 0, archived = ?, flush_attempts = ? WHERE id = 1',
          res.flushed ? 1 : 0,
          attempts,
        );
      } catch {
        sql.exec(
          'UPDATE room_meta SET flush_pending = ?, flush_attempts = ? WHERE id = 1',
          attempts < MAX_FLUSH_RETRIES ? 1 : 0,
          attempts,
        );
        if (attempts < MAX_FLUSH_RETRIES) {
          await this.ctx.storage.setAlarm(now + FLUSH_RETRY_BASE_MS * attempts);
        }
      }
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

    if (request.method === 'POST' && url.pathname.endsWith('/init')) {
      const payload = (await request.json()) as RoomInitPayload;
      const result = await this.initRoom(payload);
      return Response.json(result);
    }

    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      const pairCtor = (globalThis as unknown as {
        WebSocketPair: new () => { 0: WebSocket; 1: HibernatableWebSocket };
      }).WebSocketPair;
      const pair = new pairCtor();
      const [client, server] = [pair[0], pair[1]];
      const uid = request.headers.get('x-quorena-uid') ?? '';
      const displayName = request.headers.get('x-quorena-name') ?? uid.slice(0, 12);
      const roleHeader = request.headers.get('x-quorena-role') ?? 'gladiator';
      const role =
        roleHeader === 'executive' || roleHeader === 'commander' ? roleHeader : 'gladiator';
      const sessionNonce = request.headers.get('x-quorena-nonce') ?? crypto.randomUUID();

      await this.acceptAuthenticatedSocket(server, {
        uid,
        displayName,
        role,
        sessionNonce,
        connectedAtMs: this.nowFn(),
      });

      return new Response(null, {
        status: 101,
        webSocket: client,
      } as ResponseInit);
    }

    return new Response('Not Found', { status: 404 });
  }
}
