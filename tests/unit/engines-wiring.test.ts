import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSquadStandings, squadScore } from '@/lib/squads';
import { coEditorsOnQuestion, isNewerWrite } from '@/lib/co-edit';
import { IRT_MIN_N, estimateAbility, isCalibrated, selectNextQuestion } from '@/lib/cat-engine';
import { scoreAnomaly } from '@/lib/anomaly';

test('computeSquadStandings derives post-commit squad totals with active bonus and excludes blocked', () => {
  const standings = computeSquadStandings(
    [
      { user_id: 'u1', name: 'Alice', score: 900, status: 'playing', squad_id: 'alpha', squad_name: 'Squad Alpha' },
      { user_id: 'u2', name: 'Bob', score: 500, status: 'playing', squad_id: 'alpha', squad_name: 'Squad Alpha' },
      { user_id: 'u3', name: 'Carol', score: 1200, status: 'blocked', squad_id: 'beta', squad_name: 'Squad Beta' },
      { user_id: 'u4', name: 'Dan', score: 1000, status: 'finished', squad_id: 'beta', squad_name: 'Squad Beta' },
      { user_id: 'u5', name: 'Solo', score: 1500, status: 'playing', squad_id: null, squad_name: null },
    ],
    [
      { id: 'alpha', name: 'Squad Alpha' },
      { id: 'beta', name: 'Squad Beta' },
    ],
    new Set(['u1', 'u4']) // only u1 in Alpha active, u4 in Beta active
  );

  assert.equal(standings.length, 2);
  // Alpha: (900 + 500) * 1.1 = 1540
  // Beta (u3 blocked excluded): 1000 * 1.1 = 1100
  assert.equal(standings[0]?.squadId, 'alpha');
  assert.equal(standings[0]?.derivedScore, squadScore([
    { uid: 'u1', score: 900, active: true },
    { uid: 'u2', score: 500, active: false },
  ]));
  assert.equal(standings[0]?.derivedScore, 1540);
  assert.equal(standings[1]?.squadId, 'beta');
  assert.equal(standings[1]?.memberCount, 1);
  assert.equal(standings[1]?.derivedScore, 1100);
});

test('co-edit helpers enforce LWW timestamps and filter active co-editors per question', () => {
  assert.equal(isNewerWrite(2000, 1000), true);
  assert.equal(isNewerWrite(1000, 1000), false);
  assert.equal(isNewerWrite(null, 1000), false);
  assert.equal(isNewerWrite(500, undefined), true);

  const presences = [
    { uid: 'cmd-1', name: 'Prof A', questionId: 'q1', updatedAt: 100 },
    { uid: 'cmd-2', name: 'Prof B', questionId: 'q1', updatedAt: 105 },
    { uid: 'cmd-3', name: 'Prof C', questionId: 'q2', updatedAt: 110 },
  ];
  const onQ1 = coEditorsOnQuestion(presences, 'cmd-1', 'q1');
  assert.deepEqual(onQ1.map(p => p.uid), ['cmd-2']);
});

test('CAT engine gates 2PL on IRT_MIN_N=30 and shifts difficulty with ability', () => {
  assert.equal(isCalibrated({ questionId: 'q1', a: 1.2, b: 0, submittedCount: IRT_MIN_N - 1 }), false);
  assert.equal(isCalibrated({ questionId: 'q1', a: 1.2, b: 0, submittedCount: IRT_MIN_N }), true);

  const bank = [
    { questionId: 'easy', a: 1.5, b: -2.0, submittedCount: 40 },
    { questionId: 'hard', a: 1.5, b: 2.0, submittedCount: 40 },
    { questionId: 'mid', a: 1.5, b: 0.0, submittedCount: 40 },
  ];
  const lowTheta = estimateAbility(1, 10);
  const highTheta = estimateAbility(9, 10);
  assert.ok(lowTheta < 0);
  assert.ok(highTheta > 0);
  assert.equal(selectNextQuestion(lowTheta, [], bank)?.questionId, 'easy');
  assert.equal(selectNextQuestion(highTheta, [], bank)?.questionId, 'hard');
  assert.equal(selectNextQuestion(0, ['mid', 'easy', 'hard'], bank), null);
});

test('anomaly scorer returns bounded finite scores for focus loss and rush timing', () => {
  const calm = scoreAnomaly({
    keystrokeDeltasMs: [300, 310, 290],
    focusLostCount: 0,
    elapsedMs: 8000,
    readingMinMs: 4000,
  });
  const risky = scoreAnomaly({
    keystrokeDeltasMs: [10, 8000, 15],
    focusLostCount: 2,
    elapsedMs: 400,
    readingMinMs: 5000,
  });
  assert.equal(calm >= 0 && Number.isFinite(calm), true);
  assert.ok(risky > calm);
  assert.ok(risky >= 1.25);
});
