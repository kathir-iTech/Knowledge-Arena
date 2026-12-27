import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import {
  checkCodeDelimiterBalance,
  checkLengthAndLexicalCueing,
  checkMathBalance,
  createSeededRng,
  hasBannedMetaOption,
  shuffleMcqOptions,
  validateMcqQuestion,
} from '@/ai/mcq-validator';
import { scanTextForPii } from '@/lib/pii-scanner';
import {
  dotProduct,
  embedTextsBatch,
  l2Normalize,
} from '@/ai/embeddings';
import {
  charNgramJaccard,
  dedupeQuestionsLayer1,
  dedupeQuestionsSemantic,
  extractEntitySignature,
  haveDifferentEntitySignatures,
} from '@/ai/semantic-dedupe';
import { _resetKeyResolverForTesting } from '@/ai/key-resolver';
import { clearAiPlatformConfigCache } from '@/ai/runtime';

// ---------------------------------------------------------------------------
// 1. mcq-validator.ts
// ---------------------------------------------------------------------------

test('mcq-validator bans meta-options case-insensitively without false positives', () => {
  for (const banned of [
    'All of the above',
    'none of the above.',
    'BOTH A AND B',
    'a and b',
    '(A) & (B)',
    'Options B and C only',
    'All the above',
    'A, B, and C',
    'Neither A nor B',
  ]) {
    assert.ok(hasBannedMetaOption(banned), `expected "${banned}" to be banned`);
  }

  for (const allowed of ['Vitamin A and B', 'Mitochondria', 'Binary search tree', 'O(n log n)']) {
    assert.equal(hasBannedMetaOption(allowed), null, `expected "${allowed}" to pass`);
  }
});

test('mcq-validator checks math delimiters, LaTeX braces, and ignores prose currency', () => {
  assert.deepEqual(checkMathBalance('The price increased from $5 to $10 per unit.'), []);
  assert.deepEqual(checkMathBalance('Tickets cost $25 today and $50 tomorrow.'), []);
  assert.deepEqual(checkMathBalance('Evaluate $\\frac{x^2 + 1}{2}$ and $$\\sum_{i=1}^{n} i$$.'), []);
  assert.deepEqual(checkMathBalance('Use \\(a + b\\) or \\[c^{2} = a^{2} + b^{2}\\].'), []);
  assert.deepEqual(checkMathBalance('Inside JS template ``const msg = `${x}` + $PATH;`` is fine.'), []);

  assert.ok(checkMathBalance('Broken inline $x + 1 math').length > 0);
  assert.ok(checkMathBalance('Broken display $$x^2').length > 0);
  assert.ok(checkMathBalance('Broken paren \\(x + 1').length > 0);
  assert.ok(checkMathBalance('Broken bracket \\[x + 1').length > 0);
  assert.ok(checkMathBalance('Unbalanced brace $\\frac{1}{2$').length > 0);
  assert.ok(checkMathBalance('Unbalanced brace $$\\sqrt{x + 1$$').length > 0);
});

test('mcq-validator checks codeSnippet delimiters while ignoring strings and comments', () => {
  assert.deepEqual(
    checkCodeDelimiterBalance(`
      // unmatched { in line comment
      /* unmatched ( in block comment */
      # unmatched [ in python comment
      function ok(arr) { return arr.map((x) => ({ msg: "{not a brace" })); }
    `),
    []
  );
  assert.ok(checkCodeDelimiterBalance('function bad(x) { return [x; }').length > 0);
  assert.ok(checkCodeDelimiterBalance('const a = (1 + 2;').length > 0);
  assert.ok(checkCodeDelimiterBalance('const b = [1, 2}').length > 0);
});

test('mcq-validator flags length/lexical cueing warnings and shuffles deterministically', () => {
  const warnings = checkLengthAndLexicalCueing({
    text: 'Why does distributed consensus handle partitions safely?',
    options: [
      'A quorum protocol ensures distributed consensus handles partitions safely under network faults',
      'Always crashes',
      'Never replies',
      'Only logs data',
    ],
    correctAnswerIndex: 0,
  });
  assert.ok(warnings.some((w) => w.includes('Length cueing')));
  assert.ok(warnings.some((w) => w.includes('Lexical cueing')));

  const base = {
    text: 'Which structure is LIFO?',
    options: ['Stack', 'Queue', 'Heap', 'Graph'],
    correctAnswerIndex: 0,
  };
  const shuffled1 = shuffleMcqOptions(base, createSeededRng(42));
  const shuffled2 = shuffleMcqOptions(base, createSeededRng(42));
  assert.deepEqual(shuffled1, shuffled2);
  assert.equal(shuffled1.options[shuffled1.correctAnswerIndex], 'Stack');
  assert.equal(base.correctAnswerIndex, 0, 'shuffle must not mutate input');

  const invalid = validateMcqQuestion({
    text: 'Choose the right answer',
    options: ['Option 1', 'Option 2', 'Option 3', 'All of the above'],
    correctAnswerIndex: 3,
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.some((e) => e.includes('meta-option')));
});

// ---------------------------------------------------------------------------
// 2. pii-scanner.ts
// ---------------------------------------------------------------------------

test('pii-scanner detects emails, phones, Aadhaar-like numbers, and student IDs with redacted snippets only', () => {
  const sample = [
    'Course 25CS301 lecture notes for OOP.',
    'Contact: student.alpha@example.edu or +91 98765 43210.',
    'Intl desk: +1 (415) 555-0198.',
    'Aadhaar sample: 2345 6789 0123.',
    'Roll No: 22BCE1234 submitted lab.',
  ].join(' ');

  const result = scanTextForPii(sample);
  assert.equal(result.hasPii, true);
  assert.equal(result.counts.email, 1);
  assert.equal(result.counts.phone, 2);
  assert.equal(result.counts.aadhaar, 1);
  assert.equal(result.counts.student_id, 1);

  const serialized = JSON.stringify(result);
  for (const raw of ['student.alpha@example.edu', '98765 43210', '555-0198', '2345 6789 0123', '22BCE1234']) {
    assert.ok(!serialized.includes(raw), `raw PII "${raw}" must never appear in scan output`);
  }
  assert.ok(serialized.includes('[REDACTED_EMAIL]'));
  assert.ok(serialized.includes('[REDACTED_PHONE]'));
  assert.ok(serialized.includes('[REDACTED_AADHAAR]'));
  assert.ok(serialized.includes('[REDACTED_STUDENT_ID]'));

  const cleanCourseText = 'PSG iTech 25CS301 Data Structures covers AVL trees and graphs.';
  const cleanResult = scanTextForPii(cleanCourseText);
  assert.equal(cleanResult.hasPii, false);
  assert.equal(cleanResult.totalCount, 0);
});

// ---------------------------------------------------------------------------
// 3. embeddings.ts
// ---------------------------------------------------------------------------

test('embeddings manually L2-normalizes vectors, computes dot product, and falls back to null on failure', async () => {
  const norm = l2Normalize([3, 4, 0]);
  assert.ok(norm instanceof Float32Array);
  assert.ok(Math.abs(dotProduct(norm, norm) - 1) < 1e-6);
  assert.ok(Math.abs(norm[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(norm[1] - 0.8) < 1e-6);

  const zero = l2Normalize([0, 0, 0]);
  assert.equal(dotProduct(zero, zero), 0);

  let sentUrl = '';
  let sentHeaderKey: string | null = null;
  let sentBody: { requests?: Array<{ taskType?: string; outputDimensionality?: number; model?: string }> } = {};
  const vectors = await embedTextsBatch(['alpha', 'beta'], {
    apiKey: 'fake-embed-key',
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      sentUrl = String(input);
      sentHeaderKey = new Headers(init?.headers).get('x-goog-api-key');
      sentBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          embeddings: [
            { values: [3, 4, 0] },
            { values: [0, 5, 0] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch,
  });

  assert.ok(sentUrl.includes('gemini-embedding-001:batchEmbedContents'));
  assert.ok(!sentUrl.includes('key='));
  assert.equal(sentHeaderKey, 'fake-embed-key');
  assert.equal(sentBody.requests?.[0]?.taskType, 'SEMANTIC_SIMILARITY');
  assert.equal(sentBody.requests?.[0]?.outputDimensionality, 768);
  assert.ok(vectors && vectors[0] && vectors[1]);
  assert.ok(Math.abs(dotProduct(vectors[0], vectors[0]) - 1) < 1e-6);
  assert.ok(Math.abs(dotProduct(vectors[0], vectors[1]) - 0.8) < 1e-6);

  const failed = await embedTextsBatch(['alpha', 'beta'], {
    apiKey: 'fake-embed-key',
    fetchFn: (async () => new Response('fail', { status: 500 })) as typeof fetch,
  });
  assert.equal(failed, null);
});

// ---------------------------------------------------------------------------
// 4. semantic-dedupe.ts
// ---------------------------------------------------------------------------

test('semantic-dedupe Layer 1 uses char 4-gram Jaccard >= 0.85 and protects STEM entity diffs', () => {
  const q1 = { text: 'What is the time complexity of binary search on a sorted array?' };
  const q2 = { text: 'What is the time complexity of binary search on a sorted array now?' };
  assert.ok(charNgramJaccard(q1.text, q2.text) >= 0.85);
  const resDup = dedupeQuestionsLayer1([q1], [q2]);
  assert.equal(resDup.dropped, 1);
  assert.equal(resDup.kept.length, 0);

  // Numeric constant diff guard
  const numA = { text: 'What is the output of printing `x + 5` when `x = 2`?' };
  const numB = { text: 'What is the output of printing `x + 7` when `x = 2`?' };
  assert.equal(haveDifferentEntitySignatures(extractEntitySignature(numA.text), extractEntitySignature(numB.text)), true);
  assert.equal(dedupeQuestionsLayer1([numA], [numB]).kept.length, 1);

  // Operator diff guard
  const opA = { text: 'What is the result of `a + b` for equal integers?' };
  const opB = { text: 'What is the result of `a - b` for equal integers?' };
  assert.equal(haveDifferentEntitySignatures(extractEntitySignature(opA.text), extractEntitySignature(opB.text)), true);
  assert.equal(dedupeQuestionsLayer1([opA], [opB]).kept.length, 1);

  // Code identifier diff guard
  const idA = { text: 'What does `binarySearch(arr)` return when missing?' };
  const idB = { text: 'What does `linearSearch(arr)` return when missing?' };
  assert.equal(haveDifferentEntitySignatures(extractEntitySignature(idA.text), extractEntitySignature(idB.text)), true);
  assert.equal(dedupeQuestionsLayer1([idA], [idB]).kept.length, 1);

  // Math expression diff guard
  const mathA = { text: 'Evaluate $\\sin(x)$ at the origin.' };
  const mathB = { text: 'Evaluate $\\cos(x)$ at the origin.' };
  assert.equal(haveDifferentEntitySignatures(extractEntitySignature(mathA.text), extractEntitySignature(mathB.text)), true);
  assert.equal(dedupeQuestionsLayer1([mathA], [mathB]).kept.length, 1);
});

test('semantic-dedupe Layer 2 collapses paraphrases >= 0.90, enforces entity guard, and falls back to Layer 1 on error', async () => {
  const existing = [{ text: 'Why do hash tables achieve constant average lookup time?' }];
  const incoming = [
    { text: 'Explain what enables constant expected retrieval speed in a hash map.' }, // paraphrase (same empty entity sig)
    { text: 'Explain what enables O(1) expected retrieval speed in a hash map.' }, // entity diff (`O(1)`) must NOT collapse even at high dot
    { text: 'How do red-black trees maintain logarithmic height?' },
  ];

  // Embeddings say items 0 and 1 match existing (dot=0.96), item 2 is orthogonal (dot=0.0).
  const res = await dedupeQuestionsSemantic(existing, incoming, {
    embedFn: async (texts) =>
      texts.map((t) => {
        if (t.includes('red-black')) return l2Normalize([0, 1]);
        if (t.includes('hash map')) return l2Normalize([0.96, 0.28]);
        return l2Normalize([1, 0]);
      }),
  });
  assert.equal(res.usedEmbeddings, true);
  assert.equal(res.dropped, 1);
  assert.equal(res.kept.length, 2);
  assert.ok(res.kept.some((q) => q.text.includes('O(1)')), 'entity diff guard must preserve O(1) variant');
  assert.ok(res.kept.some((q) => q.text.includes('red-black')));

  // Graceful fallback to Layer 1 when embedFn throws
  const fallback = await dedupeQuestionsSemantic(existing, incoming, {
    embedFn: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(fallback.usedEmbeddings, false);
  assert.equal(fallback.kept.length, 3);
});

// ---------------------------------------------------------------------------
// 5. Forge flow v2 schema, MAX_TOKENS quarantine, thinkingLevel & telemetry
// ---------------------------------------------------------------------------

test('runForgeTick sends rationale-first responseJsonSchema (zero number fields), sets thinkingLevel & maxOutputTokens, quarantines MAX_TOKENS, and logs usage telemetry', async () => {
  const g = globalThis as Record<string, unknown>;
  const prevDb = g.__firebaseDb;
  const prevFetch = globalThis.fetch;
  const prevKeys = process.env.GEMINI_API_KEYS;
  const prevRot = process.env.AI_ALLOW_KEY_ROTATION;

  const docs = new Map<string, Record<string, unknown>>();
  const aiLogs: Record<string, unknown>[] = [];

  const makeDocRef = (path: string) => ({
    id: path.split('/').pop() ?? '',
    path,
    collection: (sub: string) => makeCollectionRef(`${path}/${sub}`),
    async get() {
      const d = docs.get(path);
      return { id: path.split('/').pop() ?? '', exists: d !== undefined, ref: this, data: () => (d ? { ...d } : undefined) };
    },
    async set(data: Record<string, unknown>) { docs.set(path, { ...data }); },
    async update(patch: Record<string, unknown>) {
      const prev = docs.get(path) ?? {};
      const next = { ...prev };
      for (const [k, v] of Object.entries(patch)) {
        if (v && typeof v === 'object' && 'elements' in (v as Record<string, unknown>)) {
          const arr = Array.isArray(next[k]) ? [...(next[k] as unknown[])] : [];
          arr.push(...((v as { elements: unknown[] }).elements));
          next[k] = arr;
        } else {
          next[k] = v;
        }
      }
      docs.set(path, next);
    },
  });

  const makeCollectionRef = (colPath: string) => ({
    doc: (id?: string) => makeDocRef(`${colPath}/${id ?? 'auto_1'}`),
    where() { return this; },
    orderBy() { return this; },
    limit() { return this; },
    async add(data: Record<string, unknown>) {
      aiLogs.push(data);
      return makeDocRef(`${colPath}/log_${aiLogs.length}`);
    },
    async get() {
      const prefix = `${colPath}/`;
      const matched = [...docs.entries()]
        .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
        .map(([p, d]) => ({ id: p.split('/').pop() ?? '', exists: true, ref: makeDocRef(p), data: () => ({ ...d }) }));
      return { empty: matched.length === 0, size: matched.length, docs: matched };
    },
  });

  g.__firebaseDb = {
    collection: makeCollectionRef,
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        get: (r: ReturnType<typeof makeDocRef>) => r.get(),
        update: (r: ReturnType<typeof makeDocRef>, patch: Record<string, unknown>) => r.update(patch),
        set: (r: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) => r.set(data),
      };
      return fn(tx);
    },
  };

  docs.set('ai_jobs/job-max', {
    userId: 'cmd-1',
    userRole: 'commander',
    difficulty: 'hard',
    questionCount: 1,
    fileCount: 1,
    fileTypes: ['txt'],
    status: 'queued',
    cursor: { chunkIndex: 0, modelIndex: 0, ticks: 0 },
    generatedCount: 0,
    progressNote: 'queued',
    engine: null,
    error: null,
    consecutiveFailures: 0,
    nextAttemptAt: 0,
    lastTickAt: null,
    workerToken: 'worker-secret-token',
    contentHash: 'hash-max',
    createdAt: Date.now() - 1000,
    updatedAt: Date.now() - 1000,
    leaseBy: null,
    leaseExpiresAt: 0,
    expiresAt: Date.now() + 60_000,
  });
  docs.set('ai_jobs/job-max/payload/text_0', {
    kind: 'text',
    index: 0,
    text: 'Stacks operate in LIFO order while queues operate in FIFO order. Binary search requires sorted input.',
  });

  docs.set('ai_jobs/job-ok', {
    ...docs.get('ai_jobs/job-max')!,
    difficulty: 'moderate',
    contentHash: 'hash-ok',
  });
  docs.set('ai_jobs/job-ok/payload/text_0', {
    kind: 'text',
    index: 0,
    text: 'Stacks operate in LIFO order while queues operate in FIFO order. Binary search requires sorted input.',
  });

  process.env.GEMINI_API_KEYS = 'test-forge-key';
  delete process.env.AI_ALLOW_KEY_ROTATION;
  _resetKeyResolverForTesting();
  clearAiPlatformConfigCache();

  const seenBodies: Array<Record<string, unknown>> = [];
  let mode: 'max_tokens' | 'ok' = 'max_tokens';
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    seenBodies.push(body);
    if (mode === 'max_tokens') {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              finishReason: 'MAX_TOKENS',
              // Deliberately valid-looking JSON prefix that MUST be quarantined and never parsed!
              content: {
                parts: [{
                  text: JSON.stringify({
                    questions: [{
                      sourcePageRef: 'p.1',
                      bloomLevel: 'Analyze',
                      archetype: 'conceptual',
                      reasoningTrace: 'Truncated',
                      stem: 'Should never be accepted?',
                      codeSnippet: '',
                      correctAnswerText: 'A',
                      distractors: [
                        { misconception: 'm1', optionText: 'B' },
                        { misconception: 'm2', optionText: 'C' },
                        { misconception: 'm3', optionText: 'D' },
                      ],
                      selfAuditPassed: true,
                    }],
                  }),
                }],
              },
            },
          ],
          modelVersion: 'gemini-3.5-flash-lite-001',
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 16384, thoughtsTokenCount: 50, cachedContentTokenCount: 0 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [{
                text: JSON.stringify({
                  questions: [{
                    sourcePageRef: 'p.1',
                    bloomLevel: 'Apply',
                    archetype: 'conceptual',
                    reasoningTrace: 'Stacks pop the most recently pushed item first (LIFO).',
                    stem: 'Which data structure follows Last-In First-Out (LIFO) ordering?',
                    codeSnippet: '',
                    correctAnswerText: 'Stack',
                    distractors: [
                      { misconception: 'Confuses FIFO with LIFO', optionText: 'Queue' },
                      { misconception: 'Confuses priority ordering', optionText: 'Min-Heap' },
                      { misconception: 'Confuses associative lookup', optionText: 'Hash Table' },
                    ],
                    selfAuditPassed: true,
                  }],
                }),
              }],
            },
          },
        ],
        modelVersion: 'gemini-3.5-flash-lite-001',
        usageMetadata: { promptTokenCount: 210, candidatesTokenCount: 130, thoughtsTokenCount: 0, cachedContentTokenCount: 40 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const { runForgeTick } = await import('@/ai/flows/generate-quiz-pdf-flow');

  try {
    // 1. Hard difficulty -> LOW thinkingLevel, MAX_TOKENS quarantined even if JSON looks parseable
    const maxRes = await runForgeTick({ jobId: 'job-max', workerToken: 'worker-secret-token' });
    assert.equal(maxRes.status, 'queued');
    assert.equal(maxRes.generatedCount, 0);
    assert.equal(maxRes.diagnostics?.errorCategory, 'other');
    assert.match(maxRes.diagnostics?.errorDetail ?? '', /MAX_TOKENS/);
    assert.equal(maxRes.diagnostics?.finishReason, 'MAX_TOKENS');

    const firstCfg = seenBodies[0]?.generationConfig as Record<string, unknown>;
    assert.equal(firstCfg.maxOutputTokens, 16384);
    assert.deepEqual(firstCfg.thinkingConfig, { thinkingLevel: 'LOW' });
    assert.equal('temperature' in firstCfg, false);
    assert.equal('topP' in firstCfg, false);
    assert.equal('topK' in firstCfg, false);

    const schemaJson = JSON.stringify(firstCfg.responseJsonSchema);
    assert.ok(schemaJson.includes('reasoningTrace'));
    assert.ok(schemaJson.includes('selfAuditPassed'));
    assert.ok(!schemaJson.includes('"type":"number"'), 'schema must contain zero number fields');
    assert.ok(!schemaJson.includes('"type":"integer"'), 'schema must contain zero integer fields');

    // 2. Moderate difficulty -> MINIMAL thinkingLevel, succeeds and logs usage telemetry in ai_logs
    mode = 'ok';
    const okRes = await runForgeTick({ jobId: 'job-ok', workerToken: 'worker-secret-token' });
    assert.equal(okRes.status, 'done');
    assert.equal(okRes.generatedCount, 1);
    assert.equal(okRes.questions.length, 1);
    assert.equal(okRes.questions[0].options[okRes.questions[0].correctAnswerIndex], 'Stack');

    const okCfg = seenBodies[seenBodies.length - 1]?.generationConfig as Record<string, unknown>;
    assert.deepEqual(okCfg.thinkingConfig, { thinkingLevel: 'MINIMAL' });

    assert.ok(aiLogs.length >= 1);
    const meta = (aiLogs[aiLogs.length - 1].metadata ?? {}) as Record<string, unknown>;
    assert.equal(meta.promptTokenCount, 210);
    assert.equal(meta.candidatesTokenCount, 130);
    assert.equal(meta.thoughtsTokenCount, 0);
    assert.equal(meta.cachedContentTokenCount, 40);
    assert.equal(meta.finishReason, 'STOP');
    assert.equal(meta.modelVersion, 'gemini-3.5-flash-lite-001');
  } finally {
    docs.clear();
    globalThis.fetch = prevFetch;
    if (prevDb === undefined) delete g.__firebaseDb;
    else g.__firebaseDb = prevDb;
    _resetKeyResolverForTesting();
    clearAiPlatformConfigCache();
    if (prevKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prevKeys;
    if (prevRot === undefined) delete process.env.AI_ALLOW_KEY_ROTATION;
    else process.env.AI_ALLOW_KEY_ROTATION = prevRot;
  }
});

// ---------------------------------------------------------------------------
// 6. forge-worker CRON_SECRET timingSafeEqual guard
// ---------------------------------------------------------------------------

test('GET /api/cron/forge-worker enforces timing-safe CRON_SECRET check', async () => {
  const prevSecret = process.env.CRON_SECRET;
  const g = globalThis as Record<string, unknown>;
  const prevDb = g.__firebaseDb;
  process.env.CRON_SECRET = 'super-secret-cron-token';

  const { GET } = await import('@/app/api/cron/forge-worker/route');

  try {
    const missingRes = await GET(new NextRequest('https://quorena.app/api/cron/forge-worker'));
    assert.equal(missingRes.status, 401);

    const shortRes = await GET(
      new NextRequest('https://quorena.app/api/cron/forge-worker', {
        headers: { Authorization: 'Bearer short' },
      })
    );
    assert.equal(shortRes.status, 401);

    const wrongSameLenRes = await GET(
      new NextRequest('https://quorena.app/api/cron/forge-worker', {
        headers: { Authorization: 'Bearer super-secret-cron-tokeX' },
      })
    );
    assert.equal(wrongSameLenRes.status, 401);

    // Authorized call with empty DB returns 200 ok (swap globalThis.__firebaseDb cleanly via where/orderBy/limit stub)
    const emptyQuery = {
      where() { return this; },
      orderBy() { return this; },
      limit() { return this; },
      async get() { return { empty: true, size: 0, docs: [] }; },
    };
    const prevDbCollection = (g.__firebaseDb as { collection?: unknown } | undefined);
    g.__firebaseDb = { collection: () => emptyQuery };
    try {
      const okRes = await GET(
        new NextRequest('https://quorena.app/api/cron/forge-worker', {
          headers: { Authorization: 'Bearer super-secret-cron-token' },
        })
      );
      assert.equal(okRes.status, 200);
      const json = await okRes.json();
      assert.equal(json.ok, true);
    } finally {
      if (prevDbCollection === undefined) delete g.__firebaseDb;
      else g.__firebaseDb = prevDbCollection;
    }
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
    if (prevDb === undefined) delete g.__firebaseDb;
    else g.__firebaseDb = prevDb;
  }
});
