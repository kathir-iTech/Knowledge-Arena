import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertQuizTransition,
  canTransitionQuiz,
  canJoinArena,
  canSubmitAnswer,
  isBattleActive,
  isBattleTerminal,
  normalizeScoringConfig,
  timeFractionOf,
  computeCorrectScore,
  computeStreakBonus,
  buildPerQuestionOptionShuffle,
  applyOptionShuffle,
  invertPermutation,
} from '@/lib/battle-machine';

test('quiz state machine allows legal transitions and rejects illegal ones', () => {
  assert.equal(canTransitionQuiz('waiting', 'ready'), true);
  assert.equal(canTransitionQuiz('waiting', 'starting'), true);
  assert.equal(canTransitionQuiz('starting', 'live'), true);
  assert.equal(canTransitionQuiz('starting', 'abandoned'), true);
  assert.equal(canTransitionQuiz('live', 'paused'), true);
  assert.equal(canTransitionQuiz('paused', 'live'), true);
  assert.equal(canTransitionQuiz('live', 'finished'), true);
  assert.equal(canTransitionQuiz('finished', 'archived'), true);

  assert.equal(canTransitionQuiz('abandoned', 'live'), false);
  assert.equal(canTransitionQuiz('archived', 'live'), false);
  assert.equal(canTransitionQuiz('finished', 'live'), false);
  assert.equal(canTransitionQuiz('waiting', 'finished'), false);
  assert.throws(() => assertQuizTransition('abandoned', 'live'), /Invalid battle state transition/);
});

test('joinability and terminal helpers enforce lifecycle gates', () => {
  assert.equal(canJoinArena('waiting'), true);
  assert.equal(canJoinArena('ready'), true);
  assert.equal(canJoinArena('finished'), false);
  assert.equal(canSubmitAnswer('live'), true);
  assert.equal(canSubmitAnswer('paused'), false);
  assert.equal(isBattleActive('starting'), true);
  assert.equal(isBattleActive('live'), true);
  assert.equal(isBattleActive('paused'), true);
  assert.equal(isBattleActive('finished'), false);
  assert.equal(isBattleTerminal('finished'), true);
  assert.equal(isBattleTerminal('abandoned'), true);
  assert.equal(isBattleTerminal('live'), false);
});

test('normalizeScoringConfig sanitizes NaN/Infinity and clamps score_min <= score_max', () => {
  const cfg = normalizeScoringConfig({
    score_max: 500,
    score_min: 900,
    wrong_penalty: Number.NaN,
    skip_penalty: -50,
    streak_multiplier: Number.POSITIVE_INFINITY,
    time_limit_seconds: 2,
    time_decay: true,
  });
  assert.equal(cfg.score_max, 500);
  assert.equal(cfg.score_min, 500);
  assert.equal(cfg.wrong_penalty, 0);
  assert.equal(cfg.skip_penalty, 0);
  assert.equal(cfg.streak_multiplier, 0);
  assert.equal(cfg.time_limit_seconds, 5);
  assert.equal(cfg.time_decay, true);
});

test('scoring math is finite, deterministic, and bounded', () => {
  const cfg = normalizeScoringConfig({ score_max: 1000, score_min: 100, time_decay: true });
  assert.equal(timeFractionOf(0, 30000), 1);
  assert.equal(timeFractionOf(15000, 30000), 0.5);
  assert.equal(timeFractionOf(45000, 30000), 0);
  assert.equal(timeFractionOf(Number.NaN, 30000), 0);

  const fast = computeCorrectScore(cfg, 1000, 30000);
  const slow = computeCorrectScore(cfg, 25000, 30000);
  assert.ok(fast > slow);
  assert.ok(fast <= 1000 && slow >= 100);
  assert.equal(computeStreakBonus(3, 50), 150);
  assert.equal(computeStreakBonus(Number.NaN, 50), 0);
});

test('per-question option shuffle builds valid permutations and round-trips canonical <-> display indices', () => {
  const perms = buildPerQuestionOptionShuffle([
    { id: 'q_binary', optionCount: 2 },
    { id: 'q_four', optionCount: 4 },
  ]);
  assert.deepEqual([...perms.q_binary].sort((a, b) => a - b), [0, 1]);
  assert.deepEqual([...perms.q_four].sort((a, b) => a - b), [0, 1, 2, 3]);

  const options = ['Alpha', 'Beta', 'Gamma', 'Delta'];
  const p = [2, 0, 3, 1];
  const displayed = applyOptionShuffle(options, p);
  assert.deepEqual(displayed, ['Gamma', 'Alpha', 'Delta', 'Beta']);

  // Clicking display idx 2 ('Delta') submits canonical p[2] = 3
  const displayClicked = 2;
  const canonicalSubmitted = p[displayClicked];
  assert.equal(canonicalSubmitted, 3);
  assert.equal(options[canonicalSubmitted], displayed[displayClicked]);

  // Revealing canonical answer index 3 highlights display idx invertPermutation(p)[3] = 2
  const inv = invertPermutation(p);
  assert.equal(inv[3], 2);
});
