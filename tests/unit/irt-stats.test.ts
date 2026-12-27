import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeItemPsychometrics } from '@/lib/battle-server';
import { isCalibrated, selectNextQuestion, IRT_MIN_N } from '@/lib/cat-engine';

function buildResponses(count: number, correctIndices: Set<number>) {
  const userCorrect: Record<string, boolean> = {};
  const participantTotalScores: Record<string, number> = {};
  for (let i = 0; i < count; i++) {
    const uid = `u_${i}`;
    const isCorrect = correctIndices.has(i);
    userCorrect[uid] = isCorrect;
    // Higher total scores correlate strongly with answering correctly.
    participantTotalScores[uid] = (isCorrect ? 1000 : 200) + i * 10;
  }
  return { userCorrect, participantTotalScores };
}

describe('computeItemPsychometrics (2PL IRT gating and bounds)', () => {
  it('returns null IRT parameters below N=30 and gates discrimination at N=10', () => {
    const empty = computeItemPsychometrics({
      userCorrect: {},
      participantTotalScores: {},
      submittedCount: 0,
      correctCount: 0,
    });
    assert.deepEqual(empty, {
      pValue: 0,
      discrimination: null,
      irtDifficulty: null,
      irtDiscrimination: null,
    });

    const n9Set = new Set([5, 6, 7, 8]);
    const n9 = buildResponses(9, n9Set);
    const res9 = computeItemPsychometrics({
      ...n9,
      submittedCount: 9,
      correctCount: n9Set.size,
    });
    assert.equal(res9.discrimination, null);
    assert.equal(res9.irtDifficulty, null);
    assert.equal(res9.irtDiscrimination, null);

    const n29Set = new Set(Array.from({ length: 15 }, (_, i) => i + 14));
    const n29 = buildResponses(IRT_MIN_N - 1, n29Set);
    const res29 = computeItemPsychometrics({
      ...n29,
      submittedCount: IRT_MIN_N - 1,
      correctCount: n29Set.size,
    });
    assert.ok(typeof res29.discrimination === 'number' && res29.discrimination > 0);
    assert.equal(res29.irtDifficulty, null);
    assert.equal(res29.irtDiscrimination, null);

    assert.equal(
      isCalibrated({
        questionId: 'q29',
        submittedCount: IRT_MIN_N - 1,
        a: res29.irtDiscrimination,
        b: res29.irtDifficulty,
        pValue: res29.pValue,
      }),
      false,
    );
  });

  it('produces finite bounded 2PL a/b at N>=30 and activates cat-engine calibration', () => {
    const n30Set = new Set(Array.from({ length: 18 }, (_, i) => i + 12));
    const n30 = buildResponses(IRT_MIN_N, n30Set);
    const res30 = computeItemPsychometrics({
      ...n30,
      submittedCount: IRT_MIN_N,
      correctCount: n30Set.size,
    });

    assert.ok(typeof res30.pValue === 'number' && res30.pValue === 0.6);
    assert.ok(typeof res30.discrimination === 'number' && res30.discrimination > 0.5);
    assert.ok(
      typeof res30.irtDifficulty === 'number' &&
        Number.isFinite(res30.irtDifficulty) &&
        res30.irtDifficulty >= -3 &&
        res30.irtDifficulty <= 3,
    );
    assert.ok(
      typeof res30.irtDiscrimination === 'number' &&
        Number.isFinite(res30.irtDiscrimination) &&
        res30.irtDiscrimination >= 0.2 &&
        res30.irtDiscrimination <= 2.5,
    );

    const calibratedItem = {
      questionId: 'q30',
      submittedCount: IRT_MIN_N,
      a: res30.irtDiscrimination,
      b: res30.irtDifficulty,
      pValue: res30.pValue,
    };
    assert.equal(isCalibrated(calibratedItem), true);
    const picked = selectNextQuestion(0, [], [
      { questionId: 'uncal', submittedCount: 5, a: null, b: null, pValue: 0.5 },
      calibratedItem,
    ]);
    assert.equal(picked?.questionId, 'q30');
  });

  it('clamps extreme easy, hard, and negatively discriminating items within bounds', () => {
    const allRight = buildResponses(40, new Set(Array.from({ length: 40 }, (_, i) => i)));
    const resAllRight = computeItemPsychometrics({
      ...allRight,
      submittedCount: 40,
      correctCount: 40,
    });
    assert.equal(resAllRight.discrimination, null);
    assert.ok(resAllRight.irtDifficulty !== null && resAllRight.irtDifficulty < 0 && resAllRight.irtDifficulty >= -3);
    assert.equal(resAllRight.irtDiscrimination, 1.0);

    const userCorrect: Record<string, boolean> = {};
    const participantTotalScores: Record<string, number> = {};
    for (let i = 0; i < 40; i++) {
      const uid = `neg_${i}`;
      const isCorrect = i < 20;
      userCorrect[uid] = isCorrect;
      participantTotalScores[uid] = isCorrect ? 100 : 1000;
    }
    const resNeg = computeItemPsychometrics({
      userCorrect,
      participantTotalScores,
      submittedCount: 40,
      correctCount: 20,
    });
    assert.ok(resNeg.discrimination !== null && resNeg.discrimination < 0);
    assert.equal(resNeg.irtDiscrimination, 0.2);
    assert.equal(resNeg.irtDifficulty, 0);
  });
});
