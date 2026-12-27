import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { COLLECTIONS, QUIZ_CONFIG_SETTINGS_DOC, PS_BLOCKED } from '@/lib/constants';
import { normalizeScoringConfig, computeCorrectScore, computeStreakBonus } from '@/lib/battle-machine';
import { normalizeGovernanceConfig, governanceConfigFrom, getMsOrNull } from '@/lib/battle-server';
import { computeSquadStandings } from '@/lib/squads';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { normalizeIntegrityState, type IntegrityEventRecord, type IntegrityStatus } from '@/lib/integrity/stateMachine';
import { runBattleForensics, type ForensicsResponseInput } from '@/lib/integrity/forensics';
import { toRfc4180Csv } from '@/lib/exporters/gradebook-csv';

export const runtime = 'nodejs';

const MAX_ANALYSIS_QUESTIONS = 30;
const MAX_ANALYSIS_GLADIATORS = 60;

type TimingSource = 'question_start' | 'earliest_submission' | 'unavailable';

function getMs(v: unknown): number {
  if (typeof v === 'number') return v;
  if (v && typeof (v as { toMillis: () => number }).toMillis === 'function') return (v as { toMillis: () => number }).toMillis();
  return 0;
}

function getOptionalFiniteNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function padAlias(index: number, total: number): string {
  const width = Math.max(2, String(total).length);
  return String(index + 1).padStart(width, '0');
}

function resolveQuestionTimingRef(
  q: { startedAt: number; questionPausedMs: number },
  subs: ReadonlyArray<{ submittedAt: number; clientTime?: number }>,
): { timingSource: TimingSource; earliestSubmittedAt: number; earliestClientTime: number } {
  const validSubmitted = subs.map((s) => s.submittedAt).filter((t) => t > 0);
  const earliestSubmittedAt = validSubmitted.length > 0 ? Math.min(...validSubmitted) : 0;
  const validClient = subs
    .map((s) => (typeof s.clientTime === 'number' && Number.isFinite(s.clientTime) && s.clientTime > 0 ? s.clientTime : 0))
    .filter((t) => t > 0);
  const earliestClientTime = validClient.length > 0 ? Math.min(...validClient) : 0;
  if (q.startedAt > 0) {
    return { timingSource: 'question_start', earliestSubmittedAt, earliestClientTime };
  }
  if (earliestSubmittedAt > 0 || earliestClientTime > 0) {
    return { timingSource: 'earliest_submission', earliestSubmittedAt, earliestClientTime };
  }
  return { timingSource: 'unavailable', earliestSubmittedAt: 0, earliestClientTime: 0 };
}

function computeElapsedMs(
  q: { startedAt: number; questionPausedMs: number },
  ref: { timingSource: TimingSource; earliestSubmittedAt: number; earliestClientTime: number },
  sub: { submittedAt: number; clientTime?: number },
): { elapsedMs: number; usedFallback: boolean } {
  const hasSubmittedAt = sub.submittedAt > 0;
  const eventTime = hasSubmittedAt
    ? sub.submittedAt
    : (typeof sub.clientTime === 'number' && Number.isFinite(sub.clientTime) && sub.clientTime > 0 ? sub.clientTime : 0);
  if (eventTime <= 0) {
    return { elapsedMs: 5000, usedFallback: true };
  }
  if (ref.timingSource === 'question_start' && q.startedAt > 0) {
    const originalStartAt = q.startedAt - q.questionPausedMs;
    const effectiveStart = eventTime < q.startedAt ? originalStartAt : q.startedAt;
    return { elapsedMs: Math.max(0, eventTime - effectiveStart), usedFallback: false };
  }
  const earliest = hasSubmittedAt ? ref.earliestSubmittedAt : ref.earliestClientTime;
  if (earliest > 0) {
    const diff = Math.max(0, eventTime - earliest);
    return { elapsedMs: diff === 0 ? 1000 : diff, usedFallback: true };
  }
  return { elapsedMs: 5000, usedFallback: true };
}

interface ParticipantIntegritySummary {
  riskScore: number;
  integrityStatus: IntegrityStatus;
  events?: IntegrityEventRecord[];
  invalidatedRationale?: string | null;
  invalidatedBy?: string | null;
  invalidatedAt?: number | null;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ quizId: string }> }) {
  const { quizId } = await params;
  if (!quizId) return NextResponse.json({ error: 'quizId required' }, { status: 400 });

  const authResult = await verifyFirebaseTokenWithAnyRole(req, ['commander', 'gladiator', 'executive']);
  if (!authResult) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const _rl = await enforceRateLimit(`read:${authResult.uid}`, Limits.READ_PER_USER);
  if (_rl) return _rl;
  const uid = authResult.uid;
  const role = authResult.role;

  const url = new URL(req.url);
  const formatParam = (url.searchParams.get('format') || '').trim().toLowerCase();
  const deidentifiedParam = (url.searchParams.get('deidentified') || '').trim().toLowerCase();
  const deidentified = deidentifiedParam === '1' || deidentifiedParam === 'true';

  try {
    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const quizSnap = await quizRef.get();
    if (!quizSnap.exists) return NextResponse.json({ error: 'Arena not found' }, { status: 404 });
    const quizData = quizSnap.data() as Record<string, unknown>;
    const createdBy = quizData.created_by as string | undefined;
    const canViewIntegrityDetails = role === 'executive' || uid === createdBy;

    // Allow creator, participant, or executive
    if (!canViewIntegrityDetails) {
      const partSnap = await db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.PARTICIPANTS).doc(uid).get();
      if (!partSnap.exists) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Full CSV exports contain all participants' row-level answers and are strictly staff-only.
    if (formatParam === 'csv' && !canViewIntegrityDetails) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // Batch reads — not per-row
    const [configSnap, questionsSnap, answerKeysSnap, participantsSnap] = await Promise.all([
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.QUIZ_CONFIG).doc(QUIZ_CONFIG_SETTINGS_DOC).get(),
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.QUESTIONS).orderBy('sort_index').get(),
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.ANSWER_KEYS).get(),
      db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.PARTICIPANTS).get(),
    ]);

    const rawScoringConfig = normalizeScoringConfig(
      (configSnap.exists ? (configSnap.data() as Record<string, unknown>).scoring_config : (quizData as Record<string, unknown>).scoring_config) as never
    );
    const govConfig = normalizeGovernanceConfig(
      governanceConfigFrom(configSnap.exists ? configSnap.data() : undefined)
    );
    const scoringConfig = govConfig.negative_marking
      ? rawScoringConfig
      : { ...rawScoringConfig, wrong_penalty: 0 };

    const questions = questionsSnap.docs.map(d => {
      const qData = d.data() as Record<string, unknown>;
      const qStats = qData.questionStats as Record<string, unknown> | undefined;
      const pausedMsRaw = qData.question_paused_ms;
      return {
        id: d.id,
        text: String(qData.text || ''),
        options: Array.isArray(qData.options) ? (qData.options as string[]) : [],
        timer: Number(qData.timer || 30),
        sort_index: Number(qData.sort_index || 0),
        startedAt: getMsOrNull(qData.started_at) ?? getMsOrNull(qData.question_start_at) ?? 0,
        questionPausedMs: typeof pausedMsRaw === 'number' && Number.isFinite(pausedMsRaw) ? Math.max(0, pausedMsRaw) : 0,
        statsPValue: getOptionalFiniteNumber(qStats?.pValue),
        statsDiscrimination: getOptionalFiniteNumber(qStats?.discrimination),
        statsIrtDifficulty: getOptionalFiniteNumber(qStats?.irtDifficulty),
        statsIrtDiscrimination: getOptionalFiniteNumber(qStats?.irtDiscrimination),
      };
    }).sort((a, b) => a.sort_index - b.sort_index);

    const isQuestionsCapped = questions.length > MAX_ANALYSIS_QUESTIONS;
    const cappedQuestions = isQuestionsCapped ? questions.slice(0, MAX_ANALYSIS_QUESTIONS) : questions;

    const answerKeyMap = new Map<string, number>();
    for (const d of answerKeysSnap.docs) {
      const v = d.data().correct_option_index;
      if (typeof v === 'number') answerKeyMap.set(d.id, v);
    }

    const participants = participantsSnap.docs
      .map(d => ({ id: d.id, data: d.data() as Record<string, unknown> }))
      .filter(p => p.data.status !== PS_BLOCKED)
      .map(p => {
        const integrity = normalizeIntegrityState(p.data.integrity_state);
        return {
          id: p.id,
          name: String(p.data.name || p.data.displayName || p.id.slice(0, 6)),
          score: Number(p.data.score || 0),
          status: String(p.data.status || 'playing'),
          squadId: typeof p.data.squad_id === 'string' ? p.data.squad_id : null,
          squadName: typeof p.data.squad_name === 'string' ? p.data.squad_name : null,
          anomalyScore: typeof p.data.anomaly_score === 'number' && Number.isFinite(p.data.anomaly_score) ? p.data.anomaly_score : 0,
          anomalyFlagsCount: typeof p.data.anomaly_flags_count === 'number' && Number.isFinite(p.data.anomaly_flags_count) ? p.data.anomaly_flags_count : 0,
          violationsCount: typeof p.data.violations_count === 'number' && Number.isFinite(p.data.violations_count) ? p.data.violations_count : 0,
          integrity,
          invalidatedRationale: typeof p.data.invalidated_rationale === 'string' ? p.data.invalidated_rationale : null,
          invalidatedBy: typeof p.data.invalidated_by === 'string' ? p.data.invalidated_by : null,
          invalidatedAt: getMsOrNull(p.data.invalidated_at),
          isCreator: p.id === createdBy,
        };
      });

    const gladiators = participants.filter(p => !p.isCreator);
    const isGladiatorsCapped = gladiators.length > MAX_ANALYSIS_GLADIATORS;
    const cappedGladiators = isGladiatorsCapped ? gladiators.slice(0, MAX_ANALYSIS_GLADIATORS) : gladiators;

    // Fetch submissions per question in parallel — batch, not per gladiator-question
    const submissionsByQuestion: Record<string, Array<{ userId: string; selected_option: number; submittedAt: number; clientTime?: number }>> = {};
    const subsResults = await Promise.all(
      cappedQuestions.map(async q => {
        const snap = await db.collection(COLLECTIONS.QUIZZES).doc(quizId).collection(COLLECTIONS.QUESTIONS).doc(q.id).collection(COLLECTIONS.SUBMISSIONS).get();
        return { qid: q.id, docs: snap.docs };
      })
    );
    for (const r of subsResults) {
      submissionsByQuestion[r.qid] = r.docs.map(d => {
        const data = d.data() as Record<string, unknown>;
        return {
          userId: d.id,
          selected_option: typeof data.selected_option === 'number' ? data.selected_option : -1,
          submittedAt: getMs(data.submittedAt ?? data.submitted_at),
          clientTime:
            typeof data.clientTime === 'number' && Number.isFinite(data.clientTime)
              ? data.clientTime
              : undefined,
        };
      });
    }

    const timingRefByQuestion = new Map<
      string,
      { timingSource: TimingSource; earliestSubmittedAt: number; earliestClientTime: number }
    >();
    let timingFallbackUsed = false;

    // Question breakdown
    const questionBreakdown = cappedQuestions.map(q => {
      const subs = submissionsByQuestion[q.id] || [];
      const ref = resolveQuestionTimingRef(q, subs);
      timingRefByQuestion.set(q.id, ref);
      const usingFallbackTiming = ref.timingSource !== 'question_start' && subs.some(s => s.selected_option >= 0);
      if (usingFallbackTiming) timingFallbackUsed = true;

      const correctIdx = answerKeyMap.get(q.id) ?? null;
      let correctCount = 0;
      const optionCounts: Record<number, number> = {};
      const times: number[] = [];
      const exactElapsedMsList: number[] = [];
      for (const s of subs) {
        if (s.selected_option < 0) continue;
        optionCounts[s.selected_option] = (optionCounts[s.selected_option] || 0) + 1;
        if (correctIdx !== null && s.selected_option === correctIdx) correctCount++;
        if (s.submittedAt > 0) times.push(s.submittedAt);
        if (ref.timingSource === 'question_start' && (s.submittedAt > 0 || (s.clientTime && s.clientTime > 0))) {
          const { elapsedMs } = computeElapsedMs(q, ref, s);
          if (elapsedMs >= 0 && elapsedMs < 3600000) exactElapsedMsList.push(elapsedMs);
        }
      }
      let avgTimeSec = 0;
      if (ref.timingSource === 'question_start' && exactElapsedMsList.length > 0) {
        avgTimeSec = Math.round(
          exactElapsedMsList.reduce((a, b) => a + b, 0) / exactElapsedMsList.length / 1000
        );
      } else if (times.length >= 2) {
        const sorted = [...times].sort((a, b) => a - b);
        const start = sorted[0];
        const elapsed = sorted.slice(1).map(t => t - start).filter(t => t > 0 && t < 3600000);
        if (elapsed.length) avgTimeSec = Math.round(elapsed.reduce((a, b) => a + b, 0) / elapsed.length / 1000);
      }
      let mostCommonWrong: { option: string; count: number } | null = null;
      if (correctIdx !== null) {
        let max = 0;
        let maxIdx = -1;
        for (const [optStr, cnt] of Object.entries(optionCounts)) {
          const idx = Number(optStr);
          if (idx !== correctIdx && cnt > max) { max = cnt; maxIdx = idx; }
        }
        if (maxIdx >= 0 && q.options[maxIdx]) mostCommonWrong = { option: q.options[maxIdx], count: max };
      }
      const computedPValue = subs.length > 0 ? Math.round((correctCount / subs.length) * 10000) / 10000 : 0;
      return {
        questionId: q.id,
        text: q.text,
        options: q.options,
        correctOptionIndex: correctIdx,
        submittedCount: subs.length,
        correctCount,
        avgTimeSec,
        timingSource: ref.timingSource,
        usingFallbackTiming,
        mostCommonWrongAnswer: mostCommonWrong,
        optionCounts,
        pValue: q.statsPValue ?? computedPValue,
        discrimination: q.statsDiscrimination,
        irtDifficulty: q.statsIrtDifficulty,
        irtDiscrimination: q.statsIrtDiscrimination,
      };
    });

    // Unified engagement + detailed + CSV calculation so unrounded ms scoring is identical everywhere.
    const engagement: Array<{
      gladiatorId: string;
      name: string;
      progression: number[];
      total: number;
      anomalyScore?: number;
      anomalyFlagsCount?: number;
      violationsCount?: number;
      squadName?: string | null;
      riskScore?: number;
      integrityStatus?: IntegrityStatus;
    }> = [];
    const csvRows: Array<Array<string | number>> = [];
    const allDetailed: Array<{
      gladiatorId: string;
      questionId: string;
      selectedOption: number | null;
      gladiatorName: string;
      questionText: string;
      answerGiven: string;
      correct: boolean;
      timeTakenSec: number;
      pointsAwarded: number;
      submittedAt: number | null;
    }> = [];

    for (let gIdx = 0; gIdx < cappedGladiators.length; gIdx++) {
      const g = cappedGladiators[gIdx];
      const csvGladiatorName = deidentified
        ? `Gladiator-${padAlias(gIdx, cappedGladiators.length)}`
        : g.name;
      let running = 0;
      let streak = 0;
      const prog: number[] = [];
      for (const q of cappedQuestions) {
        const subs = submissionsByQuestion[q.id] || [];
        const ref = timingRefByQuestion.get(q.id) ?? {
          timingSource: 'unavailable' as const,
          earliestSubmittedAt: 0,
          earliestClientTime: 0,
        };
        const sub = subs.find(s => s.userId === g.id);
        const correctIdx = answerKeyMap.get(q.id) ?? null;
        const hasValidSelection = !!sub && sub.selected_option >= 0;
        const answerGiven = hasValidSelection && q.options[sub.selected_option]
          ? q.options[sub.selected_option]
          : '—';
        const isCorrect = hasValidSelection && correctIdx !== null && sub.selected_option === correctIdx;
        let elapsedMs = 0;
        let timeTakenSec = 0;
        let points = 0;

        if (!hasValidSelection) {
          streak = 0;
        } else {
          elapsedMs = computeElapsedMs(q, ref, sub).elapsedMs;
          timeTakenSec = Math.max(0, Math.round(elapsedMs / 1000));
          const timeLimit = (q.timer || scoringConfig.time_limit_seconds || 30) * 1000;
          if (isCorrect) {
            streak += 1;
            const base = computeCorrectScore(scoringConfig, elapsedMs, timeLimit);
            const bonus = computeStreakBonus(streak, scoringConfig.streak_multiplier);
            points = base + bonus;
            running += points;
          } else {
            streak = 0;
            if (scoringConfig.wrong_penalty > 0) {
              const prev = running;
              running = Math.max(0, running - scoringConfig.wrong_penalty);
              points = running - prev;
            }
          }
        }
        prog.push(running);

        allDetailed.push({
          gladiatorId: g.id,
          questionId: q.id,
          selectedOption: hasValidSelection ? sub.selected_option : null,
          gladiatorName: g.name,
          questionText: q.text,
          answerGiven,
          correct: isCorrect,
          timeTakenSec,
          pointsAwarded: points,
          submittedAt: sub && sub.submittedAt > 0 ? sub.submittedAt : null,
        });
        csvRows.push([
          csvGladiatorName,
          q.text,
          answerGiven,
          isCorrect ? 'Correct' : 'Wrong',
          timeTakenSec,
          points,
        ]);
      }
      const includeSelfOrStaffIntegrity = canViewIntegrityDetails || g.id === uid;
      engagement.push({
        gladiatorId: g.id,
        name: g.name,
        progression: prog,
        total: running,
        ...(includeSelfOrStaffIntegrity && g.anomalyScore > 0 ? { anomalyScore: g.anomalyScore } : {}),
        ...(includeSelfOrStaffIntegrity && g.anomalyFlagsCount > 0 ? { anomalyFlagsCount: g.anomalyFlagsCount } : {}),
        ...(includeSelfOrStaffIntegrity && g.violationsCount > 0 ? { violationsCount: g.violationsCount } : {}),
        ...(g.squadName ? { squadName: g.squadName } : {}),
        ...(includeSelfOrStaffIntegrity
          ? {
              riskScore: g.integrity.riskScore,
              integrityStatus: g.integrity.status,
            }
          : {}),
      });
    }

    // Build integritySummary: creators/executives get all participants + timelines;
    // gladiators ONLY receive their own summary without other students' timelines.
    const integritySummary: Record<string, ParticipantIntegritySummary> = {};
    for (const g of cappedGladiators) {
      if (canViewIntegrityDetails) {
        integritySummary[g.id] = {
          riskScore: g.integrity.riskScore,
          integrityStatus: g.integrity.status,
          events: g.integrity.events,
          invalidatedRationale: g.invalidatedRationale,
          invalidatedBy: g.invalidatedBy,
          invalidatedAt: g.invalidatedAt,
        };
      } else if (g.id === uid) {
        integritySummary[g.id] = {
          riskScore: g.integrity.riskScore,
          integrityStatus: g.integrity.status,
          invalidatedRationale: g.invalidatedRationale,
          invalidatedAt: g.invalidatedAt,
        };
      }
    }

    // Run advisory statistical forensics strictly for creator / executive viewers.
    let forensics: ReturnType<typeof runBattleForensics> | undefined;
    if (canViewIntegrityDetails) {
      const forensicsResponses: ForensicsResponseInput[] = [];
      for (const q of cappedQuestions) {
        const subs = submissionsByQuestion[q.id] || [];
        const correctIdx = answerKeyMap.get(q.id) ?? null;
        const times = subs.map(s => s.submittedAt).filter(t => t > 0);
        const rawStart = q.startedAt;
        const originalStart = rawStart > 0 ? rawStart - q.questionPausedMs : 0;
        const startFallback = times.length > 0 ? Math.min(...times) : 0;
        for (const s of subs) {
          let responseTimeMs: number | null = null;
          if (s.submittedAt > 0 && rawStart > 0) {
            const effectiveStart = s.submittedAt < rawStart ? originalStart : rawStart;
            if (s.submittedAt >= effectiveStart) {
              responseTimeMs = Math.max(100, s.submittedAt - effectiveStart);
            }
          } else if (s.submittedAt > 0 && startFallback > 0 && s.submittedAt >= startFallback) {
            responseTimeMs = Math.max(100, s.submittedAt - startFallback);
          }
          forensicsResponses.push({
            uid: s.userId,
            questionId: q.id,
            selectedOption: s.selected_option >= 0 ? s.selected_option : null,
            correct: correctIdx !== null && s.selected_option === correctIdx,
            responseTimeMs,
          });
        }
      }
      forensics = runBattleForensics({
        participants: cappedGladiators.map(g => ({ uid: g.id, name: g.name })),
        questions: cappedQuestions.map(q => ({ id: q.id, optionCount: q.options.length })),
        responses: forensicsResponses,
      });
    }

    const squadStandings = computeSquadStandings(
      gladiators.map(g => ({
        user_id: g.id,
        name: g.name,
        score: g.score,
        status: g.status,
        squad_id: g.squadId,
        squad_name: g.squadName,
      }))
    );

    if (formatParam === 'csv') {
      const headers = ['Gladiator', 'Question', 'Answer Given', 'Correct/Wrong', 'Time Taken (s)', 'Points Awarded'];
      const csv = toRfc4180Csv(headers, csvRows);
      const suffix = deidentified ? '-deidentified' : '';
      return new NextResponse(csv, {
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="battle-${quizId}-analysis${suffix}.csv"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }

    // Gladiators receive only their own row-level detailed records.
    const detailed = canViewIntegrityDetails
      ? allDetailed
      : allDetailed.filter(row => row.gladiatorId === uid);

    const responseWarnings: string[] = [];
    if (isQuestionsCapped) {
      responseWarnings.push('Question count capped at ' + MAX_ANALYSIS_QUESTIONS + ' (had ' + questions.length + ')');
    }
    if (isGladiatorsCapped) {
      responseWarnings.push('Gladiator count capped at ' + MAX_ANALYSIS_GLADIATORS + ' (had ' + gladiators.length + ')');
    }
    if (timingFallbackUsed) {
      responseWarnings.push('Some historical questions lacked started_at; elapsed times are estimated from the earliest submission.');
    }

    return NextResponse.json({
      quizId,
      title: String(quizData.title || 'Untitled'),
      scoringConfig,
      questionBreakdown,
      engagement,
      canManageIntegrity: canViewIntegrityDetails,
      timingFallbackUsed,
      integritySummary,
      ...(forensics ? { forensics } : {}),
      ...(squadStandings.length > 0 ? { squadStandings } : {}),
      detailed,
      participants: cappedGladiators.length,
      ...(responseWarnings.length > 0 ? { warnings: responseWarnings } : {}),
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    console.error('[Analysis] Error', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
