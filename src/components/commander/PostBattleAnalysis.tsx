'use client';

import React, { useEffect, useState, Suspense } from 'react';
import dynamic from 'next/dynamic';
import { useFirebase } from '@/firebase';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from '@/components/ui/sheet';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { LoadingScreen } from '@/components/LoadingScreen';
import {
  Download,
  BarChart3,
  Clock,
  Target,
  TrendingUp,
  Users,
  ShieldAlert,
  Shield,
  History,
  AlertTriangle,
  Loader2,
  Activity,
} from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { BattleReplay } from '@/components/battle/BattleReplay';
import { MathText } from '@/components/quiz/MathFormula';
import { BattleExportMenu } from '@/components/commander/BattleExportMenu';
import type { IntegrityEventRecord, IntegrityStatus } from '@/lib/integrity/stateMachine';
import type { ForensicsResult } from '@/lib/integrity/forensics';

interface BreakdownItem {
  questionId: string;
  text: string;
  options: string[];
  correctOptionIndex: number | null;
  submittedCount: number;
  correctCount: number;
  avgTimeSec: number;
  timingSource?: 'question_start' | 'earliest_submission' | 'unavailable';
  usingFallbackTiming?: boolean;
  mostCommonWrongAnswer: { option: string; count: number } | null;
  optionCounts: Record<string, number>;
  pValue?: number;
  discrimination?: number | null;
  irtDifficulty?: number | null;
  irtDiscrimination?: number | null;
}

interface EngagementItem {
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
}

interface IntegritySummaryItem {
  riskScore: number;
  integrityStatus: IntegrityStatus;
  events?: IntegrityEventRecord[];
  invalidatedRationale?: string | null;
  invalidatedBy?: string | null;
  invalidatedAt?: number | null;
}

interface AnalysisSquadStanding {
  squadId: string;
  squadName: string;
  derivedScore: number;
  rawScoreSum: number;
  memberCount: number;
  activeCount: number;
}

interface AnalysisData {
  quizId: string;
  title: string;
  questionBreakdown: BreakdownItem[];
  engagement: EngagementItem[];
  canManageIntegrity?: boolean;
  timingFallbackUsed?: boolean;
  integritySummary?: Record<string, IntegritySummaryItem>;
  forensics?: ForensicsResult;
  squadStandings?: AnalysisSquadStanding[];
  detailed: Array<{
    gladiatorId?: string;
    questionId?: string;
    selectedOption?: number | null;
    gladiatorName: string;
    questionText: string;
    answerGiven: string;
    correct: boolean;
    timeTakenSec: number;
    pointsAwarded: number;
    submittedAt?: number | null;
  }>;
  participants: number;
}

const INTEGRITY_EVENT_LABELS: Record<IntegrityEventRecord['type'], string> = {
  HIDDEN_START: 'Left tab',
  HIDDEN_END: 'Returned to tab',
  PAGE_HIDE: 'Page hidden / backgrounded',
  RECONNECT_SAME_NONCE: 'Reconnected (same tab)',
  SESSION_SUPERSEDED: 'Session opened elsewhere',
};

const INTEGRITY_STATUS_META: Record<
  IntegrityStatus,
  { label: string; badgeClass: string }
> = {
  ACTIVE: {
    label: 'Active',
    badgeClass: 'border-border/50 text-muted-foreground',
  },
  REVIEW_YELLOW: {
    label: 'Review',
    badgeClass: 'border-warning/40 bg-warning/10 text-warning',
  },
  HIGH_RISK_RED: {
    label: 'High Risk',
    badgeClass: 'border-destructive/40 bg-destructive/10 text-destructive',
  },
  COMMANDER_INVALIDATED: {
    label: 'Invalidated',
    badgeClass: 'border-destructive/60 bg-destructive/15 text-destructive',
  },
};

const PostBattleCharts = dynamic(
  () => import('./PostBattleCharts').then(m => ({ default: m.PostBattleCharts })),
  { ssr: false, loading: () => <LoadingScreen /> }
);

function formatTimestamp(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return String(ms);
  }
}

export function PostBattleAnalysis({ quizId }: { quizId: string }) {
  const { auth } = useFirebase();
  const { toast } = useToast();
  const [data, setData] = useState<AnalysisData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [timelineUid, setTimelineUid] = useState<string | null>(null);
  const [invalidateTarget, setInvalidateTarget] = useState<{ uid: string; name: string } | null>(null);
  const [rationale, setRationale] = useState('');
  const [isInvalidating, setIsInvalidating] = useState(false);

  useEffect(() => {
    if (!auth.currentUser) return;
    const fetchData = async () => {
      try {
        const token = await auth.currentUser!.getIdToken();
        const res = await fetch(`/api/battle/${quizId}/analysis`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          throw new Error(j.error || `Failed (${res.status})`);
        }
        setData(await res.json());
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Failed to load analysis');
      } finally {
        setLoading(false);
      }
    };
    fetchData();
  }, [quizId, auth]);

  const handleExportCSV = async (deidentified = false) => {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error('Not signed in');
      const query = deidentified ? 'format=csv&deidentified=1' : 'format=csv';
      const res = await fetch(`/api/battle/${quizId}/analysis?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error('Export failed');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `battle-${quizId}-analysis${deidentified ? '-deidentified' : ''}.csv`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast({
        title: deidentified ? 'De-identified CSV Exported' : 'CSV Exported',
        description: deidentified
          ? 'De-identified per-gladiator-question CSV downloaded.'
          : 'Detailed per-gladiator-question CSV downloaded.',
      });
    } catch (e) {
      toast({ variant: 'destructive', title: 'Export failed', description: e instanceof Error ? e.message : 'Unknown error' });
    }
  };

  const handleInvalidateAttempt = async () => {
    if (!invalidateTarget) return;
    const trimmed = rationale.trim();
    if (trimmed.length < 10 || trimmed.length > 500) {
      toast({
        variant: 'destructive',
        title: 'Rationale required',
        description: 'Enter between 10 and 500 characters explaining the review decision.',
      });
      return;
    }
    setIsInvalidating(true);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error('Not signed in');
      const res = await fetch('/api/battle/invalidate', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          quizId,
          participantUid: invalidateTarget.uid,
          rationale: trimmed,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        invalidatedAt?: number;
        invalidatedBy?: string;
        rationale?: string;
      };
      if (!res.ok) {
        throw new Error(json.error || `Failed (${res.status})`);
      }

      const targetUid = invalidateTarget.uid;
      setData((prev) => {
        if (!prev) return prev;
        const prevSummary = prev.integritySummary?.[targetUid];
        return {
          ...prev,
          engagement: prev.engagement.map((g) =>
            g.gladiatorId === targetUid
              ? { ...g, integrityStatus: 'COMMANDER_INVALIDATED' }
              : g
          ),
          integritySummary: {
            ...(prev.integritySummary ?? {}),
            [targetUid]: {
              riskScore: prevSummary?.riskScore ?? 0,
              integrityStatus: 'COMMANDER_INVALIDATED',
              events: prevSummary?.events ?? [],
              invalidatedRationale: json.rationale ?? trimmed,
              invalidatedBy: json.invalidatedBy ?? null,
              invalidatedAt: json.invalidatedAt ?? Date.now(),
            },
          },
        };
      });

      toast({
        title: 'Attempt Invalidated',
        description: `${invalidateTarget.name}'s attempt has been marked as invalidated with audit rationale.`,
      });
      setInvalidateTarget(null);
      setRationale('');
    } catch (e) {
      toast({
        variant: 'destructive',
        title: 'Invalidation failed',
        description: e instanceof Error ? e.message : 'Unknown error',
      });
    } finally {
      setIsInvalidating(false);
    }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (error) {
    return (
      <Card className="border-destructive/40">
        <CardContent className="py-10 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <Button variant="outline" size="sm" className="mt-3" onClick={() => window.location.reload()}>Retry</Button>
        </CardContent>
      </Card>
    );
  }
  if (!data) return null;

  const questionChartData = data.questionBreakdown.map((q, idx) => ({
    name: `Q${idx + 1}`,
    correct: q.correctCount,
    incorrect: q.submittedCount - q.correctCount,
    avgTime: q.avgTimeSec,
  }));

  const maxQuestions = data.questionBreakdown.length;
  const engagementChartData = Array.from({ length: maxQuestions }, (_, qIdx) => {
    const row: Record<string, string | number> = { question: `Q${qIdx + 1}` };
    for (const g of data.engagement) {
      row[g.name] = g.progression[qIdx] ?? 0;
    }
    return row;
  });

  const colors = ['#6366f1', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#06b6d4', '#f97316'];

  const activeTimelineParticipant = timelineUid
    ? data.engagement.find((g) => g.gladiatorId === timelineUid) ?? null
    : null;
  const activeTimelineSummary = timelineUid
    ? data.integritySummary?.[timelineUid] ?? null
    : null;
  const trimmedRationaleLen = rationale.trim().length;
  const replayTimestampCount = new Set(
    data.detailed
      .map((d) => (typeof d.submittedAt === 'number' && Number.isFinite(d.submittedAt) && d.submittedAt > 0 ? d.submittedAt : null))
      .filter((t): t is number => t !== null)
  ).size;
  const replayTitle = replayTimestampCount >= 2 ? 'Battle Replay' : 'Battle Replay (question-step)';

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-headline tracking-tight flex items-center gap-2">
            <BarChart3 className="w-5 h-5 text-primary" /> Post-Battle Analysis
          </h2>
          <p className="text-sm text-muted-foreground">{data.title} — {data.participants} gladiator(s), {data.questionBreakdown.length} question(s)</p>
        </div>
        {data.canManageIntegrity && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => void handleExportCSV(false)}>
              <Download className="w-4 h-4 mr-2" /> Export Detailed CSV
            </Button>
            <Button variant="outline" size="sm" onClick={() => void handleExportCSV(true)}>
              <Download className="w-4 h-4 mr-2" /> De-identified CSV
            </Button>
            <BattleExportMenu quizId={quizId} />
          </div>
        )}
      </div>

      <Suspense fallback={<LoadingScreen />}>
        <PostBattleCharts
          questionChartData={questionChartData}
          engagementChartData={engagementChartData}
          engagement={data.engagement}
          colors={colors}
        />
      </Suspense>

      <BattleReplay
        questions={data.questionBreakdown.map(q => ({
          id: q.questionId,
          text: q.text,
          options: q.options,
          correctAnswerIndex: q.correctOptionIndex,
          questionStats: {
            submittedCount: q.submittedCount,
            correctCount: q.correctCount,
            optionCounts: q.optionCounts,
          },
        }))}
        participants={data.engagement.map((g) => ({
          userId: g.gladiatorId,
          name: g.name,
          score: g.total,
          submissions: data.questionBreakdown.map((q) => {
            const row = data.detailed.find(
              d =>
                (d.gladiatorId && d.questionId)
                  ? (d.gladiatorId === g.gladiatorId && d.questionId === q.questionId)
                  : (d.gladiatorName === g.name && d.questionText === q.text)
            );
            if (!row) {
              return { questionId: q.questionId, selectedOption: null, submittedAt: null };
            }
            const optIdx = typeof row.selectedOption === 'number'
              ? row.selectedOption
              : (row.answerGiven === '—' ? -1 : q.options.indexOf(row.answerGiven));
            return {
              questionId: q.questionId,
              selectedOption: optIdx >= 0 ? optIdx : null,
              submittedAt:
                typeof row.submittedAt === 'number' && Number.isFinite(row.submittedAt) && row.submittedAt > 0
                  ? row.submittedAt
                  : null,
            };
          }),
        }))}
        timeline={[]}
        engagement={data.engagement}
        title={replayTitle}
      />

      {/* Advisory Statistical Forensics (creator / executive only) */}
      {data.forensics && (
        <Card className="border-warning/30">
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CardTitle className="text-base flex items-center gap-2">
                <Activity className="w-4 h-4 text-warning" aria-hidden="true" /> Advisory Statistical Forensics
              </CardTitle>
              <Badge variant="outline" className="text-[10px] border-warning/40 text-warning">
                Advisory Only
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              Statistical signals highlight patterns for human review and are never proof of misconduct.
            </p>
          </CardHeader>
          <CardContent className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="rounded-[10px] border border-border/40 bg-muted/20 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold">Person-Speed Log-RT Residuals</span>
                <Badge variant="outline" className="text-[10px] h-4">
                  {data.forensics.personSpeedFlags.length} signal(s)
                </Badge>
              </div>
              {!data.forensics.personSpeedEvaluated ? (
                <p className="text-muted-foreground">{data.forensics.personSpeedSkipReason || 'Insufficient sample size.'}</p>
              ) : data.forensics.personSpeedFlags.length === 0 ? (
                <p className="text-muted-foreground">No extreme speed outliers (z &lt; -2.33 with 3+ correct items).</p>
              ) : (
                <div className="space-y-1.5">
                  {data.forensics.personSpeedFlags.map((flag) => (
                    <div key={flag.uid} className="flex items-center justify-between rounded-[8px] border border-warning/25 bg-background px-2.5 py-1.5">
                      <span className="font-medium truncate">{flag.name}</span>
                      <span className="font-mono text-warning shrink-0 ml-2">
                        z={flag.zScore.toFixed(2)} · {flag.correctCount} right · {Math.round(flag.meanCorrectRtMs / 1000)}s avg
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-[10px] border border-border/40 bg-muted/20 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold">K2 Wrong-Answer Matching (BH-FDR q &lt; 0.05)</span>
                <Badge variant="outline" className="text-[10px] h-4">
                  {data.forensics.k2Pairs.length} pair(s)
                </Badge>
              </div>
              {!data.forensics.k2Evaluated ? (
                <p className="text-muted-foreground">{data.forensics.k2SkipReason || 'Insufficient question count.'}</p>
              ) : data.forensics.k2Pairs.length === 0 ? (
                <p className="text-muted-foreground">
                  No statistically unusual wrong-answer overlap across {data.forensics.k2TestedPairs} tested pair(s).
                </p>
              ) : (
                <div className="space-y-1.5">
                  {data.forensics.k2Pairs.map((pair) => (
                    <div key={`${pair.uidA}_${pair.uidB}`} className="flex flex-col gap-0.5 rounded-[8px] border border-warning/25 bg-background px-2.5 py-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium truncate">{pair.nameA} &amp; {pair.nameB}</span>
                        <span className="font-mono text-warning shrink-0">q={pair.qValue.toExponential(2)}</span>
                      </div>
                      <span className="text-[11px] text-muted-foreground">
                        {pair.matchedWrongItems}/{pair.sharedWrongItems} shared wrong matched (exp {pair.expectedMatches.toFixed(1)})
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Question-by-question breakdown details */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base flex items-center gap-2">
              <Target className="w-4 h-4 text-primary" /> Question Breakdown
            </CardTitle>
            {data.timingFallbackUsed && (
              <Badge variant="outline" className="text-[10px] border-warning/40 text-warning">
                Historical timing estimated from earliest submission
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-3">
            {data.questionBreakdown.map((q, idx) => (
              <div key={q.questionId} className="p-3 rounded-[12px] border border-border/40 bg-muted/20">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium leading-relaxed">Q{idx + 1}: <MathText text={q.text} /></p>
                    <div className="flex flex-wrap gap-2 mt-2 text-xs">
                      <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-success/10 text-success border border-success/20">
                        <Users className="w-3 h-3" /> {q.correctCount}/{q.submittedCount} correct ({q.submittedCount ? Math.round((q.correctCount / q.submittedCount) * 100) : 0}%)
                      </span>
                      <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-primary/10 text-primary border border-primary/20">
                        <Clock className="w-3 h-3" /> Avg {q.avgTimeSec}s{q.usingFallbackTiming ? ' (est.)' : ''}
                      </span>
                      {typeof q.pValue === 'number' && (
                        <Badge variant="outline" className="font-mono text-[10px] px-2 py-0.5">
                          p={q.pValue.toFixed(2)}
                        </Badge>
                      )}
                      {typeof q.discrimination === 'number' && (
                        <Badge
                          variant="outline"
                          className={`font-mono text-[10px] px-2 py-0.5 ${q.discrimination < 0.15 ? 'border-warning/50 bg-warning/10 text-warning' : ''}`}
                        >
                          r={q.discrimination.toFixed(2)}
                        </Badge>
                      )}
                      {typeof q.irtDifficulty === 'number' && (
                        <Badge variant="outline" className="font-mono text-[10px] px-2 py-0.5">
                          b={q.irtDifficulty.toFixed(2)}
                        </Badge>
                      )}
                      {typeof q.irtDiscrimination === 'number' && (
                        <Badge variant="outline" className="font-mono text-[10px] px-2 py-0.5">
                          a={q.irtDiscrimination.toFixed(2)}
                        </Badge>
                      )}
                      {typeof q.discrimination === 'number' && q.discrimination < 0.15 && (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-warning/10 text-warning border border-warning/30">
                          <AlertTriangle className="w-3 h-3" aria-hidden="true" /> Weak distractor
                        </span>
                      )}
                      {q.mostCommonWrongAnswer && (
                        <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-destructive/10 text-destructive border border-destructive/20">
                          Most wrong: &quot;<MathText text={q.mostCommonWrongAnswer.option} />&quot; ×{q.mostCommonWrongAnswer.count}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 mt-2">
                      {q.options.map((opt, oi) => {
                        const isCorrect = oi === q.correctOptionIndex;
                        const count = q.optionCounts[String(oi)] || 0;
                        return (
                          <div key={oi} className={`px-2 py-1 rounded-[8px] border text-xs flex items-center justify-between ${isCorrect ? 'bg-success/10 border-success/30' : 'bg-background border-border/40'}`}>
                            <span className="truncate">{String.fromCharCode(65 + oi)}: <MathText text={opt} /></span>
                            <Badge variant="outline" className="text-[10px] h-4 ml-1">{count}</Badge>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Gladiator engagement details */}
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-primary" /> Gladiator Engagement — Score Progression
          </CardTitle>
        </CardHeader>
        <CardContent>
          {data.engagement.length === 0 ? (
            <p className="text-sm text-muted-foreground">No gladiator data.</p>
          ) : (
            <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {data.engagement.map(g => {
                const summary = data.integritySummary?.[g.gladiatorId];
                const integrityStatus = summary?.integrityStatus ?? g.integrityStatus;
                const riskScore = summary?.riskScore ?? g.riskScore ?? 0;
                const statusMeta = integrityStatus ? INTEGRITY_STATUS_META[integrityStatus] : null;
                const showRiskBadge =
                  statusMeta &&
                  integrityStatus !== 'ACTIVE';
                const showSubtleRisk =
                  !showRiskBadge && riskScore > 0;
                return (
                  <div key={g.gladiatorId} className="p-2.5 rounded-[10px] bg-muted/20 border border-border/30 space-y-1.5">
                    <div className="flex items-center justify-between gap-1.5">
                      <p className="text-xs font-medium truncate">{g.name}</p>
                      {g.squadName && (
                        <Badge variant="outline" className="text-[9px] h-4 px-1.5 border-primary/30 text-primary truncate max-w-[80px]">
                          <Shield className="w-2.5 h-2.5 mr-0.5 shrink-0" aria-hidden="true" />
                          {g.squadName}
                        </Badge>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-1.5 flex-wrap">
                      <p className="text-sm font-bold text-primary">{g.total} pts</p>
                      <div className="flex items-center gap-1 flex-wrap">
                        {showRiskBadge && statusMeta && (
                          <Badge variant="outline" className={`text-[9px] h-4 px-1.5 gap-0.5 ${statusMeta.badgeClass}`}>
                            <ShieldAlert className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                            {integrityStatus === 'COMMANDER_INVALIDATED'
                              ? statusMeta.label
                              : `${statusMeta.label} (${riskScore})`}
                          </Badge>
                        )}
                        {showSubtleRisk && (
                          <Badge variant="outline" className="text-[9px] h-4 px-1.5 border-border/50 text-muted-foreground">
                            Risk {riskScore}
                          </Badge>
                        )}
                        {typeof g.anomalyScore === 'number' && g.anomalyScore >= 0.4 && (
                          <Badge variant="outline" className="text-[9px] h-4 px-1.5 border-warning/40 text-warning gap-0.5">
                            <ShieldAlert className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                            Telemetry {g.anomalyScore.toFixed(2)}
                          </Badge>
                        )}
                      </div>
                    </div>
                    <p className="text-[11px] text-muted-foreground">Prog: {g.progression.join(' → ')}</p>
                    {data.canManageIntegrity && summary && (
                      <div className="flex items-center gap-1.5 pt-1">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-6 px-2 text-[10px]"
                          onClick={() => setTimelineUid(g.gladiatorId)}
                        >
                          <History className="w-3 h-3 mr-1" aria-hidden="true" />
                          Timeline
                        </Button>
                        {summary.integrityStatus !== 'COMMANDER_INVALIDATED' && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-6 px-2 text-[10px] text-destructive hover:text-destructive hover:bg-destructive/10"
                            onClick={() => {
                              setInvalidateTarget({ uid: g.gladiatorId, name: g.name });
                              setRationale('');
                            }}
                          >
                            <AlertTriangle className="w-3 h-3 mr-1" aria-hidden="true" />
                            Invalidate Attempt
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {Array.isArray(data.squadStandings) && data.squadStandings.length > 0 && (
            <div className="mt-4 pt-3 border-t border-border/40 space-y-2">
              <p className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-primary" aria-hidden="true" /> Derived Squad Standings
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {data.squadStandings.map((sq, idx) => (
                  <div key={sq.squadId} className="flex items-center justify-between p-2.5 rounded-[10px] border border-border/30 bg-muted/15 text-xs">
                    <span className="font-medium">#{idx + 1} {sq.squadName} ({sq.memberCount})</span>
                    <span className="font-mono font-bold text-primary">{sq.derivedScore} pts</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Detailed CSV preview */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-3">
          <CardTitle className="text-base">Detailed Rows (per gladiator-question)</CardTitle>
          <Badge variant="outline" className="text-[10px]">{data.detailed.length} rows</Badge>
        </CardHeader>
        <CardContent>
          <div className="max-h-[280px] overflow-auto border rounded-[10px]">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-muted/50">
                <tr>
                  <th className="text-left p-2 font-medium">Gladiator</th>
                  <th className="text-left p-2 font-medium">Question</th>
                  <th className="text-left p-2 font-medium">Answer</th>
                  <th className="text-left p-2 font-medium">Result</th>
                  <th className="text-right p-2 font-medium">Time (s)</th>
                  <th className="text-right p-2 font-medium">Points</th>
                </tr>
              </thead>
              <tbody>
                {data.detailed.slice(0, 100).map((r, i) => (
                  <tr key={i} className="border-t border-border/20">
                    <td className="p-2 truncate max-w-[100px]">{r.gladiatorName}</td>
                    <td className="p-2 truncate max-w-[160px]">{r.questionText.slice(0, 40)}</td>
                    <td className="p-2 truncate max-w-[100px]">{r.answerGiven.slice(0, 24)}</td>
                    <td className="p-2"><Badge variant={r.correct ? 'default' : 'secondary'} className="text-[10px] h-4">{r.correct ? 'Correct' : 'Wrong'}</Badge></td>
                    <td className="p-2 text-right">{r.timeTakenSec}</td>
                    <td className="p-2 text-right font-mono">{r.pointsAwarded}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.detailed.length > 100 && <p className="text-[11px] text-muted-foreground mt-2">Showing 100 of {data.detailed.length} rows — CSV contains all.</p>}
        </CardContent>
      </Card>

      {/* Integrity Timeline Drawer (creator / executive only) */}
      <Sheet open={timelineUid !== null} onOpenChange={(open) => { if (!open) setTimelineUid(null); }}>
        <SheetContent className="w-full sm:max-w-md overflow-y-auto">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2">
              <History className="w-4 h-4 text-primary" aria-hidden="true" />
              Integrity Timeline
            </SheetTitle>
            <SheetDescription>
              {activeTimelineParticipant?.name || timelineUid || 'Participant'} — advisory visibility and session events.
            </SheetDescription>
          </SheetHeader>
          {activeTimelineSummary && (
            <div className="mt-4 space-y-4 text-xs">
              <div className="flex items-center justify-between rounded-[10px] border border-border/40 bg-muted/20 p-3">
                <div>
                  <p className="text-muted-foreground">Risk Budget Score</p>
                  <p className="text-lg font-mono font-bold">{activeTimelineSummary.riskScore}</p>
                </div>
                <Badge
                  variant="outline"
                  className={INTEGRITY_STATUS_META[activeTimelineSummary.integrityStatus].badgeClass}
                >
                  {INTEGRITY_STATUS_META[activeTimelineSummary.integrityStatus].label}
                </Badge>
              </div>

              {activeTimelineSummary.integrityStatus === 'COMMANDER_INVALIDATED' && (
                <div className="rounded-[10px] border border-destructive/40 bg-destructive/10 p-3 space-y-1">
                  <p className="font-semibold text-destructive">Invalidated by Commander</p>
                  <p className="text-foreground">{activeTimelineSummary.invalidatedRationale || 'No rationale recorded.'}</p>
                  <p className="text-[11px] text-muted-foreground">
                    At {formatTimestamp(activeTimelineSummary.invalidatedAt)}
                    {activeTimelineSummary.invalidatedBy ? ` · by ${activeTimelineSummary.invalidatedBy.slice(0, 8)}` : ''}
                  </p>
                </div>
              )}

              <div className="space-y-2">
                <p className="font-semibold text-muted-foreground">Recorded Events ({activeTimelineSummary.events?.length ?? 0})</p>
                {!activeTimelineSummary.events || activeTimelineSummary.events.length === 0 ? (
                  <p className="text-muted-foreground rounded-[10px] border border-border/40 p-3">
                    No integrity events recorded for this attempt.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {activeTimelineSummary.events.map((ev, idx) => (
                      <div key={`${ev.type}_${ev.atMs}_${idx}`} className="rounded-[10px] border border-border/40 bg-background p-2.5 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">{INTEGRITY_EVENT_LABELS[ev.type]}</span>
                          <span className="font-mono text-muted-foreground">{formatTimestamp(ev.atMs)}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          <Badge variant="outline" className="h-4 px-1.5 font-mono">
                            {ev.pointsDelta > 0 ? `+${ev.pointsDelta}` : '+0'} pts
                          </Badge>
                          {ev.durationMs !== undefined && (
                            <Badge variant="outline" className="h-4 px-1.5 font-mono">
                              {(ev.durationMs / 1000).toFixed(1)}s
                            </Badge>
                          )}
                          {ev.cooledDown && (
                            <Badge variant="outline" className="h-4 px-1.5 border-primary/30 text-primary">
                              Cooldown
                            </Badge>
                          )}
                          {ev.frozenByOutage && (
                            <Badge variant="outline" className="h-4 px-1.5 border-warning/40 text-warning">
                              Outage Guard
                            </Badge>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {activeTimelineParticipant && activeTimelineSummary.integrityStatus !== 'COMMANDER_INVALIDATED' && (
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="w-full"
                  onClick={() => {
                    setInvalidateTarget({
                      uid: activeTimelineParticipant.gladiatorId,
                      name: activeTimelineParticipant.name,
                    });
                    setRationale('');
                  }}
                >
                  <AlertTriangle className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" />
                  Invalidate Attempt
                </Button>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* Commander Rationale-Required Invalidation Dialog */}
      <Dialog
        open={invalidateTarget !== null}
        onOpenChange={(open) => {
          if (!open && !isInvalidating) {
            setInvalidateTarget(null);
            setRationale('');
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Invalidate Attempt</DialogTitle>
            <DialogDescription>
              Provide a written rationale (10–500 characters) for invalidating {invalidateTarget?.name}&apos;s attempt. This decision is recorded in battle and security audit logs.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 py-2">
            <Label htmlFor="invalidate-rationale">Review rationale</Label>
            <Textarea
              id="invalidate-rationale"
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
              maxLength={500}
              placeholder="Document objective observations supporting this invalidation..."
              disabled={isInvalidating}
            />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{trimmedRationaleLen < 10 ? 'Minimum 10 characters required.' : 'Ready to record audit entry.'}</span>
              <span className="font-mono">{trimmedRationaleLen}/500</span>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isInvalidating}
              onClick={() => {
                setInvalidateTarget(null);
                setRationale('');
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={isInvalidating || trimmedRationaleLen < 10 || trimmedRationaleLen > 500}
              onClick={() => void handleInvalidateAttempt()}
            >
              {isInvalidating ? <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" /> : null}
              {isInvalidating ? 'Invalidating...' : 'Confirm Invalidation'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
