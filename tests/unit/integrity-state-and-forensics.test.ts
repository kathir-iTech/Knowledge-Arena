import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  applyIntegrityEvent,
  createInitialIntegrityState,
  INTEGRITY_MAX_EVENTS,
  normalizeIntegrityState,
  shouldActivateOutageGuard,
  updateOutageEventWindow,
} from '@/lib/integrity/stateMachine';
import {
  benjaminiHochbergQ,
  binomUpperTail,
  logGamma,
  runBattleForensics,
  type ForensicsResponseInput,
} from '@/lib/integrity/forensics';
import {
  canonicalSubmissionPayload,
  hmacHex,
  submissionKey,
} from '@/lib/submit-answer';

interface MockSnap {
  id: string;
  exists: boolean;
  ref: MockDocRef;
  data: () => Record<string, unknown> | undefined;
}

function cloneValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as unknown as T;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = cloneValue(v);
  }
  return out as T;
}

class MockDocRef {
  readonly id: string;
  readonly path: string;
  private readonly store: InMemoryFirestore;

  constructor(store: InMemoryFirestore, docPath: string) {
    this.store = store;
    this.path = docPath;
    const parts = docPath.split('/');
    this.id = parts[parts.length - 1] ?? '';
  }

  collection(sub: string): MockCollectionRef {
    return new MockCollectionRef(this.store, `${this.path}/${sub}`);
  }

  async get(): Promise<MockSnap> {
    const raw = this.store.docs.get(this.path);
    return {
      id: this.id,
      exists: raw !== undefined,
      ref: this,
      data: () => (raw ? cloneValue(raw) : undefined),
    };
  }

  async set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (opts?.merge && this.store.docs.has(this.path)) {
      this.store.docs.set(this.path, { ...this.store.docs.get(this.path)!, ...cloneValue(data) });
    } else {
      this.store.docs.set(this.path, cloneValue(data));
    }
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    const prev = this.store.docs.get(this.path);
    if (!prev) throw new Error(`NOT_FOUND: ${this.path}`);
    this.store.docs.set(this.path, { ...prev, ...cloneValue(patch) });
  }

  async delete(): Promise<void> {
    this.store.docs.delete(this.path);
  }
}

class MockCollectionRef {
  readonly path: string;
  private readonly store: InMemoryFirestore;
  private sortField: string | null = null;

  constructor(store: InMemoryFirestore, path: string, sortField: string | null = null) {
    this.store = store;
    this.path = path;
    this.sortField = sortField;
  }

  doc(id?: string): MockDocRef {
    const docId = id ?? `auto_${++this.store.autoSeq}`;
    return new MockDocRef(this.store, `${this.path}/${docId}`);
  }

  orderBy(field: string): MockCollectionRef {
    return new MockCollectionRef(this.store, this.path, field);
  }

  async add(data: Record<string, unknown>): Promise<MockDocRef> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }

  async get(): Promise<{ docs: MockSnap[] }> {
    const prefix = `${this.path}/`;
    const docs: MockSnap[] = [];
    for (const [docPath, data] of this.store.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const rest = docPath.slice(prefix.length);
      if (rest.includes('/')) continue;
      const ref = new MockDocRef(this.store, docPath);
      docs.push({
        id: ref.id,
        exists: true,
        ref,
        data: () => cloneValue(data),
      });
    }
    if (this.sortField) {
      const f = this.sortField;
      docs.sort((a, b) => Number(a.data()?.[f] ?? 0) - Number(b.data()?.[f] ?? 0));
    }
    return { docs };
  }
}

class InMemoryFirestore {
  readonly docs = new Map<string, Record<string, unknown>>();
  autoSeq = 0;

  collection(path: string): MockCollectionRef {
    return new MockCollectionRef(this, path);
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (target: MockDocRef | MockCollectionRef) => Promise<MockSnap | { docs: MockSnap[] }>;
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      update: (ref: MockDocRef, patch: Record<string, unknown>) => void;
      delete: (ref: MockDocRef) => void;
    }) => Promise<T>,
  ): Promise<T> {
    const staged: Array<() => Promise<void>> = [];
    const tx = {
      get: (target: MockDocRef | MockCollectionRef) => target.get(),
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        staged.push(() => ref.set(data, opts));
      },
      update: (ref: MockDocRef, patch: Record<string, unknown>) => {
        staged.push(() => ref.update(patch));
      },
      delete: (ref: MockDocRef) => {
        staged.push(() => ref.delete());
      },
    };
    const result = await fn(tx);
    for (const op of staged) await op();
    return result;
  }
}

let activeDb = new InMemoryFirestore();
const activeTokens = new Map<string, { uid: string; email?: string; role?: string }>();

const dbProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      const value = (activeDb as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof value === 'function' ? value.bind(activeDb) : value;
    },
  },
);

const authProxy = {
  async verifyIdToken(token: string) {
    const entry = activeTokens.get(token);
    if (!entry) throw new Error('auth/invalid-id-token');
    return {
      uid: entry.uid,
      email: entry.email ?? null,
      role: entry.role,
      iat: Math.floor(Date.now() / 1000),
    };
  },
  async verifySessionCookie() {
    throw new Error('auth/invalid-session-cookie');
  },
};

(globalThis as Record<string, unknown>).__firebaseDb = dbProxy;
(globalThis as Record<string, unknown>).__firebaseAuth = authProxy;

const joinRoute = await import('@/app/api/battle/join/route');
const submitRoute = await import('@/app/api/battle/submit/route');
const anomalyRoute = await import('@/app/api/battle/anomaly/route');
const invalidateRoute = await import('@/app/api/battle/invalidate/route');
const analysisRoute = await import('@/app/api/battle/[quizId]/analysis/route');

function resetState() {
  activeDb = new InMemoryFirestore();
  activeTokens.clear();
}

function seededRandom(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test('integrity state machine initializes lastScoredAtMs=null and scores first hide at t=8000', () => {
  const init = createInitialIntegrityState();
  assert.equal(init.lastScoredAtMs, null);
  assert.equal(init.hiddenAtMs, null);
  assert.equal(init.riskScore, 0);
  assert.equal(init.status, 'ACTIVE');

  // normalizeIntegrityState must never coerce missing/null lastScoredAtMs to 0
  assert.equal(normalizeIntegrityState({ riskScore: 0, status: 'ACTIVE' }).lastScoredAtMs, null);

  const rStart = applyIntegrityEvent(init, { type: 'HIDDEN_START', nowMs: 0 });
  assert.equal(rStart.state.hiddenAtMs, 0);
  assert.equal(rStart.pointsDelta, 0);

  // Critical regression: HIDDEN_END at t=8000 (duration=8000ms) MUST score +2, NOT be swallowed by cooldown against 0
  const rEnd = applyIntegrityEvent(rStart.state, { type: 'HIDDEN_END', nowMs: 8_000 });
  assert.equal(rEnd.pointsDelta, 2);
  assert.equal(rEnd.cooledDown, false);
  assert.equal(rEnd.state.riskScore, 2);
  assert.equal(rEnd.state.lastScoredAtMs, 8_000);
  assert.equal(rEnd.state.hiddenAtMs, null);
  assert.equal(rEnd.state.status, 'ACTIVE');

  // Short hide (<=5000ms) -> +0
  const rShortStart = applyIntegrityEvent(rEnd.state, { type: 'HIDDEN_START', nowMs: 50_000 });
  const rShortEnd = applyIntegrityEvent(rShortStart.state, { type: 'HIDDEN_END', nowMs: 55_000 });
  assert.equal(rShortEnd.pointsDelta, 0);
  assert.equal(rShortEnd.state.riskScore, 2);

  // Event within 30s cooldown of t=8000 is logged cooledDown=true with +0
  const rCool = applyIntegrityEvent(rEnd.state, { type: 'SESSION_SUPERSEDED', nowMs: 37_999 });
  assert.equal(rCool.cooledDown, true);
  assert.equal(rCool.pointsDelta, 0);
  assert.equal(rCool.state.riskScore, 2);

  // At exact 30s boundary (38_000 - 8_000 = 30_000), scores +3 -> riskScore=5 (REVIEW_YELLOW)
  const rYellow = applyIntegrityEvent(rCool.state, { type: 'SESSION_SUPERSEDED', nowMs: 38_000 });
  assert.equal(rYellow.cooledDown, false);
  assert.equal(rYellow.pointsDelta, 3);
  assert.equal(rYellow.state.riskScore, 5);
  assert.equal(rYellow.state.status, 'REVIEW_YELLOW');

  // RECONNECT_SAME_NONCE > 12s after cooldown adds +3 -> riskScore=8 (HIGH_RISK_RED)
  const rConnShort = applyIntegrityEvent(rYellow.state, {
    type: 'RECONNECT_SAME_NONCE',
    nowMs: 70_000,
    disconnectGapMs: 12_000,
  });
  assert.equal(rConnShort.pointsDelta, 0);

  const rRed = applyIntegrityEvent(rConnShort.state, {
    type: 'RECONNECT_SAME_NONCE',
    nowMs: 70_001,
    disconnectGapMs: 12_001,
  });
  assert.equal(rRed.pointsDelta, 3);
  assert.equal(rRed.state.riskScore, 8);
  assert.equal(rRed.state.status, 'HIGH_RISK_RED');

  // COMMANDER_INVALIDATED is never downgraded
  const invalidated = { ...rRed.state, status: 'COMMANDER_INVALIDATED' as const };
  const afterInvalid = applyIntegrityEvent(invalidated, { type: 'HIDDEN_START', nowMs: 120_000 });
  assert.equal(afterInvalid.state.status, 'COMMANDER_INVALIDATED');

  // Event history is capped at INTEGRITY_MAX_EVENTS (50)
  let s = createInitialIntegrityState();
  for (let i = 0; i < 65; i++) {
    s = applyIntegrityEvent(s, { type: 'HIDDEN_START', nowMs: i * 1000 }).state;
  }
  assert.equal(s.events.length, INTEGRITY_MAX_EVENTS);
});

test('room-wide outage guard activates at >=10% (min 2) in 10s for 60s and freezes penalties', () => {
  const single = shouldActivateOutageGuard({
    affectedUniqueUidsInLast10s: 1,
    totalActiveParticipants: 1,
    nowMs: 10_000,
    outageUntilMs: null,
  });
  assert.equal(single.active, false);

  const belowMin2 = shouldActivateOutageGuard({
    affectedUniqueUidsInLast10s: 1,
    totalActiveParticipants: 10,
    nowMs: 10_000,
    outageUntilMs: null,
  });
  assert.equal(belowMin2.active, false);

  const triggered = shouldActivateOutageGuard({
    affectedUniqueUidsInLast10s: 2,
    totalActiveParticipants: 15,
    nowMs: 10_000,
    outageUntilMs: null,
  });
  assert.equal(triggered.active, true);
  assert.equal(triggered.newlyActivated, true);
  assert.equal(triggered.outageUntilMs, 70_000);

  const window1 = updateOutageEventWindow([], 'u1', 1_000);
  const window2 = updateOutageEventWindow(window1, 'u1', 2_000); // same uid still counts as 1
  const window3 = updateOutageEventWindow(window2, 'u2', 3_000);
  assert.equal(window2.length, 1);
  assert.equal(window3.length, 2);
  const pruned = updateOutageEventWindow(window3, 'u3', 20_000);
  assert.equal(pruned.length, 1);

  const frozen = applyIntegrityEvent(createInitialIntegrityState(), {
    type: 'SESSION_SUPERSEDED',
    nowMs: 15_000,
    outageGuardActive: true,
  });
  assert.equal(frozen.frozenByOutage, true);
  assert.equal(frozen.pointsDelta, 0);
  assert.equal(frozen.state.riskScore, 0);
  assert.equal(frozen.state.lastScoredAtMs, null);
});

test('forensics math helpers: logGamma, binomUpperTail, and BH-FDR monotonicity', () => {
  assert.ok(Math.abs(logGamma(6) - Math.log(120)) < 1e-10);
  assert.ok(Math.abs(binomUpperTail(2, 2, 0.5) - 0.25) < 1e-12);
  assert.ok(Math.abs(binomUpperTail(12, 12, 1 / 3) - Math.pow(1 / 3, 12)) < 1e-12);
  assert.equal(binomUpperTail(0, 10, 0.3), 1);
  assert.equal(binomUpperTail(11, 10, 0.3), 0);

  const q = benjaminiHochbergQ([0.001, 0.01, 0.2], 10);
  assert.ok(q[0] <= q[1] && q[1] <= q[2]);
  assert.ok(Math.abs(q[0] - 0.01) < 1e-12);
});

test('forensics detects person-speed outlier and K2 colluders, enforces guards, and runs N=300 M=30 under 100ms', () => {
  // Guard check: small sample skips both checks
  const small = runBattleForensics({
    participants: [{ uid: 'p1' }, { uid: 'p2' }],
    questions: [{ id: 'q1' }, { id: 'q2' }],
    responses: [],
  });
  assert.equal(small.advisory, true);
  assert.equal(small.personSpeedEvaluated, false);
  assert.equal(small.k2Evaluated, false);

  // Synthetic N=300, M=30 benchmark with 1 rapid outlier and 1 colluding low-accuracy pair
  const rng = seededRandom(42);
  const N = 300;
  const M = 30;
  const participants = Array.from({ length: N }, (_, i) => ({
    uid: `u${i}`,
    name: `Student ${i}`,
  }));
  const questions = Array.from({ length: M }, (_, j) => ({
    id: `q${j}`,
    optionCount: 4,
  }));
  const responses: ForensicsResponseInput[] = [];

  for (let i = 0; i < N; i++) {
    for (let j = 0; j < M; j++) {
      let rtMs = 12_000 + Math.floor(rng() * 14_000);
      let correct = rng() < 0.5;
      let selectedOption = correct ? 0 : 1 + Math.floor(rng() * 3);

      // u0: extreme speed outlier with >= 3 correct items
      if (i === 0) {
        rtMs = 450 + Math.floor(rng() * 150);
        correct = j < 10;
        selectedOption = correct ? 0 : 1 + (j % 3);
      }

      // u1 & u2: low-accuracy pair matching identical wrong answers on 24/30 items
      if (i === 1 || i === 2) {
        correct = j < 6; // 20% accuracy (< 70%)
        selectedOption = correct ? 0 : 1 + (j % 3);
        rtMs = 15_000 + Math.floor(rng() * 3_000);
      }

      // u3: rapid masher with only 1 correct item (< 3 NT10 floor) must NOT be flagged
      if (i === 3) {
        rtMs = 400;
        correct = j === 0;
        selectedOption = correct ? 0 : 1 + (j % 3);
      }

      responses.push({
        uid: `u${i}`,
        questionId: `q${j}`,
        selectedOption,
        correct,
        responseTimeMs: rtMs,
      });
    }
  }

  // Warm up V8 JIT once so parallel test-runner cold-start overhead does not flake the budget check.
  runBattleForensics({ participants, questions, responses });
  const result = runBattleForensics({ participants, questions, responses });
  process.stdout.write(`[Benchmark] forensics N=${N}, M=${M} computeMs=${result.computeMs}ms\n`);
  assert.equal(result.advisory, true);
  assert.equal(result.personSpeedEvaluated, true);
  assert.equal(result.k2Evaluated, true);
  assert.ok(result.computeMs < 100, `Expected <100ms, got ${result.computeMs}ms`);

  const speedUids = result.personSpeedFlags.map((f) => f.uid);
  assert.ok(speedUids.includes('u0'), 'Expected rapid correct outlier u0 to be flagged');
  assert.ok(!speedUids.includes('u3'), 'Expected u3 (<3 correct items) to be excluded by NT10 floor');
  assert.ok(result.personSpeedFlags.every((f) => f.advisory === true && f.zScore < -2.33));

  const foundColluders = result.k2Pairs.find(
    (p) => (p.uidA === 'u1' && p.uidB === 'u2') || (p.uidA === 'u2' && p.uidB === 'u1'),
  );
  assert.ok(foundColluders, 'Expected colluding pair (u1, u2) to survive BH-FDR q < 0.05');
  assert.equal(foundColluders.advisory, true);
  assert.ok(foundColluders.qValue < 0.05);
});

test('join/submit/anomaly enforce sessionNonce lock, outage guard, invalidate auditing, and analysis privacy', async () => {
  resetState();
  activeTokens.set('cmd-tok', { uid: 'cmd1', email: 'cmd@college.edu', role: 'commander' });
  activeTokens.set('other-cmd-tok', { uid: 'cmd2', email: 'cmd2@college.edu', role: 'commander' });
  activeTokens.set('g1-tok', { uid: 'g1', email: 'g1@college.edu', role: 'gladiator' });
  activeTokens.set('g2-tok', { uid: 'g2', email: 'g2@college.edu', role: 'gladiator' });

  await activeDb.collection('users').doc('cmd1').set({ role: 'commander', email: 'cmd@college.edu' });
  await activeDb.collection('users').doc('cmd2').set({ role: 'commander', email: 'cmd2@college.edu' });
  await activeDb.collection('users').doc('g1').set({ role: 'gladiator', email: 'g1@college.edu' });
  await activeDb.collection('users').doc('g2').set({ role: 'gladiator', email: 'g2@college.edu' });

  await activeDb.collection('quizzes').doc('ROOM01').set({
    title: 'Integrity Arena',
    status: 'live',
    created_by: 'cmd1',
    battle_mode: 'synchronized',
    current_question_index: 0,
    participantCount: 2,
  });
  await activeDb.collection('quizzes/ROOM01/config').doc('settings').set({
    governance_config: { allow_late_join: true, anti_cheat_strictness: 'warn_only' },
  });
  await activeDb.collection('quizzes/ROOM01/questions').doc('q1').set({
    text: '2 + 2 = ?',
    options: ['3', '4', '5', '6'],
    timer: 30,
    sort_index: 0,
  });
  await activeDb.collection('quizzes/ROOM01/answerKeys').doc('q1').set({
    correct_option_index: 1,
  });

  // 1) g1 joins with nonceA + sessionToken
  const j1Res = await joinRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/join', {
      method: 'POST',
      headers: { Authorization: 'Bearer g1-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        quizId: 'ROOM01',
        name: 'Alice',
        sessionToken: 'sess_tok_g1_abc',
        sessionNonce: 'nonce_tab_alpha_1',
      }),
    }),
  );
  assert.equal(j1Res.status, 200);
  const j1 = await j1Res.json();
  assert.equal(j1.sessionNonce, 'nonce_tab_alpha_1');

  // 2) g1 joins from tab B with nonceB -> records SESSION_SUPERSEDED (+3)
  const j2Res = await joinRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/join', {
      method: 'POST',
      headers: { Authorization: 'Bearer g1-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        quizId: 'ROOM01',
        sessionNonce: 'nonce_tab_beta_2',
      }),
    }),
  );
  assert.equal(j2Res.status, 200);
  const j2 = await j2Res.json();
  assert.equal(j2.sessionSuperseded, true);
  assert.equal(j2.sessionNonce, 'nonce_tab_beta_2');

  // 3) g1 submits from stale tab A with nonceA -> 409 SESSION_SUPERSEDED
  const now = Date.now();
  const payload = canonicalSubmissionPayload({
    quizId: 'ROOM01',
    questionId: 'q1',
    selectedOption: 1,
    nonce: 'sub_nonce_1234',
    clientTime: now,
  });
  const sig = await hmacHex(submissionKey('sess_tok_g1_abc', 'g1', 'ROOM01'), payload);

  const staleSubRes = await submitRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/submit', {
      method: 'POST',
      headers: { Authorization: 'Bearer g1-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        quizId: 'ROOM01',
        questionId: 'q1',
        selectedOption: 1,
        nonce: 'sub_nonce_1234',
        clientTime: now,
        signature: sig,
        sessionNonce: 'nonce_tab_alpha_1',
      }),
    }),
  );
  assert.equal(staleSubRes.status, 409);
  const staleSub = await staleSubRes.json();
  assert.equal(staleSub.code, 'SESSION_SUPERSEDED');

  // 4) Backwards compatibility: omitting sessionNonce still succeeds
  const legacySubRes = await submitRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/submit', {
      method: 'POST',
      headers: { Authorization: 'Bearer g1-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        quizId: 'ROOM01',
        questionId: 'q1',
        selectedOption: 1,
        nonce: 'sub_nonce_1234',
        clientTime: now,
        signature: sig,
      }),
    }),
  );
  assert.equal(legacySubRes.status, 200);

  // 5) Anomaly with stale nonce returns 409 SESSION_SUPERSEDED
  const staleAnomRes = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer g1-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        quizId: 'ROOM01',
        eventType: 'HIDDEN_START',
        sessionNonce: 'nonce_tab_alpha_1',
      }),
    }),
  );
  assert.equal(staleAnomRes.status, 409);
  assert.equal((await staleAnomRes.json()).code, 'SESSION_SUPERSEDED');

  // 6) Join g2, trigger room-wide outage guard across 2/2 unique UIDs in 10s
  await joinRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/join', {
      method: 'POST',
      headers: { Authorization: 'Bearer g2-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'ROOM01', name: 'Bob', sessionNonce: 'nonce_g2_123456' }),
    }),
  );
  await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer g1-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'ROOM01', eventType: 'PAGE_HIDE', sessionNonce: 'nonce_tab_beta_2' }),
    }),
  );
  const g2HideRes = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer g2-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'ROOM01', eventType: 'PAGE_HIDE', sessionNonce: 'nonce_g2_123456' }),
    }),
  );
  const g2Hide = await g2HideRes.json();
  assert.equal(g2Hide.outageGuardActive, true);
  assert.equal(g2Hide.outageNewlyActivated, true);

  // 7) POST /api/battle/invalidate checks role, creator ownership, rationale length, and writes audit logs
  const gladInv = await invalidateRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/invalidate', {
      method: 'POST',
      headers: { Authorization: 'Bearer g1-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'ROOM01', participantUid: 'g1', rationale: 'Long enough valid rationale' }),
    }),
  );
  assert.equal(gladInv.status, 401);

  const nonCreatorInv = await invalidateRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/invalidate', {
      method: 'POST',
      headers: { Authorization: 'Bearer other-cmd-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'ROOM01', participantUid: 'g1', rationale: 'Long enough valid rationale' }),
    }),
  );
  assert.equal(nonCreatorInv.status, 403);

  const shortRatInv = await invalidateRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/invalidate', {
      method: 'POST',
      headers: { Authorization: 'Bearer cmd-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'ROOM01', participantUid: 'g1', rationale: 'too short' }),
    }),
  );
  assert.equal(shortRatInv.status, 400);

  const okInv = await invalidateRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/invalidate', {
      method: 'POST',
      headers: { Authorization: 'Bearer cmd-tok', 'content-type': 'application/json' },
      body: JSON.stringify({
        quizId: 'ROOM01',
        participantUid: 'g1',
        rationale: 'Verified second tab opened during proctored window.',
      }),
    }),
  );
  assert.equal(okInv.status, 200);
  const okInvBody = await okInv.json();
  assert.equal(okInvBody.integrityStatus, 'COMMANDER_INVALIDATED');
  assert.equal(okInvBody.status, 'flagged');

  // Verify audit logs written
  const battleLogs = [...activeDb.docs.entries()].filter(([k]) => k.startsWith('battle_logs/'));
  const secLogs = [...activeDb.docs.entries()].filter(([k]) => k.startsWith('security_logs/'));
  assert.ok(battleLogs.some(([, v]) => (v.metadata as Record<string, unknown> | null)?.action === 'commander_invalidated'));
  assert.ok(secLogs.some(([, v]) => (v.metadata as Record<string, unknown> | null)?.action === 'commander_invalidated'));

  // 8) GET /api/battle/[quizId]/analysis: creator sees forensics + timelines; gladiator does NOT see others or forensics
  const cmdAnalysisRes = await analysisRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/ROOM01/analysis', {
      headers: { Authorization: 'Bearer cmd-tok' },
    }),
    { params: Promise.resolve({ quizId: 'ROOM01' }) },
  );
  assert.equal(cmdAnalysisRes.status, 200);
  const cmdAnalysis = await cmdAnalysisRes.json();
  assert.equal(cmdAnalysis.canManageIntegrity, true);
  assert.ok(cmdAnalysis.forensics);
  assert.equal(cmdAnalysis.forensics.advisory, true);
  assert.ok(Array.isArray(cmdAnalysis.integritySummary.g1.events));
  assert.equal(cmdAnalysis.integritySummary.g1.integrityStatus, 'COMMANDER_INVALIDATED');
  assert.ok(cmdAnalysis.integritySummary.g2);

  const gladAnalysisRes = await analysisRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/ROOM01/analysis', {
      headers: { Authorization: 'Bearer g2-tok' },
    }),
    { params: Promise.resolve({ quizId: 'ROOM01' }) },
  );
  assert.equal(gladAnalysisRes.status, 200);
  const gladAnalysis = await gladAnalysisRes.json();
  assert.equal(gladAnalysis.canManageIntegrity, false);
  assert.equal(gladAnalysis.forensics, undefined);
  assert.equal(gladAnalysis.integritySummary.g1, undefined);
  assert.equal(gladAnalysis.integritySummary.g2.events, undefined);
});
