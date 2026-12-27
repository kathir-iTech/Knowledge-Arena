import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseClientMessage, MAX_CLIENT_FRAME_BYTES } from '../../workers/realtime/src/protocol';
import { verifyFirebaseIdToken, resetJwksCache } from '../../workers/realtime/src/auth';
import { buildFirestoreArchiveWrites } from '../../workers/realtime/src/firestore-flush';
import { BattleRoom } from '../../workers/realtime/src/battle-room';
import type {
  DurableObjectStateLike,
  HibernatableWebSocket,
  SqlCursor,
  WorkerEnv,
} from '../../workers/realtime/src/types';

function bytesToBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

function makeFakeCursor(rows: Array<Record<string, unknown>>): SqlCursor {
  return {
    toArray: () => rows,
    one: () => {
      if (rows.length === 0) throw new Error('No row');
      return rows[0];
    },
  };
}

/**
 * Lightweight in-memory fake covering the exact SQL queries issued by BattleRoom.
 */
function createFakeDoState(): {
  state: DurableObjectStateLike;
  sockets: Map<string, FakeWebSocket[]>;
  getAlarmScheduled: () => number | null;
} {
  let roomMeta: Record<string, unknown> | null = null;
  const participants = new Map<string, Record<string, unknown>>();
  const answers = new Map<string, Record<string, unknown>>();
  const sockets = new Map<string, FakeWebSocket[]>();
  let alarmAt: number | null = null;

  const sql = {
    exec(query: string, ...bindings: unknown[]): SqlCursor {
      const q = query.replace(/\s+/g, ' ').trim();
      if (q.startsWith('CREATE TABLE')) return makeFakeCursor([]);
      if (q === 'PRAGMA table_info(room_meta)') {
        return makeFakeCursor([
          'id', 'battle_id', 'title', 'creator_uid', 'status', 'current_question_index',
          'question_start_at_ms', 'paused_at_ms', 'questions_json', 'scoring_json',
          'allowed_domains_json', 'target_uid', 'blocked_uids_json', 'allow_late_join',
          'max_participants', 'leaderboard_dirty', 'flush_pending', 'flush_attempts',
          'next_flush_at_ms', 'archived', 'finished_at_ms',
        ].map((name) => ({ name })));
      }
      if (q.startsWith('ALTER TABLE room_meta ADD COLUMN')) return makeFakeCursor([]);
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
      if (q.startsWith('UPDATE room_meta SET status = ?, current_question_index = ?, question_start_at_ms = ?, paused_at_ms = ?')) {
        if (roomMeta) {
          roomMeta.status = bindings[0];
          roomMeta.current_question_index = bindings[1];
          roomMeta.question_start_at_ms = bindings[2];
          roomMeta.paused_at_ms = bindings[3];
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
        const excluded1 = String(bindings[0]);
        const excluded2 = String(bindings[1]);
        const creatorUid = String(bindings[2]);
        const rows = [...participants.values()]
          .filter((p) => p.role !== excluded1 && p.role !== excluded2 && String(p.uid) !== creatorUid)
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
        return makeFakeCursor(
          [...agg.entries()].map(([question_id, v]) => ({ question_id, ...v })),
        );
      }
      throw new Error(`Unexpected SQL in test fake: ${q}`);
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

  return { state, sockets, getAlarmScheduled: () => alarmAt };
}

class FakeWebSocket implements HibernatableWebSocket {
  public readonly sent: Array<Record<string, unknown>> = [];
  public closed = false;
  public closeCode: number | null = null;
  private attachment: unknown = null;

  send(message: string): void {
    this.sent.push(JSON.parse(message) as Record<string, unknown>);
  }
  close(code = 1000): void {
    this.closed = true;
    this.closeCode = code;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
}

test('parseClientMessage validates frames and blocks oversized/malformed payloads', () => {
  assert.deepEqual(parseClientMessage(JSON.stringify({ type: 'PING', ts: 123 })), {
    ok: true,
    message: { type: 'PING', ts: 123 },
  });
  assert.equal(parseClientMessage(JSON.stringify({ type: 'ANSWER', questionId: 'q1', selectedOption: 2 })).ok, true);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'ANSWER', questionId: 'q1', selectedOption: -1 })).ok, false);
  assert.equal(parseClientMessage('{bad json').ok, false);
  assert.equal(parseClientMessage(JSON.stringify({ type: 'DROP_TABLE' })).ok, false);
  assert.equal(parseClientMessage('x'.repeat(MAX_CLIENT_FRAME_BYTES + 1)).ok, false);
});

test('verifyFirebaseIdToken verifies real RS256 signatures, enforces claims, and refreshes unknown kid', async () => {
  resetJwksCache();
  const projectId = 'studio-4092189688-c74a7';
  const nowMs = 1_798_350_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  const pair1 = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pair2 = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pub1 = { ...(await crypto.subtle.exportKey('jwk', pair1.publicKey)), kid: 'kid-1', alg: 'RS256', use: 'sig' };
  const pub2 = { ...(await crypto.subtle.exportKey('jwk', pair2.publicKey)), kid: 'kid-2', alg: 'RS256', use: 'sig' };

  const signJwt = async (key: CryptoKey, header: Record<string, unknown>, payload: Record<string, unknown>) => {
    const h = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(header)));
    const p = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
    const sig = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${h}.${p}`)),
    );
    return `${h}.${p}.${bytesToBase64Url(sig)}`;
  };

  let fetchCount = 0;
  const mockFetch = (async () => {
    fetchCount++;
    return new Response(JSON.stringify({ keys: fetchCount === 1 ? [pub1] : [pub1, pub2] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
    });
  }) as typeof fetch;

  const validToken = await signJwt(
    pair1.privateKey,
    { alg: 'RS256', kid: 'kid-1', typ: 'JWT' },
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'user-123',
      email: 'student@quorena.app',
      name: 'Arjun',
      role: 'gladiator',
      iat: nowSec - 10,
      exp: nowSec + 3600,
    },
  );
  const claims = await verifyFirebaseIdToken(validToken, projectId, { fetchImpl: mockFetch, nowMs });
  assert.equal(claims.uid, 'user-123');
  assert.equal(claims.role, 'gladiator');
  assert.equal(fetchCount, 1);

  // Unknown kid forces JWKS refresh and succeeds with rotated key
  const rotatedToken = await signJwt(
    pair2.privateKey,
    { alg: 'RS256', kid: 'kid-2', typ: 'JWT' },
    {
      aud: projectId,
      iss: `https://securetoken.google.com/${projectId}`,
      sub: 'cmd-1',
      role: 'commander',
      iat: nowSec - 5,
      exp: nowSec + 3600,
    },
  );
  const rotatedClaims = await verifyFirebaseIdToken(rotatedToken, projectId, { fetchImpl: mockFetch, nowMs });
  assert.equal(rotatedClaims.uid, 'cmd-1');
  assert.equal(rotatedClaims.role, 'commander');
  assert.equal(fetchCount, 2);

  // Reject alg: none
  const noneHeader = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ alg: 'none' })));
  const nonePayload = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ aud: projectId, iss: `https://securetoken.google.com/${projectId}`, sub: 'x', iat: nowSec, exp: nowSec + 60 })));
  await assert.rejects(() => verifyFirebaseIdToken(`${noneHeader}.${nonePayload}.sig`, projectId, { fetchImpl: mockFetch, nowMs }), /Unsupported JWT algorithm/);

  // Reject expired
  const expiredToken = await signJwt(
    pair1.privateKey,
    { alg: 'RS256', kid: 'kid-1' },
    { aud: projectId, iss: `https://securetoken.google.com/${projectId}`, sub: 'u', iat: nowSec - 200, exp: nowSec - 60 },
  );
  await assert.rejects(() => verifyFirebaseIdToken(expiredToken, projectId, { fetchImpl: mockFetch, nowMs }), /expired/);

  // Reject wrong aud
  const badAud = await signJwt(
    pair1.privateKey,
    { alg: 'RS256', kid: 'kid-1' },
    { aud: 'other-project', iss: `https://securetoken.google.com/${projectId}`, sub: 'u', iat: nowSec - 5, exp: nowSec + 60 },
  );
  await assert.rejects(() => verifyFirebaseIdToken(badAud, projectId, { fetchImpl: mockFetch, nowMs }), /aud mismatch/);

  // Reject tampered signature
  const tampered = validToken.slice(0, -3) + (validToken.endsWith('AAA') ? 'BBB' : 'AAA');
  await assert.rejects(() => verifyFirebaseIdToken(tampered, projectId, { fetchImpl: mockFetch, nowMs }), /signature verification failed/);
});

test('BattleRoom handles 300 students, sessionNonce takeover, 1s coalesced alarm deltas, and 2-write archive flush', async () => {
  const { state, getAlarmScheduled } = createFakeDoState();
  let fakeNow = 1_798_350_000_000;
  const env: WorkerEnv = {
    BATTLE_ROOM: { idFromName: () => 'room', get: () => ({ fetch: async () => new Response('ok') }) },
    FIREBASE_PROJECT_ID: 'studio-4092189688-c74a7',
    ALLOWED_ORIGINS: 'https://knowledge-arena.vercel.app',
  };

  const room = new BattleRoom(state, env, { nowFn: () => fakeNow });
  await room.initRoom({
    battleId: 'BATTLE99',
    title: 'Data Structures Sprint',
    creatorUid: 'cmd-owner',
    status: 'live',
    currentQuestionIndex: 0,
    questions: [
      { id: 'q1', correctOptionIndex: 1, timerSeconds: 30 },
      { id: 'q2', correctOptionIndex: 3, timerSeconds: 30 },
    ],
    scoring: {
      scoreMax: 1000,
      scoreMin: 100,
      wrongPenalty: 0,
      timeDecay: true,
      streakMultiplier: 50,
      timeLimitSeconds: 30,
    },
  });

  const cmdWs = new FakeWebSocket();
  await room.acceptAuthenticatedSocket(cmdWs, {
    uid: 'cmd-owner',
    displayName: 'Commander',
    role: 'commander',
    sessionNonce: 'nonce-cmd-1',
    connectedAtMs: fakeNow,
  });

  const studentSockets: FakeWebSocket[] = [];
  for (let i = 0; i < 300; i++) {
    const ws = new FakeWebSocket();
    studentSockets.push(ws);
    await room.acceptAuthenticatedSocket(ws, {
      uid: `stu-${i}`,
      displayName: `Student ${i}`,
      role: 'gladiator',
      sessionNonce: `nonce-${i}-a`,
      connectedAtMs: fakeNow,
    });
  }

  // sessionNonce takeover on stu-0 closes old tab with 4001 SESSION_SUPERSEDED
  const stu0SecondTab = new FakeWebSocket();
  await room.acceptAuthenticatedSocket(stu0SecondTab, {
    uid: 'stu-0',
    displayName: 'Student 0',
    role: 'gladiator',
    sessionNonce: 'nonce-0-b',
    connectedAtMs: fakeNow,
  });
  assert.equal(studentSockets[0].closed, true);
  assert.equal(studentSockets[0].closeCode, 4001);
  assert.ok(studentSockets[0].sent.some((m) => m.type === 'SESSION_SUPERSEDED'));
  studentSockets[0] = stu0SecondTab;

  // All 300 students submit answers within the same second
  fakeNow += 2000;
  for (let i = 0; i < 300; i++) {
    await room.webSocketMessage(
      studentSockets[i],
      JSON.stringify({ type: 'ANSWER', questionId: 'q1', selectedOption: i % 2 === 0 ? 1 : 0 }),
    );
  }

  // Duplicate submission is idempotent (no double scoring)
  const beforeDup = studentSockets[0].sent.filter((m) => m.type === 'ACK')[0];
  await room.webSocketMessage(
    studentSockets[0],
    JSON.stringify({ type: 'ANSWER', questionId: 'q1', selectedOption: 1 }),
  );
  const dupAck = studentSockets[0].sent.filter((m) => m.type === 'ACK')[1];
  assert.equal(dupAck.duplicate, true);
  assert.equal(dupAck.totalScore, beforeDup.totalScore);

  // Zero leaderboard delta frames emitted before the 1s DO Alarm fires
  const deltasBefore = cmdWs.sent.filter((m) => m.type === 'LEADERBOARD_DELTA');
  assert.equal(deltasBefore.length, 0);
  assert.ok(getAlarmScheduled() !== null);

  // Single DO Alarm coalesces all 300 answers into exactly 1 LEADERBOARD_DELTA frame
  await room.alarm();
  const deltasAfter = cmdWs.sent.filter((m) => m.type === 'LEADERBOARD_DELTA');
  assert.equal(deltasAfter.length, 1);
  assert.equal(deltasAfter[0].participantCount, 300);

  // Non-creator cannot ADVANCE or END
  await room.webSocketMessage(studentSockets[1], JSON.stringify({ type: 'END' }));
  assert.ok(studentSockets[1].sent.some((m) => m.type === 'ERROR' && m.code === 'FORBIDDEN'));

  // Creator END finishes cleanly and skips Firestore flush when secrets are unset (no crash)
  await room.webSocketMessage(cmdWs, JSON.stringify({ type: 'END' }));
  assert.ok(cmdWs.sent.some((m) => m.type === 'BATTLE_ENDED' && m.flushed === false));

  // Verify Firestore archive batch builder stays strictly <= 2 writes for 300 students
  const writes = buildFirestoreArchiveWrites('studio-4092189688-c74a7', {
    battleId: 'BATTLE99',
    title: 'Data Structures Sprint',
    finishedAtMs: fakeNow,
    participantCount: 300,
    leaderboard: [{ uid: 'stu-0', name: 'Student 0', score: 990, streak: 1, rank: 1 }],
    questionStats: [{ questionId: 'q1', submittedCount: 300, correctCount: 150 }],
    integrityEventsCount: 0,
  });
  assert.equal(writes.length, 2);
});

test('wrangler.toml configures free-tier SQLite Durable Objects and zero hardcoded secrets', () => {
  const wranglerPath = path.join(process.cwd(), 'workers/realtime/wrangler.toml');
  const content = fs.readFileSync(wranglerPath, 'utf8');
  assert.ok(content.includes('new_sqlite_classes = ["BattleRoom"]'));
  assert.ok(content.includes('FIREBASE_PROJECT_ID = "studio-4092189688-c74a7"'));
  const nonCommentContent = content
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
  assert.ok(!/PRIVATE KEY|AIzaSy|AQ\.Ab8|SECRET\s*=/i.test(nonCommentContent));
});
