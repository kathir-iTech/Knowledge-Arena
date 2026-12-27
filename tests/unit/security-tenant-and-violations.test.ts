import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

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

  constructor(store: InMemoryFirestore, path: string) {
    this.store = store;
    this.path = path;
  }

  doc(id?: string): MockDocRef {
    const docId = id ?? `auto_${++this.store.autoSeq}`;
    return new MockDocRef(this.store, `${this.path}/${docId}`);
  }

  async add(data: Record<string, unknown>): Promise<MockDocRef> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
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
      get: (ref: MockDocRef) => Promise<MockSnap>;
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      update: (ref: MockDocRef, patch: Record<string, unknown>) => void;
      delete: (ref: MockDocRef) => void;
    }) => Promise<T>,
  ): Promise<T> {
    const staged: Array<() => Promise<void>> = [];
    const tx = {
      get: (ref: MockDocRef) => ref.get(),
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
const createdUsers: Array<{ uid: string; email: string; role?: string }> = [];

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
  async createUser(input: { email: string; password: string; displayName: string }) {
    if (createdUsers.some((u) => u.email === input.email)) {
      throw Object.assign(new Error('EMAIL_EXISTS'), { code: 'auth/email-already-exists' });
    }
    const uid = `u_${createdUsers.length + 1}`;
    createdUsers.push({ uid, email: input.email });
    return { uid, email: input.email, displayName: input.displayName };
  },
  async setCustomUserClaims(uid: string, claims: { role?: string }) {
    const user = createdUsers.find((u) => u.uid === uid);
    if (user) user.role = claims.role;
  },
  async deleteUser(uid: string) {
    const idx = createdUsers.findIndex((u) => u.uid === uid);
    if (idx >= 0) createdUsers.splice(idx, 1);
  },
};

(globalThis as Record<string, unknown>).__firebaseDb = dbProxy;
(globalThis as Record<string, unknown>).__firebaseAuth = authProxy;

const battleServerMod = await import('@/lib/battle-server');
const anomalyRoute = await import('@/app/api/battle/anomaly/route');
const activateInviteRoute = await import('@/app/api/auth/activate-invite/route');

function resetState() {
  activeDb = new InMemoryFirestore();
  activeTokens.clear();
  createdUsers.length = 0;
}

test('extractEmailDomain and canGladiatorAccessArena enforce multi-tenant domain lock and target_uid privacy', () => {
  assert.equal(battleServerMod.extractEmailDomain('Alice@College-A.EDU '), 'college-a.edu');
  assert.equal(battleServerMod.extractEmailDomain('bad@a@b.com'), '');
  assert.equal(battleServerMod.extractEmailDomain('@college.edu'), '');

  // Open arena allows everyone
  assert.equal(
    battleServerMod.canGladiatorAccessArena({ created_by: 'cmd1', allowed_gladiator_domain: null }, 'g1', 'a@gmail.com').allowed,
    true,
  );

  // Domain-locked arena blocks other domains and allows matching domain or creator
  const locked = { created_by: 'cmdA', allowed_gladiator_domain: 'college-a.edu' };
  assert.equal(battleServerMod.canGladiatorAccessArena(locked, 'gA', 'student@college-a.edu').allowed, true);
  assert.equal(battleServerMod.canGladiatorAccessArena(locked, 'cmdA', 'prof@other.edu').allowed, true);
  assert.equal(battleServerMod.canGladiatorAccessArena(locked, 'gB', 'student@college-b.edu').allowed, false);
  assert.equal(battleServerMod.canGladiatorAccessArena(locked, 'gC', 'student@evilcollege-a.edu').allowed, false);

  // Private spaced-repetition target_uid arena blocks every other student
  const privateArena = { created_by: 'system', target_uid: 'g1', allowed_gladiator_domain: null };
  assert.equal(battleServerMod.canGladiatorAccessArena(privateArena, 'g1', 'g1@gmail.com').allowed, true);
  assert.equal(battleServerMod.canGladiatorAccessArena(privateArena, 'g2', 'g2@gmail.com').allowed, false);
});

test('resolveViolationOutcome maps warn_only and auto_flag thresholds deterministically', () => {
  assert.deepEqual(battleServerMod.resolveViolationOutcome('warn_only', 1), {
    action: 'warn',
    status: 'playing',
  });
  assert.deepEqual(battleServerMod.resolveViolationOutcome('warn_only', 2), {
    action: 'block',
    status: 'blocked',
  });
  assert.deepEqual(battleServerMod.resolveViolationOutcome('auto_flag', 1), {
    action: 'warn',
    status: 'playing',
  });
  assert.deepEqual(battleServerMod.resolveViolationOutcome('auto_flag', 2), {
    action: 'flag',
    status: 'flagged',
  });
});

test('POST /api/battle/anomaly enforces non-blocking visibility risk budget, ignores legacy strikes, and never auto-blocks', async () => {
  resetState();
  activeTokens.set('glad-tok', { uid: 'g1', email: 'g1@college.edu', role: 'gladiator' });
  await activeDb.collection('users').doc('g1').set({ role: 'gladiator', email: 'g1@college.edu' });

  // Setup live arena
  await activeDb.collection('quizzes').doc('QWARN1').set({ status: 'live', created_by: 'cmd1', participantCount: 10 });
  await activeDb.collection('quizzes/QWARN1/config').doc('settings').set({
    governance_config: { anti_cheat_strictness: 'warn_only' },
  });
  await activeDb.collection('quizzes/QWARN1/participants').doc('g1').set({
    user_id: 'g1',
    status: 'playing',
    violations_count: 0,
  });

  // Invalid kind -> 400
  const badRes = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'QWARN1', kind: 'invalid_kind' }),
    }),
  );
  assert.equal(badRes.status, 400);

  // Legacy noisy strike kinds are ignored cleanly without kicking or scoring
  const legacyRes = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'QWARN1', kind: 'window_blur', questionId: 'q1' }),
    }),
  );
  assert.equal(legacyRes.status, 200);
  const legacy = await legacyRes.json();
  assert.equal(legacy.ignored, true);
  assert.equal(legacy.action, 'none');

  // HIDDEN_START followed by >15s HIDDEN_END scores +3 (non-blocking, status stays playing)
  const startRes = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'QWARN1', eventType: 'HIDDEN_START', questionId: 'q1' }),
    }),
  );
  assert.equal(startRes.status, 200);

  await activeDb.collection('quizzes/QWARN1/participants').doc('g1').update({
    integrity_state: {
      riskScore: 0,
      status: 'ACTIVE',
      lastScoredAtMs: null,
      hiddenAtMs: Date.now() - 20_000,
      events: [],
    },
  });
  const end1Res = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'QWARN1', eventType: 'HIDDEN_END', questionId: 'q1' }),
    }),
  );
  const end1 = await end1Res.json();
  assert.equal(end1.riskScore, 3);
  assert.equal(end1.integrityStatus, 'ACTIVE');
  assert.equal(end1.status, 'playing');

  // Immediate repeat within 30s cooldown logs cooledDown=true and adds +0
  await activeDb.collection('quizzes/QWARN1/participants').doc('g1').update({
    integrity_state: {
      riskScore: 3,
      status: 'ACTIVE',
      lastScoredAtMs: Date.now() - 5_000,
      hiddenAtMs: Date.now() - 20_000,
      events: [],
    },
  });
  const cooledRes = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'QWARN1', eventType: 'HIDDEN_END' }),
    }),
  );
  const cooled = await cooledRes.json();
  assert.equal(cooled.cooledDown, true);
  assert.equal(cooled.riskScore, 3);
  assert.equal(cooled.status, 'playing');

  // After 30s cooldown, another >15s hide reaches riskScore=6 -> HIGH_RISK_RED mapped to flagged (NEVER blocked)
  await activeDb.collection('quizzes/QWARN1/participants').doc('g1').update({
    integrity_state: {
      riskScore: 3,
      status: 'ACTIVE',
      lastScoredAtMs: Date.now() - 35_000,
      hiddenAtMs: Date.now() - 20_000,
      events: [],
    },
  });
  const end2Res = await anomalyRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/battle/anomaly', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ quizId: 'QWARN1', eventType: 'HIDDEN_END' }),
    }),
  );
  const end2 = await end2Res.json();
  assert.equal(end2.riskScore, 6);
  assert.equal(end2.integrityStatus, 'HIGH_RISK_RED');
  assert.equal(end2.status, 'flagged');
  assert.notEqual(end2.status, 'blocked');
});

test('POST /api/auth/activate-invite fails closed on missing expiresAt, enforces domain lock, and stores invitedBy', async () => {
  resetState();
  // Missing expiresAt must fail closed (403)
  await activeDb.collection('invite_codes').doc('NOEXP123').set({
    label: 'Bad Invite',
    institutionDomain: 'college-a.edu',
    maxUses: 10,
    usedCount: 0,
    revoked: false,
    createdBy: 'cmdA',
  });
  const noExpRes = await activateInviteRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/auth/activate-invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.10' },
      body: JSON.stringify({
        code: 'NOEXP123',
        name: 'Alice Student',
        email: 'alice@college-a.edu',
        password: 'StrongPassword123!',
      }),
    }),
  );
  assert.equal(noExpRes.status, 403);

  // Valid invite enforces domain and stores invitedBy + gladiator role
  await activeDb.collection('invite_codes').doc('VALID123').set({
    label: 'CS101',
    institutionDomain: 'college-a.edu',
    maxUses: 5,
    usedCount: 0,
    expiresAt: Date.now() + 3600_000,
    revoked: false,
    createdBy: 'cmdA',
  });

  const wrongDomainRes = await activateInviteRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/auth/activate-invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.11' },
      body: JSON.stringify({
        code: 'VALID123',
        name: 'Bob Other',
        email: 'bob@college-b.edu',
        password: 'StrongPassword123!',
      }),
    }),
  );
  assert.equal(wrongDomainRes.status, 403);

  const okRes = await activateInviteRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/auth/activate-invite', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '203.0.113.12' },
      body: JSON.stringify({
        code: 'VALID123',
        name: 'Alice Student',
        email: 'alice@college-a.edu',
        password: 'StrongPassword123!',
      }),
    }),
  );
  assert.equal(okRes.status, 201);
  assert.equal(createdUsers[0]?.role, 'gladiator');
  const savedUser = await activeDb.collection('users').doc(createdUsers[0].uid).get();
  assert.equal(savedUser.data()?.invitedBy, 'cmdA');
  assert.equal(savedUser.data()?.institution_domain, 'college-a.edu');
});
