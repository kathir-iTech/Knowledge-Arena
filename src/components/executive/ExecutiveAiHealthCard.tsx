'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Activity, CheckCircle2, Loader2, Sparkles, AlertTriangle } from 'lucide-react';
import { useFirebase } from '@/firebase';

interface HealthResponse {
  enabled: boolean;
  defaultModel: string;
  modelChain: string[];
  configuredKeys: number;
  readyKeys: number;
  coolingKeys: number;
  modelProbes?: Array<{
    model: string;
    ok: boolean;
    latencyMs: number;
    category?: string;
    error?: string;
  }>;
}

export function ExecutiveAiHealthCard() {
  const { auth } = useFirebase();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);

  const loadHealth = useCallback(async (probe = false) => {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) return;
      if (probe) {
        setProbing(true);
        setProbeError(null);
      }
      const res = await fetch(`/api/forge/health${probe ? '?probe=1' : ''}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        if (probe) {
          setProbeError(`Health probe failed (HTTP ${res.status}).`);
        }
        return;
      }
      const data = (await res.json()) as HealthResponse;
      setHealth(data);
    } catch {
      if (probe) {
        setProbeError('Network error while probing live models.');
      }
    } finally {
      if (probe) setProbing(false);
    }
  }, [auth]);

  useEffect(() => {
    void loadHealth(false);
  }, [loadHealth]);

  if (!health) return null;

  return (
    <Card className="border-border/60">
      <CardContent className="py-4 px-4 sm:px-5 flex flex-col gap-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <Sparkles className="h-4 w-4 text-primary shrink-0" aria-hidden="true" />
            <span className="text-sm font-semibold text-foreground">AI Quota &amp; PDF Forge Status ($0 Pool)</span>
            <Badge variant={health.enabled && health.readyKeys > 0 ? 'default' : 'destructive'} className="text-[11px]">
              {!health.enabled
                ? 'AI Disabled'
                : `${health.readyKeys}/${health.configuredKeys} Keys Ready`}
            </Badge>
            <Badge variant="outline" className="text-[11px] font-mono text-foreground border-border">
              {health.defaultModel}
            </Badge>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadHealth(true)}
            disabled={probing}
            aria-busy={probing}
            className="w-full sm:w-auto shrink-0 font-medium border-foreground/25 bg-card text-foreground hover:bg-secondary hover:text-foreground disabled:opacity-100 disabled:bg-muted disabled:text-foreground disabled:border-foreground/25 dark:border-border dark:bg-secondary dark:text-secondary-foreground dark:hover:bg-secondary/80 dark:disabled:bg-muted dark:disabled:text-foreground"
          >
            {probing ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin text-primary" aria-hidden="true" />
            ) : (
              <Activity className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{probing ? 'Probing Models…' : 'Test Live Models'}</span>
          </Button>
        </div>

        {probeError && (
          <p className="text-xs text-destructive font-medium" role="alert">
            {probeError}
          </p>
        )}

        {health.modelProbes && health.modelProbes.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            {health.modelProbes.map((p) => (
              <div
                key={p.model}
                className="flex items-start gap-2 rounded-lg border border-border/70 bg-muted/40 p-2.5 text-xs min-w-0"
              >
                {p.ok ? (
                  <CheckCircle2 className="h-4 w-4 text-success shrink-0 mt-0.5" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="h-4 w-4 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="font-mono font-medium text-foreground truncate" title={p.model}>
                    {p.model}
                  </p>
                  <p className="text-muted-foreground">
                    {p.ok ? `OK · ${p.latencyMs}ms` : `${p.category || 'error'} · ${p.latencyMs}ms`}
                  </p>
                  {!p.ok && p.error && (
                    <p
                      className="text-[11px] text-destructive line-clamp-2 mt-0.5 break-words"
                      title={p.error}
                    >
                      {p.error}
                    </p>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
