'use client';

import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import type { Auth } from 'firebase/auth';

export type AiReadinessStatus = 'ready' | 'missing_key' | 'ai_disabled' | null;

const READINESS_CACHE_TTL_MS = 30_000;
const readinessCache = new Map<string, { status: Exclude<AiReadinessStatus, null>; expiresAt: number }>();
const inflightProbes = new Map<string, Promise<Exclude<AiReadinessStatus, null>>>();

async function probeAiReadiness(auth: Auth, cacheKey: string): Promise<Exclude<AiReadinessStatus, null>> {
  const cached = readinessCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.status;
  }

  const inflight = inflightProbes.get(cacheKey);
  if (inflight) return inflight;

  const task = (async (): Promise<Exclude<AiReadinessStatus, null>> => {
    try {
      const currentUser = auth.currentUser;
      if (!currentUser) return 'ready';
      const token = await currentUser.getIdToken();
      const res = await fetch('/api/copilot', {
        headers: { Authorization: `Bearer ${token}` },
      });
      let resolved: Exclude<AiReadinessStatus, null> = 'ready';
      if (!res.ok) {
        if (res.status === 503) resolved = 'missing_key';
        else if (res.status === 403) resolved = 'ai_disabled';
      } else {
        const data = await res.json().catch(() => null);
        if (data?.status === 'ready' || data?.status === 'missing_key' || data?.status === 'ai_disabled') {
          resolved = data.status;
        } else if (typeof data?.configured === 'boolean') {
          resolved = data.configured ? 'ready' : 'missing_key';
        }
      }
      readinessCache.set(cacheKey, { status: resolved, expiresAt: Date.now() + READINESS_CACHE_TTL_MS });
      return resolved;
    } catch {
      return 'ready';
    } finally {
      inflightProbes.delete(cacheKey);
    }
  })();

  inflightProbes.set(cacheKey, task);
  return task;
}

/** Probes `/api/copilot` readiness for signed-in Commanders/Executives without consuming Gemini quota. */
export function useAiReadinessStatus(auth: Auth, userId?: string) {
  const cacheKey = userId || auth.currentUser?.uid || '';
  const [aiStatus, setAiStatusState] = useState<AiReadinessStatus>(() => {
    if (!cacheKey) return null;
    const cached = readinessCache.get(cacheKey);
    return cached && cached.expiresAt > Date.now() ? cached.status : null;
  });

  const setAiStatus: Dispatch<SetStateAction<AiReadinessStatus>> = useCallback(
    (next) => {
      setAiStatusState((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (cacheKey) {
          if (resolved) {
            readinessCache.set(cacheKey, { status: resolved, expiresAt: Date.now() + READINESS_CACHE_TTL_MS });
          } else {
            readinessCache.delete(cacheKey);
          }
        }
        return resolved;
      });
    },
    [cacheKey],
  );

  useEffect(() => {
    const currentUser = auth.currentUser;
    if (!currentUser || !cacheKey) {
      setAiStatusState(null);
      return;
    }
    const cached = readinessCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      setAiStatusState(cached.status);
      return;
    }
    let cancelled = false;
    void probeAiReadiness(auth, cacheKey).then((resolved) => {
      if (!cancelled) setAiStatusState(resolved);
    });
    return () => {
      cancelled = true;
    };
  }, [auth, cacheKey]);

  return [aiStatus, setAiStatus] as const;
}
