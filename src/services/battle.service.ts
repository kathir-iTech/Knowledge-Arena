'use client';

import { initializeFirebase } from '@/firebase';
import type { AnomalyVector } from '@/lib/anomaly';

async function post(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { auth } = initializeFirebase();
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw new Error('Not authenticated');
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Battle operation failed');
  }
  return data;
}

export function getSessionToken(quizId: string): string {
  if (typeof window === 'undefined') return '';
  const key = `ka_battle_session_${quizId}`;
  try {
    let token = sessionStorage.getItem(key);
    if (!token) {
      try {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          token = crypto.randomUUID();
        }
      } catch {
        // fall through
      }
      if (!token) {
        if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
          const bytes = new Uint8Array(16);
          globalThis.crypto.getRandomValues(bytes);
          token = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
        } else {
          return '';
        }
      }
      sessionStorage.setItem(key, token);
    }
    return token;
  } catch {
    return '';
  }
}

export const battleService = {
  startBattle(quizId: string) {
    return post('/api/battle/start', { quizId });
  },
  activateBattle(quizId: string) {
    return post('/api/battle/activate', { quizId });
  },
  pauseBattle(quizId: string) {
    return post('/api/battle/pause', { quizId });
  },
  resumeBattle(quizId: string) {
    return post('/api/battle/resume', { quizId });
  },
  skipQuestion(quizId: string) {
    return post('/api/battle/skip', { quizId });
  },
  advanceQuestion(quizId: string) {
    return post('/api/battle/advance', { quizId });
  },
  endBattle(quizId: string) {
    return post('/api/battle/end', { quizId });
  },
  evaluateQuestion(quizId: string, questionId: string) {
    return post('/api/battle/evaluate', { quizId, questionId });
  },
  evaluateSelf(quizId: string, questionId: string) {
    return post('/api/battle/evaluate', { quizId, questionId });
  },
  autoAdvance(quizId: string) {
    return post('/api/battle/auto-advance', { quizId });
  },
  transferOwnership(quizId: string, newOwnerId: string) {
    return post('/api/battle/transfer-ownership', { quizId, newOwnerId });
  },
  recordReconnect(quizId: string, sessionToken?: string) {
    return post('/api/battle/reconnect', { quizId, ...(sessionToken ? { sessionToken } : {}) });
  },
  // Phase 5 join preflight (read-only): mirrors the server domain/blocked
  // gate without writing. Returns {allowed, reason}; 404 (unknown arena) is
  // surfaced as allowed:false rather than throwing so callers can render the
  // reason inline. Session tokens are never sent here (whitelist preserved).
  async canJoin(quizId: string): Promise<{ allowed: boolean; reason: string | null }> {
    const { auth } = initializeFirebase();
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error('Not authenticated');
    const res = await fetch('/api/battle/can-join', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ quizId }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok || res.status === 404) {
      return { allowed: data?.allowed === true, reason: typeof data?.reason === 'string' ? data.reason : null };
    }
    throw new Error(data?.error || data?.reason || 'Join preflight failed');
  },
  archiveBattle(quizId: string) {
    return post('/api/battle/archive', { quizId });
  },
  async reportViolation(
    quizId: string,
    payload: {
      kind: 'tab_switch' | 'window_blur' | 'fullscreen_exit' | 'copy_attempt' | 'context_menu' | 'focus_loss';
      questionId?: string;
      detail?: string;
    },
  ): Promise<{
    ok: boolean;
    debounced?: boolean;
    ignored?: boolean;
    violationsCount: number;
    maxViolations: number;
    action: 'warn' | 'flag' | 'block';
    status: string;
    strictness: 'warn_only' | 'auto_flag';
  }> {
    const res = await post('/api/battle/anomaly', { quizId, ...payload });
    return res as {
      ok: boolean;
      debounced?: boolean;
      ignored?: boolean;
      violationsCount: number;
      maxViolations: number;
      action: 'warn' | 'flag' | 'block';
      status: string;
      strictness: 'warn_only' | 'auto_flag';
    };
  },
  reportAnomalyTelemetry(quizId: string, questionId: string | undefined, vector: AnomalyVector): void {
    // Non-blocking async telemetry dispatch; errors must never block quiz progression.
    void (async () => {
      try {
        const { auth } = initializeFirebase();
        const token = await auth.currentUser?.getIdToken();
        if (!token) return;
        await fetch('/api/battle/anomaly', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ quizId, questionId, vector }),
        });
      } catch {
        // telemetry is strictly best-effort
      }
    })();
  },
};
