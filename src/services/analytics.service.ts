import type { ValidatedQuiz, ValidatedParticipant, QuestionDoc } from '@/lib/schemas';
import {
  QUIZ_FINISHED,
  QUIZ_LIVE,
  PS_PLAYING,
  PS_FINISHED,
  PS_BLOCKED,
} from '@/lib/constants';

export interface AnswerKeyDoc {
  id: string;
  correct_option_index: number;
}

export interface SubmissionDoc {
  id: string;
  selected_option: number;
  submittedAt: number;
  question_id?: string;
}

// Write-time denormalized per-question aggregate written by the battle server
// (writeQuestionStats) at evaluation/finish time. `userTimes` tracks each
// participant's submit time so per-student answer speeds can still be derived
// without re-reading the submissions subcollection.
export interface QuestionStatsDoc {
  submittedCount: number;
  optionCounts: number[];
  correctCount: number;
  correctOptionIndex: number | null;
  timestamps: number[];
  userTimes: Record<string, number>;
}

export interface QuizAnalytics {
  quizId: string;
  title: string;
  status: string;
  created_at: number;
  duration: number;
  totalParticipants: number;
  finishedParticipants: number;
  blockedParticipants: number;
  completionPercent: number;
  dropoutPercent: number;
  totalViolations: number;
  averageScore: number;
  medianScore: number;
  stdDevScore: number;
  scoreDistribution: { range: string; count: number }[];
  participationTimeline: { time: number; count: number }[];
  averageAnswerTime: number;
  engagementScore: number;
}

export interface StudentAnalytics {
  userId: string;
  name: string;
  avatar: string;
  quizzesAttended: number;
  quizzesCompleted: number;
  completionPercent: number;
  averageScore: number;
  highestScore: number;
  lowestScore: number;
  rankHistory: { quizId: string; title: string; rank: number; total: number }[];
  latestPercentile: number;
  improvementTrend: number;
  participationFrequency: number;
  lastSeen: number;
  averageAnswerTime: number;
  totalViolations: number;
  blockedCount: number;
}

export interface QuestionAnalytics {
  questionId: string;
  text: string;
  quizId: string;
  quizTitle: string;
  correctPercent: number;
  wrongPercent: number;
  skippedPercent: number;
  averageResponseTime: number;
  optionDistribution: { label: string; count: number; isCorrect: boolean }[];
  commonWrongAnswer: { option: string; count: number } | null;
  totalSubmissions: number;
  // --- Phase 3 item calibration (pure, no schema change) ---
  /** Classical difficulty: correctCount / submittedCount in [0,1]. 0 when no submissions. */
  pValue: number;
  /**
   * Point-biserial discrimination: Pearson corr(correct 0/1, total score).
   * Null when per-student correctness is unavailable (writeQuestionStats
   * intentionally stores only aggregates for privacy) or when
   * submittedCount < 30 (too noisy — callers should use p-value only).
   */
  discrimination: number | null;
  /** Stored difficulty label on the question doc, normalized (easy/medium/hard) or null. */
  difficultyLabel: string | null;
  /** Re-label suggestion ('easy'|'medium'|'hard') or null when no evidence. */
  suggestedDifficulty: string | null;
  /** True when p-value strongly contradicts the stored label. */
  miscalibrated: boolean;
  miscalibrationReason: string | null;
  /** True only when submittedCount >= 30 (2PL gate). */
  irtAvailable: boolean;
  /** 2PL difficulty b ≈ logit(1-p). Null when !irtAvailable. */
  irtDifficulty: number | null;
  /** 2PL discrimination a mapped from corr (default 1.0). Null when !irtAvailable. */
  irtDiscrimination: number | null;
  /** P(θ=0) under the fitted 2PL. Null when !irtAvailable. */
  irtProbabilityAtAverage: number | null;
}

export interface OverviewStats {
  totalQuizzes: number;
  liveQuizzes: number;
  completedQuizzes: number;
  archivedQuizzes: number;
  totalParticipants: number;
  activeParticipants: number;
  averageParticipantsPerQuiz: number;
  completionRate: number;
  averageScore: number;
  averageQuizDuration: number;
}

export interface AnalyticsData {
  overview: OverviewStats;
  students: StudentAnalytics[];
  questions: QuestionAnalytics[];
  quizzes: QuizAnalytics[];
  fetchedAt: number;
}

function escCsv(v: string): string {
  return `"${v.replace(/"/g, '""')}"`;
}

function escHtml(v: string | number): string {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function safeDiv(a: number, b: number): number {
  if (b === 0) return 0;
  return a / b;
}

function clamp(v: number): number {
  if (isNaN(v)) return 0;
  if (!isFinite(v)) return v > 0 ? 100 : 0;
  return v;
}

function round2(v: number): number {
  return Math.round(clamp(v) * 100) / 100;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 0) return (sorted[mid - 1] + sorted[mid]) / 2;
  return sorted[mid];
}

function stdDev(values: number[], avg: number): number {
  if (values.length < 2) return 0;
  const sqDiffs = values.map(v => (v - avg) ** 2);
  return Math.sqrt(sqDiffs.reduce((a, b) => a + b, 0) / values.length);
}

function scoreHistogram(scores: number[]): { range: string; count: number }[] {
  const buckets = [0, 0, 0, 0, 0];
  const ranges = ['0-200', '201-400', '401-600', '601-800', '801-1000+'];
  for (const s of scores) {
    if (s <= 200) buckets[0]++;
    else if (s <= 400) buckets[1]++;
    else if (s <= 600) buckets[2]++;
    else if (s <= 800) buckets[3]++;
    else buckets[4]++;
  }
  return ranges.map((range, i) => ({ range, count: buckets[i] }));
}

// --- Phase 3 item calibration helpers (pure, no schema change) ---

/** Minimum submissions for a stable 2PL fit; below this use p-value only. */
export const IRT_MIN_N = 30;

function round3(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(v * 1000) / 1000;
}

/** Pearson corr(x, y). Null when degenerate (<2 points or zero variance). */
export function pearsonCorr(x: number[], y: number[]): number | null {
  if (x.length !== y.length || x.length < 2) return null;
  const n = x.length;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const ax = x[i] - mx;
    const ay = y[i] - my;
    num += ax * ay;
    dx += ax * ax;
    dy += ay * ay;
  }
  if (dx <= 0 || dy <= 0) return null;
  const r = num / Math.sqrt(dx * dy);
  if (!Number.isFinite(r)) return null;
  return Math.max(-1, Math.min(1, Math.round(r * 1000) / 1000));
}

/** 2PL item response function: P_i(θ) = 1 / (1 + e^{-a(θ-b)}). */
export function twoPL(theta: number, a: number, b: number): number {
  if (!Number.isFinite(theta) || !Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const clampedA = Math.max(0.2, Math.min(2.5, a));
  const z = clampedA * (theta - b);
  if (z > 30) return 1;
  if (z < -30) return 0;
  return 1 / (1 + Math.exp(-z));
}

/** Difficulty b from p-value via logit: b = ln((1-p)/p). Easy → negative. */
export function estimateIrtDifficulty(pValue: number): number {
  const p = Math.max(0.05, Math.min(0.95, pValue));
  return round3(Math.log((1 - p) / p));
}

/** Map point-biserial corr (-1..1) to 2PL slope a (0.2..2.5). Default 1.0. */
export function estimateIrtDiscrimination(corr: number | null): number {
  if (corr == null || !Number.isFinite(corr)) return 1.0;
  return round3(Math.max(0.2, Math.min(2.5, 1.0 + corr)));
}

function normalizeDifficultyLabel(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.toLowerCase().trim();
  if (s === 'easy') return 'easy';
  if (s === 'medium' || s === 'moderate') return 'medium';
  if (s === 'hard') return 'hard';
  return null;
}

function suggestedFromP(p: number): 'easy' | 'medium' | 'hard' {
  if (p >= 0.8) return 'easy';
  if (p < 0.3) return 'hard';
  return 'medium';
}

export function suggestDifficultyRelabel(
  pValue: number,
  difficultyLabel: string | null,
  submittedCount: number,
  quizAvgScore?: number,
): { suggestedDifficulty: string | null; miscalibrated: boolean; reason: string | null } {
  if (submittedCount <= 0) {
    return { suggestedDifficulty: null, miscalibrated: false, reason: null };
  }
  const suggested = suggestedFromP(pValue);
  if (!difficultyLabel) {
    return { suggestedDifficulty: suggested, miscalibrated: false, reason: null };
  }
  if (difficultyLabel === suggested) {
    return { suggestedDifficulty: null, miscalibrated: false, reason: null };
  }
  const pct = Math.round(pValue * 100);
  const lowAbility = typeof quizAvgScore === 'number' && Number.isFinite(quizAvgScore) && quizAvgScore < 500;
  const strong =
    pValue >= 0.8 ||
    pValue < 0.3 ||
    (difficultyLabel === 'hard' && pValue > 0.65) ||
    (difficultyLabel === 'easy' && pValue < 0.45);
  if (!strong) {
    return { suggestedDifficulty: null, miscalibrated: false, reason: null };
  }
  let reason: string;
  if (difficultyLabel === 'hard' && pValue > 0.8) {
    reason = lowAbility
      ? `Hard question answered correctly by ${pct}% despite low average ability — consider easing to ${suggested}.`
      : `Hard question answered correctly by ${pct}% — consider easing to ${suggested}.`;
  } else if (difficultyLabel === 'easy' && pValue < 0.3) {
    reason = `Easy question answered correctly by only ${pct}% — consider hardening to ${suggested}.`;
  } else {
    reason = `Labelled ${difficultyLabel} but p-value ${pct}% suggests ${suggested}.`;
  }
  return { suggestedDifficulty: suggested, miscalibrated: true, reason };
}

export function computeAnalytics(
  quizzes: ValidatedQuiz[],
  participantsMap: Record<string, ValidatedParticipant[]>,
  questionsMap: Record<string, QuestionDoc[]>,
  answerKeysMap: Record<string, AnswerKeyDoc[]>,
  statsMap: Record<string, Record<string, QuestionStatsDoc>>,
): AnalyticsData {
  const finishedQuizzes = quizzes.filter(q => q.status === QUIZ_FINISHED);
  const now = Date.now();

  // --- Quiz Overview ---
  const allParticipants = Object.values(participantsMap).flat();
  const totalParticipants = allParticipants.length;
  const activeParticipants = allParticipants.filter(p => p.status === PS_PLAYING).length;
  const allScores = allParticipants.map(p => p.score || 0);

  const overview: OverviewStats = {
    totalQuizzes: quizzes.length,
    liveQuizzes: quizzes.filter(q => q.status === QUIZ_LIVE).length,
    completedQuizzes: finishedQuizzes.length,
    archivedQuizzes: quizzes.filter(q => q.archived).length,
    totalParticipants,
    activeParticipants,
    averageParticipantsPerQuiz: round2(safeDiv(totalParticipants, quizzes.length)),
    completionRate: round2(safeDiv(finishedQuizzes.length, quizzes.length) * 100),
    averageScore: round2(safeDiv(allScores.reduce((a, b) => a + b, 0), allScores.length || 1)),
    averageQuizDuration: 0,
  };

  // Sort finished quizzes chronologically for consistent student analytics
  finishedQuizzes.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));

  // --- Quiz Analytics ---
  const quizAnalytics: QuizAnalytics[] = [];
  for (const q of finishedQuizzes) {
    const parts = participantsMap[q.id] || [];
    const students = parts.filter(p => p.user_id !== (q as ValidatedQuiz).created_by);
    const scores = students.map(p => p.score || 0);
    const total = scores.length;
    const finished = students.filter(p => p.status === PS_FINISHED).length;
    const blocked = students.filter(p => p.status === PS_BLOCKED).length;
    const violations = students.reduce((s, p) => s + (p.violations_count || 0), 0);
    const avgScore = safeDiv(scores.reduce((a, b) => a + b, 0), scores.length || 1);

    const qStats = statsMap[q.id] || {};
    // Per-question response times using earliest submission as proxy for question start
    const responseTimes: number[] = [];
    const allTimestamps: number[] = [];
    for (const [, stats] of Object.entries(qStats)) {
      const times = Array.isArray(stats.timestamps) ? stats.timestamps.filter(t => t > 0) : [];
      allTimestamps.push(...times);
      if (times.length < 2) continue;
      const sorted = [...times].sort((a, b) => a - b);
      const estStart = sorted[0];
      for (let si = 1; si < sorted.length; si++) {
        const rt = sorted[si] - estStart;
        if (rt > 0 && rt < 3600000) responseTimes.push(rt);
      }
    }
    const avgAnswerTime = safeDiv(responseTimes.reduce((a, b) => a + b, 0), responseTimes.length || 1);

    // Quiz duration from earliest to latest submission timestamp across all questions
    const duration = allTimestamps.length > 1 ? Math.max(...allTimestamps) - Math.min(...allTimestamps) : 0;

    const timeline = buildTimelineFromTimestamps(allTimestamps);

    quizAnalytics.push({
      quizId: q.id,
      title: q.title || 'Untitled',
      status: q.status,
      created_at: q.created_at || 0,
      duration,
      totalParticipants: total,
      finishedParticipants: finished,
      blockedParticipants: blocked,
      completionPercent: round2(safeDiv(finished, total || 1) * 100),
      dropoutPercent: round2(safeDiv(total - finished, total || 1) * 100),
      totalViolations: violations,
      averageScore: round2(avgScore),
      medianScore: round2(median(scores)),
      stdDevScore: round2(stdDev(scores, avgScore)),
      scoreDistribution: scoreHistogram(scores),
      participationTimeline: timeline,
      averageAnswerTime: Math.round(avgAnswerTime / 1000),
      engagementScore: computeEngagement(finished, total, violations, blocked),
    });
  }

  const quizDurations = quizAnalytics.map(q => q.duration).filter(d => d > 0);
  overview.averageQuizDuration = Math.round(safeDiv(quizDurations.reduce((a, b) => a + b, 0), quizDurations.length || 1));

  // --- Student Analytics ---
  const studentMap = new Map<string, {
    name: string; avatar: string;
    quizzesAttended: Set<string>;
    quizzesCompleted: Set<string>;
    scores: number[];
    ranks: { quizId: string; title: string; rank: number; total: number }[];
    firstSeen: number;
    lastSeen: number;
    responseTimes: number[];
    violations: number;
    blocked: number;
  }>();

  for (const q of finishedQuizzes) {
    const parts = participantsMap[q.id] || [];
    const currStudents = parts.filter(p => p.user_id !== (q as ValidatedQuiz).created_by);
    const sorted = [...currStudents].sort((a, b) => (b.score || 0) - (a.score || 0));
    const qCreatedAt = q.created_at || 0;

    for (const p of currStudents) {
      let entry = studentMap.get(p.user_id);
      if (!entry) {
        entry = { name: p.name || p.user_id.slice(0, 8), avatar: p.avatar || '🎮', quizzesAttended: new Set(), quizzesCompleted: new Set(), scores: [], ranks: [], firstSeen: qCreatedAt, lastSeen: 0, responseTimes: [], violations: 0, blocked: 0 };
        studentMap.set(p.user_id, entry);
      }
      entry.quizzesAttended.add(q.id);
      if (p.status === PS_FINISHED) entry.quizzesCompleted.add(q.id);
      entry.scores.push(p.score || 0);
      entry.violations += p.violations_count || 0;
      if (p.status === PS_BLOCKED) entry.blocked++;
      if (qCreatedAt > 0 && qCreatedAt < entry.firstSeen) entry.firstSeen = qCreatedAt;
      if (qCreatedAt > entry.lastSeen) entry.lastSeen = qCreatedAt;
      const rank = sorted.findIndex(s => s.user_id === p.user_id) + 1;
      entry.ranks.push({ quizId: q.id, title: q.title || 'Untitled', rank, total: sorted.length });
    }
  }

  // Per-question userTimes give each participant's submit time, so per-student
  // answer speeds are derived from the aggregated stats (earliest = proxy for
  // question start) without re-reading the submissions subcollection.
  for (const [, qStats] of Object.entries(statsMap)) {
    for (const [, stats] of Object.entries(qStats)) {
      const entries = Object.entries(stats.userTimes || {});
      if (entries.length < 2) continue;
      const sorted = entries
        .map(([uid, t]) => ({ uid, t }))
        .filter(e => e.t > 0)
        .sort((a, b) => a.t - b.t);
      if (sorted.length < 2) continue;
      const estStart = sorted[0].t;
      for (let si = 1; si < sorted.length; si++) {
        const rt = sorted[si].t - estStart;
        if (rt > 0 && rt < 3600000) {
          const entry = studentMap.get(sorted[si].uid);
          if (entry) entry.responseTimes.push(rt);
        }
      }
    }
  }

  const students: StudentAnalytics[] = [];
  for (const [userId, entry] of studentMap) {
    const attended = entry.quizzesAttended.size;
    const completed = entry.quizzesCompleted.size;
    const avgScore = safeDiv(entry.scores.reduce((a, b) => a + b, 0), entry.scores.length || 1);
    const latestRank = entry.ranks.length > 0 ? entry.ranks[entry.ranks.length - 1] : null;
    const latestPercentile = latestRank ? safeDiv(latestRank.total - latestRank.rank, latestRank.total || 1) * 100 : 0;
    const firstScore = entry.scores.length > 0 ? entry.scores[0] : 0;
    const lastScore = entry.scores.length > 0 ? entry.scores[entry.scores.length - 1] : 0;
    const improvement = entry.scores.length >= 2 ? lastScore - firstScore : 0;

    const timeSpanDays = entry.firstSeen > 0 && entry.lastSeen > entry.firstSeen
      ? Math.max(1, (entry.lastSeen - entry.firstSeen) / 86400000)
      : 1;
    const frequency = safeDiv(attended, timeSpanDays);

    const avgResponseTime = safeDiv(entry.responseTimes.reduce((a, b) => a + b, 0), entry.responseTimes.length || 1);

    students.push({
      userId,
      name: entry.name,
      avatar: entry.avatar,
      quizzesAttended: attended,
      quizzesCompleted: completed,
      completionPercent: round2(safeDiv(completed, attended || 1) * 100),
      averageScore: round2(avgScore),
      highestScore: entry.scores.length > 0 ? Math.max(...entry.scores) : 0,
      lowestScore: entry.scores.length > 0 ? Math.min(...entry.scores) : 0,
      rankHistory: entry.ranks,
      latestPercentile: round2(latestPercentile),
      improvementTrend: improvement,
      participationFrequency: round2(frequency),
      lastSeen: entry.lastSeen,
      averageAnswerTime: Math.round(avgResponseTime / 1000),
      totalViolations: entry.violations,
      blockedCount: entry.blocked,
    });
  }

  students.sort((a, b) => b.averageScore - a.averageScore);

  // --- Question Analytics ---
  const questionAnalytics: QuestionAnalytics[] = [];
  for (const q of finishedQuizzes) {
    const questions = questionsMap[q.id] || [];
    const aks = answerKeysMap[q.id] || [];
    const akMap = new Map(aks.map(ak => [ak.id, ak.correct_option_index]));
    const qStats = statsMap[q.id] || {};

    const quizParts = (participantsMap[q.id] || []).filter(p => p.user_id !== (q as ValidatedQuiz).created_by);
    const totalParts = quizParts.length;
    const quizAvgScore = quizParts.length
      ? quizParts.reduce((s, p) => s + (p.score || 0), 0) / quizParts.length
      : NaN;
    // Ability proxy (theta) per participant: z-scored total. Used only to join
    // with per-student correctness when a future stats payload carries it —
    // current writeQuestionStats stores aggregates only (privacy), so
    // discrimination stays null until such data exists. No schema change here.
    const scoreByUser = new Map(quizParts.map(p => [p.user_id, p.score || 0]));

    for (const question of questions) {
      const stats = qStats[question.id];
      const correctIdx = stats?.correctOptionIndex !== undefined && stats?.correctOptionIndex !== null
        ? stats.correctOptionIndex
        : (akMap.get(question.id) ?? null);
      const optionCounts = Array.isArray(stats?.optionCounts) && (stats?.optionCounts as number[]).length === question.options.length
        ? (stats?.optionCounts as number[])
        : question.options.map(() => 0);
      const submitted = stats?.submittedCount ?? 0;
      const correct = stats?.correctCount ?? (correctIdx !== null ? (optionCounts[correctIdx] || 0) : 0);
      const wrong = Math.max(0, submitted - correct);
      const skipped = Math.max(0, totalParts - submitted);

      // Per-question response time using earliest submission as proxy for question start
      let avgTime = 0;
      const times = Array.isArray(stats?.timestamps)
        ? (stats?.timestamps as number[]).filter(t => t > 0).sort((a, b) => a - b)
        : [];
      if (times.length >= 2) {
        const estStart = times[0];
        const rts = times.slice(1).map(t => t - estStart).filter(t => t > 0 && t < 3600000);
        avgTime = safeDiv(rts.reduce((a, b) => a + b, 0), rts.length || 1);
      }

      let commonWrong: { option: string; count: number } | null = null;
      if (correctIdx !== null) {
        let maxWrong = 0;
        let maxWrongIdx = -1;
        for (let i = 0; i < question.options.length; i++) {
          if (i !== correctIdx && optionCounts[i] > maxWrong) {
            maxWrong = optionCounts[i];
            maxWrongIdx = i;
          }
        }
        if (maxWrongIdx >= 0 && maxWrong > 0) {
          commonWrong = { option: question.options[maxWrongIdx], count: maxWrong };
        }
      }

      // --- Phase 3 calibration: p-value always; discrimination + 2PL gated ---
      const pValue = submitted > 0 ? round3(correct / submitted) : 0;
      const difficultyLabel = normalizeDifficultyLabel((question as unknown as Record<string, unknown>).difficulty);
      const relabel = suggestDifficultyRelabel(pValue, difficultyLabel, submitted, quizAvgScore);

      let discrimination: number | null = null;
      if (submitted >= IRT_MIN_N && stats) {
        // corr(correct 0/1, total score). Current aggregates carry no
        // per-student correctness (privacy by design), so look only for an
        // optional future payload without changing the stored schema.
        const raw = stats as unknown as Record<string, unknown>;
        const perUser =
          (raw.userCorrect as Record<string, number | boolean> | undefined) ??
          (raw.perUserCorrect as Record<string, number | boolean> | undefined) ??
          (raw.userCorrectMap as Record<string, number | boolean> | undefined);
        if (perUser && typeof perUser === 'object') {
          const xs: number[] = [];
          const ys: number[] = [];
          for (const [uid, v] of Object.entries(perUser)) {
            const y = scoreByUser.get(uid);
            if (y == null) continue;
            xs.push(v === true || v === 1 ? 1 : 0);
            ys.push(y);
          }
          discrimination = pearsonCorr(xs, ys);
        }
      }

      const irtAvailable = submitted >= IRT_MIN_N;
      const irtDifficulty = irtAvailable ? estimateIrtDifficulty(pValue) : null;
      const irtDiscrimination = irtAvailable ? estimateIrtDiscrimination(discrimination) : null;
      const irtProbabilityAtAverage = irtAvailable && irtDifficulty !== null && irtDiscrimination !== null
        ? round3(twoPL(0, irtDiscrimination, irtDifficulty))
        : null;

      const calibration = {
        pValue,
        discrimination,
        difficultyLabel,
        suggestedDifficulty: relabel.suggestedDifficulty,
        miscalibrated: relabel.miscalibrated,
        miscalibrationReason: relabel.reason,
        irtAvailable,
        irtDifficulty,
        irtDiscrimination,
        irtProbabilityAtAverage,
      };

      questionAnalytics.push({
        questionId: question.id,
        text: question.text,
        quizId: q.id,
        quizTitle: q.title || 'Untitled',
        correctPercent: round2(safeDiv(correct, submitted || 1) * 100),
        wrongPercent: round2(safeDiv(wrong, submitted || 1) * 100),
        skippedPercent: round2(safeDiv(skipped, totalParts || 1) * 100),
        averageResponseTime: Math.round(avgTime / 1000),
        optionDistribution: question.options.map((opt, i) => ({
          label: opt,
          count: optionCounts[i],
          isCorrect: i === correctIdx,
        })),
        commonWrongAnswer: commonWrong,
        totalSubmissions: submitted,
        ...calibration,
      });
    }
  }

  return {
    overview,
    students,
    questions: questionAnalytics,
    quizzes: quizAnalytics,
    fetchedAt: now,
  };
}

function computeEngagement(finished: number, total: number, violations: number, blocked: number): number {
  if (total === 0) return 0;
  const completionScore = safeDiv(finished, total) * 40;
  const dropoutScore = safeDiv(total - finished, total) * 30;
  const violationScore = Math.max(0, 30 - safeDiv(violations + blocked * 3, total || 1) * 10);
  return round2(Math.min(100, completionScore + (30 - dropoutScore) + violationScore));
}

function buildTimelineFromTimestamps(timestamps: number[]): { time: number; count: number }[] {
  const buckets = timestamps
    .filter(t => t > 0)
    .map(t => Math.floor(t / 30000) * 30000);

  if (!buckets.length) return [];

  const counts = new Map<number, number>();
  for (const t of buckets) counts.set(t, (counts.get(t) || 0) + 1);

  return Array.from(counts.entries())
    .sort(([a], [b]) => a - b)
    .map(([time, count]) => ({ time, count }));
}

export interface ExportPreferences {
  includeStudentNames: boolean;
  includeScores: boolean;
  includeTimestamps: boolean;
}

const defaultExportPrefs: ExportPreferences = {
  includeStudentNames: true,
  includeScores: true,
  includeTimestamps: true,
};

export function exportAnalyticsCSV(data: AnalyticsData, prefs: ExportPreferences = defaultExportPrefs): string {
  const rows: string[][] = [['Metric', 'Value']];
  rows.push(['Total Quizzes', String(data.overview.totalQuizzes)]);
  rows.push(['Completed Quizzes', String(data.overview.completedQuizzes)]);
  rows.push(['Total Participants', String(data.overview.totalParticipants)]);
  rows.push(['Average Score', String(data.overview.averageScore)]);
  rows.push(['Completion Rate (%)', String(data.overview.completionRate)]);
  rows.push([]);
  const headers = ['Student', 'Quizzes', 'Completed', 'Completion %'];
  if (prefs.includeScores) headers.push('Avg Score', 'Highest', 'Lowest');
  if (prefs.includeTimestamps) headers.push('Last Active');
  headers.push('Violations', 'Blocked');
  rows.push(headers);
  for (const s of data.students) {
    const row: string[] = [prefs.includeStudentNames ? s.name : s.userId.slice(0, 8)];
    row.push(String(s.quizzesAttended), String(s.quizzesCompleted), String(s.completionPercent));
    if (prefs.includeScores) row.push(String(s.averageScore), String(s.highestScore), String(s.lowestScore));
    if (prefs.includeTimestamps) row.push(String(s.lastSeen ? new Date(s.lastSeen).toLocaleDateString() : 'Never'));
    row.push(String(s.totalViolations), String(s.blockedCount));
    rows.push(row);
  }
  return rows.map(r => r.map(c => escCsv(c)).join(',')).join('\n');
}

export function exportAnalyticsHTML(data: AnalyticsData, prefs: ExportPreferences = defaultExportPrefs): string {
  const studentHeaders = ['Name'];
  if (prefs.includeScores) studentHeaders.push('Avg Score', 'Highest');
  studentHeaders.push('Quizzes', 'Completion');
  if (prefs.includeTimestamps) studentHeaders.push('Last Active');
  studentHeaders.push('Violations');

  const studentRows = data.students.map(s => {
    const cells: string[] = [prefs.includeStudentNames ? escHtml(s.name) : escHtml(s.userId.slice(0, 8))];
    if (prefs.includeScores) cells.push(String(s.averageScore), String(s.highestScore));
    cells.push(String(s.quizzesAttended), `${s.completionPercent}%`);
    if (prefs.includeTimestamps) cells.push(s.lastSeen ? escHtml(new Date(s.lastSeen).toLocaleDateString()) : 'Never');
    cells.push(String(s.totalViolations));
    return `<tr>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
  }).join('');

  const quizRows = data.quizzes.map(q =>
    `<tr><td>${escHtml(q.title)}</td><td>${q.totalParticipants}</td><td>${q.completionPercent}%</td><td>${q.averageScore}</td><td>${q.engagementScore}</td><td>${q.totalViolations}</td></tr>`
  ).join('');

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Analytics Report</title><style>
body{font-family:system-ui,sans-serif;padding:40px;max-width:1200px;margin:auto}
h1{font-size:28px}h2{font-size:20px;margin-top:32px}h3{font-size:16px;margin-top:24px}
table{width:100%;border-collapse:collapse;margin-top:12px;page-break-inside:auto}
th,td{padding:10px 12px;text-align:left;border-bottom:1px solid #ddd;page-break-inside:avoid}
th{background:#f5f5f5;font-size:12px;text-transform:uppercase;letter-spacing:0.5px}
tr{page-break-inside:avoid}
.overview{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:16px;margin-top:16px}
.card{background:#f9f9f9;padding:16px;border-radius:12px;text-align:center}
.card .value{font-size:28px;font-weight:bold;color:#333}
.card .label{font-size:12px;color:#666;margin-top:4px}
@media print{body{padding:20px}th{background:#eee!important;-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<h1>Quorena — Analytics Report</h1>
<p>Generated: ${escHtml(new Date(data.fetchedAt).toLocaleString())}</p>
<h2>Overview</h2>
<div class="overview">
<div class="card"><div class="value">${data.overview.totalQuizzes}</div><div class="label">Total Quizzes</div></div>
<div class="card"><div class="value">${data.overview.completedQuizzes}</div><div class="label">Completed</div></div>
<div class="card"><div class="value">${data.overview.totalParticipants}</div><div class="label">Participants</div></div>
<div class="card"><div class="value">${data.overview.averageScore}</div><div class="label">Avg Score</div></div>
<div class="card"><div class="value">${data.overview.completionRate}%</div><div class="label">Completion Rate</div></div>
</div>
<h2>Students</h2>
<table><thead><tr>${studentHeaders.map(h => `<th>${escHtml(h)}</th>`).join('')}</tr></thead>
<tbody>${studentRows}</tbody></table>
${quizRows ? `<h2>Finished Quizzes</h2>
<table><thead><tr><th>Title</th><th>Participants</th><th>Completion</th><th>Avg Score</th><th>Engagement</th><th>Violations</th></tr></thead>
<tbody>${quizRows}</tbody></table>` : ''}
</body></html>`;
}
