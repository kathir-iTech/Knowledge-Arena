import {
  ALLOWED_QUIZ_TRANSITIONS,
  DEFAULT_SCORE_MAX,
  DEFAULT_SCORE_MIN,
  DEFAULT_TIME_DECAY,
  DEFAULT_WRONG_PENALTY,
  DEFAULT_SKIP_PENALTY,
  DEFAULT_STREAK_MULTIPLIER,
  DEFAULT_TIME_LIMIT_SECONDS,
  QUIZ_WAITING,
  QUIZ_READY,
  QUIZ_STARTING,
  QUIZ_LIVE,
  QUIZ_PAUSED,
  QUIZ_FINISHED,
  QUIZ_ARCHIVED,
  QUIZ_ABANDONED,
} from './constants';

export function canTransitionQuiz(from: string, to: string): boolean {
  if (from === to) return true;
  const allowed = ALLOWED_QUIZ_TRANSITIONS[from];
  return Array.isArray(allowed) && allowed.includes(to);
}

export function assertQuizTransition(from: string, to: string): void {
  if (!canTransitionQuiz(from, to)) {
    throw new Error(`Invalid battle state transition: ${from} → ${to}`);
  }
}

export function canJoinArena(status: string): boolean {
  return status === QUIZ_WAITING || status === QUIZ_READY;
}

export function canSubmitAnswer(status: string): boolean {
  return status === QUIZ_LIVE;
}

export function isBattleActive(status: string): boolean {
  return status === QUIZ_STARTING || status === QUIZ_LIVE || status === QUIZ_PAUSED;
}

export function isBattleTerminal(status: string): boolean {
  return status === QUIZ_FINISHED || status === QUIZ_ARCHIVED || status === QUIZ_ABANDONED;
}

export interface ScoringConfig {
  score_max: number;
  score_min: number;
  wrong_penalty: number;
  skip_penalty: number;
  time_decay: boolean;
  streak_multiplier: number;
  time_limit_seconds: number;
}

function finiteNonNegative(value: unknown, fallback: number, min = 0): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(min, value)
    : fallback;
}

export function normalizeScoringConfig(
  raw: Partial<ScoringConfig> | null | undefined
): ScoringConfig {
  const scoreMax = finiteNonNegative(raw?.score_max, DEFAULT_SCORE_MAX, 0);
  const rawScoreMin = finiteNonNegative(raw?.score_min, DEFAULT_SCORE_MIN, 0);
  const scoreMin = Math.min(rawScoreMin, scoreMax);
  return {
    score_max: scoreMax,
    score_min: scoreMin,
    wrong_penalty: finiteNonNegative(raw?.wrong_penalty, DEFAULT_WRONG_PENALTY, 0),
    skip_penalty: finiteNonNegative(raw?.skip_penalty, DEFAULT_SKIP_PENALTY, 0),
    time_decay: typeof raw?.time_decay === 'boolean' ? raw.time_decay : DEFAULT_TIME_DECAY,
    streak_multiplier: finiteNonNegative(raw?.streak_multiplier, DEFAULT_STREAK_MULTIPLIER, 0),
    time_limit_seconds: finiteNonNegative(raw?.time_limit_seconds, DEFAULT_TIME_LIMIT_SECONDS, 5),
  };
}

export function timeFractionOf(elapsedMs: number, timeLimitMs: number): number {
  if (!Number.isFinite(timeLimitMs) || timeLimitMs <= 0) return 1;
  if (!Number.isFinite(elapsedMs)) return 0;
  return Math.min(1, Math.max(0, 1 - elapsedMs / timeLimitMs));
}

export function computeCorrectScore(
  config: ScoringConfig,
  elapsedMs: number,
  timeLimitMs: number
): number {
  const safeMax = Number.isFinite(config.score_max) ? Math.max(0, config.score_max) : DEFAULT_SCORE_MAX;
  const safeMin = Number.isFinite(config.score_min) ? Math.min(Math.max(0, config.score_min), safeMax) : Math.min(DEFAULT_SCORE_MIN, safeMax);
  const fraction = timeFractionOf(elapsedMs, timeLimitMs);
  if (!config.time_decay || safeMax <= safeMin) {
    return Math.round(safeMax);
  }
  return Math.round(safeMax - (1 - fraction) * (safeMax - safeMin));
}

export function computeStreakBonus(streak: number, multiplier: number): number {
  if (!Number.isFinite(streak) || !Number.isFinite(multiplier)) return 0;
  if (streak <= 0 || multiplier <= 0) return 0;
  return Math.round(streak * multiplier);
}

export function shuffledOrder<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function buildOptionShuffle(
  questionIds: readonly string[],
  optionCount: number,
  rng: () => number = Math.random
): Record<string, number[]> {
  const map: Record<string, number[]> = {};
  for (const qid of questionIds) {
    const indices = Array.from({ length: optionCount }, (_, i) => i);
    map[qid] = shuffledOrder(indices, rng);
  }
  return map;
}

export function buildPerQuestionOptionShuffle(
  questions: ReadonlyArray<{ id: string; optionCount: number }>,
  rng: () => number = Math.random
): Record<string, number[]> {
  const map: Record<string, number[]> = {};
  for (const q of questions) {
    const count = Math.max(0, Math.floor(q.optionCount));
    const indices = Array.from({ length: count }, (_, i) => i);
    map[q.id] = shuffledOrder(indices, rng);
  }
  return map;
}

export function applyOptionShuffle(options: readonly string[], permutation: number[]): string[] {
  if (!permutation || permutation.length !== options.length) return [...options];
  return permutation.map(i => options[i]);
}

export function invertPermutation(perm: number[]): number[] {
  const inverse: number[] = new Array(perm.length);
  for (let i = 0; i < perm.length; i++) {
    inverse[perm[i]] = i;
  }
  return inverse;
}
