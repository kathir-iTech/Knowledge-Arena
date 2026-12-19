'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { useFirebase } from '@/firebase';
import { useAuth } from '@/hooks/useAuth';
import { useAiReadinessStatus } from '@/hooks/useAiReadinessStatus';
import { cn } from '@/lib/utils';
import {
  AlertCircle,
  BrainCircuit,
  CheckCircle2,
  Clock,
  Key,
  Layers,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  TrendingUp,
} from 'lucide-react';

interface DecisionSupportSummary {
  criticalAlerts: string[];
  arenaOptimization: string;
  commanderAdvice: string;
  metrics?: {
    totalArenas: number;
    liveArenas: number;
    waitingArenas: number;
    finishedArenas: number;
    stalledArenas: number;
    totalParticipants: number;
    flaggedParticipants: number;
    blockedParticipants: number;
    totalViolations: number;
    averageScore: number;
    questionBankSize: number;
  };
  cached: boolean;
  fallback: boolean;
  model: string;
  generatedAt: number;
  expiresAt: number;
}

interface KnowledgeSummary {
  insight: string;
  topicCoverage: string[];
  nextStrategicMove: string;
  metrics?: {
    totalArenas: number;
    questionBankSize: number;
    totalArenaQuestions: number;
    participantCount: number;
    topTopics: Array<{ topic: string; count: number }>;
    difficulties: Record<string, number>;
  };
  cached: boolean;
  fallback: boolean;
  model: string;
  generatedAt: number;
  expiresAt: number;
}

interface PredictionSummary {
  trend: string;
  predictedEngagement: number;
  recommendation: string;
  metrics?: {
    recentArenasAnalyzed: number;
    totalParticipants: number;
    finishedParticipants: number;
    averageScore: number;
    averageCompletionRate: number;
    averageQuestions: number;
    questionBankSize: number;
  };
  cached: boolean;
  fallback: boolean;
  model: string;
  generatedAt: number;
  expiresAt: number;
}

interface EngineState<T> {
  data: T | null;
  error: string | null;
  statusCode: number | null;
  retryAfter?: number;
}

interface InsightsBundle {
  decisionSupport: EngineState<DecisionSupportSummary>;
  knowledge: EngineState<KnowledgeSummary>;
  predictions: EngineState<PredictionSummary>;
}

const emptyBundle = (): InsightsBundle => ({
  decisionSupport: { data: null, error: null, statusCode: null },
  knowledge: { data: null, error: null, statusCode: null },
  predictions: { data: null, error: null, statusCode: null },
});

// In-memory cache per user within the SPA session so switching pages does not re-trigger requests.
const sessionInsightsCache = new Map<string, InsightsBundle>();

async function fetchSummaryEndpoint<T>(
  url: string,
  token: string,
  refresh: boolean,
): Promise<EngineState<T> & { readinessOverride?: 'missing_key' | 'ai_disabled' }> {
  try {
    const res = await fetch(refresh ? `${url}?refresh=true` : url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const msg = typeof body.error === 'string' ? body.error : `Failed (${res.status})`;
      const code = typeof body.code === 'string' ? body.code : '';
      const retryAfter = typeof body.retryAfter === 'number' ? body.retryAfter : undefined;

      if (res.status === 503 || code === 'GEMINI_API_KEY_MISSING') {
        return { data: null, error: msg, statusCode: 503, readinessOverride: 'missing_key' };
      }
      if (res.status === 403 && !/origin/i.test(msg)) {
        return { data: null, error: msg, statusCode: 403, readinessOverride: 'ai_disabled' };
      }
      return { data: null, error: msg, statusCode: res.status, retryAfter };
    }
    return { data: body as unknown as T, error: null, statusCode: 200 };
  } catch {
    return { data: null, error: 'Network error while loading insight.', statusCode: 0 };
  }
}

export function AiInsightsSummaryPanel({ className }: { className?: string }) {
  const { auth } = useFirebase();
  const { user } = useAuth();
  const [aiStatus, setAiStatus] = useAiReadinessStatus(auth, user?.id);

  const [bundle, setBundle] = useState<InsightsBundle>(() =>
    user?.id ? sessionInsightsCache.get(user.id) ?? emptyBundle() : emptyBundle(),
  );
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const initialLoadedUidRef = useRef<string | null>(null);

  const loadInsights = useCallback(
    async (forceRefresh: boolean) => {
      if (!auth.currentUser || !user?.id) return;
      if (forceRefresh) setRefreshing(true);
      else setLoading(true);

      try {
        const token = await auth.currentUser.getIdToken();
        const [ds, kn, pr] = await Promise.all([
          fetchSummaryEndpoint<DecisionSupportSummary>('/api/decision-support/summary', token, forceRefresh),
          fetchSummaryEndpoint<KnowledgeSummary>('/api/knowledge/summary', token, forceRefresh),
          fetchSummaryEndpoint<PredictionSummary>('/api/predictions/summary', token, forceRefresh),
        ]);

        const readinessOverride = ds.readinessOverride || kn.readinessOverride || pr.readinessOverride;
        if (readinessOverride) {
          setAiStatus(readinessOverride);
        }

        const nextBundle: InsightsBundle = {
          decisionSupport: { data: ds.data, error: ds.error, statusCode: ds.statusCode, retryAfter: ds.retryAfter },
          knowledge: { data: kn.data, error: kn.error, statusCode: kn.statusCode, retryAfter: kn.retryAfter },
          predictions: { data: pr.data, error: pr.error, statusCode: pr.statusCode, retryAfter: pr.retryAfter },
        };

        setBundle(nextBundle);
        if (ds.data || kn.data || pr.data) {
          sessionInsightsCache.set(user.id, nextBundle);
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [auth, user?.id, setAiStatus],
  );

  useEffect(() => {
    if (!user?.id || aiStatus !== 'ready') return;
    if (initialLoadedUidRef.current === user.id) return;
    initialLoadedUidRef.current = user.id;

    const cachedInSession = sessionInsightsCache.get(user.id);
    if (cachedInSession && (cachedInSession.decisionSupport.data || cachedInSession.knowledge.data || cachedInSession.predictions.data)) {
      setBundle(cachedInSession);
      return;
    }

    void loadInsights(false);
  }, [user?.id, aiStatus, loadInsights]);

  if (!user) return null;

  const isProbing = Boolean(auth.currentUser) && aiStatus === null;
  const ds = bundle.decisionSupport.data;
  const kn = bundle.knowledge.data;
  const pr = bundle.predictions.data;
  const hasAnyData = Boolean(ds || kn || pr);

  const anyCached = Boolean(ds?.cached || kn?.cached || pr?.cached);
  const allFallback = Boolean(hasAnyData && (ds?.fallback ?? true) && (kn?.fallback ?? true) && (pr?.fallback ?? true));
  const latestTimestamp = Math.max(ds?.generatedAt ?? 0, kn?.generatedAt ?? 0, pr?.generatedAt ?? 0);

  const rateLimitedState =
    [bundle.decisionSupport, bundle.knowledge, bundle.predictions].find((s) => s.statusCode === 429) ?? null;
  const allRateLimited =
    !hasAnyData &&
    [bundle.decisionSupport, bundle.knowledge, bundle.predictions].every((s) => s.statusCode === 429);

  return (
    <Card className={cn('border-primary/15', className)}>
      <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border/30 pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <div className="w-8 h-8 rounded-[10px] bg-primary/10 flex items-center justify-center shrink-0">
              <BrainCircuit className="w-4 h-4 text-primary" />
            </div>
            <CardTitle className="text-base font-headline">AI Insights Summary</CardTitle>
            {hasAnyData && (
              <>
                <Badge variant={anyCached ? 'secondary' : 'default'} className="text-[10px] h-5 gap-1">
                  {anyCached ? (
                    <>
                      <CheckCircle2 className="w-3 h-3 text-success" />
                      Cached (15m)
                    </>
                  ) : (
                    <>
                      <Sparkles className="w-3 h-3" />
                      Gemini
                    </>
                  )}
                </Badge>
                {allFallback && (
                  <Badge variant="outline" className="text-[10px] h-5">
                    Metrics Fallback
                  </Badge>
                )}
              </>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Tactical alerts, arena optimization, topic coverage, and engagement forecast cached for 15 minutes.
            {latestTimestamp > 0 && ` Updated ${new Date(latestTimestamp).toLocaleTimeString()}.`}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {aiStatus === 'ready' && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={loading || refreshing || isProbing}
              onClick={() => void loadInsights(true)}
              aria-label="Refresh AI insights"
            >
              <RefreshCw className={cn('w-3.5 h-3.5 mr-1.5', refreshing && 'animate-spin')} />
              {refreshing ? 'Refreshing...' : 'Refresh'}
            </Button>
          )}
        </div>
      </CardHeader>

      <CardContent className="pt-5">
        {/* Probing AI readiness */}
        {isProbing && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4" aria-busy="true" aria-label="Checking AI availability">
            {Array.from({ length: 4 }).map((_, idx) => (
              <Skeleton key={idx} className="h-36 rounded-[12px]" />
            ))}
          </div>
        )}

        {/* Missing Gemini API key */}
        {!isProbing && aiStatus === 'missing_key' && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-4 rounded-[12px] border border-destructive/20 bg-destructive/5 p-4" role="status">
            <div className="w-10 h-10 rounded-[10px] bg-destructive/10 flex items-center justify-center shrink-0">
              <Key className="w-5 h-5 text-destructive" />
            </div>
            <div className="space-y-1 flex-1">
              <p className="text-sm font-semibold text-destructive">Gemini API Key Missing</p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Configure <code className="bg-background/70 px-1 rounded">GEMINI_API_KEYS</code> or{' '}
                <code className="bg-background/70 px-1 rounded">GOOGLE_GENERATIVE_AI_API_KEY</code> in your environment to enable Decision Support, Knowledge Coverage, and Engagement Forecasts.
              </p>
            </div>
          </div>
        )}

        {/* AI features disabled in Executive Settings */}
        {!isProbing && aiStatus === 'ai_disabled' && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-4 rounded-[12px] border border-warning/30 bg-warning/10 p-4" role="status">
            <div className="w-10 h-10 rounded-[10px] bg-warning/15 flex items-center justify-center shrink-0">
              <AlertCircle className="w-5 h-5 text-warning" />
            </div>
            <div className="space-y-1 flex-1">
              <p className="text-sm font-semibold">AI Insights Disabled</p>
              <p className="text-xs text-muted-foreground leading-relaxed">
                AI features are currently turned off by an Executive administrator in Executive Settings. Enable AI Services to view live summaries.
              </p>
            </div>
          </div>
        )}

        {/* Initial loading while ready */}
        {!isProbing && aiStatus === 'ready' && loading && !hasAnyData && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4" aria-busy="true" aria-label="Loading AI insights">
            {Array.from({ length: 4 }).map((_, idx) => (
              <Skeleton key={idx} className="h-36 rounded-[12px]" />
            ))}
          </div>
        )}

        {/* Global 429 cooldown when all engines hit rate/quota limits */}
        {!isProbing && aiStatus === 'ready' && !loading && allRateLimited && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 rounded-[12px] border border-warning/30 bg-warning/10 p-4" role="alert">
            <div className="flex items-start gap-3">
              <Clock className="w-5 h-5 text-warning shrink-0 mt-0.5" />
              <div className="space-y-1">
                <p className="text-sm font-semibold">AI Quota or Rate Limit Reached</p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {rateLimitedState?.retryAfter
                    ? `Please wait about ${rateLimitedState.retryAfter}s before refreshing AI insights.`
                    : 'Please wait a minute before refreshing AI insights. Cached summaries load automatically when available.'}
                </p>
              </div>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadInsights(false)}>
              <RefreshCw className="w-3.5 h-3.5 mr-1.5" />
              Try Cached Load
            </Button>
          </div>
        )}

        {/* Structured 4-card grid when ready and not blocked */}
        {!isProbing && aiStatus === 'ready' && !allRateLimited && (!loading || hasAnyData) && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* 1. Critical Alerts */}
            <div className="rounded-[12px] border border-border/50 bg-muted/15 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-destructive shrink-0" />
                  <h3 className="text-sm font-semibold">Critical Alerts</h3>
                </div>
                {ds && (
                  <Badge variant={ds.criticalAlerts.length > 0 ? 'warning' : 'success'} className="text-[10px] h-5">
                    {ds.criticalAlerts.length} alert{ds.criticalAlerts.length !== 1 ? 's' : ''}
                  </Badge>
                )}
              </div>
              {ds ? (
                ds.criticalAlerts.length > 0 ? (
                  <ul className="space-y-2 text-xs text-muted-foreground">
                    {ds.criticalAlerts.map((alert, i) => (
                      <li key={i} className="flex items-start gap-2 rounded-lg bg-background/70 border border-border/40 p-2.5 text-foreground/90">
                        <AlertCircle className="w-3.5 h-3.5 text-warning shrink-0 mt-0.5" />
                        <span className="leading-relaxed">{alert}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="flex items-center gap-2 rounded-lg bg-success/5 border border-success/20 p-3 text-xs text-success">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>No critical integrity or stalled-arena alerts detected.</span>
                  </div>
                )
              ) : (
                <EngineErrorNotice
                  error={bundle.decisionSupport.error}
                  statusCode={bundle.decisionSupport.statusCode}
                  retryAfter={bundle.decisionSupport.retryAfter}
                  onRetry={() => void loadInsights(false)}
                />
              )}
            </div>

            {/* 2. Arena Optimization */}
            <div className="rounded-[12px] border border-border/50 bg-muted/15 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <SlidersHorizontal className="w-4 h-4 text-primary shrink-0" />
                  <h3 className="text-sm font-semibold">Arena Optimization</h3>
                </div>
                {ds?.metrics && (
                  <Badge variant="outline" className="text-[10px] h-5">
                    {ds.metrics.totalArenas} arena{ds.metrics.totalArenas !== 1 ? 's' : ''}
                  </Badge>
                )}
              </div>
              {ds ? (
                <div className="space-y-2.5 text-xs">
                  <p className="text-foreground/90 leading-relaxed">{ds.arenaOptimization}</p>
                  {ds.commanderAdvice && (
                    <div className="rounded-lg bg-primary/5 border border-primary/15 p-2.5 text-muted-foreground leading-relaxed">
                      <span className="font-semibold text-primary">Commander Advice: </span>
                      {ds.commanderAdvice}
                    </div>
                  )}
                </div>
              ) : (
                <EngineErrorNotice
                  error={bundle.decisionSupport.error}
                  statusCode={bundle.decisionSupport.statusCode}
                  retryAfter={bundle.decisionSupport.retryAfter}
                  onRetry={() => void loadInsights(false)}
                />
              )}
            </div>

            {/* 3. Topic Coverage */}
            <div className="rounded-[12px] border border-border/50 bg-muted/15 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-accent shrink-0" />
                  <h3 className="text-sm font-semibold">Topic Coverage</h3>
                </div>
                {kn?.metrics && (
                  <Badge variant="outline" className="text-[10px] h-5">
                    {kn.metrics.questionBankSize} bank items
                  </Badge>
                )}
              </div>
              {kn ? (
                <div className="space-y-2.5 text-xs">
                  <p className="text-foreground/90 leading-relaxed">{kn.insight}</p>
                  {kn.topicCoverage.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {kn.topicCoverage.map((topic, i) => (
                        <Badge key={i} variant="secondary" className="text-[11px] font-normal">
                          {topic}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {kn.nextStrategicMove && (
                    <p className="text-muted-foreground leading-relaxed border-t border-border/40 pt-2">
                      <span className="font-semibold text-foreground">Next Move: </span>
                      {kn.nextStrategicMove}
                    </p>
                  )}
                </div>
              ) : (
                <EngineErrorNotice
                  error={bundle.knowledge.error}
                  statusCode={bundle.knowledge.statusCode}
                  retryAfter={bundle.knowledge.retryAfter}
                  onRetry={() => void loadInsights(false)}
                />
              )}
            </div>

            {/* 4. Engagement Forecast */}
            <div className="rounded-[12px] border border-border/50 bg-muted/15 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <TrendingUp className="w-4 h-4 text-success shrink-0" />
                  <h3 className="text-sm font-semibold">Engagement Forecast</h3>
                </div>
                {pr && (
                  <Badge
                    variant={pr.predictedEngagement >= 70 ? 'success' : pr.predictedEngagement >= 40 ? 'warning' : 'secondary'}
                    className="text-[10px] h-5 tabular-nums"
                  >
                    {Math.round(pr.predictedEngagement)}% predicted
                  </Badge>
                )}
              </div>
              {pr ? (
                <div className="space-y-2.5 text-xs">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>Projected Participation</span>
                      <span className="font-mono font-semibold text-foreground tabular-nums">
                        {Math.max(0, Math.min(100, Math.round(pr.predictedEngagement)))}%
                      </span>
                    </div>
                    <div className="h-2 rounded-full bg-muted overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-primary to-success transition-all duration-500"
                        style={{ width: `${Math.max(0, Math.min(100, Math.round(pr.predictedEngagement)))}%` }}
                      />
                    </div>
                  </div>
                  <p className="text-foreground/90 leading-relaxed">{pr.trend}</p>
                  {pr.recommendation && (
                    <p className="text-muted-foreground leading-relaxed border-t border-border/40 pt-2">
                      <span className="font-semibold text-foreground">Recommendation: </span>
                      {pr.recommendation}
                    </p>
                  )}
                </div>
              ) : (
                <EngineErrorNotice
                  error={bundle.predictions.error}
                  statusCode={bundle.predictions.statusCode}
                  retryAfter={bundle.predictions.retryAfter}
                  onRetry={() => void loadInsights(false)}
                />
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function EngineErrorNotice({
  error,
  statusCode,
  retryAfter,
  onRetry,
}: {
  error: string | null;
  statusCode: number | null;
  retryAfter?: number;
  onRetry: () => void;
}) {
  if (!error) {
    return (
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground py-2">
        <span>No insight loaded yet.</span>
        <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs" onClick={onRetry}>
          Load
        </Button>
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-warning/30 bg-warning/5 p-2.5 text-xs space-y-1.5" role="status">
      <p className="font-medium text-foreground">
        {statusCode === 429
          ? `Rate limit / quota reached${retryAfter ? ` (~${retryAfter}s)` : ''}`
          : statusCode === 403
            ? 'Request blocked by origin or AI settings'
            : 'Insight temporarily unavailable'}
      </p>
      <p className="text-muted-foreground leading-relaxed">{error}</p>
      <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-[11px]" onClick={onRetry}>
        <RefreshCw className="w-3 h-3 mr-1" />
        Retry
      </Button>
    </div>
  );
}
