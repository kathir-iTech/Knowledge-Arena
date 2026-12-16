'use client';

import { useEffect, useState } from 'react';
import type { Auth } from 'firebase/auth';

export type AiReadinessStatus = 'ready' | 'missing_key' | 'ai_disabled' | null;

/** Probes `/api/copilot` readiness for signed-in Commanders/Executives without consuming Gemini quota. */
export function useAiReadinessStatus(auth: Auth, userId?: string) {
  const [aiStatus, setAiStatus] = useState<AiReadinessStatus>(null);

  useEffect(() => {
    const currentUser = auth.currentUser;
    if (!currentUser) {
      setAiStatus(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const token = await currentUser.getIdToken();
        const res = await fetch('/api/copilot', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (cancelled) return;
        if (!res.ok) {
          if (res.status === 503) setAiStatus('missing_key');
          else if (res.status === 403) setAiStatus('ai_disabled');
          else setAiStatus('ready');
          return;
        }
        const data = await res.json().catch(() => null);
        if (!cancelled && data) {
          if (data.status === 'ready' || data.status === 'missing_key' || data.status === 'ai_disabled') {
            setAiStatus(data.status);
          } else if (typeof data.configured === 'boolean') {
            setAiStatus(data.configured ? 'ready' : 'missing_key');
          } else {
            setAiStatus('ready');
          }
        }
      } catch {
        if (!cancelled) setAiStatus('ready');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [auth, userId]);

  return [aiStatus, setAiStatus] as const;
}
