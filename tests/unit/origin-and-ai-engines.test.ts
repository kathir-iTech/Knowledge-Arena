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

function mergePlainObjects(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next = cloneValue(base);
  for (const [key, val] of Object.entries(patch)) {
    const prevVal = next[key];
    if (
      val &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      Object.getPrototypeOf(val) === Object.prototype &&
      prevVal &&
      typeof prevVal === 'object' &&
      !Array.isArray(prevVal) &&
      Object.getPrototypeOf(prevVal) === Object.prototype
    ) {
      next[key] = mergePlainObjects(
        prevVal as Record<string, unknown>,
        val as Record<string, unknown>,
      );
    } else {
      next[key] = cloneValue(val);
    }
  }
  return next;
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
      data: () => (raw ? cloneValue(raw) : undefined),
    };
  }

  async set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (opts?.merge && this.store.docs.has(this.path)) {
      const prev = this.store.docs.get(this.path)!;
      this.store.docs.set(this.path, mergePlainObjects(prev, data));
    } else {
      this.store.docs.set(this.path, cloneValue(data));
    }
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    const prev = this.store.docs.get(this.path);
    if (!prev) throw new Error(`NOT_FOUND: ${this.path}`);
    this.store.docs.set(this.path, mergePlainObjects(prev, patch));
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

function matchesFilters(docData: Record<string, unknown>, filters: FilterClause[]): boolean {
  for (const f of filters) {
    const val = docData[f.field];
    if (f.op === '==') {
      if (val !== f.value) return false;
    } else if (f.op === 'in' && Array.isArray(f.value)) {
      if (!f.value.includes(val)) return false;
    }
  }
  return true;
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

  select(): MockQuery {
    return this;
  }

  limit(n: number): MockQuery {
    return new MockQuery(this.store, this.collectionName, this.isGroup, this.filters, n);
  }

  async get(): Promise<{ empty: boolean; size: number; docs: MockSnap[] }> {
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
        data: () => cloneValue(raw),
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

const originGuardMod = await import('@/lib/origin-guard');
const decisionRoute = await import('@/app/api/decision-support/summary/route');
const knowledgeRoute = await import('@/app/api/knowledge/summary/route');
const predictionsRoute = await import('@/app/api/predictions/summary/route');
const decisionEngineMod = await import('@/ai/engines/decision-support-engine');
const knowledgeEngineMod = await import('@/ai/engines/knowledge-engine');
const predictionsEngineMod = await import('@/ai/engines/prediction-engine');
const runtimeMod = await import('@/ai/runtime');
const keyResolverMod = await import('@/ai/key-resolver');

const KEY_ENV_NAMES = [
  'GEMINI_API_KEYS',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_API_KEY',
] as const;

function resetEnvironment() {
  activeDb = new InMemoryFirestore();
  activeTokens.clear();
  runtimeMod.clearAiPlatformConfigCache();
  keyResolverMod._resetKeyResolverForTesting();
}

function mockGeminiJsonResponse(payload: unknown): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: JSON.stringify(payload) }],
          },
          finishReason: 'STOP',
          index: 0,
        },
      ],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

// ---------------------------------------------------------------------------
// 1. src/lib/origin-guard.ts
// ---------------------------------------------------------------------------

test('isTrustedAppOrigin and assertTrustedOrigin block foreign origins (403) and allow own, Vercel, dev localhost, and CRON_SECRET', async () => {
  const mutableEnv = process.env as Record<string, string | undefined>;
  const savedEnv = {
    NODE_ENV: mutableEnv.NODE_ENV,
    VERCEL_URL: mutableEnv.VERCEL_URL,
    VERCEL_PROJECT_PRODUCTION_URL: mutableEnv.VERCEL_PROJECT_PRODUCTION_URL,
    NEXT_PUBLIC_SITE_URL: mutableEnv.NEXT_PUBLIC_SITE_URL,
    ALLOWED_APP_ORIGINS: mutableEnv.ALLOWED_APP_ORIGINS,
    NEXT_PUBLIC_FIREBASE_EMULATOR: mutableEnv.NEXT_PUBLIC_FIREBASE_EMULATOR,
    CRON_SECRET: mutableEnv.CRON_SECRET,
  };

  try {
    mutableEnv.NODE_ENV = 'production';
    delete mutableEnv.NEXT_PUBLIC_FIREBASE_EMULATOR;
    mutableEnv.VERCEL_URL = 'knowledge-arena-preview-abc.vercel.app';
    mutableEnv.VERCEL_PROJECT_PRODUCTION_URL = 'arena.quorena.edu';
    mutableEnv.NEXT_PUBLIC_SITE_URL = 'https://portal.quorena.edu';
    mutableEnv.ALLOWED_APP_ORIGINS = 'https://dept-a.example.edu, partner.example.org';
    mutableEnv.CRON_SECRET = 'cron-origin-secret';

    // Foreign Origin -> 403
    const evilOriginReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
      headers: { origin: 'https://evil-clone.example' },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(evilOriginReq), false);
    const evilRes = originGuardMod.assertTrustedOrigin(evilOriginReq);
    assert.ok(evilRes !== null);
    assert.equal(evilRes.status, 403);
    assert.deepEqual(await evilRes.json(), { error: 'Forbidden origin' });

    // Foreign Referer without Origin -> 403
    const evilRefererReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
      headers: { referer: 'https://evil-clone.example/steal' },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(evilRefererReq), false);
    assert.equal(originGuardMod.assertTrustedOrigin(evilRefererReq)?.status, 403);

    // Cross-site sec-fetch-site without Origin/Referer -> 403
    const crossSiteReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
      headers: { 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(crossSiteReq), false);

    // Malformed / null Origin -> 403
    const nullOriginReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
      headers: { origin: 'null' },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(nullOriginReq), false);

    // Localhost blocked in production when emulator flag is off
    const prodLocalhostReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
      headers: { origin: 'http://localhost:3000' },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(prodLocalhostReq), false);
    assert.equal(originGuardMod.assertTrustedOrigin(prodLocalhostReq)?.status, 403);

    // Own default domain, Vercel preview, prod URL, site URL, and ALLOWED_APP_ORIGINS allowed
    for (const trustedOrigin of [
      'https://knowledge-arena.vercel.app',
      'https://knowledge-arena-preview-abc.vercel.app',
      'https://arena.quorena.edu',
      'https://portal.quorena.edu',
      'https://dept-a.example.edu',
      'https://partner.example.org',
    ]) {
      const okReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
        headers: { origin: trustedOrigin, referer: `${trustedOrigin}/commander/dashboard` },
      });
      assert.equal(originGuardMod.isTrustedAppOrigin(okReq), true, `Expected ${trustedOrigin} allowed`);
      assert.equal(originGuardMod.assertTrustedOrigin(okReq), null);
    }

    // Valid CRON_SECRET bypasses origin restrictions
    const cronReq = new NextRequest('https://knowledge-arena.vercel.app/api/cron/spaced-repetition', {
      headers: {
        authorization: 'Bearer cron-origin-secret',
        origin: 'https://scheduler-runner.example',
        'sec-fetch-site': 'cross-site',
      },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(cronReq), true);
    assert.equal(originGuardMod.assertTrustedOrigin(cronReq), null);

    // Wrong Bearer token does NOT bypass foreign origin
    const wrongCronReq = new NextRequest('https://knowledge-arena.vercel.app/api/cron/spaced-repetition', {
      headers: {
        authorization: 'Bearer wrong-secret',
        origin: 'https://evil-clone.example',
      },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(wrongCronReq), false);

    // Non-browser / same-origin calls without Origin/Referer permitted
    const serverCallReq = new NextRequest('https://knowledge-arena.vercel.app/api/decision-support/summary', {
      headers: { 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(serverCallReq), true);

    // Localhost & 127.0.0.1 allowed in dev or when NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'
    mutableEnv.NODE_ENV = 'development';
    for (const devOrigin of ['http://localhost:3000', 'http://127.0.0.1:3000']) {
      const devReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
        headers: { origin: devOrigin },
      });
      assert.equal(originGuardMod.isTrustedAppOrigin(devReq), true, `Expected ${devOrigin} allowed in dev`);
    }

    mutableEnv.NODE_ENV = 'production';
    mutableEnv.NEXT_PUBLIC_FIREBASE_EMULATOR = 'true';
    const emulatorReq = new NextRequest('https://knowledge-arena.vercel.app/api/copilot', {
      headers: { origin: 'http://127.0.0.1:9002' },
    });
    assert.equal(originGuardMod.isTrustedAppOrigin(emulatorReq), true);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete mutableEnv[k];
      else mutableEnv[k] = v;
    }
  }
});

// ---------------------------------------------------------------------------
// 2. Re-enabled AI Engine Summary Routes
// ---------------------------------------------------------------------------

test('Summary routes enforce origin guard (403) and commander/executive role auth (401)', async () => {
  resetEnvironment();
  activeTokens.set('glad-token', { uid: 'glad-1', role: 'gladiator' });
  await activeDb.collection('users').doc('glad-1').set({ role: 'gladiator' });

  const endpoints = [
    { name: 'decision-support', url: 'https://knowledge-arena.vercel.app/api/decision-support/summary', handler: decisionRoute.GET },
    { name: 'knowledge', url: 'https://knowledge-arena.vercel.app/api/knowledge/summary', handler: knowledgeRoute.GET },
    { name: 'predictions', url: 'https://knowledge-arena.vercel.app/api/predictions/summary', handler: predictionsRoute.GET },
  ];

  for (const ep of endpoints) {
    const foreignRes = await ep.handler(
      new NextRequest(ep.url, { headers: { origin: 'https://clone.bad-actor.example' } }),
    );
    assert.equal(foreignRes.status, 403, `${ep.name} should reject foreign origin`);
    assert.deepEqual(await foreignRes.json(), { error: 'Forbidden origin' });

    const unauthRes = await ep.handler(new NextRequest(ep.url));
    assert.equal(unauthRes.status, 401, `${ep.name} should reject unauthenticated request`);

    const gladRes = await ep.handler(
      new NextRequest(ep.url, { headers: { Authorization: 'Bearer glad-token' } }),
    );
    assert.equal(gladRes.status, 401, `${ep.name} should reject gladiator role`);
  }
});

test('Summary routes serve ai_summaries cache hits with zero Gemini calls, and generate + cache on miss + ?refresh=true', async () => {
  resetEnvironment();
  const savedKeys = Object.fromEntries(KEY_ENV_NAMES.map((k) => [k, process.env[k]]));
  const prevFetch = globalThis.fetch;

  try {
    activeTokens.set('cmd-token', { uid: 'cmd-1', role: 'commander' });
    await activeDb.collection('users').doc('cmd-1').set({ role: 'commander' });

    // Seed real Firestore telemetry
    await activeDb.collection('quizzes').doc('QZ0001').set({
      title: 'Thermodynamics Quiz',
      category: 'Thermodynamics',
      difficulty: 'medium',
      status: 'finished',
      question_count: 8,
      created_by: 'cmd-1',
      created_at: Date.now() - 3600_000,
    });
    await activeDb.collection('quizzes/QZ0001/participants').doc('glad-1').set({
      user_id: 'glad-1',
      status: 'finished',
      score: 820,
      violations_count: 1,
    });
    await activeDb.collection('question_bank').doc('qb-1').set({
      text: 'State the zeroth law.',
      options: ['A', 'B', 'C', 'D'],
      correctAnswerIndex: 0,
      category: 'Thermodynamics',
      difficulty: 'easy',
    });

    // 1) Pre-seeded ai_summaries cache hit works at $0 even without API keys or fetch
    for (const k of KEY_ENV_NAMES) delete process.env[k];
    keyResolverMod._resetKeyResolverForTesting();

    const now = Date.now();
    await activeDb.collection('ai_summaries').doc(decisionEngineMod.getDecisionSupportCacheKey('cmd-1')).set({
      engine: 'decision-support',
      summary: {
        criticalAlerts: ['1 flagged session in Thermodynamics Quiz'],
        arenaOptimization: 'Keep 8-question pacing with 30s timers.',
        commanderAdvice: 'Review question 3 explanations with the cohort.',
      },
      metrics: { totalArenas: 1 },
      model: 'gemini-3.6-flash',
      fallback: false,
      createdAt: now - 5_000,
      expiresAt: now + 600_000,
    });
    await activeDb.collection('ai_summaries').doc(knowledgeEngineMod.getKnowledgeCacheKey('cmd-1')).set({
      engine: 'knowledge',
      summary: {
        insight: 'Strong coverage in Thermodynamics.',
        topicCoverage: ['Thermodynamics (2)'],
        nextStrategicMove: 'Add Mechanics hard items.',
      },
      metrics: { totalArenas: 1 },
      model: 'gemini-3.6-flash',
      fallback: false,
      createdAt: now - 5_000,
      expiresAt: now + 600_000,
    });
    await activeDb.collection('ai_summaries').doc(predictionsEngineMod.getPredictionCacheKey('cmd-1')).set({
      engine: 'predictions',
      summary: {
        trend: 'Completion rate trending upward at 100%.',
        predictedEngagement: 88,
        recommendation: 'Schedule a follow-up spaced-repetition review.',
      },
      metrics: { recentArenasAnalyzed: 1 },
      model: 'gemini-3.6-flash',
      fallback: false,
      createdAt: now - 5_000,
      expiresAt: now + 600_000,
    });

    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      throw new Error('Cache hit must not invoke fetch/Gemini');
    }) as typeof fetch;

    const cachedDsRes = await decisionRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/decision-support/summary', {
        headers: { Authorization: 'Bearer cmd-token' },
      }),
    );
    assert.equal(cachedDsRes.status, 200);
    const cachedDs = await cachedDsRes.json();
    assert.equal(cachedDs.cached, true);
    assert.deepEqual(cachedDs.criticalAlerts, ['1 flagged session in Thermodynamics Quiz']);

    const cachedKnRes = await knowledgeRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/knowledge/summary', {
        headers: { Authorization: 'Bearer cmd-token' },
      }),
    );
    assert.equal(cachedKnRes.status, 200);
    const cachedKn = await cachedKnRes.json();
    assert.equal(cachedKn.cached, true);
    assert.equal(cachedKn.insight, 'Strong coverage in Thermodynamics.');

    const cachedPrRes = await predictionsRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/predictions/summary', {
        headers: { Authorization: 'Bearer cmd-token' },
      }),
    );
    assert.equal(cachedPrRes.status, 200);
    const cachedPr = await cachedPrRes.json();
    assert.equal(cachedPr.cached, true);
    assert.equal(cachedPr.predictedEngagement, 88);
    assert.equal(fetchCalls, 0);
    assert.equal((await activeDb.collection('ai_logs').get()).size, 0);

    // 2) ?refresh=true bypasses cache, calls Gemini, writes ai_summaries + ai_logs, and caches again
    process.env.GEMINI_API_KEYS = 'fake-gemini-key-for-engines-123';
    keyResolverMod._resetKeyResolverForTesting();

    let geminiMode: 'ds' | 'kn' | 'pr' = 'ds';
    globalThis.fetch = (async () => {
      fetchCalls++;
      if (geminiMode === 'ds') {
        return mockGeminiJsonResponse({
          criticalAlerts: ['Fresh alert: check 1 integrity violation'],
          arenaOptimization: 'Refreshed optimization guidance.',
          commanderAdvice: 'Refreshed tactical advice.',
        });
      }
      if (geminiMode === 'kn') {
        return mockGeminiJsonResponse({
          insight: 'Refreshed curriculum coverage insight.',
          topicCoverage: ['Thermodynamics (2)', 'General (0)'],
          nextStrategicMove: 'Refreshed move: add Electrochemistry.',
        });
      }
      return mockGeminiJsonResponse({
        trend: 'Refreshed engagement trend.',
        predictedEngagement: 91,
        recommendation: 'Refreshed prediction recommendation.',
      });
    }) as typeof fetch;

    geminiMode = 'ds';
    const liveDsRes = await decisionRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/decision-support/summary?refresh=true', {
        headers: { Authorization: 'Bearer cmd-token' },
      }),
    );
    assert.equal(liveDsRes.status, 200);
    const liveDs = await liveDsRes.json();
    assert.equal(liveDs.cached, false);
    assert.equal(liveDs.fallback, false);
    assert.equal(liveDs.metrics.totalArenas, 1);
    assert.equal(liveDs.metrics.totalParticipants, 1);
    assert.equal(liveDs.metrics.totalViolations, 1);
    assert.deepEqual(liveDs.criticalAlerts, ['Fresh alert: check 1 integrity violation']);

    geminiMode = 'kn';
    const liveKnRes = await knowledgeRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/knowledge/summary?refresh=true', {
        headers: { Authorization: 'Bearer cmd-token' },
      }),
    );
    assert.equal(liveKnRes.status, 200);
    const liveKn = await liveKnRes.json();
    assert.equal(liveKn.cached, false);
    assert.equal(liveKn.metrics.questionBankSize, 1);
    assert.equal(liveKn.insight, 'Refreshed curriculum coverage insight.');

    geminiMode = 'pr';
    const livePrRes = await predictionsRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/predictions/summary?refresh=true', {
        headers: { Authorization: 'Bearer cmd-token' },
      }),
    );
    assert.equal(livePrRes.status, 200);
    const livePr = await livePrRes.json();
    assert.equal(livePr.cached, false);
    assert.equal(livePr.predictedEngagement, 91);
    assert.equal(livePr.metrics.averageCompletionRate, 100);
    assert.equal(fetchCalls, 3);
    assert.equal((await activeDb.collection('ai_logs').get()).size, 3);

    // Subsequent normal call serves newly written cache with 0 extra Gemini calls
    const afterRefreshRes = await predictionsRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/predictions/summary', {
        headers: { Authorization: 'Bearer cmd-token' },
      }),
    );
    assert.equal(afterRefreshRes.status, 200);
    const afterRefresh = await afterRefreshRes.json();
    assert.equal(afterRefresh.cached, true);
    assert.equal(afterRefresh.predictedEngagement, 91);
    assert.equal(fetchCalls, 3);
  } finally {
    globalThis.fetch = prevFetch;
    for (const k of KEY_ENV_NAMES) {
      if (savedKeys[k] === undefined) delete process.env[k];
      else process.env[k] = savedKeys[k];
    }
  }
});

test('Summary deterministic fallback helpers and mapAiRouteError error mapping (503, 403, 429) work across all 3 engines', async () => {
  // 1) Pure deterministic fallbacks
  const dsFallback = decisionEngineMod.buildFallbackDecisionSupportSummary({
    totalArenas: 2,
    liveArenas: 1,
    waitingArenas: 1,
    finishedArenas: 0,
    stalledArenas: 1,
    totalParticipants: 12,
    flaggedParticipants: 2,
    blockedParticipants: 1,
    totalViolations: 5,
    averageScore: 710,
    questionBankSize: 4,
  });
  assert.ok(dsFallback.criticalAlerts.length >= 2);
  assert.ok(dsFallback.arenaOptimization.length > 0);
  assert.ok(dsFallback.commanderAdvice.includes('710'));

  const knFallback = knowledgeEngineMod.buildFallbackKnowledgeSummary({
    totalArenas: 0,
    questionBankSize: 0,
    totalArenaQuestions: 0,
    participantCount: 0,
    topTopics: [],
    difficulties: {},
  });
  assert.match(knFallback.insight, /empty/i);
  assert.deepEqual(knFallback.topicCoverage, ['No categorized topics yet']);

  const prFallbackEmpty = predictionsEngineMod.buildFallbackPredictionSummary({
    recentArenasAnalyzed: 0,
    totalParticipants: 0,
    finishedParticipants: 0,
    averageScore: 0,
    averageCompletionRate: 0,
    averageQuestions: 0,
    questionBankSize: 0,
  });
  assert.equal(prFallbackEmpty.predictedEngagement, 0);

  const prFallbackPopulated = predictionsEngineMod.buildFallbackPredictionSummary({
    recentArenasAnalyzed: 3,
    totalParticipants: 10,
    finishedParticipants: 5,
    averageScore: 640,
    averageCompletionRate: 50,
    averageQuestions: 8,
    questionBankSize: 20,
  });
  assert.equal(prFallbackPopulated.predictedEngagement, 55);
  assert.match(prFallbackPopulated.recommendation, /5-10 focused questions/i);

  // 2) Route-level mapAiRouteError coverage: 503 missing key, 403 ai_disabled, 429 quota, 429 rate-limit
  resetEnvironment();
  const savedKeys = Object.fromEntries(KEY_ENV_NAMES.map((k) => [k, process.env[k]]));
  const prevFetch = globalThis.fetch;

  const routes = [
    {
      name: 'decision-support',
      url: 'https://knowledge-arena.vercel.app/api/decision-support/summary',
      rlDocId: 'ai:decision-support:exec-1',
      handler: decisionRoute.GET,
    },
    {
      name: 'knowledge',
      url: 'https://knowledge-arena.vercel.app/api/knowledge/summary',
      rlDocId: 'ai:knowledge:exec-1',
      handler: knowledgeRoute.GET,
    },
    {
      name: 'predictions',
      url: 'https://knowledge-arena.vercel.app/api/predictions/summary',
      rlDocId: 'ai:predictions:exec-1',
      handler: predictionsRoute.GET,
    },
  ];

  try {
    activeTokens.set('exec-token', { uid: 'exec-1', role: 'executive' });
    await activeDb.collection('users').doc('exec-1').set({ role: 'executive' });

    // Missing API key -> 503 GEMINI_API_KEY_MISSING
    for (const k of KEY_ENV_NAMES) delete process.env[k];
    keyResolverMod._resetKeyResolverForTesting();
    for (const r of routes) {
      const res = await r.handler(
        new NextRequest(r.url, { headers: { Authorization: 'Bearer exec-token' } }),
      );
      assert.equal(res.status, 503, `${r.name} expected 503 on missing key`);
      assert.equal((await res.json()).code, 'GEMINI_API_KEY_MISSING');
    }

    // AI disabled -> 403
    process.env.GEMINI_API_KEYS = 'fake-gemini-key-for-error-map';
    keyResolverMod._resetKeyResolverForTesting();
    runtimeMod.clearAiPlatformConfigCache();
    await activeDb.collection('platform_settings').doc('global').set({ ai: { enabled: false } });
    for (const r of routes) {
      const res = await r.handler(
        new NextRequest(r.url, { headers: { Authorization: 'Bearer exec-token' } }),
      );
      assert.equal(res.status, 403, `${r.name} expected 403 when AI disabled`);
    }

    // Quota exhaustion -> 429 with Retry-After
    runtimeMod.clearAiPlatformConfigCache();
    await activeDb.collection('platform_settings').doc('global').set({ ai: { enabled: true } });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded',
            details: [{ retryDelay: '35s' }],
          },
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    for (const r of routes) {
      keyResolverMod._resetKeyResolverForTesting();
      const res = await r.handler(
        new NextRequest(r.url, { headers: { Authorization: 'Bearer exec-token' } }),
      );
      assert.equal(res.status, 429, `${r.name} expected 429 on Gemini quota exhaustion`);
      assert.ok(Number(res.headers.get('Retry-After')) > 0);
    }

    // Per-user rate limit exceeded -> 429
    const windowStart = Math.floor(Date.now() / 60000) * 60000;
    for (const r of routes) {
      await activeDb.collection('rate_limits').doc(r.rlDocId).set({
        windowStart,
        count: 10,
        expiresAt: windowStart + 60000,
      });
      const res = await r.handler(
        new NextRequest(r.url, { headers: { Authorization: 'Bearer exec-token' } }),
      );
      assert.equal(res.status, 429, `${r.name} expected 429 on user rate limit`);
      const retryAfter = Number(res.headers.get('Retry-After'));
      assert.ok(retryAfter >= 1 && retryAfter <= 60, `${r.name} expected Retry-After in 1..60, got ${retryAfter}`);
      assert.equal(res.headers.get('X-RateLimit-Remaining'), '0');
    }

    // Timeout errors -> 504 via mapAiRouteError
    globalThis.fetch = (async () => {
      throw new Error('DECISION_SUPPORT_TIMEOUT: timed out');
    }) as typeof fetch;
    await activeDb.collection('rate_limits').doc('ai:decision-support:exec-1').delete();
    keyResolverMod._resetKeyResolverForTesting();
    const timeoutRes = await decisionRoute.GET(
      new NextRequest('https://knowledge-arena.vercel.app/api/decision-support/summary', {
        headers: { Authorization: 'Bearer exec-token' },
      }),
    );
    assert.equal(timeoutRes.status, 504);
  } finally {
    globalThis.fetch = prevFetch;
    for (const k of KEY_ENV_NAMES) {
      if (savedKeys[k] === undefined) delete process.env[k];
      else process.env[k] = savedKeys[k];
    }
  }
});
