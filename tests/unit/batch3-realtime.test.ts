import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {
  extractUpgradeAuth,
  timingSafeEqualStr,
  WS_APP_SUBPROTOCOL,
} from '../../workers/realtime/src/index';
import {
  ANSWER_GRACE_MS,
  BattleRoom,
  FLUSH_RETRY_BASE_MS,
  MAX_FLUSH_RETRIES,
} from '../../workers/realtime/src/battle-room';
import { flushBattleArchiveToFirestore } from '../../workers/realtime/src/firestore-flush';
import { resetJwksCache } from '../../workers/realtime/src/auth';
import type {
  DurableObjectStateLike,
  HibernatableWebSocket,
  RoomInitPayload,
  SqlCursor,
  WorkerEnv,
} from '../../workers/realtime/src/types';
import {
  buildRoomInitPayloadFromQuiz,
  getRealtimeSyncConfig,
  signRealtimeSyncPayload,
  syncRoomAdvance,
  syncRoomBlock,
  syncRoomEnd,
  syncRoomInitFromFirestore,
  syncRoomPause,
  syncRoomResume,
} from '@/lib/realtime-sync';
import {
  buildBattleSocketProtocols,
  buildBattleSocketUrl,
  resolveWsBaseUrl,
} from '@/hooks/useBattleSocket';

function makeFakeCursor(rows: Array<Record<string, unknown>>): SqlCursor {
  return {
    toArray: () => rows,
    one: () => {
      if (rows.length === 0) throw new Error('No row');
      return rows[0];
    },
  };
}

function createFakeDoState(options?: { legacySchema?: boolean }): {
  state: DurableObjectStateLike;
  getRoomMeta: () => Record<string, unknown> | null;
  getAlarmScheduled: () => number | null;
  getAlterStatements: () => string[];
  getAnswersCount: () => number;
} {
  let roomMeta: Record<string, unknown> | null = null;
  const participants = new Map<string, Record<string, unknown>>();
  const answers = new Map<string, Record<string, unknown>>();
  const sockets = new Map<string, FakeWebSocket[]>();
  const alterStatements: string[] = [];
  let alarmAt: number | null = null;

  const legacyCols = [
    'id', 'battle_id', 'title', 'creator_uid', 'status', 'current_question_index',
    'question_start_at_ms', 'questions_json', 'scoring_json', 'leaderboard_dirty',
    'flush_pending', 'flush_attempts', 'archived', 'finished_at_ms',
  ];
  const fullCols = [
    ...legacyCols,
    'paused_at_ms', 'allowed_domains_json', 'target_uid', 'blocked_uids_json',
    'allow_late_join', 'max_participants', 'next_flush_at_ms',
  ];
  const presentCols = new Set(options?.legacySchema ? legacyCols : fullCols);

  const sql = {
    exec(query: string, ...bindings: unknown[]): SqlCursor {
      const q = query.replace(/\s+/g, ' ').trim();
      if (q.startsWith('CREATE TABLE')) return makeFakeCursor([]);
      if (q === 'PRAGMA table_info(room_meta)') {
        return makeFakeCursor([...presentCols].map((name) => ({ name })));
      }
      if (q.startsWith('ALTER TABLE room_meta ADD COLUMN ')) {
        alterStatements.push(q);
        const colMatch = /ADD COLUMN (\S+)/.exec(q);
        if (colMatch) presentCols.add(colMatch[1]);
        return makeFakeCursor([]);
      }
      if (q === 'SELECT * FROM room_meta WHERE id = 1') {
        return makeFakeCursor(roomMeta ? [{ ...roomMeta }] : []);
      }
      if (q.startsWith('INSERT INTO room_meta')) {
        const [
          battle_id, title, creator_uid, status, current_question_index,
          question_start_at_ms, paused_at_ms, questions_json, scoring_json,
          allowed_domains_json, target_uid, blocked_uids_json, allow_late_join,
          max_participants,
        ] = bindings;
        if (!roomMeta) {
          roomMeta = {
            id: 1,
            battle_id,
            title,
            creator_uid,
            status,
            current_question_index,
            question_start_at_ms,
            paused_at_ms,
            questions_json,
            scoring_json,
            allowed_domains_json,
            target_uid,
            blocked_uids_json,
            allow_late_join,
            max_participants,
            leaderboard_dirty: 0,
            flush_pending: 0,
            flush_attempts: 0,
            next_flush_at_ms: null,
            archived: 0,
            finished_at_ms: null,
          };
        } else {
          Object.assign(roomMeta, {
            battle_id,
            title,
            creator_uid,
            status,
            current_question_index,
            question_start_at_ms,
            paused_at_ms,
            questions_json,
            scoring_json,
            allowed_domains_json,
            target_uid,
            blocked_uids_json,
            allow_late_join,
            max_participants,
          });
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET leaderboard_dirty = 1')) {
        if (roomMeta) roomMeta.leaderboard_dirty = 1;
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET leaderboard_dirty = 0')) {
        if (roomMeta) roomMeta.leaderboard_dirty = 0;
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET blocked_uids_json = ?')) {
        if (roomMeta) roomMeta.blocked_uids_json = bindings[0];
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET status = ?, current_question_index = ?, question_start_at_ms = ?, paused_at_ms = ?')) {
        if (roomMeta) {
          roomMeta.status = bindings[0];
          roomMeta.current_question_index = bindings[1];
          roomMeta.question_start_at_ms = bindings[2];
          roomMeta.paused_at_ms = bindings[3];
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET status = ?, paused_at_ms = ?')) {
        if (roomMeta) {
          roomMeta.status = bindings[0];
          roomMeta.paused_at_ms = bindings[1];
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET status = ?, question_start_at_ms = ?, paused_at_ms = NULL')) {
        if (roomMeta) {
          roomMeta.status = bindings[0];
          roomMeta.question_start_at_ms = bindings[1];
          roomMeta.paused_at_ms = null;
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET status = ?, finished_at_ms = ?, paused_at_ms = NULL, flush_pending = 1')) {
        if (roomMeta) {
          roomMeta.status = bindings[0];
          roomMeta.finished_at_ms = bindings[1];
          roomMeta.paused_at_ms = null;
          roomMeta.flush_pending = 1;
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET flush_pending = 0, archived = 1, flush_attempts = ?, next_flush_at_ms = NULL')) {
        if (roomMeta) {
          roomMeta.flush_pending = 0;
          roomMeta.archived = 1;
          roomMeta.flush_attempts = bindings[0];
          roomMeta.next_flush_at_ms = null;
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET flush_pending = 0, archived = 0, next_flush_at_ms = NULL')) {
        if (roomMeta) {
          roomMeta.flush_pending = 0;
          roomMeta.archived = 0;
          roomMeta.next_flush_at_ms = null;
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET flush_pending = ?, flush_attempts = ?, next_flush_at_ms = ?')) {
        if (roomMeta) {
          roomMeta.flush_pending = bindings[0];
          roomMeta.flush_attempts = bindings[1];
          roomMeta.next_flush_at_ms = bindings[2];
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE room_meta SET flush_pending = 0, next_flush_at_ms = NULL')) {
        if (roomMeta) {
          roomMeta.flush_pending = 0;
          roomMeta.next_flush_at_ms = null;
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('SELECT session_nonce FROM participants WHERE uid = ?')) {
        const p = participants.get(String(bindings[0]));
        return makeFakeCursor(p ? [{ session_nonce: p.session_nonce }] : []);
      }
      if (q.startsWith('SELECT session_nonce, score, streak FROM participants WHERE uid = ?')) {
        const p = participants.get(String(bindings[0]));
        return makeFakeCursor(p ? [{ session_nonce: p.session_nonce, score: p.score, streak: p.streak }] : []);
      }
      if (q.startsWith('SELECT score, streak FROM participants WHERE uid = ?')) {
        const p = participants.get(String(bindings[0]));
        return makeFakeCursor(p ? [{ score: p.score, streak: p.streak }] : []);
      }
      if (q.startsWith('INSERT INTO participants')) {
        const [uid, name, role, session_nonce, joined_at_ms] = bindings;
        participants.set(String(uid), { uid, name, role, score: 0, streak: 0, session_nonce, joined_at_ms });
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE participants SET session_nonce = ?, name = ?')) {
        const p = participants.get(String(bindings[2]));
        if (p) {
          p.session_nonce = bindings[0];
          p.name = bindings[1];
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('UPDATE participants SET score = ?, streak = ?')) {
        const p = participants.get(String(bindings[2]));
        if (p) {
          p.score = bindings[0];
          p.streak = bindings[1];
        }
        return makeFakeCursor([]);
      }
      if (q.startsWith('SELECT uid, name, score, streak FROM participants WHERE role != ? AND role != ? AND uid != ?')) {
        const ex1 = String(bindings[0]);
        const ex2 = String(bindings[1]);
        const creator = String(bindings[2]);
        const rows = [...participants.values()]
          .filter((p) => p.role !== ex1 && p.role !== ex2 && String(p.uid) !== creator)
          .sort(
            (a, b) =>
              Number(b.score) - Number(a.score) ||
              Number(a.joined_at_ms) - Number(b.joined_at_ms) ||
              String(a.uid).localeCompare(String(b.uid)),
          )
          .map((p) => ({ uid: p.uid, name: p.name, score: p.score, streak: p.streak }));
        return makeFakeCursor(rows);
      }
      if (q.startsWith('SELECT 1 FROM answers WHERE question_id = ? AND uid = ?')) {
        const key = `${String(bindings[0])}:${String(bindings[1])}`;
        return makeFakeCursor(answers.has(key) ? [{ 1: 1 }] : []);
      }
      if (q.startsWith('INSERT INTO answers')) {
        const [question_id, uid, selected_option, is_correct, score_delta, submitted_at_ms] = bindings;
        answers.set(`${String(question_id)}:${String(uid)}`, {
          question_id,
          uid,
          selected_option,
          is_correct,
          score_delta,
          submitted_at_ms,
        });
        return makeFakeCursor([]);
      }
      if (q.startsWith('SELECT question_id, COUNT(*) AS submitted_count')) {
        const agg = new Map<string, { submitted_count: number; correct_count: number }>();
        for (const a of answers.values()) {
          const qid = String(a.question_id);
          const cur = agg.get(qid) ?? { submitted_count: 0, correct_count: 0 };
          cur.submitted_count++;
          cur.correct_count += Number(a.is_correct);
          agg.set(qid, cur);
        }
        return makeFakeCursor([...agg.entries()].map(([question_id, v]) => ({ question_id, ...v })));
      }
      throw new Error(`Unexpected SQL in batch3 test fake: ${q}`);
    },
  };

  const state: DurableObjectStateLike = {
    storage: {
      sql,
      setAlarm: async (ts) => {
        alarmAt = ts instanceof Date ? ts.getTime() : ts;
      },
      getAlarm: async () => alarmAt,
      deleteAlarm: async () => {
        alarmAt = null;
      },
    },
    acceptWebSocket(ws, tags = []) {
      const fws = ws as FakeWebSocket;
      const all = sockets.get('__all__') ?? [];
      all.push(fws);
      sockets.set('__all__', all);
      for (const tag of tags) {
        const list = sockets.get(tag) ?? [];
        list.push(fws);
        sockets.set(tag, list);
      }
    },
    getWebSockets(tag) {
      if (!tag) return (sockets.get('__all__') ?? []).filter((s) => !s.closed);
      return (sockets.get(tag) ?? []).filter((s) => !s.closed);
    },
  };

  return {
    state,
    getRoomMeta: () => (roomMeta ? { ...roomMeta } : null),
    getAlarmScheduled: () => alarmAt,
    getAlterStatements: () => alterStatements,
    getAnswersCount: () => answers.size,
  };
}

class FakeWebSocket implements HibernatableWebSocket {
  public readonly sent: Array<Record<string, unknown>> = [];
  public closed = false;
  public closeCode: number | null = null;
  public closeReason: string | null = null;
  private attachment: unknown = null;

  send(message: string): void {
    this.sent.push(JSON.parse(message) as Record<string, unknown>);
  }
  close(code = 1000, reason = ''): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

function baseInit(overrides?: Partial<RoomInitPayload>): RoomInitPayload {
  return {
    battleId: 'BATTLE1',
    title: 'Algorithms Live',
    creatorUid: 'creator-1',
    status: 'live',
    currentQuestionIndex: 0,
    questions: [
      { id: 'q1', correctOptionIndex: 1, timerSeconds: 20 },
      { id: 'q2', correctOptionIndex: 2, timerSeconds: 25 },
      { id: 'q3', correctOptionIndex: 0, timerSeconds: 30 },
    ],
    scoring: {
      scoreMax: 1000,
      scoreMin: 100,
      wrongPenalty: 0,
      timeDecay: true,
      streakMultiplier: 50,
      timeLimitSeconds: 20,
    },
    ...overrides,
  };
}

function makeEnv(room: BattleRoom, secret = 'top-secret-sync-value'): WorkerEnv {
  return {
    BATTLE_ROOM: {
      idFromName: (name) => name,
      get: () => ({ fetch: (req, init) => room.fetch(req instanceof Request ? req : new Request(req, init)) }),
    },
    FIREBASE_PROJECT_ID: 'studio-4092189688-c74a7',
    ALLOWED_ORIGINS: 'https://knowledge-arena.vercel.app',
    INTERNAL_SYNC_SECRET: secret,
  };
}

test('RFC 6455 subprotocol extraction, query-token rejection, and useBattleSocket URL/protocol helpers', async () => {
  // Client URL never contains token query param
  assert.equal(resolveWsBaseUrl(''), null);
  assert.equal(resolveWsBaseUrl('https://bad.example.com'), null);
  assert.equal(resolveWsBaseUrl('wss://rt.quorena.app///'), 'wss://rt.quorena.app');
  const wsUrl = buildBattleSocketUrl('wss://rt.quorena.app', 'BATTLE1', 'nonce-xyz');
  assert.equal(wsUrl, 'wss://rt.quorena.app/ws/BATTLE1?nonce=nonce-xyz');
  assert.ok(!wsUrl.includes('token'));

  const protos = buildBattleSocketProtocols('aaa.bbb.ccc');
  assert.deepEqual(protos, [WS_APP_SUBPROTOCOL, 'quorena-auth.aaa.bbb.ccc']);
  assert.equal(buildBattleSocketProtocols('bad token with spaces'), null);
  assert.equal(buildBattleSocketProtocols(''), null);

  // When both quorena-v1 and quorena-auth.<jwt> are offered, server selects quorena-v1 (no JWT echoed in 101 header)
  const bothReq = new Request('https://rt.quorena.app/ws/BATTLE1', {
    headers: { 'Sec-WebSocket-Protocol': 'quorena-v1, quorena-auth.aaa.bbb.ccc' },
  });
  assert.deepEqual(extractUpgradeAuth(bothReq), {
    token: 'aaa.bbb.ccc',
    selectedProtocol: 'quorena-v1',
  });

  // Single-protocol quorena-auth.<jwt> caller gets exact subprotocol echoed per RFC 6455
  const singleReq = new Request('https://rt.quorena.app/ws/BATTLE1', {
    headers: { 'Sec-WebSocket-Protocol': 'quorena-auth.aaa.bbb.ccc' },
  });
  assert.deepEqual(extractUpgradeAuth(singleReq), {
    token: 'aaa.bbb.ccc',
    selectedProtocol: 'quorena-auth.aaa.bbb.ccc',
  });

  // Reject query-string tokens end-to-end in worker.fetch
  const { state } = createFakeDoState();
  const room = new BattleRoom(state, {
    BATTLE_ROOM: { idFromName: () => 'x', get: () => ({ fetch: async () => new Response('ok') }) },
    FIREBASE_PROJECT_ID: 'studio-4092189688-c74a7',
    ALLOWED_ORIGINS: 'https://knowledge-arena.vercel.app',
  });
  const env = makeEnv(room);
  const queryLeakRes = await worker.fetch(
    new Request('https://rt.quorena.app/ws/BATTLE1?nonce=n1&token=leaked.jwt.value', {
      headers: {
        Upgrade: 'websocket',
        Origin: 'https://knowledge-arena.vercel.app',
      },
    }),
    env,
  );
  assert.equal(queryLeakRes.status, 401);

  // Verify BattleRoom.fetch echoes Sec-WebSocket-Protocol on 101 upgrade
  await room.initRoom(baseInit());
  const origWebSocketPair = (globalThis as Record<string, unknown>).WebSocketPair;
  const origResponse = globalThis.Response;
  let capturedInit: (ResponseInit & { webSocket?: unknown }) | undefined;
  class FakePair {
    public 0 = {};
    public 1 = new FakeWebSocket();
  }
  class CapturingResponse extends origResponse {
    constructor(body: BodyInit | null, init?: ResponseInit) {
      if (init?.status === 101) {
        super(null, { status: 200, headers: init.headers });
        capturedInit = init as ResponseInit & { webSocket?: unknown };
        Object.defineProperty(this, 'status', { value: 101 });
        return;
      }
      super(body, init);
    }
  }
  (globalThis as Record<string, unknown>).WebSocketPair = FakePair;
  globalThis.Response = CapturingResponse as typeof Response;
  try {
    const upgradeRes = await room.fetch(
      new Request('https://internal/ws/BATTLE1', {
        headers: {
          Upgrade: 'websocket',
          'x-quorena-uid': 'stu-1',
          'x-quorena-name': 'Student 1',
          'x-quorena-role': 'gladiator',
          'x-quorena-nonce': 'nonce-1',
          'x-quorena-ws-protocol': 'quorena-v1',
        },
      }),
    );
    assert.equal(upgradeRes.status, 101);
    assert.equal(upgradeRes.headers.get('Sec-WebSocket-Protocol'), 'quorena-v1');
    assert.ok(capturedInit?.webSocket);
  } finally {
    (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
    globalThis.Response = origResponse;
  }

  // Full worker.fetch WS handshake with real RS256 Firebase JWT + subprotocol echo
  resetJwksCache();
  const projectId = 'studio-4092189688-c74a7';
  const nowSec = Math.floor(Date.now() / 1000);
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pubJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: 'k-b3', alg: 'RS256', use: 'sig' };
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k-b3', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({
    aud: projectId,
    iss: `https://securetoken.google.com/${projectId}`,
    sub: 'stu-ws',
    email: 'stu@college.edu',
    name: 'Student WS',
    role: 'gladiator',
    iat: nowSec - 5,
    exp: nowSec + 3600,
  })).toString('base64url');
  const sig = Buffer.from(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${h}.${p}`)),
  ).toString('base64url');
  const jwt = `${h}.${p}.${sig}`;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ keys: [pubJwk] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;
  (globalThis as Record<string, unknown>).WebSocketPair = FakePair;
  globalThis.Response = CapturingResponse as typeof Response;
  try {
    const res = await worker.fetch(
      new Request('https://rt.quorena.app/ws/BATTLE1?nonce=n-real', {
        headers: {
          Upgrade: 'websocket',
          Origin: 'https://knowledge-arena.vercel.app',
          'Sec-WebSocket-Protocol': `quorena-v1, quorena-auth.${jwt}`,
        },
      }),
      env,
    );
    assert.equal(res.status, 101);
    assert.equal(res.headers.get('Sec-WebSocket-Protocol'), 'quorena-v1');
    assert.ok(!res.headers.get('Sec-WebSocket-Protocol')?.includes(jwt));
  } finally {
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>).WebSocketPair = origWebSocketPair;
    globalThis.Response = origResponse;
    resetJwksCache();
  }
});

test('Room authorization enforces domain lock, targetUid, blockedUids, allowLateJoin, maxParticipants, and creator/executive bypass', async () => {
  const { state, getAlterStatements } = createFakeDoState({ legacySchema: true });
  let now = 1_798_350_000_000;
  const room = new BattleRoom(state, makeEnv({} as BattleRoom), { nowFn: () => now });

  await room.initRoom(baseInit({
    status: 'waiting',
    allowedDomains: ['@College.Edu'],
    targetUid: null,
    blockedUids: ['bad-user'],
    allowLateJoin: false,
    maxParticipants: 2,
  }));
  // Legacy schema automatically migrated missing columns
  assert.ok(getAlterStatements().length >= 5);

  // Blocked UID rejected
  const blockedRes = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'bad-user',
    displayName: 'Blocked',
    email: 'bad@college.edu',
    role: 'gladiator',
    sessionNonce: 'n1',
    connectedAtMs: now,
  });
  assert.equal(blockedRes.accepted, false);
  assert.equal(blockedRes.code, 'BLOCKED');

  // Wrong domain & missing email rejected
  const wrongDomain = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'outsider',
    displayName: 'Outsider',
    email: 'outsider@gmail.com',
    role: 'gladiator',
    sessionNonce: 'n2',
    connectedAtMs: now,
  });
  assert.equal(wrongDomain.accepted, false);
  assert.equal(wrongDomain.code, 'DOMAIN_NOT_ALLOWED');

  const noEmail = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'no-email',
    displayName: 'No Email',
    email: null,
    role: 'gladiator',
    sessionNonce: 'n3',
    connectedAtMs: now,
  });
  assert.equal(noEmail.accepted, false);
  assert.equal(noEmail.code, 'DOMAIN_NOT_ALLOWED');

  // Upgrade HTTP check returns 403 JSON before creating WebSocketPair
  const deniedHttp = await room.fetch(
    new Request('https://internal/ws/BATTLE1', {
      headers: {
        Upgrade: 'websocket',
        'x-quorena-uid': 'outsider',
        'x-quorena-email': 'outsider@gmail.com',
        'x-quorena-role': 'gladiator',
        'x-quorena-nonce': 'n-http',
      },
    }),
  );
  assert.equal(deniedHttp.status, 403);
  assert.equal((await deniedHttp.json() as { code: string }).code, 'DOMAIN_NOT_ALLOWED');

  // Fill room to maxParticipants = 2
  const s1 = new FakeWebSocket();
  const s2 = new FakeWebSocket();
  assert.equal((await room.acceptAuthenticatedSocket(s1, {
    uid: 's1', displayName: 'S1', email: 's1@college.edu', role: 'gladiator', sessionNonce: 'ns1', connectedAtMs: now,
  })).accepted, true);
  assert.equal((await room.acceptAuthenticatedSocket(s2, {
    uid: 's2', displayName: 'S2', email: 's2@college.edu', role: 'gladiator', sessionNonce: 'ns2', connectedAtMs: now,
  })).accepted, true);

  // Third student rejected with ARENA_FULL (HTTP 409)
  const fullHttp = await room.fetch(
    new Request('https://internal/ws/BATTLE1', {
      headers: {
        Upgrade: 'websocket',
        'x-quorena-uid': 's3',
        'x-quorena-email': 's3@college.edu',
        'x-quorena-role': 'gladiator',
        'x-quorena-nonce': 'ns3',
      },
    }),
  );
  assert.equal(fullHttp.status, 409);
  assert.equal((await fullHttp.json() as { code: string }).code, 'ARENA_FULL');

  // Creator and executive bypass maxParticipants & domain lock
  assert.equal((await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'creator-1', displayName: 'Host', email: 'host@other.org', role: 'commander', sessionNonce: 'nc', connectedAtMs: now,
  })).accepted, true);
  assert.equal((await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'exec-1', displayName: 'Exec', email: 'exec@other.org', role: 'executive', sessionNonce: 'ne', connectedAtMs: now,
  })).accepted, true);

  // Move room to live with allowLateJoin: false -> new student rejected, existing s1 can reconnect
  await room.initRoom(baseInit({
    status: 'live',
    allowedDomains: ['college.edu'],
    allowLateJoin: false,
    maxParticipants: 10,
  }));
  const lateRes = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'late-stu', displayName: 'Late', email: 'late@college.edu', role: 'gladiator', sessionNonce: 'nl', connectedAtMs: now,
  });
  assert.equal(lateRes.accepted, false);
  assert.equal(lateRes.code, 'LATE_JOIN_DISABLED');

  const reconnectRes = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 's1', displayName: 'S1', email: 's1@college.edu', role: 'gladiator', sessionNonce: 'ns1-new', connectedAtMs: now,
  });
  assert.equal(reconnectRes.accepted, true);

  // targetUid private practice arena allows only target, creator, executive
  await room.initRoom(baseInit({
    status: 'waiting',
    targetUid: 'owner-stu',
  }));
  const wrongTarget = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'other-stu', displayName: 'Other', role: 'gladiator', sessionNonce: 'no', connectedAtMs: now,
  });
  assert.equal(wrongTarget.accepted, false);
  assert.equal(wrongTarget.code, 'PRIVATE_ARENA');

  const rightTarget = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'owner-stu', displayName: 'Owner', role: 'gladiator', sessionNonce: 'nown', connectedAtMs: now,
  });
  assert.equal(rightTarget.accepted, true);

  // Creator/executive still bypass private targetUid
  assert.equal((await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'exec-2', displayName: 'Exec2', role: 'executive', sessionNonce: 'ne2', connectedAtMs: now,
  })).accepted, true);
});

test('initRoom conflict updates all columns, late ANSWER rejection honors grace, and yourRank works outside top 50', async () => {
  const { state, getRoomMeta, getAnswersCount } = createFakeDoState();
  let now = 1_798_350_000_000;
  const room = new BattleRoom(state, makeEnv({} as BattleRoom), { nowFn: () => now });

  await room.initRoom(baseInit({ battleId: 'OLDID', creatorUid: 'old-owner', status: 'waiting', currentQuestionIndex: 0 }));
  const oldStu = new FakeWebSocket();
  await room.acceptAuthenticatedSocket(oldStu, {
    uid: 'stu-kicked', displayName: 'Kick Me', role: 'gladiator', sessionNonce: 'nk', connectedAtMs: now,
  });

  // Conflict update replaces battle_id, creator_uid, current_question_index, question_start_at_ms, and kicks newly blocked UID
  now += 5000;
  await room.initRoom(baseInit({
    battleId: 'NEWID',
    creatorUid: 'new-owner',
    status: 'live',
    currentQuestionIndex: 1,
    questionStartAtMs: now,
    blockedUids: ['stu-kicked'],
    allowLateJoin: true,
    maxParticipants: 500,
  }));
  const meta = getRoomMeta()!;
  assert.equal(meta.battle_id, 'NEWID');
  assert.equal(meta.creator_uid, 'new-owner');
  assert.equal(meta.current_question_index, 1);
  assert.equal(meta.question_start_at_ms, now);
  assert.equal(oldStu.closed, true);
  assert.equal(oldStu.closeCode, 4003);

  // Connect 65 students; stu-64 starts outside top 50
  const sockets: FakeWebSocket[] = [];
  for (let i = 0; i < 65; i++) {
    const ws = new FakeWebSocket();
    sockets.push(ws);
    await room.acceptAuthenticatedSocket(ws, {
      uid: `p-${String(i).padStart(2, '0')}`,
      displayName: `Player ${i}`,
      role: 'gladiator',
      sessionNonce: `np-${i}`,
      connectedAtMs: now,
    });
  }
  const snap64 = sockets[64].sent.find((m) => m.type === 'STATE_SNAPSHOT');
  assert.equal(snap64?.yourRank, 65);
  assert.equal((snap64?.leaderboard as unknown[]).length, 50);

  // Advance elapsed time inside 3s grace window (25s timer + 2s = 27s) -> accepted with min score
  now += 25_000 + ANSWER_GRACE_MS - 1000;
  for (let i = 0; i < 55; i++) {
    await room.webSocketMessage(sockets[i], JSON.stringify({ type: 'ANSWER', questionId: 'q2', selectedOption: 2 }));
  }
  const ack54 = sockets[54].sent.find((m) => m.type === 'ACK');
  assert.equal(ack54?.accepted, true);
  assert.equal(ack54?.yourRank, 55);

  // Advance past grace window (25s timer + 3s + 1ms) -> rejected with TIME_EXPIRED, no answer inserted
  const answersBefore = getAnswersCount();
  now += 1001;
  await room.webSocketMessage(sockets[64], JSON.stringify({ type: 'ANSWER', questionId: 'q2', selectedOption: 2 }));
  const lateAck = sockets[64].sent.find((m) => m.type === 'ACK');
  assert.equal(lateAck?.accepted, false);
  assert.equal(lateAck?.reason, 'TIME_EXPIRED');
  assert.equal(getAnswersCount(), answersBefore);

  // Alarm coalesced LEADERBOARD_DELTA echoes exact yourRank outside top 50 (65) and null for commander
  const cmdWs = new FakeWebSocket();
  await room.acceptAuthenticatedSocket(cmdWs, {
    uid: 'new-owner', displayName: 'Host', role: 'commander', sessionNonce: 'ncmd', connectedAtMs: now,
  });
  await room.alarm();
  const delta64 = sockets[64].sent.find((m) => m.type === 'LEADERBOARD_DELTA');
  assert.equal((delta64?.entries as unknown[]).length, 50);
  assert.equal(delta64?.yourRank, 65);
  const deltaCmd = cmdWs.sent.find((m) => m.type === 'LEADERBOARD_DELTA');
  assert.equal(deltaCmd?.yourRank, null);
});

test('Internal /advance, /pause, /resume, /end, /block enforce constant-time Bearer/HMAC auth and RBAC', async () => {
  const secret = 'sync-secret-batch3';
  const { state, getRoomMeta } = createFakeDoState();
  let now = 1_798_350_000_000;
  const room = new BattleRoom(state, makeEnv({} as BattleRoom, secret), { nowFn: () => now });
  const env = makeEnv(room, secret);

  const callSigned = (path: string, body: object, opts?: { secretOverride?: string; ts?: number; badSig?: boolean }) => {
    const rawBody = JSON.stringify(body);
    const ts = opts?.ts ?? Date.now();
    const sig = opts?.badSig ? '0'.repeat(64) : signRealtimeSyncPayload(opts?.secretOverride ?? secret, rawBody, ts);
    return worker.fetch(
      new Request(`https://rt.quorena.app${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opts?.secretOverride ?? secret}`,
          'x-quorena-sync-timestamp': String(ts),
          'x-quorena-sync-signature': sig,
        },
        body: rawBody,
      }),
      env,
    );
  };

  // Reject missing Bearer prefix, wrong secret, bad HMAC, stale timestamp
  assert.equal((await worker.fetch(new Request('https://rt.quorena.app/api/room/BATTLE1/pause', {
    method: 'POST',
    headers: { Authorization: secret },
    body: '{}',
  }), env)).status, 401);
  assert.equal((await callSigned('/api/room/BATTLE1/pause', {}, { secretOverride: 'wrong' })).status, 401);
  assert.equal((await callSigned('/api/room/BATTLE1/pause', {}, { badSig: true })).status, 401);
  assert.equal((await callSigned('/api/room/BATTLE1/pause', {}, { ts: Date.now() - 10 * 60 * 1000 })).status, 401);
  assert.equal(await timingSafeEqualStr('abc', 'abc'), true);
  assert.equal(await timingSafeEqualStr('abc', 'abd'), false);
  assert.equal(await timingSafeEqualStr('', ''), false);

  // Uninitialized room returns 404
  assert.equal((await callSigned('/api/room/BATTLE1/advance', { questionIndex: 1 })).status, 404);

  // Init room
  assert.equal((await callSigned('/api/room/BATTLE1/init', baseInit())).status, 200);

  const stu = new FakeWebSocket();
  await room.acceptAuthenticatedSocket(stu, {
    uid: 'stu-a', displayName: 'Alice', role: 'gladiator', sessionNonce: 'na', connectedAtMs: now,
  });

  // Non-creator actorUid rejected with 403 on every lifecycle endpoint
  for (const action of ['advance', 'pause', 'resume', 'end', 'block']) {
    const denied = await callSigned(`/api/room/BATTLE1/${action}`, { actorUid: 'stu-a', actorRole: 'gladiator', uid: 'stu-a' });
    assert.equal(denied.status, 403, `Expected 403 for gladiator calling /${action}`);
  }

  // /advance updates SQLite & broadcasts
  now += 2000;
  const advRes = await callSigned('/api/room/BATTLE1/advance', {
    questionIndex: 1,
    questionStartAtMs: now,
    actorUid: 'creator-1',
    actorRole: 'commander',
  });
  assert.equal(advRes.status, 200);
  assert.equal(getRoomMeta()?.current_question_index, 1);
  assert.ok(stu.sent.some((m) => m.type === 'QUESTION_ADVANCED' && m.currentQuestionId === 'q2'));

  // /pause freezes & /resume shifts questionStartAtMs forward by pause duration
  now += 5000;
  assert.equal((await callSigned('/api/room/BATTLE1/pause', { actorRole: 'executive' })).status, 200);
  assert.equal(getRoomMeta()?.status, 'paused');
  assert.ok(stu.sent.some((m) => m.type === 'BATTLE_PAUSED'));
  const pauseIdempotent = await (await callSigned('/api/room/BATTLE1/pause', {})).json() as { alreadyPaused: boolean };
  assert.equal(pauseIdempotent.alreadyPaused, true);

  now += 12_000;
  const resumeBody = await (await callSigned('/api/room/BATTLE1/resume', {})).json() as { pausedMs: number; questionStartAtMs: number };
  assert.equal(resumeBody.pausedMs, 12_000);
  assert.equal(getRoomMeta()?.status, 'live');
  assert.ok(stu.sent.some((m) => m.type === 'BATTLE_RESUMED' && m.pausedMs === 12_000));

  // /block refuses creator, closes target socket with 4003, supports unblock
  assert.equal((await callSigned('/api/room/BATTLE1/block', { uid: 'creator-1' })).status, 400);
  const blockRes = await (await callSigned('/api/room/BATTLE1/block', { uid: 'stu-a', reason: 'Removed' })).json() as { closedSockets: number; blocked: boolean };
  assert.equal(blockRes.blocked, true);
  assert.equal(blockRes.closedSockets, 1);
  assert.equal(stu.closed, true);
  assert.equal(stu.closeCode, 4003);

  const reblockAttempt = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'stu-a', displayName: 'Alice', role: 'gladiator', sessionNonce: 'na-2', connectedAtMs: now,
  });
  assert.equal(reblockAttempt.accepted, false);
  assert.equal(reblockAttempt.code, 'BLOCKED');

  assert.equal((await callSigned('/api/room/BATTLE1/block', { uid: 'stu-a', blocked: false })).status, 200);
  const rejoinAfterUnblock = await room.acceptAuthenticatedSocket(new FakeWebSocket(), {
    uid: 'stu-a', displayName: 'Alice', role: 'gladiator', sessionNonce: 'na-3', connectedAtMs: now,
  });
  assert.equal(rejoinAfterUnblock.accepted, true);

  // /end finishes room & broadcasts BATTLE_ENDED
  const endRes = await callSigned('/api/room/BATTLE1/end', {});
  assert.equal(endRes.status, 200);
  assert.equal(getRoomMeta()?.status, 'finished');
});

test('firestore-flush skips cleanly on missing_credentials (no loop) and retries transient throws and non-skipped false', async () => {
  // 1. Direct helper returns skipped on empty/whitespace credentials
  const skippedDirect = await flushBattleArchiveToFirestore(
    { FIREBASE_PROJECT_ID: 'proj', FIREBASE_CLIENT_EMAIL: '  ', FIREBASE_PRIVATE_KEY: '' },
    { battleId: 'B1', title: 'T', finishedAtMs: 1, participantCount: 0, leaderboard: [], questionStats: [], integrityEventsCount: 0 },
  );
  assert.deepEqual(skippedDirect, { flushed: false, skipped: true, reason: 'missing_credentials', writesCount: 0 });

  // 2. missing_credentials sets flush_pending = 0, does not burn flush_attempts, schedules no alarm
  const s1 = createFakeDoState();
  const r1 = new BattleRoom(s1.state, makeEnv({} as BattleRoom), { nowFn: () => 10_000 });
  await r1.initRoom(baseInit());
  const res1 = await r1.finishAndFlush();
  assert.equal(res1.flushed, false);
  assert.equal(res1.skipped, true);
  assert.equal(s1.getRoomMeta()?.flush_pending, 0);
  assert.equal(s1.getRoomMeta()?.flush_attempts, 0);
  assert.equal(s1.getAlarmScheduled(), null);

  // 3. Transient failure returning { flushed: false, skipped: false } retries, then thrown error retries, then succeeds
  const s2 = createFakeDoState();
  let now = 50_000;
  let calls = 0;
  const r2 = new BattleRoom(s2.state, makeEnv({} as BattleRoom), {
    nowFn: () => now,
    flushImpl: async () => {
      calls++;
      if (calls === 1) return { flushed: false, skipped: false, reason: 'http_503', writesCount: 0 };
      if (calls === 2) throw new Error('network timeout');
      return { flushed: true, writesCount: 2 };
    },
  });
  await r2.initRoom(baseInit());
  const f1 = await r2.finishAndFlush();
  assert.equal(f1.flushed, false);
  assert.equal(s2.getRoomMeta()?.flush_pending, 1);
  assert.equal(s2.getRoomMeta()?.flush_attempts, 1);
  assert.equal(s2.getAlarmScheduled(), now + FLUSH_RETRY_BASE_MS);

  // Alarm firing before backoff does not flush early
  now += 1000;
  await r2.alarm();
  assert.equal(calls, 1);

  // Alarm after backoff attempt 2 throws -> schedules retry #3
  now += FLUSH_RETRY_BASE_MS;
  await r2.alarm();
  assert.equal(calls, 2);
  assert.equal(s2.getRoomMeta()?.flush_pending, 1);
  assert.equal(s2.getRoomMeta()?.flush_attempts, 2);

  // Alarm after backoff attempt 3 succeeds -> archived = 1, flush_pending = 0
  now += FLUSH_RETRY_BASE_MS * 2;
  await r2.alarm();
  assert.equal(calls, 3);
  assert.equal(s2.getRoomMeta()?.archived, 1);
  assert.equal(s2.getRoomMeta()?.flush_pending, 0);

  // Subsequent alarm does not call flush again
  await r2.alarm();
  assert.equal(calls, 3);

  // 4. Exhausting MAX_FLUSH_RETRIES stops retrying cleanly (no endless loop)
  const s3 = createFakeDoState();
  let failCalls = 0;
  let now3 = 90_000;
  const r3 = new BattleRoom(s3.state, makeEnv({} as BattleRoom), {
    nowFn: () => now3,
    flushImpl: async () => {
      failCalls++;
      throw new Error('always down');
    },
  });
  await r3.initRoom(baseInit());
  await r3.finishAndFlush();
  for (let i = 1; i < MAX_FLUSH_RETRIES; i++) {
    now3 += FLUSH_RETRY_BASE_MS * (i + 1);
    await r3.alarm();
  }
  assert.equal(failCalls, MAX_FLUSH_RETRIES);
  assert.equal(s3.getRoomMeta()?.flush_pending, 0);
  await r3.alarm();
  assert.equal(failCalls, MAX_FLUSH_RETRIES);
});

test('src/lib/realtime-sync.ts is a safe no-op when unset and sends signed payloads when configured', async () => {
  // Unset or partial config -> skipped, zero fetch calls
  let fetchCalled = false;
  const spyFetch = (async () => {
    fetchCalled = true;
    return Response.json({ ok: true });
  }) as typeof fetch;

  assert.equal(getRealtimeSyncConfig({}), null);
  assert.equal(getRealtimeSyncConfig({ REALTIME_WORKER_URL: 'https://rt.quorena.app' }), null);
  assert.equal(getRealtimeSyncConfig({ INTERNAL_SYNC_SECRET: 'sec' }), null);
  assert.equal(getRealtimeSyncConfig({ REALTIME_WORKER_URL: 'ftp://bad', INTERNAL_SYNC_SECRET: 'sec' }), null);

  assert.deepEqual(
    await syncRoomAdvance('BATTLE1', { questionIndex: 1 }, { env: {}, fetchImpl: spyFetch }),
    { ok: false, skipped: true, reason: 'not_configured' },
  );
  assert.deepEqual(
    await syncRoomInitFromFirestore('BATTLE1', { env: {}, fetchImpl: spyFetch }),
    { ok: false, skipped: true, reason: 'not_configured' },
  );
  assert.equal(fetchCalled, false);

  // Configured -> sends Bearer + valid HMAC-SHA256 headers verified directly by worker.fetch
  const secret = 'e2e-sync-secret';
  const { state, getRoomMeta } = createFakeDoState();
  const room = new BattleRoom(state, makeEnv({} as BattleRoom, secret), { nowFn: () => 1_798_350_000_000 });
  await room.initRoom(baseInit());
  const env = makeEnv(room, secret);
  const workerFetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    worker.fetch(new Request(input, init), env)) as typeof fetch;
  const cfg = { REALTIME_WORKER_URL: 'https://rt.quorena.app/', INTERNAL_SYNC_SECRET: secret };
  const nowMs = Date.now();

  assert.equal((await syncRoomAdvance('BATTLE1', { questionIndex: 2 }, { env: cfg, fetchImpl: workerFetch, nowMs })).ok, true);
  assert.equal(getRoomMeta()?.current_question_index, 2);
  assert.equal((await syncRoomPause('BATTLE1', {}, { env: cfg, fetchImpl: workerFetch, nowMs })).ok, true);
  assert.equal(getRoomMeta()?.status, 'paused');
  assert.equal((await syncRoomResume('BATTLE1', { pausedMs: 1000 }, { env: cfg, fetchImpl: workerFetch, nowMs })).ok, true);
  assert.equal(getRoomMeta()?.status, 'live');
  assert.equal((await syncRoomBlock('BATTLE1', { uid: 'stu-z' }, { env: cfg, fetchImpl: workerFetch, nowMs })).ok, true);
  assert.equal((await syncRoomEnd('BATTLE1', { reason: 'done' }, { env: cfg, fetchImpl: workerFetch, nowMs })).ok, true);
  assert.equal(getRoomMeta()?.status, 'finished');

  // HTTP error and thrown network error return ok: false without throwing
  const failHttp = await syncRoomPause('BATTLE1', {}, {
    env: cfg,
    fetchImpl: (async () => new Response('down', { status: 503 })) as typeof fetch,
  });
  assert.deepEqual(failHttp, { ok: false, reason: 'http_error', status: 503 });

  const failNet = await syncRoomPause('BATTLE1', {}, {
    env: cfg,
    fetchImpl: (async () => { throw new Error('ECONNRESET'); }) as typeof fetch,
  });
  assert.deepEqual(failNet, { ok: false, reason: 'network_error' });

  // Pure builder maps Quorena Firestore fields cleanly
  const built = buildRoomInitPayloadFromQuiz(
    'QUIZ99',
    {
      title: 'OS Midsem',
      created_by: 'host-99',
      status: 'live',
      current_question_index: 1,
      question_start_at: 123456,
      allowed_gladiator_domain: '@MIT.edu',
      target_uid: 'priv-1',
      max_participants: 250,
    },
    {
      governance_config: { allow_late_join: false },
      scoring_config: { score_max: 500, score_min: 50, time_decay: true, wrong_penalty: 25, streak_multiplier: 10, time_limit_seconds: 15 },
    },
    [{ id: 'q1', timerSeconds: 20, correctOptionIndex: 3 }],
    ['blk-1', 'blk-1', 'blk-2'],
  );
  assert.deepEqual(built.allowedDomains, ['mit.edu']);
  assert.equal(built.targetUid, 'priv-1');
  assert.equal(built.maxParticipants, 250);
  assert.equal(built.allowLateJoin, false);
  assert.deepEqual(built.blockedUids, ['blk-1', 'blk-2']);
  assert.equal(built.scoring.scoreMax, 500);
  assert.equal(built.questionStartAtMs, 123456);
});
