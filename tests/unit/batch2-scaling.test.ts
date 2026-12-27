import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  COLLECTIONS,
  QUIZ_WAITING,
  QUIZ_LIVE,
  QUIZ_STARTING,
  PS_PLAYING,
  PS_BLOCKED,
  PS_FINISHED,
  PARTICIPANT_SHARD_COUNT,
  SUBMIT_CLOCK_SKEW_TOLERANCE_MS,
} from '@/lib/constants';
import {
  MAX_OFFLINE_QUEUE_ENTRIES,
  OFFLINE_QUEUE_TTL_MS,
  OFFLINE_QUEUE_BACKOFF_BASE_MS,
  OFFLINE_QUEUE_BACKOFF_MAX_MS,
  enqueueOfflineAnswer,
  getOfflineAnswer,
  isQueueableNetworkError,
  migrateLegacyLocalStorageQueue,
  offlineQueueKey,
  offlineRetryDelayMs,
  readOfflineQueue,
  recordOfflineRetryAttempt,
  removeOfflineAnswer,
  type StorageLike,
} from '@/lib/offline-queue';

interface MockSnap {
  id: string;
  exists: boolean;
  ref: MockDocRef;
  data: () => Record<string, unknown> | undefined;
}

type WhereFilter = { field: string; op: '==' | '<' | 'in'; value: unknown };

function applyFieldTransforms(
  prev: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...prev };
  for (const [key, val] of Object.entries(patch)) {
    if (
      val &&
      typeof val === 'object' &&
      val.constructor?.name === 'NumericIncrementTransform' &&
      typeof (val as { operand?: unknown }).operand === 'number'
    ) {
      const base =
        typeof next[key] === 'number' && Number.isFinite(next[key])
          ? (next[key] as number)
          : 0;
      next[key] = base + (val as { operand: number }).operand;
    } else {
      next[key] = val;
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
    this.parent = new MockCollectionRef(store, parts.slice(0, -1).join('/'));
  }

  collection(sub: string): MockCollectionRef {
    return new MockCollectionRef(this.store, `${this.path}/${sub}`);
  }

  async get(): Promise<MockSnap> {
    this.store.docGetPaths.push(this.path);
    const raw = this.store.docs.get(this.path);
    return {
      id: this.id,
      exists: raw !== undefined,
      ref: this,
      data: () => (raw ? { ...raw } : undefined),
    };
  }

  async set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    this.store.docWrites.push(this.path);
    if (opts?.merge && this.store.docs.has(this.path)) {
      this.store.docs.set(this.path, applyFieldTransforms(this.store.docs.get(this.path)!, data));
    } else {
      this.store.docs.set(this.path, applyFieldTransforms({}, data));
    }
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    this.store.docWrites.push(this.path);
    const prev = this.store.docs.get(this.path);
    if (!prev) throw new Error(`NOT_FOUND: ${this.path}`);
    this.store.docs.set(this.path, applyFieldTransforms(prev, patch));
  }

  async delete(): Promise<void> {
    this.store.docDeletes.push(this.path);
    this.store.docs.delete(this.path);
  }
}

class MockCollectionRef {
  readonly id: string;
  readonly path: string;
  readonly parent: MockDocRef | null;
  private readonly store: InMemoryFirestore;
  private readonly filters: WhereFilter[];
  private readonly sortField: string | null;
  private readonly sortDir: 'asc' | 'desc';
  private readonly maxLimit: number | null;
  private readonly selectedFields: string[] | null;
  private readonly isGroup: boolean;

  constructor(
    store: InMemoryFirestore,
    colPath: string,
    opts?: {
      filters?: WhereFilter[];
      sortField?: string | null;
      sortDir?: 'asc' | 'desc';
      maxLimit?: number | null;
      selectedFields?: string[] | null;
      isGroup?: boolean;
    },
  ) {
    this.store = store;
    this.path = colPath;
    const parts = colPath.split('/');
    this.id = parts[parts.length - 1] ?? '';
    this.parent = !opts?.isGroup && parts.length >= 2
      ? new MockDocRef(store, parts.slice(0, -1).join('/'))
      : null;
    this.filters = opts?.filters ?? [];
    this.sortField = opts?.sortField ?? null;
    this.sortDir = opts?.sortDir ?? 'asc';
    this.maxLimit = opts?.maxLimit ?? null;
    this.selectedFields = opts?.selectedFields ?? null;
    this.isGroup = opts?.isGroup ?? false;
  }

  private clone(overrides: Partial<{
    filters: WhereFilter[];
    sortField: string | null;
    sortDir: 'asc' | 'desc';
    maxLimit: number | null;
    selectedFields: string[] | null;
  }>): MockCollectionRef {
    return new MockCollectionRef(this.store, this.path, {
      filters: overrides.filters ?? this.filters,
      sortField: overrides.sortField !== undefined ? overrides.sortField : this.sortField,
      sortDir: overrides.sortDir ?? this.sortDir,
      maxLimit: overrides.maxLimit !== undefined ? overrides.maxLimit : this.maxLimit,
      selectedFields: overrides.selectedFields !== undefined ? overrides.selectedFields : this.selectedFields,
      isGroup: this.isGroup,
    });
  }

  doc(id?: string): MockDocRef {
    const docId = id ?? `auto_${++this.store.autoSeq}`;
    return new MockDocRef(this.store, `${this.path}/${docId}`);
  }

  where(field: string, op: '==' | '<' | 'in', value: unknown): MockCollectionRef {
    return this.clone({ filters: [...this.filters, { field, op, value }] });
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): MockCollectionRef {
    return this.clone({ sortField: field, sortDir: dir });
  }

  limit(n: number): MockCollectionRef {
    return this.clone({ maxLimit: n });
  }

  select(...fields: string[]): MockCollectionRef {
    return this.clone({ selectedFields: fields });
  }

  async add(data: Record<string, unknown>): Promise<MockDocRef> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }

  count(): { get: () => Promise<{ data: () => { count: number } }> } {
    return {
      get: async () => {
        this.store.countQueries.push(this.path);
        const docs = this.matchDocs();
        return { data: () => ({ count: docs.length }) };
      },
    };
  }

  private matchDocs(): MockSnap[] {
    const docs: MockSnap[] = [];
    for (const [docPath, raw] of this.store.docs.entries()) {
      if (this.isGroup) {
        const segs = docPath.split('/');
        if (segs.length < 2 || segs[segs.length - 2] !== this.path) continue;
      } else {
        const prefix = `${this.path}/`;
        if (!docPath.startsWith(prefix)) continue;
        const remainder = docPath.slice(prefix.length);
        if (remainder.includes('/')) continue;
      }

      let ok = true;
      for (const f of this.filters) {
        const v = raw[f.field];
        if (f.op === '==') {
          if (v !== f.value) { ok = false; break; }
        } else if (f.op === '<') {
          if (!(typeof v === 'number' && typeof f.value === 'number' && v < f.value)) {
            ok = false; break;
          }
        } else if (f.op === 'in') {
          if (!Array.isArray(f.value) || !f.value.includes(v)) { ok = false; break; }
        }
      }
      if (!ok) continue;

      const ref = new MockDocRef(this.store, docPath);
      docs.push({
        id: ref.id,
        exists: true,
        ref,
        data: () => ({ ...raw }),
      });
    }

    if (this.sortField) {
      const f = this.sortField;
      const mult = this.sortDir === 'desc' ? -1 : 1;
      docs.sort((a, b) => (Number(a.data()?.[f] ?? 0) - Number(b.data()?.[f] ?? 0)) * mult);
    }
    return this.maxLimit !== null ? docs.slice(0, this.maxLimit) : docs;
  }

  async get(): Promise<{ empty: boolean; size: number; docs: MockSnap[] }> {
    this.store.queryLogs.push({
      path: this.path,
      isGroup: this.isGroup,
      filters: [...this.filters],
      sortField: this.sortField,
      sortDir: this.sortDir,
      limit: this.maxLimit,
      selectedFields: this.selectedFields ? [...this.selectedFields] : null,
    });

    if (this.store.onQuery) {
      this.store.onQuery({
        path: this.path,
        filters: this.filters,
        sortField: this.sortField,
        limit: this.maxLimit,
        selectedFields: this.selectedFields,
      });
    }

    const docs = this.matchDocs();
    return { empty: docs.length === 0, size: docs.length, docs };
  }
}

class InMemoryFirestore {
  readonly docs = new Map<string, Record<string, unknown>>();
  readonly docGetPaths: string[] = [];
  readonly docWrites: string[] = [];
  readonly docDeletes: string[] = [];
  readonly countQueries: string[] = [];
  readonly getAllCalls: string[][] = [];
  readonly queryLogs: Array<{
    path: string;
    isGroup: boolean;
    filters: WhereFilter[];
    sortField: string | null;
    sortDir: 'asc' | 'desc';
    limit: number | null;
    selectedFields: string[] | null;
  }> = [];
  onQuery: ((info: {
    path: string;
    filters: WhereFilter[];
    sortField: string | null;
    limit: number | null;
    selectedFields: string[] | null;
  }) => void) | null = null;
  autoSeq = 0;

  collection(path: string): MockCollectionRef {
    return new MockCollectionRef(this, path);
  }

  collectionGroup(name: string): MockCollectionRef {
    return new MockCollectionRef(this, name, { isGroup: true });
  }

  async getAll(...refs: MockDocRef[]): Promise<MockSnap[]> {
    this.getAllCalls.push(refs.map((r) => r.path));
    return Promise.all(refs.map((r) => r.get()));
  }

  batch() {
    const staged: Array<() => Promise<void>> = [];
    return {
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        staged.push(() => ref.set(data, opts));
      },
      update: (ref: MockDocRef, patch: Record<string, unknown>) => {
        staged.push(() => ref.update(patch));
      },
      delete: (ref: MockDocRef) => {
        staged.push(() => ref.delete());
      },
      commit: async () => {
        for (const op of staged) await op();
      },
    };
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (target: MockDocRef | MockCollectionRef) => Promise<unknown>;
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

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

let activeDb = new InMemoryFirestore();
const activeTokens = new Map<string, { uid: string; email?: string; role?: string }>();
const rtdbData = new Map<string, unknown>();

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
  async getUser(uid: string) {
    return {
      uid,
      disabled: false,
      metadata: { lastSignInTime: null, creationTime: null },
    };
  },
};

const rtdbProxy = {
  ref(path: string) {
    return {
      async get() {
        const has = rtdbData.has(path);
        const val = has ? rtdbData.get(path) : null;
        return {
          exists: () => has && val !== null && val !== undefined,
          val: () => val,
        };
      },
    };
  },
};

(globalThis as Record<string, unknown>).__firebaseDb = dbProxy;
(globalThis as Record<string, unknown>).__firebaseAuth = authProxy;
(globalThis as Record<string, unknown>).__firebaseRtdb = rtdbProxy;

const {
  BoundedMemoryRateLimiter,
  enforceMemoryRateLimit,
  memoryRateLimiter,
  Limits,
} = await import('@/lib/rate-limiter');
const {
  participantShardId,
  getShardedParticipantCount,
  buildLeaderboardSnapshot,
  updatePlatformStatsOnFinish,
} = await import('@/lib/battle-server');
const joinMod = await import('@/app/api/battle/join/route');
const canJoinMod = await import('@/app/api/battle/can-join/route');
const autoAdvanceMod = await import('@/app/api/battle/auto-advance/route');
const startMod = await import('@/app/api/battle/start/route');
const endMod = await import('@/app/api/battle/end/route');
const sweepMod = await import('@/app/api/cron/sweep-battles/route');
const skipMod = await import('@/app/api/battle/skip/route');
const gladiatorDashboardMod = await import('@/app/api/gladiator/dashboard/route');
const userDetailMod = await import('@/app/api/executive/users/[uid]/route');
const workspaceMod = await import('@/app/api/executive/workspace/route');

function resetEnv() {
  activeDb = new InMemoryFirestore();
  activeTokens.clear();
  rtdbData.clear();
  memoryRateLimiter.clear();
}

// ---------------------------------------------------------------------------
// 1. Sharded participant counters on join & can-join
// ---------------------------------------------------------------------------

test('POST /api/battle/join uses sharded counters without scanning participants or hot-writing participantCount', async () => {
  resetEnv();
  const quizId = 'SHARD1';
  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Sharded Arena',
    status: QUIZ_WAITING,
    created_by: 'cmd-1',
    participantCount: 0,
  });
  await activeDb.collection(COLLECTIONS.USERS).doc('cmd-1').set({ role: 'commander' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-1').set({ role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-2').set({ role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-3').set({ role: 'gladiator' });

  activeTokens.set('t-cmd', { uid: 'cmd-1', role: 'commander' });
  activeTokens.set('t-g1', { uid: 'g-1', role: 'gladiator' });
  activeTokens.set('t-g2', { uid: 'g-2', role: 'gladiator' });
  activeTokens.set('t-g3', { uid: 'g-3', role: 'gladiator' });

  const join = (tok: string, body?: Record<string, unknown>) =>
    joinMod.POST(
      new NextRequest('https://quorena.app/api/battle/join', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tok}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ quizId, ...body }),
      }),
    );

  // Reset write counters after fixture setup.
  activeDb.docWrites.length = 0;

  // Creator join must NOT increment shards or write quizRef.
  const cmdRes = await join('t-cmd');
  assert.equal(cmdRes.status, 200);
  assert.equal(await getShardedParticipantCount(quizId), 0);
  assert.equal(
    activeDb.docWrites.filter((p) => p === `${COLLECTIONS.QUIZZES}/${quizId}`).length,
    0,
  );

  // First gladiator join initializes participantShardsInit once and writes a shard doc.
  assert.equal((await join('t-g1', { sessionNonce: 'nonce-111111' })).status, 200);
  assert.equal(await getShardedParticipantCount(quizId), 1);

  activeDb.docWrites.length = 0;
  activeDb.queryLogs.length = 0;

  // Second and third gladiator joins MUST NOT write quizRef and MUST NOT scan participants or meta_shards collection.
  assert.equal((await join('t-g2')).status, 200);
  assert.equal((await join('t-g3')).status, 200);

  assert.equal(
    activeDb.docWrites.filter((p) => p === `${COLLECTIONS.QUIZZES}/${quizId}`).length,
    0,
    'Subsequent joins must never write quizRef',
  );
  assert.equal(
    activeDb.queryLogs.filter((q) => q.path === `${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).length,
    0,
    'Joins must never scan full participants subcollection',
  );
  assert.equal(
    activeDb.queryLogs.filter((q) => q.path === `${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.META_SHARDS}`).length,
    0,
    'Unlimited arenas after shard init must only read single target shard doc',
  );
  assert.equal(await getShardedParticipantCount(quizId), 3);

  // Rejoin writes neither quizRef nor shards.
  const shardWritesBefore = activeDb.docWrites.filter((p) => p.includes(`/${COLLECTIONS.META_SHARDS}/`)).length;
  assert.equal((await join('t-g1', { sessionNonce: 'nonce-111111' })).status, 200);
  assert.equal(
    activeDb.docWrites.filter((p) => p.includes(`/${COLLECTIONS.META_SHARDS}/`)).length,
    shardWritesBefore,
  );
  assert.equal(
    activeDb.docWrites.filter((p) => p === `${COLLECTIONS.QUIZZES}/${quizId}`).length,
    0,
  );

  // participantShardId is deterministic and bounded to [0..PARTICIPANT_SHARD_COUNT-1].
  const sid = participantShardId('g-1');
  assert.equal(sid, participantShardId('g-1'));
  assert.ok(Number(sid) >= 0 && Number(sid) < PARTICIPANT_SHARD_COUNT);
});

test('POST /api/battle/join and can-join enforce max_participants using legacy baseline migration into meta_shards', async () => {
  resetEnv();
  const quizId = 'CAP001';
  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Capped Legacy Arena',
    status: QUIZ_WAITING,
    created_by: 'cmd-1',
    participantCount: 2,
    max_participants: 3,
  });
  activeTokens.set('t-g3', { uid: 'g-3', role: 'gladiator' });
  activeTokens.set('t-g4', { uid: 'g-4', role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-3').set({ role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-4').set({ role: 'gladiator' });

  // g-3 fits (legacy 2 + 1 = 3 <= 3) and seeds meta_shards/legacy = 2.
  const res3 = await joinMod.POST(
    new NextRequest('https://quorena.app/api/battle/join', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-g3', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(res3.status, 200);
  const legacyDoc = (
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.META_SHARDS}`).doc('legacy').get()
  ).data();
  assert.equal(legacyDoc?.count, 2);
  assert.equal(await getShardedParticipantCount(quizId), 3);

  // can-join sees full arena via shards without scanning participants.
  activeDb.queryLogs.length = 0;
  const cjRes = await canJoinMod.POST(
    new NextRequest('https://quorena.app/api/battle/can-join', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-g4', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(cjRes.status, 200);
  assert.equal((await cjRes.json()).allowed, false);
  assert.equal(
    activeDb.queryLogs.filter((q) => q.path.endsWith(`/${COLLECTIONS.PARTICIPANTS}`)).length,
    0,
  );

  // g-4 join is rejected with 409.
  const res4 = await joinMod.POST(
    new NextRequest('https://quorena.app/api/battle/join', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-g4', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(res4.status, 409);
});

// ---------------------------------------------------------------------------
// 2. Indexed question queries & presence online !== false in auto-advance / start / end
// ---------------------------------------------------------------------------

test('auto-advance queries sort_index==index (limit 1) and treats presence online:false as absent', async () => {
  resetEnv();
  const now = Date.now();
  const quizId = 'AUTO01';
  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Auto Advance Arena',
    status: QUIZ_LIVE,
    created_by: 'cmd-1',
    current_question_index: 1,
    question_count: 2,
    question_start_at: now - 90_000,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q0').set({
    sort_index: 0,
    timer: 30,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q1').set({
    sort_index: 1,
    timer: 30,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q1').set({
    correct_option_index: 0,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('g-1').set({
    user_id: 'g-1',
    status: PS_PLAYING,
    score: 0,
  });
  activeTokens.set('t-g1', { uid: 'g-1', role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-1').set({ role: 'gladiator' });

  // Commander presence explicitly { online: true } -> 409 Commander is present.
  rtdbData.set(`presence/${quizId}/cmd-1`, { online: true });
  const onlineRes = await autoAdvanceMod.POST(
    new NextRequest('https://quorena.app/api/battle/auto-advance', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-g1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(onlineRes.status, 409);
  assert.match((await onlineRes.json()).error, /Commander is present/);

  // Commander presence exists with { online: false } -> treated as offline and advances/finishes!
  rtdbData.set(`presence/${quizId}/cmd-1`, { online: false });
  activeDb.queryLogs.length = 0;
  const offlineRes = await autoAdvanceMod.POST(
    new NextRequest('https://quorena.app/api/battle/auto-advance', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-g1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(offlineRes.status, 200);
  const body = await offlineRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.ended, true);

  const qLookup = activeDb.queryLogs.find(
    (q) => q.path === `${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}` && q.filters.some((f) => f.field === 'sort_index'),
  );
  assert.ok(qLookup, 'auto-advance must query by sort_index equality');
  assert.equal(qLookup?.limit, 1);

  const quizAfter = (await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).get()).data()!;
  assert.ok(quizAfter.leaderboard_snapshot, 'finishing battle should persist leaderboard_snapshot');
  assert.equal(quizAfter.participantCount, 1);
});

test('start uses limit(1) for questions and select(ready, status) for participants; end uses sort_index==index', async () => {
  resetEnv();
  const quizId = 'STRT01';
  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Start Arena',
    status: QUIZ_WAITING,
    created_by: 'cmd-1',
    start_config: { require_all_ready: true },
    question_count: 1,
    current_question_index: 0,
    question_start_at: Date.now() - 60_000,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q0').set({
    sort_index: 0,
    timer: 30,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q0').set({
    correct_option_index: 0,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('g-1').set({
    user_id: 'g-1',
    ready: true,
    status: PS_PLAYING,
    score: 0,
  });
  activeTokens.set('t-cmd', { uid: 'cmd-1', role: 'commander' });
  activeTokens.set('t-g1', { uid: 'g-1', role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('cmd-1').set({ role: 'commander' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-1').set({ role: 'gladiator' });

  const startRes = await startMod.POST(
    new NextRequest('https://quorena.app/api/battle/start', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-cmd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(startRes.status, 200);
  const startQ = activeDb.queryLogs.find((q) => q.path.endsWith(`/${COLLECTIONS.QUESTIONS}`));
  assert.equal(startQ?.limit, 1);
  const startP = activeDb.queryLogs.find((q) => q.path.endsWith(`/${COLLECTIONS.PARTICIPANTS}`));
  assert.deepEqual(startP?.selectedFields, ['ready', 'status']);

  // Transition to live and test gladiator auto-end on final question uses sort_index==0, limit 1.
  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).update({
    status: QUIZ_LIVE,
    started_at: Date.now() - 60_000,
    question_start_at: Date.now() - 60_000,
  });
  activeDb.queryLogs.length = 0;
  const endRes = await endMod.POST(
    new NextRequest('https://quorena.app/api/battle/end', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-g1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(endRes.status, 200);
  const endQ = activeDb.queryLogs.find(
    (q) => q.path.endsWith(`/${COLLECTIONS.QUESTIONS}`) && q.filters.some((f) => f.field === 'sort_index'),
  );
  assert.ok(endQ);
  assert.equal(endQ?.limit, 1);
  assert.equal(QUIZ_STARTING, 'starting');
});

// ---------------------------------------------------------------------------
// 3. updatePlatformStatsOnFinish cache non-busting & buildLeaderboardSnapshot
// ---------------------------------------------------------------------------

test('updatePlatformStatsOnFinish preserves updatedAt, leaves activeBattles untouched, and is idempotent', async () => {
  resetEnv();
  const initialUpdatedAt = Date.now() - 30_000;
  const createdAt = Date.now() - 10 * 60_000;
  const finishedAt = Date.now() - 2 * 60_000;

  await activeDb.collection('platform_stats').doc('global').set({
    version: 1,
    completedBattles: 4,
    activeBattles: 2,
    totalScoreSum: 2000,
    totalScoredParticipants: 4,
    averageBattleScore: 500,
    totalDurationMs: 24 * 60_000,
    durationCount: 4,
    averageBattleDuration: 6,
    updatedAt: initialUpdatedAt,
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('FIN001').set({
    created_by: 'cmd-1',
    created_at: createdAt,
    finished_at: finishedAt,
    stats_aggregated: false,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/FIN001/${COLLECTIONS.PARTICIPANTS}`).doc('cmd-1').set({
    status: PS_PLAYING,
    score: 9999,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/FIN001/${COLLECTIONS.PARTICIPANTS}`).doc('g-blk').set({
    status: PS_BLOCKED,
    score: 9999,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/FIN001/${COLLECTIONS.PARTICIPANTS}`).doc('g-1').set({
    status: PS_FINISHED,
    score: 800,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/FIN001/${COLLECTIONS.PARTICIPANTS}`).doc('g-2').set({
    status: PS_FINISHED,
    score: 400,
  });

  await updatePlatformStatsOnFinish('FIN001');
  await updatePlatformStatsOnFinish('FIN001'); // idempotent repeat

  const stats = (await activeDb.collection('platform_stats').doc('global').get()).data()!;
  assert.equal(stats.updatedAt, initialUpdatedAt, 'must NOT reset updatedAt to 0');
  assert.equal(stats.activeBattles, 2, 'must NOT decrement untracked activeBattles');
  assert.equal(stats.completedBattles, 5);
  assert.equal(stats.totalScoreSum, 3200);
  assert.equal(stats.totalScoredParticipants, 6);
  assert.equal(stats.averageBattleScore, Math.round(3200 / 6));
  assert.equal(stats.durationCount, 5);
});

test('buildLeaderboardSnapshot excludes creator/blocked, caps entries, computes full stats, and strips sensitive fields', () => {
  const snap = buildLeaderboardSnapshot(
    [
      { id: 'cmd-1', data: { score: 9999, status: 'playing', name: 'Prof' } },
      { id: 'g-blk', data: { score: 9999, status: PS_BLOCKED, name: 'Blocked' } },
      { id: 'g-2', data: { score: 500, status: 'finished', name: 'Bob', session_token: 'secret' } },
      { id: 'g-1', data: { score: 500, status: 'finished', name: 'Alice', session_nonce: 'nonce' } },
      { id: 'g-3', data: { score: 100, status: 'finished', name: 'Cara' } },
    ],
    'cmd-1',
    2,
    123456,
  );
  assert.equal(snap.total, 3);
  assert.equal(snap.maxScore, 500);
  assert.equal(snap.avgScore, Math.round(1100 / 3));
  assert.equal(snap.updatedAt, 123456);
  assert.equal(snap.entries.length, 2);
  assert.equal(snap.entries[0].user_id, 'g-1'); // deterministic tie-break
  assert.equal(snap.entries[0].rank, 1);
  assert.equal(snap.entries[1].user_id, 'g-2');
  assert.equal(snap.entries[1].rank, 2);
  assert.equal('session_token' in snap.entries[1], false);
  assert.equal('session_nonce' in snap.entries[0], false);
});

// ---------------------------------------------------------------------------
// 4. Bounded in-memory rate limiter
// ---------------------------------------------------------------------------

test('BoundedMemoryRateLimiter enforces sliding window and evicts expired/LRU entries', () => {
  const limiter = new BoundedMemoryRateLimiter(2);
  const cfg = { maxRequests: 2, windowMs: 1000 };

  assert.equal(limiter.check('u1', cfg, 100).allowed, true);
  assert.equal(limiter.check('u1', cfg, 400).allowed, true);
  assert.equal(limiter.check('u1', cfg, 500).allowed, false);

  // Slides past first timestamp (100 + 1000 = 1100) while 400 is still active.
  assert.equal(limiter.check('u1', cfg, 1100).allowed, true);
  assert.equal(limiter.check('u1', cfg, 1200).allowed, false);

  // Adding u2 fills cap (2); adding u3 evicts LRU/oldest while staying bounded at maxKeys.
  assert.equal(limiter.check('u2', cfg, 1300).allowed, true);
  assert.equal(limiter.size, 2);
  assert.equal(limiter.check('u3', cfg, 1400).allowed, true);
  assert.equal(limiter.size, 2);

  // Enforce helper returns 429 headers with zero Firestore writes.
  resetEnv();
  const limitCfg = { maxRequests: 1, windowMs: 60_000, message: 'Slow down' };
  assert.equal(enforceMemoryRateLimit('read:u9', limitCfg), null);
  const blocked = enforceMemoryRateLimit('read:u9', limitCfg);
  assert.ok(blocked);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('X-RateLimit-Remaining'), '0');
  assert.ok(Number(blocked.headers.get('Retry-After')) >= 1);
  assert.equal(
    activeDb.docWrites.filter((p) => p.startsWith(`${COLLECTIONS.RATE_LIMITS}/`)).length,
    0,
    'enforceMemoryRateLimit must never write to Firestore rate_limits',
  );
  assert.ok(Limits.READ_PER_USER.maxRequests > 0);
});

// ---------------------------------------------------------------------------
// 5. sweep-battles TTL cleanup across all 4 collections
// ---------------------------------------------------------------------------

test('GET /api/cron/sweep-battles cleans expired docs across rate_limits, forge_cache, ai_translations, and ai_jobs payloads', async () => {
  resetEnv();
  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-cron-secret';
  try {
    const now = Date.now();
    // Unauthorized check
    const unauth = await sweepMod.GET(new NextRequest('https://quorena.app/api/cron/sweep-battles'));
    assert.equal(unauth.status, 401);

    await activeDb.collection(COLLECTIONS.RATE_LIMITS).doc('rl-old').set({ expiresAt: now - 1000 });
    await activeDb.collection(COLLECTIONS.RATE_LIMITS).doc('rl-fresh').set({ expiresAt: now + 60_000 });
    await activeDb.collection(COLLECTIONS.FORGE_CACHE).doc('fc-old').set({ expiresAt: now - 1000 });
    await activeDb.collection(COLLECTIONS.FORGE_CACHE).doc('fc-fresh').set({ expiresAt: now + 60_000 });
    await activeDb.collection(COLLECTIONS.AI_TRANSLATIONS).doc('tr-old').set({ expiresAt: now - 1000 });
    await activeDb.collection(COLLECTIONS.AI_TRANSLATIONS).doc('tr-fresh').set({ expiresAt: now + 60_000 });
    await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-old').set({ expiresAt: now - 1000 });
    await activeDb.collection(`${COLLECTIONS.AI_JOBS}/job-old/payload`).doc('text_0').set({ text: 'chunk' });
    await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-fresh').set({ expiresAt: now + 60_000 });

    const res = await sweepMod.GET(
      new NextRequest('https://quorena.app/api/cron/sweep-battles', {
        headers: { Authorization: 'Bearer test-cron-secret' },
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.ttlCleaned[COLLECTIONS.RATE_LIMITS], 1);
    assert.equal(body.ttlCleaned[COLLECTIONS.FORGE_CACHE], 1);
    assert.equal(body.ttlCleaned[COLLECTIONS.AI_TRANSLATIONS], 1);
    assert.equal(body.ttlCleaned[COLLECTIONS.AI_JOBS], 1);

    assert.equal((await activeDb.collection(COLLECTIONS.RATE_LIMITS).doc('rl-old').get()).exists, false);
    assert.equal((await activeDb.collection(COLLECTIONS.RATE_LIMITS).doc('rl-fresh').get()).exists, true);
    assert.equal((await activeDb.collection(COLLECTIONS.FORGE_CACHE).doc('fc-old').get()).exists, false);
    assert.equal((await activeDb.collection(COLLECTIONS.FORGE_CACHE).doc('fc-fresh').get()).exists, true);
    assert.equal((await activeDb.collection(COLLECTIONS.AI_TRANSLATIONS).doc('tr-old').get()).exists, false);
    assert.equal((await activeDb.collection(COLLECTIONS.AI_TRANSLATIONS).doc('tr-fresh').get()).exists, true);
    assert.equal((await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-old').get()).exists, false);
    assert.equal((await activeDb.collection(`${COLLECTIONS.AI_JOBS}/job-old/payload`).doc('text_0').get()).exists, false);
    assert.equal((await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-fresh').get()).exists, true);
  } finally {
    process.env.CRON_SECRET = prevSecret;
  }
});

// ---------------------------------------------------------------------------
// 6. LiveQuiz offline queue pure helper & widened clock skew constant
// ---------------------------------------------------------------------------

test('offline queue isolates per-question entries, prunes TTL/overflow, migrates legacy format, and classifies errors', () => {
  const store = new MemoryStorage();
  const key = offlineQueueKey('QZ1', 'U1');
  const t0 = 1_700_000_000_000;

  enqueueOfflineAnswer(store, key, 'q1', 2, t0);
  enqueueOfflineAnswer(store, key, 'q2', 0, t0 + 1000);
  assert.equal(getOfflineAnswer(store, key, 'q1', t0 + 2000)?.canonicalOption, 2);
  assert.equal(getOfflineAnswer(store, key, 'q2', t0 + 2000)?.canonicalOption, 0);

  const retried = recordOfflineRetryAttempt(store, key, 'q1', t0 + 3000);
  assert.equal(retried?.attempts, 1);
  removeOfflineAnswer(store, key, 'q1', t0 + 3000);
  assert.equal(getOfflineAnswer(store, key, 'q1', t0 + 3000), null);
  assert.equal(getOfflineAnswer(store, key, 'q2', t0 + 3000)?.canonicalOption, 0);

  // TTL pruning removes expired entries cleanly.
  assert.deepEqual(readOfflineQueue(store, key, t0 + OFFLINE_QUEUE_TTL_MS + 5000), {});
  assert.equal(store.getItem(key), null);

  // Overflow cap keeps most recent MAX_OFFLINE_QUEUE_ENTRIES.
  for (let i = 0; i < MAX_OFFLINE_QUEUE_ENTRIES + 5; i++) {
    enqueueOfflineAnswer(store, key, `q-${i}`, i % 4, t0 + i);
  }
  const capped = readOfflineQueue(store, key, t0 + 1000);
  assert.equal(Object.keys(capped).length, MAX_OFFLINE_QUEUE_ENTRIES);
  assert.equal(capped['q-0'], undefined);
  assert.ok(capped[`q-${MAX_OFFLINE_QUEUE_ENTRIES + 4}`]);

  // Legacy single-entry format support.
  store.setItem(key, JSON.stringify({ qId: 'q-legacy', canonicalOption: 1, savedAt: t0 }));
  assert.equal(getOfflineAnswer(store, key, 'q-legacy', t0 + 100)?.canonicalOption, 1);

  // Malformed JSON is discarded safely.
  store.setItem(key, '{not-json');
  assert.deepEqual(readOfflineQueue(store, key, t0), {});
  assert.equal(store.getItem(key), null);

  // Error classification
  assert.equal(isQueueableNetworkError(new TypeError('Failed to fetch'), true), true);
  assert.equal(isQueueableNetworkError(Object.assign(new Error('Aborted'), { name: 'AbortError' }), true), true);
  assert.equal(isQueueableNetworkError(new Error('Forbidden'), false), true);
  assert.equal(isQueueableNetworkError(new Error('Permission denied'), true), false);
  assert.equal(isQueueableNetworkError(new Error('Invalid option'), true), false);

  assert.equal(SUBMIT_CLOCK_SKEW_TOLERANCE_MS, 15000);
});

// ---------------------------------------------------------------------------
// 7. gladiator/dashboard indexed query + missing-index fallback + memory limiter
// ---------------------------------------------------------------------------

test('GET /api/gladiator/dashboard uses composite indexed query and falls back cleanly on FAILED_PRECONDITION', async () => {
  resetEnv();
  activeTokens.set('t-glad', { uid: 'g-1', role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-1').set({ role: 'gladiator' });
  await activeDb.collection(`${COLLECTIONS.USERS}/g-1/stats`).doc('summary').set({
    version: 1,
    totalBattles: 1,
    finishedCount: 1,
    wins: 1,
    averageScore: 700,
    accuracy: 80,
    answersRecorded: 5,
    recentBattles: [],
    activeBattle: null,
    updatedAt: Date.now(),
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('SR1').set({
    target_uid: 'g-1',
    source: 'spaced_repetition',
    status: QUIZ_WAITING,
    title: 'Practice 1',
    created_at: 100,
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('SR2').set({
    target_uid: 'g-1',
    source: 'spaced_repetition',
    status: QUIZ_WAITING,
    title: 'Practice 2',
    created_at: 300,
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('SR3').set({
    target_uid: 'g-1',
    source: 'spaced_repetition',
    status: QUIZ_WAITING,
    title: 'Practice 3',
    created_at: 200,
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('SR4').set({
    target_uid: 'g-1',
    source: 'spaced_repetition',
    status: QUIZ_WAITING,
    title: 'Practice 4',
    created_at: 400,
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('SR_DONE').set({
    target_uid: 'g-1',
    source: 'spaced_repetition',
    status: 'finished',
    title: 'Old Practice',
    created_at: 500,
  });

  // Indexed happy path
  const res1 = await gladiatorDashboardMod.GET(
    new NextRequest('https://quorena.app/api/gladiator/dashboard', {
      headers: { Authorization: 'Bearer t-glad' },
    }),
  );
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.deepEqual(
    body1.practiceArenas.map((p: { quizId: string }) => p.quizId),
    ['SR4', 'SR2', 'SR3'],
  );
  assert.equal(
    activeDb.docWrites.filter((p) => p.startsWith(`${COLLECTIONS.RATE_LIMITS}/`)).length,
    0,
    'gladiator dashboard must use in-memory rate limiter, not Firestore rate_limits',
  );
  const indexedQuery = activeDb.queryLogs.find((q) => q.path === COLLECTIONS.QUIZZES);
  assert.equal(indexedQuery?.limit, 3);
  assert.equal(indexedQuery?.sortField, 'created_at');

  // Missing-index fallback (code 9 / FAILED_PRECONDITION)
  activeDb.onQuery = (info) => {
    if (info.path === COLLECTIONS.QUIZZES && info.sortField === 'created_at') {
      throw Object.assign(new Error('The query requires an index'), { code: 9 });
    }
  };
  const res2 = await gladiatorDashboardMod.GET(
    new NextRequest('https://quorena.app/api/gladiator/dashboard', {
      headers: { Authorization: 'Bearer t-glad' },
    }),
  );
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.deepEqual(
    body2.practiceArenas.map((p: { quizId: string }) => p.quizId),
    ['SR4', 'SR2', 'SR3'],
  );
});

// ---------------------------------------------------------------------------
// 8. executive/users/[uid] batched db.getAll(...)
// ---------------------------------------------------------------------------

test('GET /api/executive/users/[uid] batches gladiator submission accuracy reads via db.getAll', async () => {
  resetEnv();
  activeTokens.set('t-exec', { uid: 'exec-1', role: 'executive' });
  await activeDb.collection(COLLECTIONS.USERS).doc('exec-1').set({ role: 'executive' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-1').set({ role: 'gladiator', name: 'Alice' });

  await activeDb.collection(COLLECTIONS.QUIZZES).doc('Q1').set({
    title: 'Battle 1',
    status: 'finished',
    created_at: 1000,
    finished_at: 2000,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/Q1/${COLLECTIONS.PARTICIPANTS}`).doc('g-1').set({
    user_id: 'g-1',
    score: 800,
    status: PS_FINISHED,
    finished_at: 2000,
  });
  for (const [qid, correctIdx, pickedIdx] of [
    ['q1', 1, 1],
    ['q2', 0, 0],
    ['q3', 2, 1],
  ] as const) {
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/Q1/${COLLECTIONS.QUESTIONS}`).doc(qid).set({ sort_index: 0 });
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/Q1/${COLLECTIONS.ANSWER_KEYS}`).doc(qid).set({
      correct_option_index: correctIdx,
    });
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/Q1/${COLLECTIONS.QUESTIONS}/${qid}/${COLLECTIONS.SUBMISSIONS}`).doc('g-1').set({
      selected_option: pickedIdx,
    });
  }

  const res = await userDetailMod.GET(
    new NextRequest('https://quorena.app/api/executive/users/g-1', {
      headers: { Authorization: 'Bearer t-exec' },
    }),
    { params: Promise.resolve({ uid: 'g-1' }) },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.profile.battleStats.answersRecorded, 3);
  assert.equal(body.profile.battleStats.accuracy, 67);
  assert.equal(activeDb.getAllCalls.length, 1);
  assert.equal(activeDb.getAllCalls[0].length, 3);
});

// ---------------------------------------------------------------------------
// 9. executive/workspace cache hit computes live counts via .count().get()
// ---------------------------------------------------------------------------

test('GET /api/executive/workspace cache hit uses .count().get() without scanning participants and skips Firestore rate_limits', async () => {
  resetEnv();
  activeTokens.set('t-exec', { uid: 'exec-1', role: 'executive' });
  await activeDb.collection(COLLECTIONS.USERS).doc('exec-1').set({ role: 'executive' });
  await activeDb.collection('platform_stats').doc('global').set({
    version: 1,
    completedBattles: 10,
    activeBattles: 0,
    waitingBattles: 0,
    pausedBattles: 0,
    updatedAt: Date.now(),
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('L1').set({ status: QUIZ_LIVE });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('L2').set({ status: QUIZ_LIVE });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('W1').set({ status: QUIZ_WAITING });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('P1').set({ status: 'paused' });

  activeDb.docWrites.length = 0;
  activeDb.queryLogs.length = 0;
  activeDb.countQueries.length = 0;

  const res = await workspaceMod.GET(
    new NextRequest('https://quorena.app/api/executive/workspace', {
      headers: { Authorization: 'Bearer t-exec' },
    }),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.activeBattles, 2);
  assert.equal(body.waitingBattles, 1);
  assert.equal(body.pausedBattles, 1);
  assert.equal(body.realtime.liveBattles, 2);
  assert.equal(body.completedBattles, 10);
  assert.equal(activeDb.countQueries.length, 3);
  assert.equal(
    activeDb.queryLogs.filter((q) => q.path.includes(COLLECTIONS.PARTICIPANTS)).length,
    0,
  );
  assert.equal(
    activeDb.docWrites.filter((p) => p.startsWith(`${COLLECTIONS.RATE_LIMITS}/`)).length,
    0,
  );
});

// ---------------------------------------------------------------------------
// 10. Review regression tests (Batch 2 audit fixes)
// ---------------------------------------------------------------------------

test('client-clock records sent before fetch so mobile RTT does not skew offset negative', async () => {
  const prevFetch = globalThis.fetch;
  const { getServerOffset } = await import('@/lib/client-clock');
  try {
    let serverClockSample = 0;
    globalThis.fetch = (async () => {
      await new Promise((r) => setTimeout(r, 80));
      serverClockSample = Date.now();
      await new Promise((r) => setTimeout(r, 80));
      return {
        ok: true,
        async json() {
          return { serverTime: serverClockSample };
        },
      } as Response;
    }) as typeof fetch;

    const offset = await getServerOffset();
    // With sent captured BEFORE fetch, midpoint matches serverClockSample within ~40ms
    // instead of being biased by ~-80ms to -160ms.
    assert.ok(Math.abs(offset) < 60, `Expected near-zero offset across symmetric RTT, got ${offset}ms`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('offline queue migrates legacy localStorage entry into sessionStorage and computes bounded backoff', () => {
  const legacyStore = new MemoryStorage();
  const sessionStore = new MemoryStorage();
  const key = offlineQueueKey('QZ9', 'U9');
  const t0 = 1_700_000_000_000;

  legacyStore.setItem(key, JSON.stringify({ qId: 'q-old', canonicalOption: 2, savedAt: t0 + 100 }));
  enqueueOfflineAnswer(sessionStore, key, 'q-old', 1, t0 + 50); // older than legacy
  enqueueOfflineAnswer(sessionStore, key, 'q-keep', 3, t0 + 200);

  const migrated = migrateLegacyLocalStorageQueue(legacyStore, sessionStore, key, t0 + 300);
  assert.equal(migrated['q-old']?.canonicalOption, 2);
  assert.equal(migrated['q-keep']?.canonicalOption, 3);
  assert.equal(legacyStore.getItem(key), null, 'legacy localStorage key should be cleared');
  assert.equal(getOfflineAnswer(sessionStore, key, 'q-old', t0 + 300)?.canonicalOption, 2);

  assert.equal(offlineRetryDelayMs(0), OFFLINE_QUEUE_BACKOFF_BASE_MS);
  assert.equal(offlineRetryDelayMs(1), OFFLINE_QUEUE_BACKOFF_BASE_MS * 2);
  assert.equal(offlineRetryDelayMs(10), OFFLINE_QUEUE_BACKOFF_MAX_MS);
});

test('sweep-battles isolates per-job ai_jobs errors and chunks >450 payload deletions', async () => {
  resetEnv();
  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-cron-secret';
  try {
    const now = Date.now();
    await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-fail').set({ expiresAt: now - 1000 });
    await activeDb.collection(`${COLLECTIONS.AI_JOBS}/job-fail/payload`).doc('p0').set({ text: 'x' });
    await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-big').set({ expiresAt: now - 1000 });
    for (let i = 0; i < 452; i++) {
      await activeDb.collection(`${COLLECTIONS.AI_JOBS}/job-big/payload`).doc(`p_${i}`).set({ text: 'c' });
    }

    const origBatch = activeDb.batch.bind(activeDb);
    let maxOpsInBatch = 0;
    const origDelete = MockDocRef.prototype.delete;
    MockDocRef.prototype.delete = async function (this: MockDocRef) {
      if (this.path === `${COLLECTIONS.AI_JOBS}/job-fail/payload/p0`) {
        throw new Error('simulated delete error');
      }
      return origDelete.call(this);
    };
    activeDb.batch = () => {
      const b = origBatch();
      let ops = 0;
      const origDel = b.delete;
      b.delete = (ref: MockDocRef) => {
        ops++;
        maxOpsInBatch = Math.max(maxOpsInBatch, ops);
        origDel(ref);
      };
      return b;
    };

    try {
      const res = await sweepMod.GET(
        new NextRequest('https://quorena.app/api/cron/sweep-battles', {
          headers: { Authorization: 'Bearer test-cron-secret' },
        }),
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ttlCleaned[COLLECTIONS.AI_JOBS], 1, 'should continue past failing job and remove job-big');
      assert.ok(body.errors.some((e: string) => e.includes('job-fail')));
      assert.equal((await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-big').get()).exists, false);
      assert.equal((await activeDb.collection(COLLECTIONS.AI_JOBS).doc('job-fail').get()).exists, true);
      assert.ok(maxOpsInBatch <= 451, `batch exceeded safe op cap: ${maxOpsInBatch}`);
    } finally {
      MockDocRef.prototype.delete = origDelete;
      activeDb.batch = origBatch;
    }
  } finally {
    process.env.CRON_SECRET = prevSecret;
  }
});

test('auto-advance treats primitive boolean false RTDB presence as offline', async () => {
  resetEnv();
  const now = Date.now();
  const quizId = 'AUTO02';
  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Bool Presence Arena',
    status: QUIZ_LIVE,
    created_by: 'cmd-1',
    current_question_index: 0,
    question_count: 1,
    question_start_at: now - 90_000,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q0').set({
    sort_index: 0,
    timer: 30,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q0').set({
    correct_option_index: 0,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('g-1').set({
    user_id: 'g-1',
    status: PS_PLAYING,
    score: 0,
  });
  activeTokens.set('t-g1', { uid: 'g-1', role: 'gladiator' });
  await activeDb.collection(COLLECTIONS.USERS).doc('g-1').set({ role: 'gladiator' });
  rtdbData.set(`presence/${quizId}/cmd-1`, false);

  const res = await autoAdvanceMod.POST(
    new NextRequest('https://quorena.app/api/battle/auto-advance', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-g1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ended, true);
});

test('POST /api/battle/skip narrows participants query to select(status)', async () => {
  resetEnv();
  const quizId = 'SKIP01';
  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Skip Arena',
    status: QUIZ_LIVE,
    created_by: 'cmd-1',
    current_question_index: 0,
    question_count: 2,
    question_start_at: Date.now() - 10_000,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q0').set({
    sort_index: 0,
    timer: 30,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q1').set({
    sort_index: 1,
    timer: 30,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q0').set({
    correct_option_index: 0,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('g-1').set({
    user_id: 'g-1',
    status: PS_PLAYING,
    score: 0,
  });
  activeTokens.set('t-cmd', { uid: 'cmd-1', role: 'commander' });
  await activeDb.collection(COLLECTIONS.USERS).doc('cmd-1').set({ role: 'commander' });

  activeDb.queryLogs.length = 0;
  const res = await skipMod.POST(
    new NextRequest('https://quorena.app/api/battle/skip', {
      method: 'POST',
      headers: { Authorization: 'Bearer t-cmd', 'Content-Type': 'application/json' },
      body: JSON.stringify({ quizId }),
    }),
  );
  assert.equal(res.status, 200);
  const skipPartQueries = activeDb.queryLogs.filter(
    (q) => q.path === `${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}` && q.selectedFields !== null,
  );
  assert.ok(skipPartQueries.some((q) => JSON.stringify(q.selectedFields) === JSON.stringify(['status'])));
});

test('GET /api/executive/workspace cache miss reads ended_at for avgDuration and hydrates sharded counts on recentBattles', async () => {
  resetEnv();
  const now = Date.now();
  activeTokens.set('t-exec', { uid: 'exec-1', role: 'executive' });
  await activeDb.collection(COLLECTIONS.USERS).doc('exec-1').set({ role: 'executive' });
  // Ensure platform_stats cache is missing to force recompute.
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('FIN_END').set({
    title: 'Finished Via EndedAt',
    status: 'finished',
    created_by: 'cmd-1',
    created_at: now - 10 * 60_000,
    ended_at: now - 4 * 60_000,
    participantCount: 2,
  });
  await activeDb.collection(COLLECTIONS.QUIZZES).doc('LIVE_SHARD').set({
    title: 'Live Sharded',
    status: QUIZ_LIVE,
    created_by: 'cmd-1',
    created_at: now - 60_000,
    participantCount: 0,
    participantShardsInit: true,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/LIVE_SHARD/${COLLECTIONS.META_SHARDS}`).doc('2').set({
    count: 7,
  });

  const res = await workspaceMod.GET(
    new NextRequest('https://quorena.app/api/executive/workspace', {
      headers: { Authorization: 'Bearer t-exec' },
    }),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.averageBattleDuration, 6);
  const liveRecent = body.recentBattles.find((b: { id: string }) => b.id === 'LIVE_SHARD');
  assert.equal(liveRecent?.participantCount, 7);
});
