/**
 * Pure TypeScript advisory post-battle statistical forensics engine.
 *
 * All outputs are strictly advisory (`advisory: true`) signals for human
 * Commander review — never automated verdicts or penalties.
 */

export interface ForensicsParticipantInput {
  uid: string;
  name?: string;
}

export interface ForensicsQuestionInput {
  id: string;
  optionCount?: number;
}

export interface ForensicsResponseInput {
  uid: string;
  questionId: string;
  selectedOption: number | null;
  correct: boolean;
  responseTimeMs: number | null;
}

export interface ForensicsInput {
  participants: ReadonlyArray<ForensicsParticipantInput>;
  questions: ReadonlyArray<ForensicsQuestionInput>;
  responses: ReadonlyArray<ForensicsResponseInput>;
}

export interface PersonSpeedFlag {
  uid: string;
  name: string;
  zScore: number;
  meanResidual: number;
  correctCount: number;
  responseCount: number;
  meanCorrectRtMs: number;
  nt10RapidCorrectCount: number;
  advisory: true;
}

export interface K2PairFlag {
  uidA: string;
  nameA: string;
  uidB: string;
  nameB: string;
  sharedWrongItems: number;
  matchedWrongItems: number;
  expectedMatches: number;
  baselineMatchProb: number;
  pValue: number;
  qValue: number;
  accuracyA: number;
  accuracyB: number;
  advisory: true;
}

export interface ForensicsResult {
  advisory: true;
  participantCount: number;
  questionCount: number;
  personSpeedEvaluated: boolean;
  k2Evaluated: boolean;
  personSpeedSkipReason: string | null;
  k2SkipReason: string | null;
  personSpeedFlags: PersonSpeedFlag[];
  k2Pairs: K2PairFlag[];
  k2TestedPairs: number;
  computeMs: number;
}

export const PERSON_SPEED_Z_THRESHOLD = -2.33;
export const PERSON_SPEED_MIN_CORRECT = 3;
export const PERSON_SPEED_MIN_PARTICIPANTS = 30;
export const PERSON_SPEED_MIN_QUESTIONS = 15;

export const K2_FDR_THRESHOLD = 0.05;
export const K2_MIN_QUESTIONS = 25;
export const K2_MAX_ACCURACY = 0.7;

const MAX_OPTION_SLOTS = 8;
const MIN_RT_MS = 100;
const MAX_RT_MS = 600_000;
const MIN_LOG_RT_SD = 0.05;

const LANCZOS_G = 7;
const LANCZOS_COEFFS = [
  0.99999999999980993,
  676.5203681218851,
  -1259.1392167224028,
  771.32342877765313,
  -176.61502916214059,
  12.507343278686905,
  -0.13857109526572012,
  9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** Lanczos approximation of ln(Gamma(z)) for z > 0. */
export function logGamma(z: number): number {
  if (z <= 0 || !Number.isFinite(z)) return Number.NaN;
  if (z < 0.5) {
    return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  const shifted = z - 1;
  let x = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i++) {
    x += LANCZOS_COEFFS[i] / (shifted + i);
  }
  const t = shifted + LANCZOS_G + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(x);
}

function logSumExp(a: number, b: number): number {
  if (a === Number.NEGATIVE_INFINITY) return b;
  if (b === Number.NEGATIVE_INFINITY) return a;
  if (a >= b) return a + Math.log1p(Math.exp(b - a));
  return b + Math.log1p(Math.exp(a - b));
}

function buildLogFactorials(maxN: number): Float64Array {
  const arr = new Float64Array(Math.max(1, maxN + 1));
  for (let i = 1; i <= maxN; i++) {
    arr[i] = arr[i - 1] + Math.log(i);
  }
  return arr;
}

/**
 * Exact upper-tail binomial probability P(X >= k | n, p) computed in log space
 * using log-gamma / log-factorials for numerical safety.
 */
export function binomUpperTail(
  k: number,
  n: number,
  p: number,
  logFactCache?: Float64Array,
  earlyExitLogThreshold?: number,
): number {
  if (n <= 0) return k <= 0 ? 1 : 0;
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p <= 0) return 0;
  if (p >= 1) return 1;

  const logP = Math.log(p);
  const logQ = Math.log1p(-p);
  const useCache = logFactCache !== undefined && n < logFactCache.length;
  const logFactN = useCache ? logFactCache[n] : logGamma(n + 1);

  let logSum = Number.NEGATIVE_INFINITY;
  for (let r = k; r <= n; r++) {
    const logFactR = useCache ? logFactCache[r] : logGamma(r + 1);
    const logFactNR = useCache ? logFactCache[n - r] : logGamma(n - r + 1);
    const logTerm = logFactN - logFactR - logFactNR + r * logP + (n - r) * logQ;
    logSum = logSumExp(logSum, logTerm);
    if (earlyExitLogThreshold !== undefined && logSum >= earlyExitLogThreshold) {
      return Math.min(1, Math.exp(logSum));
    }
  }

  if (logSum >= 0) return 1;
  const prob = Math.exp(logSum);
  return Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : 0;
}

function popcount32(x: number): number {
  let v = x | 0;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/** Benjamini-Hochberg adjusted q-values for a full vector of p-values. */
export function benjaminiHochbergQ(pValues: ReadonlyArray<number>, totalTests: number = pValues.length): number[] {
  const m = Math.max(totalTests, pValues.length);
  const n = pValues.length;
  if (n === 0 || m === 0) return [];
  const indexed = pValues.map((p, idx) => ({ p: Math.max(0, Math.min(1, p)), idx }));
  indexed.sort((a, b) => a.p - b.p);

  const out = new Array<number>(n);
  let runningMin = 1;
  for (let i = n - 1; i >= 0; i--) {
    const rank = i + 1;
    const adjusted = Math.min(1, (m / rank) * indexed[i].p);
    if (adjusted < runningMin) runningMin = adjusted;
    out[indexed[i].idx] = runningMin;
  }
  return out;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return (sorted.length & 1) === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function clampRt(rt: number): number {
  if (!Number.isFinite(rt) || rt <= 0) return MIN_RT_MS;
  return Math.max(MIN_RT_MS, Math.min(MAX_RT_MS, rt));
}

export function runBattleForensics(input: ForensicsInput): ForensicsResult {
  const startedAt = nowMs();

  const participantIndex = new Map<string, number>();
  const uids: string[] = [];
  const names: string[] = [];
  for (const p of input.participants) {
    if (!p.uid || participantIndex.has(p.uid)) continue;
    participantIndex.set(p.uid, uids.length);
    uids.push(p.uid);
    names.push(p.name || p.uid.slice(0, 8));
  }

  const questionIndex = new Map<string, number>();
  const questionOptionCounts: number[] = [];
  for (const q of input.questions) {
    if (!q.id || questionIndex.has(q.id)) continue;
    questionIndex.set(q.id, questionOptionCounts.length);
    const kOpt = typeof q.optionCount === 'number' && Number.isFinite(q.optionCount) && q.optionCount >= 2
      ? Math.min(MAX_OPTION_SLOTS, Math.floor(q.optionCount))
      : 4;
    questionOptionCounts.push(kOpt);
  }

  const N = uids.length;
  const M = questionOptionCounts.length;
  const cellCount = N * M;

  // Flat typed matrices for fast O(N^2 * M) execution without object churn.
  // wrongOptionMatrix: -1 = unanswered/missing, -2 = correct, 0..7 = wrong option slot.
  const wrongOptionMatrix = new Int8Array(cellCount);
  wrongOptionMatrix.fill(-1);
  const logRtMatrix = new Float64Array(cellCount);
  logRtMatrix.fill(Number.NaN);
  const rtMatrix = new Float64Array(cellCount);
  rtMatrix.fill(Number.NaN);

  const answeredCount = new Int32Array(N);
  const correctCount = new Int32Array(N);
  const correctRtSum = new Float64Array(N);
  const correctRtCount = new Int32Array(N);

  // Per-question wrong distractor counts (flattened by q * MAX_OPTION_SLOTS + opt).
  const wrongCounts = new Int32Array(M * MAX_OPTION_SLOTS);
  const wrongTotals = new Int32Array(M);

  for (const r of input.responses) {
    const pIdx = participantIndex.get(r.uid);
    const qIdx = questionIndex.get(r.questionId);
    if (pIdx === undefined || qIdx === undefined) continue;
    const cell = pIdx * M + qIdx;

    if (r.selectedOption !== null && Number.isInteger(r.selectedOption) && r.selectedOption >= 0) {
      if (wrongOptionMatrix[cell] === -1) {
        answeredCount[pIdx] += 1;
        if (r.correct) {
          wrongOptionMatrix[cell] = -2;
          correctCount[pIdx] += 1;
        } else {
          const opt = Math.min(MAX_OPTION_SLOTS - 1, r.selectedOption);
          wrongOptionMatrix[cell] = opt;
          wrongCounts[qIdx * MAX_OPTION_SLOTS + opt] += 1;
          wrongTotals[qIdx] += 1;
        }
      }
    }

    if (typeof r.responseTimeMs === 'number' && Number.isFinite(r.responseTimeMs) && r.responseTimeMs > 0) {
      const clamped = clampRt(r.responseTimeMs);
      rtMatrix[cell] = clamped;
      logRtMatrix[cell] = Math.log(clamped);
      if (r.correct) {
        correctRtSum[pIdx] += clamped;
        correctRtCount[pIdx] += 1;
      }
    }
  }

  let activeParticipantCount = 0;
  for (let i = 0; i < N; i++) {
    if (answeredCount[i] > 0) activeParticipantCount += 1;
  }

  // ── 1) Person-speed log-RT residual + NT10 floor ─────────────────────────
  const personSpeedFlags: PersonSpeedFlag[] = [];
  let personSpeedEvaluated = false;
  let personSpeedSkipReason: string | null = null;

  if (activeParticipantCount < PERSON_SPEED_MIN_PARTICIPANTS || M < PERSON_SPEED_MIN_QUESTIONS) {
    personSpeedSkipReason = `Requires N >= ${PERSON_SPEED_MIN_PARTICIPANTS} and M >= ${PERSON_SPEED_MIN_QUESTIONS} (got N=${activeParticipantCount}, M=${M}).`;
  } else {
    personSpeedEvaluated = true;
    const itemMean = new Float64Array(M);
    const itemSd = new Float64Array(M);
    const itemNt10Cutoff = new Float64Array(M);

    for (let j = 0; j < M; j++) {
      let sum = 0;
      let count = 0;
      const rts: number[] = [];
      for (let i = 0; i < N; i++) {
        const val = logRtMatrix[i * M + j];
        if (!Number.isNaN(val)) {
          sum += val;
          count += 1;
          rts.push(rtMatrix[i * M + j]);
        }
      }
      if (count === 0) {
        itemMean[j] = Number.NaN;
        itemSd[j] = 1;
        itemNt10Cutoff[j] = 0;
        continue;
      }
      const mean = sum / count;
      let varSum = 0;
      for (let i = 0; i < N; i++) {
        const val = logRtMatrix[i * M + j];
        if (!Number.isNaN(val)) {
          const d = val - mean;
          varSum += d * d;
        }
      }
      const sd = count > 1 ? Math.sqrt(varSum / (count - 1)) : 1;
      itemMean[j] = mean;
      itemSd[j] = Math.max(MIN_LOG_RT_SD, sd);
      itemNt10Cutoff[j] = 0.1 * computeMedian(rts);
    }

    const participantResiduals = new Float64Array(N);
    participantResiduals.fill(Number.NaN);
    const participantRtCount = new Int32Array(N);
    const participantNt10RapidCorrect = new Int32Array(N);
    let cohortSum = 0;
    let cohortCount = 0;

    for (let i = 0; i < N; i++) {
      let rSum = 0;
      let rCnt = 0;
      let rapidCorrect = 0;
      const rowOffset = i * M;
      for (let j = 0; j < M; j++) {
        const logRt = logRtMatrix[rowOffset + j];
        const mean = itemMean[j];
        if (!Number.isNaN(logRt) && !Number.isNaN(mean)) {
          rSum += (logRt - mean) / itemSd[j];
          rCnt += 1;
          if (wrongOptionMatrix[rowOffset + j] === -2 && rtMatrix[rowOffset + j] <= itemNt10Cutoff[j]) {
            rapidCorrect += 1;
          }
        }
      }
      if (rCnt > 0) {
        const meanResidual = rSum / rCnt;
        participantResiduals[i] = meanResidual;
        participantRtCount[i] = rCnt;
        participantNt10RapidCorrect[i] = rapidCorrect;
        cohortSum += meanResidual;
        cohortCount += 1;
      }
    }

    if (cohortCount >= 2) {
      const cohortMean = cohortSum / cohortCount;
      let cohortVar = 0;
      for (let i = 0; i < N; i++) {
        const val = participantResiduals[i];
        if (!Number.isNaN(val)) {
          const d = val - cohortMean;
          cohortVar += d * d;
        }
      }
      const cohortSd = Math.sqrt(cohortVar / (cohortCount - 1));
      if (cohortSd > 1e-9) {
        for (let i = 0; i < N; i++) {
          const meanRes = participantResiduals[i];
          if (Number.isNaN(meanRes)) continue;
          // NT10 eligibility floor: require >= 3 correct items before flagging speed anomaly.
          if (correctCount[i] < PERSON_SPEED_MIN_CORRECT) continue;
          const zScore = (meanRes - cohortMean) / cohortSd;
          if (zScore < PERSON_SPEED_Z_THRESHOLD) {
            personSpeedFlags.push({
              uid: uids[i],
              name: names[i],
              zScore: Number(zScore.toFixed(3)),
              meanResidual: Number(meanRes.toFixed(3)),
              correctCount: correctCount[i],
              responseCount: participantRtCount[i],
              meanCorrectRtMs: correctRtCount[i] > 0 ? Math.round(correctRtSum[i] / correctRtCount[i]) : 0,
              nt10RapidCorrectCount: participantNt10RapidCorrect[i],
              advisory: true,
            });
          }
        }
      }
    }
    personSpeedFlags.sort((a, b) => a.zScore - b.zScore);
  }

  // ── 2) K2 exact binomial wrong-answer matching with BH-FDR ───────────────
  const k2Pairs: K2PairFlag[] = [];
  let k2Evaluated = false;
  let k2SkipReason: string | null = null;
  let k2TestedPairs = 0;

  if (M < K2_MIN_QUESTIONS) {
    k2SkipReason = `Requires M >= ${K2_MIN_QUESTIONS} questions (got M=${M}).`;
  } else {
    k2Evaluated = true;
    const eligible: number[] = [];
    const accuracy = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      if (answeredCount[i] === 0) continue;
      const acc = correctCount[i] / answeredCount[i];
      accuracy[i] = acc;
      if (acc < K2_MAX_ACCURACY) {
        eligible.push(i);
      }
    }

    // Precompute smoothed distractor collision probability lookup table:
    // pairProbTable[q * 64 + optA * 8 + optB] gives O(1) leave-two-out baseline p_q.
    const pairProbTable = new Float64Array(M * MAX_OPTION_SLOTS * MAX_OPTION_SLOTS);
    let globalMinProb = 1;
    for (let j = 0; j < M; j++) {
      const kWrong = Math.max(2, questionOptionCounts[j] - 1);
      const minP = 1 / kWrong;
      if (minP < globalMinProb) globalMinProb = minP;
      const base = j * MAX_OPTION_SLOTS;
      let s2 = 0;
      for (let opt = 0; opt < MAX_OPTION_SLOTS; opt++) {
        const c = wrongCounts[base + opt];
        if (c > 0 || opt < kWrong) {
          const v = c + 1;
          s2 += v * v;
        }
      }
      const denom = wrongTotals[j] - 2 + kWrong;
      const tableBase = j * 64;
      for (let optA = 0; optA < MAX_OPTION_SLOTS; optA++) {
        const cA = wrongCounts[base + optA] + 1;
        for (let optB = 0; optB < MAX_OPTION_SLOTS; optB++) {
          let pVal = minP;
          if (denom > 0) {
            const num =
              optA === optB
                ? s2 - 4 * cA + 4
                : s2 - 2 * cA - 2 * (wrongCounts[base + optB] + 1) + 2;
            pVal = Math.max(minP, Math.min(0.99, num / (denom * denom)));
          }
          pairProbTable[tableBase + (optA << 3) + optB] = pVal;
        }
      }
    }

    // For <= 32 items and <= 4 option slots, pack wrong answers into bitmasks for fast popcount screening.
    const canUseBitmasks = M <= 32 && questionOptionCounts.every((c) => c <= 4);
    const wrongMasks = canUseBitmasks ? new Uint32Array(N) : null;
    const optMasks0 = canUseBitmasks ? new Uint32Array(N) : null;
    const optMasks1 = canUseBitmasks ? new Uint32Array(N) : null;
    const optMasks2 = canUseBitmasks ? new Uint32Array(N) : null;
    const optMasks3 = canUseBitmasks ? new Uint32Array(N) : null;
    if (canUseBitmasks && wrongMasks && optMasks0 && optMasks1 && optMasks2 && optMasks3) {
      for (let ei = 0; ei < eligible.length; ei++) {
        const idx = eligible[ei];
        const off = idx * M;
        let wMask = 0;
        let m0 = 0;
        let m1 = 0;
        let m2 = 0;
        let m3 = 0;
        for (let q = 0; q < M; q++) {
          const opt = wrongOptionMatrix[off + q];
          if (opt < 0) continue;
          const bit = 1 << q;
          wMask |= bit;
          if (opt === 0) m0 |= bit;
          else if (opt === 1) m1 |= bit;
          else if (opt === 2) m2 |= bit;
          else if (opt === 3) m3 |= bit;
        }
        wrongMasks[idx] = wMask >>> 0;
        optMasks0[idx] = m0 >>> 0;
        optMasks1[idx] = m1 >>> 0;
        optMasks2[idx] = m2 >>> 0;
        optMasks3[idx] = m3 >>> 0;
      }
    }

    const logFactCache = buildLogFactorials(M);
    const earlyExitLogThreshold = Math.log(K2_FDR_THRESHOLD);

    // Exact stochastic-dominance lower bound: since every item's collision probability p_q >= globalMinProb,
    // P(X >= k | n, pBar) >= P(X >= k | n, globalMinProb). Precompute the minimum k per n that could ever yield p < 0.05.
    const minMatchesForSig = new Int32Array(M + 1);
    for (let n = 1; n <= M; n++) {
      let minK = n + 1;
      for (let k = Math.max(1, Math.floor(n * globalMinProb) + 1); k <= n; k++) {
        if (binomUpperTail(k, n, globalMinProb, logFactCache, earlyExitLogThreshold) < K2_FDR_THRESHOLD) {
          minK = k;
          break;
        }
      }
      minMatchesForSig[n] = minK;
    }

    interface RawPairCandidate {
      i: number;
      j: number;
      sharedWrong: number;
      matchedWrong: number;
      pBar: number;
      pValue: number;
    }
    const candidates: RawPairCandidate[] = [];

    for (let ei = 0; ei < eligible.length; ei++) {
      const idxA = eligible[ei];
      const offA = idxA * M;
      for (let ej = ei + 1; ej < eligible.length; ej++) {
        const idxB = eligible[ej];
        const offB = idxB * M;

        let sharedWrong = 0;
        let matchedWrong = 0;
        let probSum = 0;

        if (canUseBitmasks && wrongMasks && optMasks0 && optMasks1 && optMasks2 && optMasks3) {
          const sharedMask = (wrongMasks[idxA] & wrongMasks[idxB]) >>> 0;
          if (sharedMask === 0) continue;
          sharedWrong = popcount32(sharedMask);
          k2TestedPairs += 1;

          const matchedMask =
            ((optMasks0[idxA] & optMasks0[idxB]) |
              (optMasks1[idxA] & optMasks1[idxB]) |
              (optMasks2[idxA] & optMasks2[idxB]) |
              (optMasks3[idxA] & optMasks3[idxB])) >>> 0;
          matchedWrong = popcount32(matchedMask);

          if (matchedWrong < minMatchesForSig[sharedWrong]) continue;

          // Iterate only set bits of sharedMask to accumulate exact leave-two-out p_q.
          let bits = sharedMask;
          while (bits !== 0) {
            const lsb = bits & -bits;
            const q = 31 - Math.clz32(lsb);
            bits ^= lsb;
            const optA = wrongOptionMatrix[offA + q];
            const optB = wrongOptionMatrix[offB + q];
            probSum += pairProbTable[q * 64 + (optA << 3) + optB];
          }
        } else {
          for (let q = 0; q < M; q++) {
            const optA = wrongOptionMatrix[offA + q];
            if (optA < 0) continue;
            const optB = wrongOptionMatrix[offB + q];
            if (optB < 0) continue;
            sharedWrong += 1;
            if (optA === optB) matchedWrong += 1;
            probSum += pairProbTable[q * 64 + (optA << 3) + optB];
          }
          if (sharedWrong === 0) continue;
          k2TestedPairs += 1;
          if (matchedWrong < minMatchesForSig[sharedWrong]) continue;
        }

        const pBar = probSum / sharedWrong;
        if (matchedWrong <= sharedWrong * pBar) continue;

        const pValue = binomUpperTail(
          matchedWrong,
          sharedWrong,
          pBar,
          logFactCache,
          earlyExitLogThreshold,
        );
        // Any raw p >= FDR threshold cannot achieve BH q < FDR threshold since (m/rank) >= 1.
        if (pValue < K2_FDR_THRESHOLD) {
          candidates.push({ i: idxA, j: idxB, sharedWrong, matchedWrong, pBar, pValue });
        }
      }
    }

    if (candidates.length > 0 && k2TestedPairs > 0) {
      const qValues = benjaminiHochbergQ(
        candidates.map((c) => c.pValue),
        k2TestedPairs,
      );
      for (let idx = 0; idx < candidates.length; idx++) {
        const qVal = qValues[idx];
        if (qVal >= K2_FDR_THRESHOLD) continue;
        const c = candidates[idx];
        k2Pairs.push({
          uidA: uids[c.i],
          nameA: names[c.i],
          uidB: uids[c.j],
          nameB: names[c.j],
          sharedWrongItems: c.sharedWrong,
          matchedWrongItems: c.matchedWrong,
          expectedMatches: Number((c.sharedWrong * c.pBar).toFixed(2)),
          baselineMatchProb: Number(c.pBar.toFixed(4)),
          pValue: c.pValue,
          qValue: qVal,
          accuracyA: Number(accuracy[c.i].toFixed(3)),
          accuracyB: Number(accuracy[c.j].toFixed(3)),
          advisory: true,
        });
      }
      k2Pairs.sort((a, b) => a.qValue - b.qValue || a.pValue - b.pValue);
    }
  }

  return {
    advisory: true,
    participantCount: activeParticipantCount,
    questionCount: M,
    personSpeedEvaluated,
    k2Evaluated,
    personSpeedSkipReason,
    k2SkipReason,
    personSpeedFlags,
    k2Pairs,
    k2TestedPairs,
    computeMs: Math.max(0, Number((nowMs() - startedAt).toFixed(2))),
  };
}
