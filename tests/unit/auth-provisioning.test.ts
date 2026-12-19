import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { validatePasswordStrength } from '@/lib/password-policy';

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
    } else if (f.op === 'array-contains') {
      if (!Array.isArray(val) || !val.includes(f.value)) return false;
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

  batch() {
    const ops: Array<() => Promise<void>> = [];
    return {
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => {
        ops.push(() => ref.set(data, opts));
      },
      update: (ref: MockDocRef, patch: Record<string, unknown>) => {
        ops.push(() => ref.update(patch));
      },
      delete: (ref: MockDocRef) => {
        ops.push(() => ref.delete());
      },
      commit: async () => {
        for (const op of ops) await op();
        return [];
      },
    };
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

interface MockAuthUser {
  uid: string;
  email: string;
  password: string;
  displayName: string;
  disabled: boolean;
  customClaims: Record<string, unknown>;
}

class InMemoryAuth {
  readonly usersByUid = new Map<string, MockAuthUser>();
  readonly uidByEmail = new Map<string, string>();
  readonly tokens = new Map<string, { uid: string; email?: string; role?: string; iat?: number }>();
  seq = 0;

  async verifyIdToken(token: string) {
    const entry = this.tokens.get(token);
    if (!entry) throw new Error('auth/invalid-id-token');
    return {
      uid: entry.uid,
      email: entry.email ?? null,
      role: entry.role,
      iat: entry.iat ?? Math.floor(Date.now() / 1000),
    };
  }

  async verifySessionCookie() {
    throw new Error('auth/invalid-session-cookie');
  }

  async createUser(input: { email: string; password: string; displayName?: string }) {
    const email = input.email.trim().toLowerCase();
    if (this.uidByEmail.has(email)) {
      throw Object.assign(new Error('EMAIL_EXISTS: The email address is already in use.'), {
        code: 'auth/email-already-exists',
      });
    }
    const uid = `uid_${++this.seq}`;
    const record: MockAuthUser = {
      uid,
      email,
      password: input.password,
      displayName: input.displayName || email.split('@')[0],
      disabled: false,
      customClaims: {},
    };
    this.usersByUid.set(uid, record);
    this.uidByEmail.set(email, uid);
    return { uid, email: record.email, displayName: record.displayName };
  }

  async setCustomUserClaims(uid: string, claims: Record<string, unknown>) {
    const user = this.usersByUid.get(uid);
    if (!user) throw new Error(`auth/user-not-found: ${uid}`);
    user.customClaims = { ...claims };
  }

  async updateUser(uid: string, patch: { disabled?: boolean; password?: string; displayName?: string }) {
    const user = this.usersByUid.get(uid);
    if (!user) throw new Error(`auth/user-not-found: ${uid}`);
    if (typeof patch.disabled === 'boolean') user.disabled = patch.disabled;
    if (typeof patch.password === 'string') user.password = patch.password;
    if (typeof patch.displayName === 'string') user.displayName = patch.displayName;
  }

  async deleteUser(uid: string) {
    const user = this.usersByUid.get(uid);
    if (!user) return;
    this.uidByEmail.delete(user.email);
    this.usersByUid.delete(uid);
  }

  async revokeRefreshTokens(_uid: string) {
    // No-op in mock
  }
}

let activeDb = new InMemoryFirestore();
let activeAuth = new InMemoryAuth();

const dbProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      const value = (activeDb as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof value === 'function' ? value.bind(activeDb) : value;
    },
  },
);

const authProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      const value = (activeAuth as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof value === 'function' ? value.bind(activeAuth) : value;
    },
  },
);

(globalThis as Record<string, unknown>).__firebaseDb = dbProxy;
(globalThis as Record<string, unknown>).__firebaseAuth = authProxy;

const adminUsersRoute = await import('@/app/api/admin/users/route');
const executiveSettingsRoute = await import('@/app/api/executive/settings/route');
const runtimeMod = await import('@/ai/runtime');

async function seedActors() {
  activeDb = new InMemoryFirestore();
  activeAuth = new InMemoryAuth();
  runtimeMod.clearAiPlatformConfigCache();

  activeAuth.tokens.set('exec-token', { uid: 'exec-1', email: 'exec@knowledgearena.app', role: 'executive' });
  await activeDb.collection('users').doc('exec-1').set({
    email: 'exec@knowledgearena.app',
    role: 'executive',
    disabled: false,
  });

  activeAuth.tokens.set('cmd-token', { uid: 'cmd-1', email: 'cmd1@psgitech.ac.in', role: 'commander' });
  await activeDb.collection('users').doc('cmd-1').set({
    email: 'cmd1@psgitech.ac.in',
    role: 'commander',
    institution_domain: 'psgitech.ac.in',
    disabled: false,
  });

  activeAuth.tokens.set('glad-token', { uid: 'glad-1', email: 'glad1@psgitech.ac.in', role: 'gladiator' });
  await activeDb.collection('users').doc('glad-1').set({
    email: 'glad1@psgitech.ac.in',
    role: 'gladiator',
    institution_domain: 'psgitech.ac.in',
    disabled: false,
  });
}

// ---------------------------------------------------------------------------
// 1. /api/admin/users provisioning & RBAC
// ---------------------------------------------------------------------------

test('POST /api/admin/users rejects unauthenticated and gladiator callers (401) and weak passwords (400)', async () => {
  await seedActors();

  const unauthRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'new@psgitech.ac.in', role: 'gladiator' }),
    }),
  );
  assert.equal(unauthRes.status, 401);

  const gladRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer glad-token', 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'new@psgitech.ac.in', role: 'gladiator' }),
    }),
  );
  assert.equal(gladRes.status, 401);

  // Weak password rejected 400 with zero Auth/Firestore side effects
  const weakRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'weak@psgitech.ac.in',
        password: 'weak',
        role: 'commander',
      }),
    }),
  );
  assert.equal(weakRes.status, 400);
  assert.equal(activeAuth.usersByUid.size, 0);

  // Gladiator also rejected from executive-only GET/PATCH/DELETE
  const gladGetRes = await adminUsersRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users?role=gladiator', {
      headers: { Authorization: 'Bearer glad-token' },
    }),
  );
  assert.equal(gladGetRes.status, 401);

  const cmdGetRes = await adminUsersRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users?role=gladiator', {
      headers: { Authorization: 'Bearer cmd-token' },
    }),
  );
  assert.equal(cmdGetRes.status, 401);
});

test('Executive creates commander and gladiator accounts via POST /api/admin/users', async () => {
  await seedActors();

  // Executive creates commander (explicit strong password, not echoed back)
  const cmdRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'prof.ada@psgitech.ac.in',
        displayName: 'Prof Ada',
        password: 'Commander#2026!',
        role: 'commander',
        institution_domain: 'psgitech.ac.in',
      }),
    }),
  );
  assert.equal(cmdRes.status, 200);
  const cmdJson = await cmdRes.json();
  assert.equal(cmdJson.role, 'commander');
  assert.equal(cmdJson.email, 'prof.ada@psgitech.ac.in');
  assert.equal(cmdJson.institution_domain, 'psgitech.ac.in');
  assert.equal(cmdJson.password, undefined);
  assert.deepEqual(activeAuth.usersByUid.get(cmdJson.uid)?.customClaims, { role: 'commander' });

  const cmdDoc = await activeDb.collection('users').doc(cmdJson.uid).get();
  assert.equal(cmdDoc.exists, true);
  assert.equal(cmdDoc.data()?.role, 'commander');
  assert.equal(cmdDoc.data()?.institution_domain, 'psgitech.ac.in');

  // Executive creates gladiator with omitted password -> strong auto-generated password returned once
  const gladRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'student.one@open.edu',
        displayName: 'Student One',
        role: 'gladiator',
      }),
    }),
  );
  assert.equal(gladRes.status, 200);
  const gladJson = await gladRes.json();
  assert.equal(gladJson.role, 'gladiator');
  assert.equal(gladJson.mustChangePassword, true);
  assert.equal(gladJson.institution_domain, null);
  assert.equal(typeof gladJson.password, 'string');
  assert.equal(validatePasswordStrength(gladJson.password).valid, true);
  assert.deepEqual(activeAuth.usersByUid.get(gladJson.uid)?.customClaims, { role: 'gladiator' });

  const gladDoc = await activeDb.collection('users').doc(gladJson.uid).get();
  assert.equal(gladDoc.data()?.role, 'gladiator');
  assert.equal(gladDoc.data()?.mustChangePassword, true);
});

test('Commander provisions gladiators strictly locked to institution_domain and cannot create commanders', async () => {
  await seedActors();

  // Commander attempting to create a commander -> 403
  const escalateRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer cmd-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'rogue@psgitech.ac.in',
        password: 'Commander#2026!',
        role: 'commander',
      }),
    }),
  );
  assert.equal(escalateRes.status, 403);

  // Commander attempting to create a gladiator outside institution_domain -> 403
  const wrongDomainRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer cmd-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'outsider@gmail.com',
        displayName: 'Outsider',
        role: 'gladiator',
      }),
    }),
  );
  assert.equal(wrongDomainRes.status, 403);
  assert.equal(activeAuth.usersByUid.size, 0);

  // Commander creating gladiator on matching institution_domain (even with spoofed body domain) -> 200 locked to cmd's domain
  const okRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer cmd-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'campus.user@psgitech.ac.in',
        displayName: 'Campus User',
        role: 'gladiator',
        institution_domain: 'spoofed.example',
      }),
    }),
  );
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.role, 'gladiator');
  assert.equal(okJson.institution_domain, 'psgitech.ac.in');
  assert.equal(typeof okJson.password, 'string');
  assert.equal(validatePasswordStrength(okJson.password).valid, true);
});

test('POST /api/admin/users supports bulk gladiator import with domain locks, weak password filtering, and credential generation', async () => {
  await seedActors();

  // Bulk import for commander role rejected (400)
  const badRoleBulk = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'commander',
        users: [{ email: 'c1@psgitech.ac.in', password: 'Strong#Pass1' }],
      }),
    }),
  );
  assert.equal(badRoleBulk.status, 400);

  // Commander bulk import: 2 valid @psgitech.ac.in rows (1 auto-pw, 1 explicit strong pw), 1 foreign domain, 1 weak pw
  const bulkRes = await adminUsersRoute.POST(
    new NextRequest('https://knowledge-arena.vercel.app/api/admin/users', {
      method: 'POST',
      headers: { Authorization: 'Bearer cmd-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        role: 'gladiator',
        users: [
          { email: 'bulk1@psgitech.ac.in', displayName: 'Bulk One' },
          { email: 'bulk2@psgitech.ac.in', displayName: 'Bulk Two', password: 'Explicit#Pass2' },
          { email: 'foreign@gmail.com', displayName: 'Foreign Student' },
          { email: 'weakpw@psgitech.ac.in', displayName: 'Weak PW', password: '123' },
        ],
      }),
    }),
  );
  assert.equal(bulkRes.status, 200);
  const bulkJson = await bulkRes.json();
  assert.equal(bulkJson.summary.requested, 4);
  assert.equal(bulkJson.summary.created, 2);
  assert.equal(bulkJson.summary.failed, 2);
  assert.equal(bulkJson.created.length, 2);
  assert.equal(bulkJson.created[0].email, 'bulk1@psgitech.ac.in');
  assert.equal(bulkJson.created[0].institution_domain, 'psgitech.ac.in');
  assert.equal(validatePasswordStrength(bulkJson.created[0].password).valid, true);
  assert.equal(bulkJson.created[1].email, 'bulk2@psgitech.ac.in');
  assert.equal(bulkJson.created[1].password, undefined);
  assert.equal(bulkJson.failed[0].email, 'foreign@gmail.com');
  assert.equal(bulkJson.failed[1].email, 'weakpw@psgitech.ac.in');

  // Verify bulk audit log recorded
  const auditSnap = await activeDb.collection('auditLogs').get();
  assert.equal(auditSnap.size, 1);
  assert.equal(auditSnap.docs[0].data()?.action, 'gladiators_bulk_created');
});

// ---------------------------------------------------------------------------
// 2. /api/executive/settings defaults & updates
// ---------------------------------------------------------------------------

test('GET /api/executive/settings defaults allowGladiatorRegistration=false and spacedRepetitionEnabled=true, and PUT/PATCH syncs updates', async () => {
  await seedActors();

  // Only executive may read or update settings
  const unauthRes = await executiveSettingsRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/executive/settings'),
  );
  assert.equal(unauthRes.status, 401);

  const cmdRes = await executiveSettingsRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/executive/settings', {
      headers: { Authorization: 'Bearer cmd-token' },
    }),
  );
  assert.equal(cmdRes.status, 401);

  const gladRes = await executiveSettingsRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/executive/settings', {
      headers: { Authorization: 'Bearer glad-token' },
    }),
  );
  assert.equal(gladRes.status, 401);

  // Default values when global doc does not exist
  const defaultGet = await executiveSettingsRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/executive/settings', {
      headers: { Authorization: 'Bearer exec-token' },
    }),
  );
  assert.equal(defaultGet.status, 200);
  const defaultJson = await defaultGet.json();
  assert.equal(defaultJson.settings.auth.allowCommanderSelfRegistration, false);
  assert.equal(defaultJson.settings.auth.allowGladiatorRegistration, false);
  assert.equal(defaultJson.settings.ai.spacedRepetitionEnabled, true);

  // PATCH updates ai.spacedRepetitionEnabled=false and syncs top-level spacedRepetitionEnabled
  const patchRes = await executiveSettingsRoute.PATCH(
    new NextRequest('https://knowledge-arena.vercel.app/api/executive/settings', {
      method: 'PATCH',
      headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
      body: JSON.stringify({
        settings: {
          ai: { spacedRepetitionEnabled: false },
          auth: { allowGladiatorRegistration: false },
        },
      }),
    }),
  );
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json();
  assert.equal(patchJson.success, true);

  const storedDoc = await activeDb.collection('platform_settings').doc('global').get();
  assert.equal(storedDoc.exists, true);
  assert.equal(storedDoc.data()?.spacedRepetitionEnabled, false);
  assert.equal((storedDoc.data()?.ai as Record<string, unknown>)?.spacedRepetitionEnabled, false);
  assert.equal((storedDoc.data()?.auth as Record<string, unknown>)?.allowGladiatorRegistration, false);

  const updatedGet = await executiveSettingsRoute.GET(
    new NextRequest('https://knowledge-arena.vercel.app/api/executive/settings', {
      headers: { Authorization: 'Bearer exec-token' },
    }),
  );
  assert.equal(updatedGet.status, 200);
  const updatedJson = await updatedGet.json();
  assert.equal(updatedJson.settings.ai.spacedRepetitionEnabled, false);
  assert.equal(updatedJson.settings.auth.allowGladiatorRegistration, false);

  // Unknown strict schema keys rejected 400
  const invalidPut = await executiveSettingsRoute.PUT(
    new NextRequest('https://knowledge-arena.vercel.app/api/executive/settings', {
      method: 'PUT',
      headers: { Authorization: 'Bearer exec-token', 'content-type': 'application/json' },
      body: JSON.stringify({ settings: { unknownKey: true } }),
    }),
  );
  assert.equal(invalidPut.status, 400);
});
