import test from 'node:test';
import assert from 'node:assert/strict';
import { Timestamp } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  QUIZ_CONFIG_SETTINGS_DOC,
  QUIZ_LIVE,
  BATTLE_MODE_INDEPENDENT,
  BATTLE_MODE_SYNCHRONIZED,
  PS_PLAYING,
  PS_BLOCKED,
} from '@/lib/constants';

interface MockSnap {
  id: string;
  exists: boolean;
  ref: MockDocRef;
  data: () => Record<string, unknown> | undefined;
}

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
      data: () => (raw ? { ...raw } : undefined),
    };
  }

  async set(data: Record<string, unknown>, opts?: { merge?: boolean }): Promise<void> {
    if (opts?.merge && this.store.docs.has(this.path)) {
      const prev = this.store.docs.get(this.path)!;
      this.store.docs.set(this.path, applyFieldTransforms(prev, data));
    } else {
      this.store.docs.set(this.path, applyFieldTransforms({}, data));
    }
  }

  async update(patch: Record<string, unknown>): Promise<void> {
    const prev = this.store.docs.get(this.path);
    if (!prev) throw new Error(`NOT_FOUND: ${this.path}`);
    this.store.docs.set(this.path, applyFieldTransforms(prev, patch));
  }

  async delete(): Promise<void> {
    this.store.docs.delete(this.path);
  }
}

class MockCollectionRef {
  readonly id: string;
  readonly path: string;
  readonly parent: MockDocRef | null;
  private readonly store: InMemoryFirestore;

  constructor(store: InMemoryFirestore, colPath: string) {
    this.store = store;
    this.path = colPath;
    const parts = colPath.split('/');
    this.id = parts[parts.length - 1] ?? '';
    this.parent = parts.length >= 2 ? new MockDocRef(store, parts.slice(0, -1).join('/')) : null;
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

  async get(): Promise<{ empty: boolean; size: number; docs: MockSnap[] }> {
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
    return { empty: docs.length === 0, size: docs.length, docs };
  }
}

class InMemoryFirestore {
  readonly docs = new Map<string, Record<string, unknown>>();
  autoSeq = 0;
  onBeforeTx: (() => void) | null = null;

  collection(path: string): MockCollectionRef {
    return new MockCollectionRef(this, path);
  }

  async runTransaction<T>(
    fn: (tx: {
      get: (target: MockDocRef | MockCollectionRef) => Promise<unknown>;
      set: (ref: MockDocRef, data: Record<string, unknown>, opts?: { merge?: boolean }) => void;
      update: (ref: MockDocRef, patch: Record<string, unknown>) => void;
      delete: (ref: MockDocRef) => void;
    }) => Promise<T>,
  ): Promise<T> {
    if (this.onBeforeTx) {
      const hook = this.onBeforeTx;
      this.onBeforeTx = null;
      hook();
    }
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
    for (const op of staged) {
      await op();
    }
    return result;
  }
}

let activeDb = new InMemoryFirestore();
const dbProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      const value = (activeDb as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof value === 'function' ? value.bind(activeDb) : value;
    },
  },
);

(globalThis as Record<string, unknown>).__firebaseDb = dbProxy;

const { evaluateQuestionForUser, evaluateQuestionForAll } = await import('@/lib/battle-server');

function resetDb(): void {
  activeDb = new InMemoryFirestore();
}

test('evaluateQuestionForUser scores and advances exactly once on repeated calls in independent mode', async () => {
  resetDb();
  const now = Date.now();
  const quizId = 'IND001';

  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Independent Arena',
    status: QUIZ_LIVE,
    battle_mode: BATTLE_MODE_INDEPENDENT,
    question_count: 2,
    question_start_at: now - 5000,
    created_by: 'cmd-1',
  });
  await activeDb
    .collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUIZ_CONFIG}`)
    .doc(QUIZ_CONFIG_SETTINGS_DOC)
    .set({
      scoring_config: {
        score_max: 1000,
        score_min: 100,
        time_decay: true,
        streak_multiplier: 50,
        wrong_penalty: 250,
        time_limit_seconds: 30,
      },
      governance_config: { negative_marking: true },
    });

  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q1').set({
    text: 'Question 1',
    options: ['A', 'B', 'C', 'D'],
    timer: 30,
    sort_index: 0,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q2').set({
    text: 'Question 2',
    options: ['A', 'B', 'C', 'D'],
    timer: 30,
    sort_index: 1,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q1').set({
    correct_option_index: 2,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q2').set({
    correct_option_index: 0,
  });

  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u1').set({
    user_id: 'u1',
    score: 0,
    status: PS_PLAYING,
    current_question_index: 0,
    question_start_at: now - 5000,
    question_order: ['q1', 'q2'],
    answered_question_ids: [],
    timed_out_question_ids: [],
    current_streak: 0,
    best_streak: 0,
  });

  await activeDb
    .collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}/q1/${COLLECTIONS.SUBMISSIONS}`)
    .doc('u1')
    .set({
      question_id: 'q1',
      user_id: 'u1',
      selected_option: 2,
      submittedAt: Timestamp.fromMillis(now - 2000),
    });

  const first = await evaluateQuestionForUser(quizId, 'q1', 'u1');
  assert.equal(first.status, QUIZ_LIVE);
  assert.equal(first.allFinished, false);

  const afterFirst = (
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u1').get()
  ).data()!;
  assert.ok(typeof afterFirst.score === 'number' && afterFirst.score > 100);
  assert.equal(afterFirst.current_streak, 1);
  assert.equal(afterFirst.best_streak, 1);
  assert.equal(afterFirst.current_question_index, 1);
  assert.deepEqual(afterFirst.answered_question_ids, ['q1']);
  assert.deepEqual(afterFirst.timed_out_question_ids, []);

  // Second call for the same (quizId, questionId, userId) must be an idempotent no-op
  const second = await evaluateQuestionForUser(quizId, 'q1', 'u1');
  assert.equal(second.status, QUIZ_LIVE);
  assert.equal(second.allFinished, false);

  const afterSecond = (
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u1').get()
  ).data()!;
  assert.equal(afterSecond.score, afterFirst.score);
  assert.equal(afterSecond.current_streak, 1);
  assert.equal(afterSecond.best_streak, 1);
  assert.equal(afterSecond.current_question_index, 1);
  assert.deepEqual(afterSecond.answered_question_ids, ['q1']);
  assert.deepEqual(afterSecond.timed_out_question_ids, []);
});

test('evaluateQuestionForUser is idempotent on timeouts, skips skipped_question_ids, and rejects PS_BLOCKED', async () => {
  resetDb();
  const now = Date.now();
  const quizId = 'IND002';

  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Independent Edge Cases',
    status: QUIZ_LIVE,
    battle_mode: BATTLE_MODE_INDEPENDENT,
    question_count: 2,
    question_start_at: now - 40_000,
    created_by: 'cmd-1',
  });
  await activeDb
    .collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUIZ_CONFIG}`)
    .doc(QUIZ_CONFIG_SETTINGS_DOC)
    .set({
      scoring_config: { score_max: 1000, score_min: 100, time_limit_seconds: 30 },
      governance_config: { negative_marking: false },
    });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q1').set({
    text: 'Question 1',
    options: ['A', 'B'],
    timer: 30,
    sort_index: 0,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q1').set({
    correct_option_index: 0,
  });

  // Timed-out participant (no submission, timer expired)
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u-timeout').set({
    user_id: 'u-timeout',
    score: 200,
    status: PS_PLAYING,
    current_question_index: 0,
    question_start_at: now - 40_000,
    question_order: ['q1', 'q2'],
    answered_question_ids: [],
    timed_out_question_ids: [],
    current_streak: 2,
    best_streak: 2,
  });

  await evaluateQuestionForUser(quizId, 'q1', 'u-timeout');
  await evaluateQuestionForUser(quizId, 'q1', 'u-timeout');

  const timeoutSnap = (
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u-timeout').get()
  ).data()!;
  assert.equal(timeoutSnap.score, 200);
  assert.equal(timeoutSnap.current_streak, 0);
  assert.equal(timeoutSnap.best_streak, 2);
  assert.equal(timeoutSnap.current_question_index, 1);
  assert.deepEqual(timeoutSnap.timed_out_question_ids, ['q1']);

  // Participant with skipped_question_ids containing q1 -> never scored even if submission exists
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u-skip').set({
    user_id: 'u-skip',
    score: 350,
    status: PS_PLAYING,
    current_question_index: 0,
    question_start_at: now - 5000,
    question_order: ['q1', 'q2'],
    skipped_question_ids: ['q1'],
    answered_question_ids: [],
    timed_out_question_ids: [],
    current_streak: 1,
    best_streak: 1,
  });
  await activeDb
    .collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}/q1/${COLLECTIONS.SUBMISSIONS}`)
    .doc('u-skip')
    .set({
      question_id: 'q1',
      user_id: 'u-skip',
      selected_option: 0,
      submittedAt: Timestamp.fromMillis(now - 1000),
    });

  await evaluateQuestionForUser(quizId, 'q1', 'u-skip');
  const skipSnap = (
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u-skip').get()
  ).data()!;
  assert.equal(skipSnap.score, 350);
  assert.deepEqual(skipSnap.answered_question_ids, []);
  assert.equal(skipSnap.current_question_index, 0);

  // Blocked participant -> rejected without scoring
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`).doc('u-blocked').set({
    user_id: 'u-blocked',
    score: 100,
    status: PS_BLOCKED,
    current_question_index: 0,
    question_order: ['q1', 'q2'],
  });
  await assert.rejects(
    evaluateQuestionForUser(quizId, 'q1', 'u-blocked'),
    /blocked from this arena/,
  );
});

test('evaluateQuestionForAll scores synchronized participants once, excludes PS_BLOCKED and skipped_question_ids, and resists repeat/race calls', async () => {
  resetDb();
  const now = Date.now();
  const quizId = 'SYNC01';

  await activeDb.collection(COLLECTIONS.QUIZZES).doc(quizId).set({
    title: 'Synchronized Arena',
    status: QUIZ_LIVE,
    battle_mode: BATTLE_MODE_SYNCHRONIZED,
    question_count: 1,
    current_question_index: 0,
    question_start_at: now - 5000,
    created_by: 'cmd-1',
  });
  await activeDb
    .collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUIZ_CONFIG}`)
    .doc(QUIZ_CONFIG_SETTINGS_DOC)
    .set({
      scoring_config: {
        score_max: 1000,
        score_min: 100,
        time_decay: true,
        streak_multiplier: 100,
        wrong_penalty: 200,
        time_limit_seconds: 30,
      },
      governance_config: { negative_marking: true },
    });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q1').set({
    text: 'Sync Question 1',
    options: ['Wrong', 'Correct'],
    timer: 30,
    sort_index: 0,
  });
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.ANSWER_KEYS}`).doc('q1').set({
    correct_option_index: 1,
  });

  const partsCol = activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.PARTICIPANTS}`);
  await partsCol.doc('u-correct').set({
    user_id: 'u-correct',
    score: 0,
    status: PS_PLAYING,
    current_streak: 0,
    best_streak: 0,
  });
  await partsCol.doc('u-wrong').set({
    user_id: 'u-wrong',
    score: 500,
    status: PS_PLAYING,
    current_streak: 2,
    best_streak: 2,
  });
  await partsCol.doc('u-blocked').set({
    user_id: 'u-blocked',
    score: 300,
    status: PS_BLOCKED,
    current_streak: 1,
    best_streak: 1,
  });
  await partsCol.doc('u-skipped').set({
    user_id: 'u-skipped',
    score: 400,
    status: PS_PLAYING,
    skipped_question_ids: ['q1'],
    current_streak: 1,
    best_streak: 1,
  });

  const subsCol = activeDb.collection(
    `${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}/q1/${COLLECTIONS.SUBMISSIONS}`,
  );
  await subsCol.doc('u-correct').set({
    question_id: 'q1',
    user_id: 'u-correct',
    selected_option: 1,
    submittedAt: Timestamp.fromMillis(now - 2000),
  });
  await subsCol.doc('u-wrong').set({
    question_id: 'q1',
    user_id: 'u-wrong',
    selected_option: 0,
    submittedAt: Timestamp.fromMillis(now - 2000),
  });
  await subsCol.doc('u-blocked').set({
    question_id: 'q1',
    user_id: 'u-blocked',
    selected_option: 1,
    submittedAt: Timestamp.fromMillis(now - 2000),
  });
  await subsCol.doc('u-skipped').set({
    question_id: 'q1',
    user_id: 'u-skipped',
    selected_option: 1,
    submittedAt: Timestamp.fromMillis(now - 2000),
  });

  await evaluateQuestionForAll(quizId, 'q1', 'cmd-1', 'commander');

  const qAfter = (
    await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q1').get()
  ).data()!;
  assert.equal(qAfter.scored, true);

  const correctData = (await partsCol.doc('u-correct').get()).data()!;
  const wrongData = (await partsCol.doc('u-wrong').get()).data()!;
  const blockedData = (await partsCol.doc('u-blocked').get()).data()!;
  const skippedData = (await partsCol.doc('u-skipped').get()).data()!;

  assert.ok(typeof correctData.score === 'number' && correctData.score > 100);
  assert.equal(correctData.current_streak, 1);
  assert.equal(correctData.best_streak, 1);

  assert.equal(wrongData.score, 300); // 500 - 200 wrong_penalty
  assert.equal(wrongData.current_streak, 0);
  assert.equal(wrongData.best_streak, 2);

  assert.equal(blockedData.score, 300); // excluded (PS_BLOCKED)
  assert.equal(blockedData.current_streak, 1);

  assert.equal(skippedData.score, 400); // excluded (skipped_question_ids)
  assert.equal(skippedData.current_streak, 1);

  const logsAfterFirst = (await activeDb.collection(COLLECTIONS.BATTLE_LOGS).get()).size;
  assert.equal(logsAfterFirst, 1);

  // Repeat call hits pre-transaction scored === true guard
  await evaluateQuestionForAll(quizId, 'q1', 'cmd-1', 'commander');

  assert.equal((await partsCol.doc('u-correct').get()).data()!.score, correctData.score);
  assert.equal((await partsCol.doc('u-wrong').get()).data()!.score, 300);
  assert.equal((await activeDb.collection(COLLECTIONS.BATTLE_LOGS).get()).size, 1);

  // Simulated concurrent race: pre-tx read sees scored=false, but inside tx another writer already set scored=true
  await activeDb.collection(`${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}`).doc('q1').update({
    scored: false,
  });
  activeDb.onBeforeTx = () => {
    const qPath = `${COLLECTIONS.QUIZZES}/${quizId}/${COLLECTIONS.QUESTIONS}/q1`;
    const cur = activeDb.docs.get(qPath);
    if (cur) activeDb.docs.set(qPath, { ...cur, scored: true });
  };
  await evaluateQuestionForAll(quizId, 'q1', 'cmd-1', 'commander');

  assert.equal((await partsCol.doc('u-correct').get()).data()!.score, correctData.score);
  assert.equal((await partsCol.doc('u-wrong').get()).data()!.score, 300);
  assert.equal((await activeDb.collection(COLLECTIONS.BATTLE_LOGS).get()).size, 1);
});
