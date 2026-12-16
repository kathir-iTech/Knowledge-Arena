import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';

interface MockSnap {
  id: string;
  exists: boolean;
  ref: MockDocRef;
  data: () => Record<string, unknown> | undefined;
}

class MockDocRef {
  readonly id: string;
  readonly path: string;
  readonly parent: MockCollectionRef;
  private readonly store: InMemoryFirestore;

  constructor(store: InMemoryFirestore, docPath: string) {
    this.store = store;
    this.path = docPath;
    const parts = docPath.split('/');
    this.id = parts[parts.length - 1] ?? '';
    const parentPath = parts.slice(0, -1).join('/');
    this.parent = new MockCollectionRef(store, parentPath);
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
      data: () => (raw ? structuredCloneIfSafe(raw) : undefined),
    };
  }

  async set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (opts?.merge && this.store.docs.has(this.path)) {
      const prev = this.store.docs.get(this.path)!;
      this.store.docs.set(this.path, { ...prev, ...data });
    } else {
      this.store.docs.set(this.path, { ...data });
    }
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    const prev = this.store.docs.get(this.path);
    if (!prev) {
      throw new Error(`NOT_FOUND: ${this.path}`);
    }
    this.store.docs.set(this.path, { ...prev, ...patch });
  }

  async delete(): Promise<void> {
    this.store.docs.delete(this.path);
  }
}

interface FilterClause {
  field: string;
  op: string;
  value: unknown;
}

class MockQuery {
  protected readonly store: InMemoryFirestore;
  protected readonly collectionName: string;
  protected readonly isGroup: boolean;
  protected readonly filters: FilterClause[];
  protected readonly maxLimit: number | null;

  constructor(
    store: InMemoryFirestore,
    collectionName: string,
    isGroup: boolean,
    filters: FilterClause[] = [],
    maxLimit: number | null = null,
  ) {
    this.store = store;
    this.collectionName = collectionName;
    this.isGroup = isGroup;
    this.filters = filters;
    this.maxLimit = maxLimit;
  }

  where(field: string, op: string, value: unknown): MockQuery {
    return new MockQuery(
      this.store,
      this.collectionName,
      this.isGroup,
      [...this.filters, { field, op, value }],
      this.maxLimit,
    );
  }

  orderBy(): MockQuery {
    return this;
  }

  limit(n: number): MockQuery {
    return new MockQuery(this.store, this.collectionName, this.isGroup, this.filters, n);
  }

  async get(): Promise<{ empty: boolean; size: number; docs: MockSnap[] }> {
    if (this.isGroup && this.filters.length > 0 && this.store.failCollectionGroupWhere) {
      throw new Error('FAILED_PRECONDITION: missing collectionGroup index');
    }

    const prefix = `${this.collectionName}/`;
    const matched: MockSnap[] = [];

    for (const [docPath, raw] of this.store.docs.entries()) {
      const parts = docPath.split('/');
      if (this.isGroup) {
        if (parts.length < 2 || parts[parts.length - 2] !== this.collectionName) continue;
      } else {
        if (!docPath.startsWith(prefix)) continue;
        const remainder = docPath.slice(prefix.length);
        if (remainder.includes('/')) continue;
      }

      if (!matchesFilters(raw, this.filters)) continue;
      const ref = new MockDocRef(this.store, docPath);
      matched.push({
        id: ref.id,
        exists: true,
        ref,
        data: () => structuredCloneIfSafe(raw),
      });
    }

    const sliced = this.maxLimit !== null ? matched.slice(0, this.maxLimit) : matched;
    return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
  }
}

class MockCollectionRef extends MockQuery {
  readonly id: string;
  readonly parent: MockDocRef | null;

  constructor(store: InMemoryFirestore, colPath: string) {
    super(store, colPath, false);
    const parts = colPath.split('/');
    this.id = parts[parts.length - 1] ?? '';
    this.parent = parts.length >= 2 ? new MockDocRef(store, parts.slice(0, -1).join('/')) : null;
  }

  doc(id?: string): MockDocRef {
    const docId = id ?? `auto_${++this.store.autoSeq}`;
    return new MockDocRef(this.store, `${this.collectionName}/${docId}`);
  }

  async add(data: Record<string, unknown>): Promise<MockDocRef> {
    if (this.store.onAdd) {
      const override = this.store.onAdd(this.collectionName, data);
      if (override !== undefined) {
        return override;
      }
    }
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

function structuredCloneIfSafe(obj: Record<string, unknown>): Record<string, unknown> {
  return { ...obj };
}

function matchesFilters(docData: Record<string, unknown>, filters: FilterClause[]): boolean {
  for (const f of filters) {
    const val = docData[f.field];
    if (f.op === '==') {
      if (val !== f.value) return false;
    } else if (f.op === '>=') {
      const num =
        typeof val === 'number'
          ? val
          : val && typeof (val as { toMillis?: () => number }).toMillis === 'function'
            ? (val as { toMillis: () => number }).toMillis()
            : Number.NaN;
      if (!Number.isFinite(num) || num < Number(f.value)) return false;
    } else if (f.op === 'in' && Array.isArray(f.value)) {
      if (!f.value.includes(val)) return false;
    }
  }
  return true;
}

class InMemoryFirestore {
  readonly docs = new Map<string, Record<string, unknown>>();
  autoSeq = 0;
  failCollectionGroupWhere = false;
  onAdd: ((collectionPath: string, data: Record<string, unknown>) => Promise<MockDocRef> | undefined) | null = null;

  collection(path: string): MockCollectionRef {
    return new MockCollectionRef(this, path);
  }

  collectionGroup(name: string): MockQuery {
    return new MockQuery(this, name, true);
  }

  async getAll(...refs: MockDocRef[]): Promise<MockSnap[]> {
    return Promise.all(refs.map((r) => r.get()));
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
    for (const op of staged) {
      await op();
    }
    return result;
  }
}

let activeDb = new InMemoryFirestore();
const activeTokens = new Map<string, { uid: string; email?: string; role?: string; iat?: number }>();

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
      iat: entry.iat ?? Math.floor(Date.now() / 1000),
    };
  },
  async verifySessionCookie() {
    throw new Error('auth/invalid-session-cookie');
  },
};

(globalThis as Record<string, unknown>).__firebaseDb = dbProxy;
(globalThis as Record<string, unknown>).__firebaseAuth = authProxy;

const securityLogMod = await import('@/lib/security-log');
const spacedRepMod = await import('@/app/api/cron/spaced-repetition/route');
const translateMod = await import('@/app/api/quiz/translate/route');
const runtimeMod = await import('@/ai/runtime');
const keyResolverMod = await import('@/ai/key-resolver');

function resetEnvironment() {
  activeDb = new InMemoryFirestore();
  activeTokens.clear();
  securityLogMod.resetSecurityLogThrottleForTest();
  runtimeMod.clearAiPlatformConfigCache();
  keyResolverMod._resetKeyResolverForTesting();
}

// ---------------------------------------------------------------------------
// 1. security-log.ts hardening
// ---------------------------------------------------------------------------

test('security-log pure helpers detect DEADLINE_EXCEEDED/transient errors and format concisely', () => {
  assert.equal(securityLogMod.SECURITY_LOG_WRITE_TIMEOUT_MS > 0, true);

  assert.equal(securityLogMod.isDeadlineExceededError({ code: 4, message: 'Deadline exceeded' }), true);
  assert.equal(securityLogMod.isDeadlineExceededError({ code: 'DEADLINE_EXCEEDED' }), true);
  assert.equal(securityLogMod.isDeadlineExceededError(new Error('4 DEADLINE_EXCEEDED: timed out')), true);
  assert.equal(securityLogMod.isDeadlineExceededError(new Error('PERMISSION_DENIED')), false);

  assert.equal(securityLogMod.isTransientSecurityLogError({ code: 14, message: 'UNAVAILABLE' }), true);
  assert.equal(securityLogMod.isTransientSecurityLogError({ code: 4, details: 'Deadline exceeded' }), true);
  assert.equal(securityLogMod.isTransientSecurityLogError(new Error('invalid argument')), false);

  const longMultiline = new Error('Line one\n   Line two\t' + 'x'.repeat(300));
  const formatted = securityLogMod.formatSecurityLogError(longMultiline);
  assert.ok(!formatted.includes('\n'));
  assert.ok(formatted.length <= 200);
});

test('withWriteTimeout resolves fast operations and rejects stalled ones with DEADLINE_EXCEEDED', async () => {
  const fast = await securityLogMod.withWriteTimeout(Promise.resolve('ok'), 200);
  assert.equal(fast, 'ok');

  let lateRejectCaught = false;
  const neverSettles = new Promise<string>((_resolve, reject) => {
    setTimeout(() => {
      lateRejectCaught = true;
      reject(new Error('DEADLINE_EXCEEDED: late failure'));
    }, 60);
  });

  await assert.rejects(
    securityLogMod.withWriteTimeout(neverSettles, 15),
    /DEADLINE_EXCEEDED/,
  );

  // Allow late rejection timer to fire and verify no unhandledRejection escapes.
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(lateRejectCaught, true);
});

test('recordSecurityEvent warns concisely on DEADLINE_EXCEEDED and bounds hanging writes without throwing', async () => {
  resetEnvironment();

  const warns: string[] = [];
  const errors: string[] = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(' '));

  try {
    // Normal write succeeds
    await securityLogMod.recordSecurityEvent({
      event: 'login_success',
      actor: 'user-1',
      detail: 'ok',
    });
    const logsSnap = await activeDb.collection('security_logs').get();
    assert.equal(logsSnap.size, 1);
    assert.equal(warns.length, 0);
    assert.equal(errors.length, 0);

    // Explicit gRPC DEADLINE_EXCEEDED -> concise console.warn, no console.error, no throw
    activeDb.onAdd = () => Promise.reject(Object.assign(new Error('4 DEADLINE_EXCEEDED: Deadline exceeded'), { code: 4 }));
    await securityLogMod.recordSecurityEvent({
      event: 'login_failed',
      actor: 'user-2',
      detail: 'bad_pass',
    });
    assert.equal(warns.length, 1);
    assert.match(warns[0], /\[SecurityLog\] transient write failure \(login_failed\):.*DEADLINE_EXCEEDED/);
    assert.equal(errors.length, 0);

    // Hanging Firestore RPC -> bounded timeout triggers concise console.warn
    activeDb.onAdd = () => new Promise(() => {});
    const started = Date.now();
    await securityLogMod.recordSecurityEvent(
      { event: 'rate_limited', actor: 'user-3', detail: 'burst' },
      { timeoutMs: 25 },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `Expected bounded timeout, took ${elapsed}ms`);
    assert.equal(warns.length, 2);
    assert.match(warns[1], /transient write failure \(rate_limited\):.*timed out/);
    assert.equal(errors.length, 0);

    // Non-transient error -> concise console.error, still never throws
    activeDb.onAdd = () => Promise.reject(new Error('PERMISSION_DENIED: missing role'));
    await securityLogMod.recordSecurityEvent({
      event: 'invalid_token',
      actor: 'user-4',
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0], /\[SecurityLog\] write failed \(invalid_token\): PERMISSION_DENIED/);

    // Throttled fire-and-forget never leaks unhandled rejection
    activeDb.onAdd = () => Promise.reject(Object.assign(new Error('DEADLINE_EXCEEDED'), { code: 4 }));
    securityLogMod.logSecurityEventThrottled('throttle-key-1', {
      event: 'unauthorized_access',
      actor: 'user-5',
    });
    securityLogMod.logSecurityEventThrottled('throttle-key-1', {
      event: 'unauthorized_access',
      actor: 'user-5',
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(warns.length, 3);
  } finally {
    console.warn = origWarn;
    console.error = origError;
  }
});

// ---------------------------------------------------------------------------
// 2. /api/cron/spaced-repetition
// ---------------------------------------------------------------------------

test('GET /api/cron/spaced-repetition enforces CRON_SECRET and platform_settings opt-out', async () => {
  resetEnvironment();
  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'cron-secret-test';

  try {
    const unauthRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition'),
    );
    assert.equal(unauthRes.status, 401);

    const wrongRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer wrong' },
      }),
    );
    assert.equal(wrongRes.status, 401);

    // Opt-out via platform_settings/global
    await activeDb.collection('platform_settings').doc('global').set({
      spacedRepetitionEnabled: false,
    });
    const optedOutRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(optedOutRes.status, 200);
    const optedOutJson = await optedOutRes.json();
    assert.equal(optedOutJson.ok, true);
    assert.equal(optedOutJson.skipped, 'disabled_by_settings');
    assert.deepEqual(optedOutJson.created, []);
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});

test('GET /api/cron/spaced-repetition fails gracefully when question_bank is empty or no eligible gladiators exist', async () => {
  resetEnvironment();
  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'cron-secret-test';

  try {
    const now = Date.now();
    // Stale (>30d), blocked, and commander participants should not qualify
    await activeDb.collection('quizzes/QOLD/participants').doc('glad-stale').set({
      user_id: 'glad-stale',
      status: 'finished',
      finished_at: now - 40 * 24 * 60 * 60 * 1000,
    });
    await activeDb.collection('quizzes/QBLK/participants').doc('glad-blocked').set({
      user_id: 'glad-blocked',
      status: 'blocked',
      finished_at: now - 1000,
    });
    await activeDb.collection('users').doc('cmd-1').set({ role: 'commander' });
    await activeDb.collection('quizzes/QCMD/participants').doc('cmd-1').set({
      user_id: 'cmd-1',
      status: 'finished',
      finished_at: now - 1000,
    });

    const noGladiatorsRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(noGladiatorsRes.status, 200);
    const noGladJson = await noGladiatorsRes.json();
    assert.equal(noGladJson.skipped, 'no_eligible_gladiators');

    // Add eligible gladiator, leave question_bank empty
    await activeDb.collection('users').doc('glad-1').set({ role: 'gladiator' });
    await activeDb.collection('quizzes/Q1/participants').doc('glad-1').set({
      user_id: 'glad-1',
      status: 'finished',
      score: 300,
      finished_at: now - 3600_000,
    });

    const emptyBankRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(emptyBankRes.status, 200);
    const emptyBankJson = await emptyBankRes.json();
    assert.equal(emptyBankJson.ok, true);
    assert.equal(emptyBankJson.skipped, 'question_bank_empty');
    assert.deepEqual(emptyBankJson.created, []);
    assert.equal((await activeDb.collection('quizzes').get()).size, 0);
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});

test('GET /api/cron/spaced-repetition creates up to MAX_PER_NIGHT=2 zero-AI practice quizzes and is idempotent per UTC day + UID', async () => {
  resetEnvironment();
  const prevSecret = process.env.CRON_SECRET;
  const prevFetch = globalThis.fetch;
  process.env.CRON_SECRET = 'cron-secret-test';
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('Zero-AI-quota cron must never call fetch/Gemini');
  }) as typeof fetch;

  try {
    // Also verify fallback when collectionGroup .where('finished_at'...) throws missing-index
    activeDb.failCollectionGroupWhere = true;

    const now = Date.now();
    const utcDay = new Date(now).toISOString().slice(0, 10);

    // Seed past quiz so weak-area category bias is exercised
    await activeDb.collection('quizzes').doc('OLDQ01').set({
      title: 'Thermodynamics Drill',
      category: 'Thermodynamics',
      status: 'finished',
      created_at: now - 7200_000,
    });

    for (const [idx, uid] of ['glad-1', 'glad-2', 'glad-3'].entries()) {
      await activeDb.collection('users').doc(uid).set({ role: 'gladiator' });
      await activeDb.collection('quizzes/OLDQ01/participants').doc(uid).set({
        user_id: uid,
        status: 'finished',
        score: 200 + idx * 100,
        finished_at: now - (idx + 1) * 1000,
      });
    }

    await activeDb.collection('question_bank').doc('qb-1').set({
      text: 'What does the First Law of Thermodynamics state?',
      options: ['Energy is conserved', 'Entropy decreases', 'Mass vanishes', 'Work is zero'],
      correctAnswerIndex: 0,
      category: 'Thermodynamics',
      difficulty: 'medium',
    });
    await activeDb.collection('question_bank').doc('qb-2').set({
      text: 'Which unit measures entropy?',
      options: ['J/K', 'Watt', 'Tesla', 'Ohm'],
      correctAnswerIndex: 0,
      category: 'Thermodynamics',
      difficulty: 'easy',
    });
    await activeDb.collection('question_bank').doc('qb-3').set({
      text: 'What is the SI unit of force?',
      options: ['Newton', 'Joule', 'Pascal', 'Volt'],
      correctAnswerIndex: 0,
      category: 'Mechanics',
      difficulty: 'easy',
    });

    // First run -> creates exactly 2 (MAX_PER_NIGHT) practice arenas
    const firstRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(firstRes.status, 200);
    const firstJson = await firstRes.json();
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.utcDay, utcDay);
    assert.equal(firstJson.created.length, 2);
    assert.deepEqual(firstJson.scheduled, ['glad-1', 'glad-2']);
    assert.equal(fetchCalls, 0);

    for (const item of firstJson.created as Array<{ quizId: string; uid: string; questionCount: number }>) {
      assert.equal(item.quizId.length, 6);
      assert.equal(item.questionCount, 3);
      const quizSnap = await activeDb.collection('quizzes').doc(item.quizId).get();
      assert.equal(quizSnap.exists, true);
      const quizData = quizSnap.data()!;
      assert.equal(quizData.source, 'spaced_repetition');
      assert.equal(quizData.tournamentId, null);
      assert.equal(quizData.status, 'waiting');
      assert.equal(quizData.battle_mode, 'independent');
      assert.equal(quizData.target_uid, item.uid);
      assert.equal(quizData.practice_date, utcDay);
      assert.equal(quizData.idempotency_key, `${utcDay}:${item.uid}`);

      const cfgSnap = await activeDb.collection(`quizzes/${item.quizId}/config`).doc('settings').get();
      assert.equal(cfgSnap.exists, true);

      const qSnap = await activeDb.collection(`quizzes/${item.quizId}/questions`).get();
      const akSnap = await activeDb.collection(`quizzes/${item.quizId}/answerKeys`).get();
      assert.equal(qSnap.size, 3);
      assert.equal(akSnap.size, 3);
      // Weak-area Thermodynamics items are prioritized first
      const firstQ = qSnap.docs.find((d) => d.data()?.sort_index === 0)?.data();
      assert.equal(firstQ?.category, 'Thermodynamics');
    }

    // Second run on the SAME UTC day -> idempotent, creates 0 new docs
    const secondRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(secondRes.status, 200);
    const secondJson = await secondRes.json();
    assert.equal(secondJson.ok, true);
    assert.equal(secondJson.created.length, 0);
    assert.deepEqual(secondJson.scheduled, []);
    assert.deepEqual(secondJson.skippedExisting, ['glad-1', 'glad-2']);
    assert.equal((await activeDb.collection('quizzes').get()).size, 3); // OLDQ01 + 2 created

    // Next UTC day -> creates fresh practice quizzes for the new UTC date
    const origNow = Date.now;
    const tomorrow = now + 24 * 60 * 60 * 1000;
    const tomorrowDay = new Date(tomorrow).toISOString().slice(0, 10);
    Date.now = () => tomorrow;
    try {
      const nextDayRes = await spacedRepMod.GET(
        new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
          headers: { Authorization: 'Bearer cron-secret-test' },
        }),
      );
      assert.equal(nextDayRes.status, 200);
      const nextDayJson = await nextDayRes.json();
      assert.equal(nextDayJson.utcDay, tomorrowDay);
      assert.equal(nextDayJson.created.length, 2);
      assert.equal((await activeDb.collection('quizzes').get()).size, 5);
    } finally {
      Date.now = origNow;
    }
  } finally {
    globalThis.fetch = prevFetch;
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});

test('GET /api/cron/spaced-repetition skips when all Gemini keys are cooling and respects remaining nightly quota', async () => {
  resetEnvironment();
  const prevSecret = process.env.CRON_SECRET;
  const prevKeys = process.env.GEMINI_API_KEYS;
  process.env.CRON_SECRET = 'cron-secret-test';
  process.env.GEMINI_API_KEYS = 'test-cooling-key-1234';
  keyResolverMod._resetKeyResolverForTesting();

  try {
    // 1) All keys in cooldown -> skips cleanly
    keyResolverMod.markKeyCooldown('test-cooling-key-1234', 60_000);
    const coolingRes = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(coolingRes.status, 200);
    assert.equal((await coolingRes.json()).skipped, 'all_keys_cooling');

    // 2) Remaining nightly quota: 1 already created today -> at most 1 more created
    delete process.env.GEMINI_API_KEYS;
    keyResolverMod._resetKeyResolverForTesting();

    const now = Date.now();
    const utcDay = new Date(now).toISOString().slice(0, 10);
    await activeDb.collection('quizzes').doc('PRE001').set({
      source: 'spaced_repetition',
      target_uid: 'glad-0',
      practice_date: utcDay,
      status: 'waiting',
      created_at: now - 1000,
    });
    for (const uid of ['glad-1', 'glad-2']) {
      await activeDb.collection('users').doc(uid).set({ role: 'gladiator' });
      await activeDb.collection('quizzes/OLDQ/participants').doc(uid).set({
        user_id: uid,
        status: 'finished',
        finished_at: now - 500,
      });
    }
    await activeDb.collection('question_bank').doc('qb-1').set({
      text: 'What is 2 + 2?',
      options: ['3', '4', '5', '6'],
      correctAnswerIndex: 1,
      category: 'Math',
      difficulty: 'easy',
    });

    const res = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.created.length, 1);
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
    if (prevKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevKeys;
  }
});

test('GET /api/cron/spaced-repetition stays O(day) and idempotent even when >200 historical spaced_repetition docs exist', async () => {
  resetEnvironment();
  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'cron-secret-test';

  try {
    const now = Date.now();
    const utcDay = new Date(now).toISOString().slice(0, 10);

    // Seed 220 historical spaced_repetition quizzes from previous UTC days
    for (let i = 0; i < 220; i++) {
      await activeDb.collection('quizzes').doc(`HIST${String(i).padStart(3, '0')}`).set({
        source: 'spaced_repetition',
        target_uid: `glad-${i % 10}`,
        practice_date: `2025-01-${String((i % 28) + 1).padStart(2, '0')}`,
        status: 'waiting',
        created_at: now - (i + 2) * 86_400_000,
      });
    }

    for (const uid of ['glad-1', 'glad-2']) {
      await activeDb.collection('users').doc(uid).set({ role: 'gladiator' });
      await activeDb.collection('quizzes/OLDQ/participants').doc(uid).set({
        user_id: uid,
        status: 'finished',
        finished_at: now - 1000,
      });
    }
    await activeDb.collection('question_bank').doc('qb-1').set({
      text: 'What is the chemical symbol for gold?',
      options: ['Au', 'Ag', 'Fe', 'Cu'],
      correctAnswerIndex: 0,
      category: 'Chemistry',
      difficulty: 'easy',
    });

    // Run 1: creates 2 quizzes for today despite >200 historical docs
    const run1 = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(run1.status, 200);
    const json1 = await run1.json();
    assert.equal(json1.utcDay, utcDay);
    assert.equal(json1.created.length, 2);

    // Run 2 on the same UTC day: still detects today's 2 docs past >200 historical docs
    const run2 = await spacedRepMod.GET(
      new NextRequest('https://quorena.app/api/cron/spaced-repetition', {
        headers: { Authorization: 'Bearer cron-secret-test' },
      }),
    );
    assert.equal(run2.status, 200);
    const json2 = await run2.json();
    assert.equal(json2.created.length, 0);
    assert.deepEqual(json2.skippedExisting, ['glad-1', 'glad-2']);
    assert.equal((await activeDb.collection('quizzes').get()).size, 222);
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});

// ---------------------------------------------------------------------------
// 3. /api/quiz/translate
// ---------------------------------------------------------------------------

test('POST /api/quiz/translate enforces role auth and input validation', async () => {
  resetEnvironment();

  // Unauthenticated
  const unauthRes = await translateMod.POST(
    new NextRequest('https://quorena.app/api/quiz/translate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questionId: 'q1', text: 'Hello', targetLang: 'es' }),
    }),
  );
  assert.equal(unauthRes.status, 401);

  // Gladiator forbidden
  activeTokens.set('glad-token', { uid: 'glad-1', role: 'gladiator' });
  await activeDb.collection('users').doc('glad-1').set({ role: 'gladiator' });
  const gladRes = await translateMod.POST(
    new NextRequest('https://quorena.app/api/quiz/translate', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-token', 'content-type': 'application/json' },
      body: JSON.stringify({ questionId: 'q1', text: 'Hello', targetLang: 'es' }),
    }),
  );
  assert.equal(gladRes.status, 401);

  // Commander with invalid fields
  activeTokens.set('cmd-token', { uid: 'cmd-1', role: 'commander' });
  await activeDb.collection('users').doc('cmd-1').set({ role: 'commander' });
  const badRes = await translateMod.POST(
    new NextRequest('https://quorena.app/api/quiz/translate', {
      method: 'POST',
      headers: { Authorization: 'Bearer cmd-token', 'content-type': 'application/json' },
      body: JSON.stringify({ questionId: 'q1', text: 'Hello', targetLang: 'not_a_lang!' }),
    }),
  );
  assert.equal(badRes.status, 400);
});

test('POST /api/quiz/translate translates via Gemini, caches in ai_translations/{hash}, preserves source question, and serves cache hits', async () => {
  resetEnvironment();
  const prevKeys = process.env.GEMINI_API_KEYS;
  const prevFetch = globalThis.fetch;
  process.env.GEMINI_API_KEYS = 'fake-gemini-key-123456';
  keyResolverMod._resetKeyResolverForTesting();

  let geminiCalls = 0;
  globalThis.fetch = (async () => {
    geminiCalls++;
    return new Response(
      JSON.stringify({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  text: JSON.stringify({
                    translated: '¿Cuál es la capital de Francia?',
                    translatedOptions: ['París', 'Berlín', 'Madrid', 'Roma'],
                  }),
                },
              ],
            },
            finishReason: 'STOP',
            index: 0,
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    activeTokens.set('cmd-token', { uid: 'cmd-1', role: 'commander' });
    await activeDb.collection('users').doc('cmd-1').set({ role: 'commander' });

    const sourceQuestion = {
      text: 'What is the capital of France?',
      options: ['Paris', 'Berlin', 'Madrid', 'Rome'],
      timer: 30,
      sort_index: 0,
    };
    await activeDb.collection('quizzes/QUIZ01/questions').doc('q-1').set(sourceQuestion);

    // Cache miss -> invokes Gemini and caches derived translation
    const res1 = await translateMod.POST(
      new NextRequest('https://quorena.app/api/quiz/translate', {
        method: 'POST',
        headers: { Authorization: 'Bearer cmd-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          questionId: 'q-1',
          text: sourceQuestion.text,
          options: sourceQuestion.options,
          targetLang: 'es',
        }),
      }),
    );
    assert.equal(res1.status, 200);
    const json1 = await res1.json();
    assert.equal(json1.translated, '¿Cuál es la capital de Francia?');
    assert.deepEqual(json1.translatedOptions, ['París', 'Berlín', 'Madrid', 'Roma']);
    assert.equal(json1.cached, false);
    assert.equal(json1.targetLang, 'es');
    assert.equal(geminiCalls, 1);

    const expectedHash = createHash('sha256')
      .update(`q-1||${sourceQuestion.text}||${sourceQuestion.options.join('\u0000')}||es`)
      .digest('hex');
    assert.equal(json1.hash, expectedHash);

    // Verify derived translation stored in ai_translations/{hash}
    const cachedDoc = await activeDb.collection('ai_translations').doc(expectedHash).get();
    assert.equal(cachedDoc.exists, true);
    assert.equal(cachedDoc.data()?.translated, '¿Cuál es la capital de Francia?');
    assert.equal(cachedDoc.data()?.sourceText, sourceQuestion.text);

    // Verify source question was NEVER mutated
    const srcSnap = await activeDb.collection('quizzes/QUIZ01/questions').doc('q-1').get();
    assert.deepEqual(srcSnap.data(), sourceQuestion);

    // Verify ai_log recorded
    const aiLogsSnap = await activeDb.collection('ai_logs').get();
    assert.equal(aiLogsSnap.size, 1);
    assert.equal(aiLogsSnap.docs[0]?.data()?.success, true);

    // Cache hit -> zero extra Gemini calls
    const res2 = await translateMod.POST(
      new NextRequest('https://quorena.app/api/quiz/translate', {
        method: 'POST',
        headers: { Authorization: 'Bearer cmd-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          questionId: 'q-1',
          text: sourceQuestion.text,
          options: sourceQuestion.options,
          targetLang: 'es',
        }),
      }),
    );
    assert.equal(res2.status, 200);
    const json2 = await res2.json();
    assert.equal(json2.cached, true);
    assert.equal(json2.translated, '¿Cuál es la capital de Francia?');
    assert.equal(geminiCalls, 1);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevKeys;
  }
});

test('POST /api/quiz/translate maps missing key (503), AI disabled (403), quota exhaustion (429), and rate limit (429) via mapAiRouteError', async () => {
  resetEnvironment();
  const keyEnvNames = [
    'GEMINI_API_KEYS',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GENAI_API_KEY',
  ] as const;
  const savedKeys = Object.fromEntries(keyEnvNames.map((k) => [k, process.env[k]]));
  const prevFetch = globalThis.fetch;

  try {
    activeTokens.set('exec-token', { uid: 'exec-1', role: 'executive' });
    await activeDb.collection('users').doc('exec-1').set({ role: 'executive' });

    // 1) Missing API key -> 503 GEMINI_API_KEY_MISSING
    for (const k of keyEnvNames) delete process.env[k];
    keyResolverMod._resetKeyResolverForTesting();

    const missingKeyRes = await translateMod.POST(
      new NextRequest('https://quorena.app/api/quiz/translate', {
        method: 'POST',
        headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
        body: JSON.stringify({ questionId: 'q-miss', text: 'What is ATP?', targetLang: 'fr' }),
      }),
    );
    assert.equal(missingKeyRes.status, 503);
    assert.equal((await missingKeyRes.json()).code, 'GEMINI_API_KEY_MISSING');

    // 2) AI disabled in platform_settings -> 403
    process.env.GEMINI_API_KEYS = 'fake-gemini-key-123456';
    keyResolverMod._resetKeyResolverForTesting();
    runtimeMod.clearAiPlatformConfigCache();
    await activeDb.collection('platform_settings').doc('global').set({ ai: { enabled: false } });

    const disabledRes = await translateMod.POST(
      new NextRequest('https://quorena.app/api/quiz/translate', {
        method: 'POST',
        headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
        body: JSON.stringify({ questionId: 'q-dis', text: 'What is ATP?', targetLang: 'fr' }),
      }),
    );
    assert.equal(disabledRes.status, 403);

    // 3) Quota exhaustion -> 429 with Retry-After
    runtimeMod.clearAiPlatformConfigCache();
    await activeDb.collection('platform_settings').doc('global').set({ ai: { enabled: true } });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded',
            details: [{ retryDelay: '45s' }],
          },
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    const quotaRes = await translateMod.POST(
      new NextRequest('https://quorena.app/api/quiz/translate', {
        method: 'POST',
        headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
        body: JSON.stringify({ questionId: 'q-quota', text: 'What is ATP?', targetLang: 'fr' }),
      }),
    );
    assert.equal(quotaRes.status, 429);
    assert.ok(Number(quotaRes.headers.get('Retry-After')) > 0);

    // 4) Per-user rate limit exceeded -> 429
    const windowStart = Math.floor(Date.now() / 60000) * 60000;
    await activeDb.collection('rate_limits').doc('ai:translate:exec-1').set({
      windowStart,
      count: 10,
      expiresAt: windowStart + 60000,
    });
    const rlRes = await translateMod.POST(
      new NextRequest('https://quorena.app/api/quiz/translate', {
        method: 'POST',
        headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
        body: JSON.stringify({ questionId: 'q-rl', text: 'What is photosynthesis?', targetLang: 'de' }),
      }),
    );
    assert.equal(rlRes.status, 429);
  } finally {
    globalThis.fetch = prevFetch;
    for (const k of keyEnvNames) {
      if (savedKeys[k] === undefined) delete process.env[k];
      else process.env[k] = savedKeys[k];
    }
  }
});
