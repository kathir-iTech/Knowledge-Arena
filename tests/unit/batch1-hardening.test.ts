import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { computeCorrectScore, normalizeScoringConfig } from '@/lib/battle-machine';
import { isAuthorizedCron } from '@/lib/cron-auth';
import {
  QUESTION_BANK_EXPORT_ALLOWLIST,
  BATTLE_EXPORT_ALLOWLIST,
  AUDIT_LOG_EXPORT_ALLOWLIST,
  sanitizeQuestionBankExportRow,
  sanitizeBattleExportRow,
  sanitizeAuditLogExportRow,
} from '@/lib/exporters/gradebook-csv';
import { generateRoomCode } from '@/lib/utils';
import { generateSubmissionNonce } from '@/lib/submit-answer';
import { shuffleMcqOptions } from '@/ai/mcq-validator';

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
    this.parent = new MockCollectionRef(store, parts.slice(0, -1).join('/'));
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
      data: () => (raw ? { ...raw } : undefined),
    };
  }

  async set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (opts?.merge && this.store.docs.has(this.path)) {
      this.store.docs.set(this.path, { ...this.store.docs.get(this.path)!, ...data });
    } else {
      this.store.docs.set(this.path, { ...data });
    }
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    const prev = this.store.docs.get(this.path);
    if (!prev) throw new Error(`NOT_FOUND: ${this.path}`);
    this.store.docs.set(this.path, { ...prev, ...patch });
  }

  async delete(): Promise<void> {
    this.store.docs.delete(this.path);
  }
}

class MockCollectionRef {
  readonly id: string;
  readonly path: string;
  private readonly store: InMemoryFirestore;
  private readonly sortField: string | null;
  private readonly sortDir: 'asc' | 'desc';
  private readonly maxLimit: number | null;

  constructor(
    store: InMemoryFirestore,
    colPath: string,
    sortField: string | null = null,
    sortDir: 'asc' | 'desc' = 'asc',
    maxLimit: number | null = null,
  ) {
    this.store = store;
    this.path = colPath;
    this.id = colPath.split('/').pop() ?? '';
    this.sortField = sortField;
    this.sortDir = sortDir;
    this.maxLimit = maxLimit;
  }

  doc(id?: string): MockDocRef {
    const docId = id ?? `auto_${++this.store.autoSeq}`;
    return new MockDocRef(this.store, `${this.path}/${docId}`);
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): MockCollectionRef {
    return new MockCollectionRef(this.store, this.path, field, dir, this.maxLimit);
  }

  limit(n: number): MockCollectionRef {
    return new MockCollectionRef(this.store, this.path, this.sortField, this.sortDir, n);
  }

  async add(data: Record<string, unknown>): Promise<MockDocRef> {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }

  async get(): Promise<{ empty: boolean; size: number; docs: MockSnap[] }> {
    this.store.collectionGetCounts.set(
      this.path,
      (this.store.collectionGetCounts.get(this.path) ?? 0) + 1,
    );
    const prefix = `${this.path}/`;
    const docs: MockSnap[] = [];
    for (const [docPath, raw] of this.store.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue;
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
      docs.sort((a, b) => {
        const av = Number(a.data()?.[f] ?? 0);
        const bv = Number(b.data()?.[f] ?? 0);
        return (av - bv) * mult;
      });
    }
    const sliced = this.maxLimit !== null ? docs.slice(0, this.maxLimit) : docs;
    return { empty: sliced.length === 0, size: sliced.length, docs: sliced };
  }
}

class InMemoryFirestore {
  readonly docs = new Map<string, Record<string, unknown>>();
  readonly collectionGetCounts = new Map<string, number>();
  autoSeq = 0;

  collection(path: string): MockCollectionRef {
    return new MockCollectionRef(this, path);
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

const analysisMod = await import('@/app/api/battle/[quizId]/analysis/route');
const settingsMod = await import('@/app/api/executive/settings/route');
const questionBankItemMod = await import('@/app/api/executive/question-bank/[id]/route');
const questionBankMod = await import('@/app/api/executive/question-bank/route');
const questionBankBulkMod = await import('@/app/api/executive/question-bank/bulk/route');
const executiveExportMod = await import('@/app/api/executive/export/route');
const mcpMod = await import('@/app/api/mcp/route');

function resetEnv() {
  activeDb = new InMemoryFirestore();
  activeTokens.clear();
}

function parseCsvRows(csv: string): string[][] {
  return csv.split('\r\n').map((line) => {
    const cells: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        cells.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells;
  });
}

// ---------------------------------------------------------------------------
// 1. cron-auth timing-safe helper
// ---------------------------------------------------------------------------

test('isAuthorizedCron verifies Bearer secrets strictly and rejects empty/whitespace/mismatched values', () => {
  assert.equal(isAuthorizedCron('', 'secret-123'), false);
  assert.equal(isAuthorizedCron('Bearer secret-123', ''), false);
  assert.equal(isAuthorizedCron('Bearer secret-123', '   '), false);
  assert.equal(isAuthorizedCron('Bearer secret-123', undefined), false);
  assert.equal(isAuthorizedCron('Basic secret-123', 'secret-123'), false);
  assert.equal(isAuthorizedCron('Bearer secret-12', 'secret-123'), false);
  assert.equal(isAuthorizedCron('Bearer secret-1234', 'secret-123'), false);
  assert.equal(isAuthorizedCron('Bearer secret-124', 'secret-123'), false);
  assert.equal(isAuthorizedCron('Bearer secret-123', 'secret-123'), true);
});

// ---------------------------------------------------------------------------
// 2. analysis route: privacy gating, clientTime ms, unrounded ms parity, IRT
// ---------------------------------------------------------------------------

test('GET /api/battle/[quizId]/analysis gates CSV & other students detailed rows and preserves unrounded ms score parity', async () => {
  resetEnv();

  activeTokens.set('cmd-tok', { uid: 'cmd-1', role: 'commander', email: 'cmd@college.edu' });
  activeTokens.set('g1-tok', { uid: 'g-1', role: 'gladiator', email: 'alice@college.edu' });
  activeTokens.set('g2-tok', { uid: 'g-2', role: 'gladiator', email: 'bob@college.edu' });

  await activeDb.collection('users').doc('cmd-1').set({ role: 'commander' });
  await activeDb.collection('users').doc('g-1').set({ role: 'gladiator' });
  await activeDb.collection('users').doc('g-2').set({ role: 'gladiator' });

  const quizId = 'QUIZ01';
  const q1Start = 1_700_000_000_000;
  const scoringConfig = normalizeScoringConfig({
    score_max: 1000,
    score_min: 100,
    wrong_penalty: 0,
    time_decay: true,
    streak_multiplier: 0,
    time_limit_seconds: 20,
  });

  await activeDb.collection('quizzes').doc(quizId).set({
    title: 'Algebra Final',
    created_by: 'cmd-1',
    scoring_config: scoringConfig,
  });
  await activeDb.collection(`quizzes/${quizId}/config`).doc('settings').set({
    scoring_config: scoringConfig,
    governance_config: { negative_marking: false },
  });
  await activeDb.collection(`quizzes/${quizId}/questions`).doc('q1').set({
    text: '=SUM(A1:A2) What is 2+2?',
    options: ['3', '4', '5', '6'],
    timer: 20,
    sort_index: 0,
    started_at: q1Start,
    question_paused_ms: 0,
    questionStats: {
      pValue: 0.5,
      discrimination: 0.12,
      irtDifficulty: -0.25,
      irtDiscrimination: 0.85,
    },
  });
  await activeDb.collection(`quizzes/${quizId}/answerKeys`).doc('q1').set({
    correct_option_index: 1,
  });
  await activeDb.collection(`quizzes/${quizId}/participants`).doc('g-1').set({
    name: 'Alice',
    score: 900,
    status: 'finished',
  });
  await activeDb.collection(`quizzes/${quizId}/participants`).doc('g-2').set({
    name: 'Bob',
    score: 700,
    status: 'finished',
  });

  // g-1 submits via submittedAt at +1234ms (unrounded ms!)
  await activeDb.collection(`quizzes/${quizId}/questions/q1/submissions`).doc('g-1').set({
    selected_option: 1,
    submittedAt: q1Start + 1234,
  });
  // g-2 has NO submittedAt, only clientTime in epoch ms (+5678ms) — must NOT be multiplied by 1000!
  await activeDb.collection(`quizzes/${quizId}/questions/q1/submissions`).doc('g-2').set({
    selected_option: 1,
    clientTime: q1Start + 5678,
  });

  const expectedG1Score = computeCorrectScore(scoringConfig, 1234, 20000);
  const expectedG2Score = computeCorrectScore(scoringConfig, 5678, 20000);

  // Gladiator gets 403 on full CSV export
  const gladCsvRes = await analysisMod.GET(
    new NextRequest(`https://quorena.app/api/battle/${quizId}/analysis?format=csv`, {
      headers: { Authorization: 'Bearer g1-tok' },
    }),
    { params: Promise.resolve({ quizId }) },
  );
  assert.equal(gladCsvRes.status, 403);

  // Gladiator JSON sees ONLY own detailed rows, no forensics, no other student integrity
  const gladJsonRes = await analysisMod.GET(
    new NextRequest(`https://quorena.app/api/battle/${quizId}/analysis`, {
      headers: { Authorization: 'Bearer g1-tok' },
    }),
    { params: Promise.resolve({ quizId }) },
  );
  assert.equal(gladJsonRes.status, 200);
  const gladBody = await gladJsonRes.json();
  assert.equal(gladBody.canManageIntegrity, false);
  assert.equal(gladBody.forensics, undefined);
  assert.deepEqual(
    gladBody.detailed.map((r: { gladiatorId: string }) => r.gladiatorId),
    ['g-1'],
  );
  assert.deepEqual(Object.keys(gladBody.integritySummary), ['g-1']);

  // Creator JSON sees both rows with exact unrounded ms score parity and IRT fields
  const cmdJsonRes = await analysisMod.GET(
    new NextRequest(`https://quorena.app/api/battle/${quizId}/analysis`, {
      headers: { Authorization: 'Bearer cmd-tok' },
    }),
    { params: Promise.resolve({ quizId }) },
  );
  assert.equal(cmdJsonRes.status, 200);
  const cmdBody = await cmdJsonRes.json();
  assert.equal(cmdBody.timingFallbackUsed, false);
  assert.equal(cmdBody.questionBreakdown[0].timingSource, 'question_start');
  assert.equal(cmdBody.questionBreakdown[0].pValue, 0.5);
  assert.equal(cmdBody.questionBreakdown[0].discrimination, 0.12);
  assert.equal(cmdBody.questionBreakdown[0].irtDifficulty, -0.25);
  assert.equal(cmdBody.questionBreakdown[0].irtDiscrimination, 0.85);

  const g1Eng = cmdBody.engagement.find((e: { gladiatorId: string }) => e.gladiatorId === 'g-1');
  const g2Eng = cmdBody.engagement.find((e: { gladiatorId: string }) => e.gladiatorId === 'g-2');
  const g1Det = cmdBody.detailed.find((r: { gladiatorId: string }) => r.gladiatorId === 'g-1');
  const g2Det = cmdBody.detailed.find((r: { gladiatorId: string }) => r.gladiatorId === 'g-2');

  assert.equal(g1Eng.total, expectedG1Score);
  assert.equal(g1Det.pointsAwarded, expectedG1Score);
  assert.equal(g1Det.submittedAt, q1Start + 1234);

  assert.equal(g2Eng.total, expectedG2Score);
  assert.equal(g2Det.pointsAwarded, expectedG2Score);
  assert.equal(g2Det.submittedAt, null);

  // Creator CSV export neutralizes formula prefix and matches exact points
  const cmdCsvRes = await analysisMod.GET(
    new NextRequest(`https://quorena.app/api/battle/${quizId}/analysis?format=csv`, {
      headers: { Authorization: 'Bearer cmd-tok' },
    }),
    { params: Promise.resolve({ quizId }) },
  );
  assert.equal(cmdCsvRes.status, 200);
  const csvRows = parseCsvRows(String(cmdCsvRes.body));
  assert.equal(csvRows.length, 3);
  assert.equal(csvRows[1][0], 'Alice');
  assert.ok(csvRows[1][1].startsWith("'=SUM(A1:A2)"), 'Formula injection must be neutralized');
  assert.equal(Number(csvRows[1][5]), expectedG1Score);
  assert.equal(Number(csvRows[2][5]), expectedG2Score);

  // De-identified CSV strips student names
  const anonCsvRes = await analysisMod.GET(
    new NextRequest(`https://quorena.app/api/battle/${quizId}/analysis?format=csv&deidentified=1`, {
      headers: { Authorization: 'Bearer cmd-tok' },
    }),
    { params: Promise.resolve({ quizId }) },
  );
  assert.equal(anonCsvRes.status, 200);
  const anonText = String(anonCsvRes.body);
  assert.equal(anonText.includes('Alice'), false);
  assert.equal(anonText.includes('Bob'), false);
  assert.ok(anonText.includes('Gladiator-01'));
  assert.ok(anonText.includes('Gladiator-02'));
});

test('GET /api/battle/[quizId]/analysis flags historical fallback timing when started_at is missing', async () => {
  resetEnv();
  activeTokens.set('cmd-tok', { uid: 'cmd-1', role: 'commander' });
  await activeDb.collection('users').doc('cmd-1').set({ role: 'commander' });
  const quizId = 'HIST01';
  await activeDb.collection('quizzes').doc(quizId).set({
    title: 'Legacy Battle',
    created_by: 'cmd-1',
  });
  await activeDb.collection(`quizzes/${quizId}/questions`).doc('q1').set({
    text: 'Legacy question?',
    options: ['A', 'B'],
    timer: 30,
    sort_index: 0,
  });
  await activeDb.collection(`quizzes/${quizId}/answerKeys`).doc('q1').set({ correct_option_index: 0 });
  await activeDb.collection(`quizzes/${quizId}/participants`).doc('g-1').set({ name: 'One', score: 0, status: 'finished' });
  await activeDb.collection(`quizzes/${quizId}/questions/q1/submissions`).doc('g-1').set({
    selected_option: 0,
    submittedAt: 1_700_000_010_000,
  });

  const res = await analysisMod.GET(
    new NextRequest(`https://quorena.app/api/battle/${quizId}/analysis`, {
      headers: { Authorization: 'Bearer cmd-tok' },
    }),
    { params: Promise.resolve({ quizId }) },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.timingFallbackUsed, true);
  assert.equal(body.questionBreakdown[0].timingSource, 'earliest_submission');
  assert.equal(body.questionBreakdown[0].usingFallbackTiming, true);
});

// ---------------------------------------------------------------------------
// 3. executive/settings: isSafeLogoUrl blocks SVG data URIs
// ---------------------------------------------------------------------------

test('PUT /api/executive/settings rejects SVG/HTML data URIs in institutionLogo and allows raster PNG/HTTPS', async () => {
  resetEnv();
  activeTokens.set('exec-tok', { uid: 'exec-1', role: 'executive' });
  await activeDb.collection('users').doc('exec-1').set({ role: 'executive' });

  const sendLogo = (institutionLogo: string) =>
    settingsMod.PUT(
      new NextRequest('https://quorena.app/api/executive/settings', {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer exec-tok',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ settings: { institutionLogo } }),
      }),
    );

  const svgBase64 = await sendLogo('data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+');
  assert.equal(svgBase64.status, 400);

  const svgInline = await sendLogo('data:image/svg+xml,<svg onload=alert(1)/>');
  assert.equal(svgInline.status, 400);

  const htmlUri = await sendLogo('data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==');
  assert.equal(htmlUri.status, 400);

  const jsUri = await sendLogo('javascript:alert(1)');
  assert.equal(jsUri.status, 400);

  const pngOk = await sendLogo('data:image/png;base64,iVBORw0KGgo=');
  assert.equal(pngOk.status, 200);

  const httpsOk = await sendLogo('https://quorena.app/logo.png');
  assert.equal(httpsOk.status, 200);

  const emptyOk = await sendLogo('');
  assert.equal(emptyOk.status, 200);
});

// ---------------------------------------------------------------------------
// 4. executive/question-bank/[id]: strict option/difficulty/length validation
// ---------------------------------------------------------------------------

test('PATCH /api/executive/question-bank/[id] rejects non-string options, invalid difficulty, and malformed bounds', async () => {
  resetEnv();
  activeTokens.set('exec-tok', { uid: 'exec-1', role: 'executive' });
  await activeDb.collection('users').doc('exec-1').set({ role: 'executive' });
  await activeDb.collection('question_bank').doc('qb-1').set({
    title: 'Sample Set',
    text: 'Original question text',
    options: ['A', 'B'],
    correctAnswerIndex: 0,
    category: 'CS',
    difficulty: 'medium',
  });

  const patch = (payload: unknown) =>
    questionBankItemMod.PATCH(
      new NextRequest('https://quorena.app/api/executive/question-bank/qb-1', {
        method: 'PATCH',
        headers: {
          Authorization: 'Bearer exec-tok',
          'Content-Type': 'application/json',
        },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload),
      }),
      { params: Promise.resolve({ id: 'qb-1' }) },
    );

  // Invalid JSON
  assert.equal((await patch('{bad-json')).status, 400);
  // Non-string option elements
  assert.equal((await patch({ text: 'Valid question?', options: [123, 'B'], correctAnswerIndex: 0 })).status, 400);
  assert.equal((await patch({ text: 'Valid question?', options: [{ label: 'A' }, 'B'], correctAnswerIndex: 0 })).status, 400);
  assert.equal((await patch({ text: 'Valid question?', options: ['   ', 'B'], correctAnswerIndex: 0 })).status, 400);
  // Oversized option
  assert.equal((await patch({ text: 'Valid question?', options: ['x'.repeat(1001), 'B'], correctAnswerIndex: 0 })).status, 400);
  // Non-integer correctAnswerIndex
  assert.equal((await patch({ text: 'Valid question?', options: ['A', 'B'], correctAnswerIndex: 0.5 })).status, 400);
  // Invalid difficulty enum
  assert.equal((await patch({ text: 'Valid question?', options: ['A', 'B'], correctAnswerIndex: 0, difficulty: 'impossible' })).status, 400);
  // Non-string explanation
  assert.equal((await patch({ text: 'Valid question?', options: ['A', 'B'], correctAnswerIndex: 0, explanation: 42 })).status, 400);
  // Valid payload succeeds and trims values
  const okRes = await patch({
    text: '  Updated valid question?  ',
    options: ['  Alpha  ', '  Beta  '],
    correctAnswerIndex: 1,
    difficulty: 'HARD',
    category: '  Algorithms  ',
    tags: '  graphs  ',
    explanation: '  Because Beta.  ',
  });
  assert.equal(okRes.status, 200);
  const stored = (await activeDb.collection('question_bank').doc('qb-1').get()).data()!;
  assert.equal(stored.text, 'Updated valid question?');
  assert.deepEqual(stored.options, ['Alpha', 'Beta']);
  assert.equal(stored.difficulty, 'hard');
  assert.equal(stored.category, 'Algorithms');
  assert.equal(stored.tags, 'graphs');
});

// ---------------------------------------------------------------------------
// 5. executive/export allowlists & institution_domain scoping
// ---------------------------------------------------------------------------

test('executive export sanitizers strip arbitrary fields for questions, battles, and audit-logs', () => {
  const qRow = sanitizeQuestionBankExportRow(
    'q1',
    {
      text: 'Q?',
      options: ['A', 'B'],
      correctAnswerIndex: 0,
      createdBy: 'u1',
      createdAt: { toMillis: () => 1700 },
      internalNotes: 'secret',
      secretToken: 'tok',
    },
    { mode: 'deidentified', creatorAliasMap: new Map([['u1', 'user-01']]) },
  );
  assert.equal(qRow.createdBy, 'user-01');
  assert.equal(qRow.createdAt, 1700);
  assert.equal('internalNotes' in qRow, false);
  assert.equal('secretToken' in qRow, false);
  const qAllowed = new Set<string>(['id', ...QUESTION_BANK_EXPORT_ALLOWLIST]);
  for (const key of Object.keys(qRow)) assert.ok(qAllowed.has(key));

  const bRow = sanitizeBattleExportRow(
    'b1',
    {
      title: 'Exam',
      status: 'finished',
      created_by: 'u1',
      session_secret: 'nope',
      rawInternal: true,
    },
    { mode: 'deidentified', creatorAliasMap: new Map([['u1', 'user-01']]) },
  );
  assert.equal(bRow.created_by, 'user-01');
  assert.equal('session_secret' in bRow, false);
  assert.equal('rawInternal' in bRow, false);
  const bAllowed = new Set<string>(['id', ...BATTLE_EXPORT_ALLOWLIST]);
  for (const key of Object.keys(bRow)) assert.ok(bAllowed.has(key));

  const aRow = sanitizeAuditLogExportRow(
    'a1',
    {
      timestamp: 123,
      actor: 'u1',
      actorRole: 'executive',
      action: 'settings_changed',
      target: 'global',
      metadata: { email: 'leak@example.com', apiToken: 'bad', updatedKeys: ['theme'] },
      ipAddress: '10.0.0.1',
    },
    { mode: 'deidentified', creatorAliasMap: new Map([['u1', 'user-01']]) },
  );
  assert.equal(aRow.actor, 'user-01');
  assert.equal('ipAddress' in aRow, false);
  assert.deepEqual(aRow.metadata, { updatedKeys: ['theme'] });
  const aAllowed = new Set<string>(['id', ...AUDIT_LOG_EXPORT_ALLOWLIST]);
  for (const key of Object.keys(aRow)) assert.ok(aAllowed.has(key));
});

test('GET /api/executive/export scopes domain-bound executives and keeps empty-domain executives global', async () => {
  resetEnv();
  activeTokens.set('exec-domain', { uid: 'exec-a', role: 'executive', email: 'admin@a.edu' });
  activeTokens.set('exec-global', { uid: 'exec-g', role: 'executive', email: 'root@quorena.app' });

  await activeDb.collection('users').doc('exec-a').set({ role: 'executive', institution_domain: 'a.edu', email: 'admin@a.edu' });
  await activeDb.collection('users').doc('exec-g').set({ role: 'executive', institution_domain: null, email: 'root@quorena.app' });
  await activeDb.collection('users').doc('u-a').set({ role: 'commander', institution_domain: 'a.edu', email: 'c@a.edu', secretField: 'x' });
  await activeDb.collection('users').doc('u-b').set({ role: 'commander', institution_domain: 'b.edu', email: 'c@b.edu', secretField: 'y' });

  await activeDb.collection('question_bank').doc('qa').set({ text: 'A question', createdBy: 'u-a', privateBlob: 'hide' });
  await activeDb.collection('question_bank').doc('qb').set({ text: 'B question', createdBy: 'u-b', privateBlob: 'hide' });

  await activeDb.collection('quizzes').doc('ba').set({ title: 'A battle', created_by: 'u-a', allowed_gladiator_domain: 'a.edu', internal: 'hide' });
  await activeDb.collection('quizzes').doc('bb').set({ title: 'B battle', created_by: 'u-b', allowed_gladiator_domain: 'b.edu', internal: 'hide' });

  await activeDb.collection('auditLogs').doc('la').set({ timestamp: 200, actor: 'u-a', action: 'x', secretMeta: 'hide' });
  await activeDb.collection('auditLogs').doc('lb').set({ timestamp: 100, actor: 'u-b', action: 'y', secretMeta: 'hide' });

  // Domain-scoped executive receives only a.edu records across all types
  for (const [type, expectedId] of [
    ['questions', 'qa'],
    ['battles', 'ba'],
    ['audit-logs', 'la'],
  ] as const) {
    const res = await executiveExportMod.GET(
      new NextRequest(`https://quorena.app/api/executive/export?type=${type}&format=json`, {
        headers: { Authorization: 'Bearer exec-domain' },
      }),
    );
    assert.equal(res.status, 200);
    const rows = await res.json();
    assert.deepEqual(rows.map((r: { id: string }) => r.id), [expectedId]);
    assert.equal('privateBlob' in rows[0], false);
    assert.equal('internal' in rows[0], false);
    assert.equal('secretMeta' in rows[0], false);
  }

  // Empty-domain executive still gets all records globally
  const globalBattlesRes = await executiveExportMod.GET(
    new NextRequest('https://quorena.app/api/executive/export?type=battles&format=json', {
      headers: { Authorization: 'Bearer exec-global' },
    }),
  );
  assert.equal(globalBattlesRes.status, 200);
  const globalBattles = await globalBattlesRes.json();
  assert.equal(globalBattles.length, 2);
});

// ---------------------------------------------------------------------------
// 6. MCP rebrand + OPTIONS 204 + valid POST
// ---------------------------------------------------------------------------

test('MCP endpoint serves OPTIONS 204 and Quorena-branded tool metadata on POST', async () => {
  resetEnv();
  const optRes = await mcpMod.OPTIONS();
  assert.equal(optRes.status, 204);

  const listRes = await mcpMod.POST(
    new NextRequest('https://quorena.app/api/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    }),
  );
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.match(JSON.stringify(listJson), /Quorena MCP server endpoint/);
  assert.doesNotMatch(JSON.stringify(listJson), /Knowledge Arena/i);

  const callRes = await mcpMod.POST(
    new NextRequest('https://quorena.app/api/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_arena_status', arguments: {} },
      }),
    }),
  );
  assert.equal(callRes.status, 200);
  const callJson = await callRes.json();
  assert.equal(callJson.result.content[0].text, 'Quorena MCP is live!');
});

// ---------------------------------------------------------------------------
// 7. Web Crypto PRNG helpers
// ---------------------------------------------------------------------------

test('generateRoomCode, generateSubmissionNonce, and shuffleMcqOptions work with Web Crypto', () => {
  const code = generateRoomCode();
  assert.match(code, /^[A-Z0-9]{6}$/);

  const n1 = generateSubmissionNonce();
  const n2 = generateSubmissionNonce();
  assert.ok(n1.length >= 16);
  assert.notEqual(n1, n2);

  const q = { options: ['Alpha', 'Beta', 'Gamma', 'Delta'], correctAnswerIndex: 2 };
  const shuffled = shuffleMcqOptions(q, () => {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return buf[0] / 0x100000000;
  });
  assert.equal(shuffled.options[shuffled.correctAnswerIndex], 'Gamma');
  assert.deepEqual([...shuffled.options].sort(), [...q.options].sort());
});

// ---------------------------------------------------------------------------
// 8. Regression locks for second-pass review fixes
// ---------------------------------------------------------------------------

test('analysis route aligns earliest_submission across submittedAt/clientTime, excludes -1 blanks, handles pause/resume, and sanitizes CSV filename', async () => {
  resetEnv();
  activeTokens.set('cmd-tok', { uid: 'cmd-1', role: 'commander' });
  await activeDb.collection('users').doc('cmd-1').set({ role: 'commander' });

  const quizId = 'MIXED01';
  const base = 1_700_000_000_000;
  const scoringConfig = normalizeScoringConfig({
    score_max: 1000,
    score_min: 100,
    wrong_penalty: 0,
    time_decay: true,
    streak_multiplier: 0,
    time_limit_seconds: 20,
  });

  await activeDb.collection('quizzes').doc(quizId).set({
    title: 'Mixed Timing Test',
    created_by: 'cmd-1',
    scoring_config: scoringConfig,
  });
  await activeDb.collection(`quizzes/${quizId}/config`).doc('settings').set({
    scoring_config: scoringConfig,
    governance_config: { negative_marking: false },
  });
  // Q1: historical (no started_at) — g-1 has submittedAt at +1s, g-2 has clientTime-only at +9s, g-3 is blank (-1)
  await activeDb.collection(`quizzes/${quizId}/questions`).doc('q1').set({
    text: 'Historical Q?',
    options: ['A', 'B'],
    timer: 20,
    sort_index: 0,
  });
  await activeDb.collection(`quizzes/${quizId}/answerKeys`).doc('q1').set({ correct_option_index: 1 });
  // Q2: synchronized with 1 pause/resume (original start = base, paused 10s -> started_at = base+10s, question_paused_ms = 10s)
  await activeDb.collection(`quizzes/${quizId}/questions`).doc('q2').set({
    text: 'Paused Q?',
    options: ['X', 'Y'],
    timer: 20,
    sort_index: 1,
    started_at: base + 10_000,
    question_paused_ms: 10_000,
  });
  await activeDb.collection(`quizzes/${quizId}/answerKeys`).doc('q2').set({ correct_option_index: 0 });

  await activeDb.collection(`quizzes/${quizId}/participants`).doc('g-1').set({ name: 'Alice', score: 0, status: 'finished' });
  await activeDb.collection(`quizzes/${quizId}/participants`).doc('g-2').set({ name: 'Bob', score: 0, status: 'finished' });
  await activeDb.collection(`quizzes/${quizId}/participants`).doc('g-3').set({ name: 'Cara', score: 0, status: 'finished' });

  await activeDb.collection(`quizzes/${quizId}/questions/q1/submissions`).doc('g-1').set({
    selected_option: 1,
    submittedAt: base + 1_000,
  });
  await activeDb.collection(`quizzes/${quizId}/questions/q1/submissions`).doc('g-2').set({
    selected_option: 1,
    clientTime: base + 9_000,
  });
  await activeDb.collection(`quizzes/${quizId}/questions/q1/submissions`).doc('g-3').set({
    selected_option: -1,
    submittedAt: base + 5_000,
  });

  // g-1 submitted BEFORE pause (at base+4s < shifted started_at base+10s -> elapsed 4s)
  await activeDb.collection(`quizzes/${quizId}/questions/q2/submissions`).doc('g-1').set({
    selected_option: 0,
    submittedAt: base + 4_000,
  });
  // g-2 submitted AFTER resume (at base+16s >= shifted started_at base+10s -> elapsed 6s)
  await activeDb.collection(`quizzes/${quizId}/questions/q2/submissions`).doc('g-2').set({
    selected_option: 0,
    submittedAt: base + 16_000,
  });

  const res = await analysisMod.GET(
    new NextRequest(`https://quorena.app/api/battle/${quizId}/analysis`, {
      headers: { Authorization: 'Bearer cmd-tok' },
    }),
    { params: Promise.resolve({ quizId }) },
  );
  assert.equal(res.status, 200);
  const body = await res.json();

  // Blank (-1) doc excluded from submittedCount and computed pValue
  const q1 = body.questionBreakdown[0];
  assert.equal(q1.submittedCount, 2);
  assert.equal(q1.correctCount, 2);
  assert.equal(q1.pValue, 1);
  assert.equal(q1.avgTimeSec, 8);

  // g-2 on Q1 compares clientTime (base+9s) to g-1 submittedAt (base+1s) => 8000ms (NOT 1000ms!)
  const g2Q1 = body.detailed.find((r: { gladiatorId: string; questionId: string }) => r.gladiatorId === 'g-2' && r.questionId === 'q1');
  assert.equal(g2Q1.timeTakenSec, 8);
  assert.equal(g2Q1.pointsAwarded, computeCorrectScore(scoringConfig, 8_000, 20_000));

  // Pause/resume timing parity on Q2
  const g1Q2 = body.detailed.find((r: { gladiatorId: string; questionId: string }) => r.gladiatorId === 'g-1' && r.questionId === 'q2');
  const g2Q2 = body.detailed.find((r: { gladiatorId: string; questionId: string }) => r.gladiatorId === 'g-2' && r.questionId === 'q2');
  assert.equal(g1Q2.timeTakenSec, 4);
  assert.equal(g1Q2.pointsAwarded, computeCorrectScore(scoringConfig, 4_000, 20_000));
  assert.equal(g2Q2.timeTakenSec, 6);
  assert.equal(g2Q2.pointsAwarded, computeCorrectScore(scoringConfig, 6_000, 20_000));
});

test('POST /api/executive/settings rejects whitespace-only base64 PNG data URI', async () => {
  resetEnv();
  activeTokens.set('exec-tok', { uid: 'exec-1', role: 'executive' });
  await activeDb.collection('users').doc('exec-1').set({ role: 'executive' });
  const res = await settingsMod.PUT(
    new NextRequest('https://quorena.app/api/executive/settings', {
      method: 'PUT',
      headers: {
        Authorization: 'Bearer exec-tok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ settings: { institutionLogo: 'data:image/png;base64,   ' } }),
    }),
  );
  assert.equal(res.status, 400);
});

test('POST /api/executive/question-bank and /bulk validate option types, null entries, difficulty enum, and setIds', async () => {
  resetEnv();
  activeTokens.set('exec-tok', { uid: 'exec-1', role: 'executive' });
  await activeDb.collection('users').doc('exec-1').set({ role: 'executive' });

  const postBank = (payload: unknown) =>
    questionBankMod.POST(
      new NextRequest('https://quorena.app/api/executive/question-bank', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer exec-tok',
          'Content-Type': 'application/json',
        },
        body: typeof payload === 'string' ? payload : JSON.stringify(payload),
      }),
    );

  assert.equal((await postBank('{bad')).status, 400);
  assert.equal((await postBank({ questions: [null] })).status, 400);
  assert.equal((await postBank({ questions: [{ text: 'Valid question?', options: [123, 'B'], correctAnswerIndex: 0 }] })).status, 400);
  assert.equal((await postBank({ questions: [{ text: 'Valid question?', options: ['A', '   '], correctAnswerIndex: 0 }] })).status, 400);
  assert.equal((await postBank({ questions: [{ text: 'Valid question?', options: ['A', 'B'], correctAnswerIndex: 0.5 }] })).status, 400);
  assert.equal((await postBank({ questions: [{ text: 'Valid question?', options: ['A', 'B'], correctAnswerIndex: 0 }], difficulty: 'extreme' })).status, 400);

  const okRes = await postBank({
    questions: [{ text: '  What is 3 + 3?  ', options: ['  5  ', '  6  '], correctAnswerIndex: 1, explanation: '  Basic math.  ' }],
    category: '  Math  ',
    difficulty: 'EASY',
    tags: '  arithmetic  ',
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  const saved = (await activeDb.collection('question_bank').doc(okBody.ids[0]).get()).data()!;
  assert.equal(saved.text, 'What is 3 + 3?');
  assert.deepEqual(saved.options, ['5', '6']);
  assert.equal(saved.difficulty, 'easy');

  const badBulkSetIds = await questionBankBulkMod.POST(
    new NextRequest('https://quorena.app/api/executive/question-bank/bulk', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer exec-tok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ setIds: ['valid-set', 42], difficulty: 'HARD' }),
    }),
  );
  assert.equal(badBulkSetIds.status, 400);
});

test('sanitizeAuditLogExportRow strips secrets in all modes and recursively redacts PII/targets in deidentified mode', async () => {
  const raw = {
    timestamp: 500,
    actor: 'exec-1',
    actorRole: 'executive',
    action: 'commander_created',
    target: 'cmd-new-uid',
    metadata: {
      email: 'alice@a.edu',
      displayName: 'Alice Smith',
      participants: 'u1,u2',
      apiKey: 'AIza-fake',
      nested: {
        passwordHash: 'secret',
        ipAddress: '10.0.0.2',
        note: 'Invited bob@b.edu to review',
        updatedKeys: ['theme'],
      },
    },
  };
  const aliases = new Map([['exec-1', 'user-01']]);

  const std = sanitizeAuditLogExportRow('log-1', raw, { mode: 'standard', creatorAliasMap: aliases });
  const stdMeta = std.metadata as Record<string, unknown>;
  const stdNested = stdMeta.nested as Record<string, unknown>;
  assert.equal(std.target, 'cmd-new-uid');
  assert.equal('apiKey' in stdMeta, false);
  assert.equal('passwordHash' in stdNested, false);
  assert.equal(stdMeta.displayName, 'Alice Smith');

  const anon = sanitizeAuditLogExportRow('log-1', raw, { mode: 'deidentified', creatorAliasMap: aliases });
  const anonMeta = anon.metadata as Record<string, unknown>;
  const anonNested = anonMeta.nested as Record<string, unknown>;
  assert.equal(anon.actor, 'user-01');
  assert.equal(anon.target, 'user-redacted');
  assert.equal('email' in anonMeta, false);
  assert.equal('displayName' in anonMeta, false);
  assert.equal('participants' in anonMeta, false);
  assert.equal('apiKey' in anonMeta, false);
  assert.equal('passwordHash' in anonNested, false);
  assert.equal('ipAddress' in anonNested, false);
  assert.equal(anonNested.note, 'Invited [redacted-email] to review');
  assert.deepEqual(anonNested.updatedKeys, ['theme']);

  // Verify CSV export works and domain-scoped users export only scans users collection once
  resetEnv();
  activeTokens.set('exec-domain', { uid: 'exec-a', role: 'executive', email: 'admin@a.edu' });
  await activeDb.collection('users').doc('exec-a').set({ role: 'executive', institution_domain: 'a.edu', email: 'admin@a.edu' });
  await activeDb.collection('auditLogs').doc('la').set({ ...raw, actor: 'exec-a' });

  const csvRes = await executiveExportMod.GET(
    new NextRequest('https://quorena.app/api/executive/export?type=audit-logs&format=csv&mode=deidentified', {
      headers: { Authorization: 'Bearer exec-domain' },
    }),
  );
  assert.equal(csvRes.status, 200);
  const csvText = String(csvRes.body);
  assert.equal(csvText.includes('Alice Smith'), false);
  assert.equal(csvText.includes('bob@b.edu'), false);
  assert.equal(csvText.includes('cmd-new-uid'), false);

  activeDb.collectionGetCounts.clear();
  const usersRes = await executiveExportMod.GET(
    new NextRequest('https://quorena.app/api/executive/export?type=users&format=csv', {
      headers: { Authorization: 'Bearer exec-domain' },
    }),
  );
  assert.equal(usersRes.status, 200);
  assert.equal(activeDb.collectionGetCounts.get('users'), 1);
});

test('MCP endpoint enforces per-IP rate limiting with CORS headers', async () => {
  resetEnv();
  const ip = '198.51.100.77';
  const windowStart = Math.floor(Date.now() / 60000) * 60000;
  await activeDb.collection('rate_limits').doc(`mcp:${ip}`).set({
    windowStart,
    count: 60,
    expiresAt: windowStart + 60000,
  });

  const res = await mcpMod.POST(
    new NextRequest('https://quorena.app/api/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'x-real-ip': ip,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    }),
  );
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
});
