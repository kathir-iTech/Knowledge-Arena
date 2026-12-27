'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { initializeFirebase } from '@/firebase';
import type { IntegrityEventType, IntegrityStatus } from '@/lib/integrity/stateMachine';

interface UseBattleIntegrityOptions {
  quizId: string;
  enabled: boolean;
  sessionNonce?: string | null;
  questionId?: string | null;
  onStatusChange?: (update: {
    riskScore: number;
    integrityStatus: IntegrityStatus;
    previousStatus: IntegrityStatus;
    frozenByOutage?: boolean;
    cooledDown?: boolean;
  }) => void;
  onSessionSuperseded?: () => void;
}

interface UseBattleIntegrityResult {
  sessionSuperseded: boolean;
  riskScore: number;
  integrityStatus: IntegrityStatus;
  outageActive: boolean;
  reportReconnect: (disconnectGapMs?: number) => Promise<void>;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
}

interface WakeLockHost {
  wakeLock?: {
    request?: (type: 'screen') => Promise<WakeLockSentinelLike>;
  };
}

export function dispatchPageHideIntegrity(
  url: string,
  payload: Record<string, unknown>,
  bearerToken: string | null,
): 'fetch' | 'beacon' | 'none' {
  const serialized = JSON.stringify(payload);

  // Prefer keepalive fetch when a cached Bearer token is ready (works even without cookies).
  if (bearerToken && typeof fetch === 'function') {
    try {
      void fetch(url, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bearerToken}`,
        },
        body: serialized,
      }).catch(() => {});
      return 'fetch';
    } catch {
      // Fall through to sendBeacon.
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      const blob = new Blob([serialized], { type: 'application/json' });
      if (navigator.sendBeacon(url, blob)) {
        return 'beacon';
      }
    } catch {
      // Fall through to fetch keepalive.
    }
  }

  if (typeof fetch === 'function') {
    try {
      void fetch(url, {
        method: 'POST',
        keepalive: true,
        headers: {
          'Content-Type': 'application/json',
          ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
        },
        body: serialized,
      }).catch(() => {});
      return 'fetch';
    } catch {
      return 'none';
    }
  }

  return 'none';
}

/**
 * Visibility-only integrity hook (visibilitychange + pagehide + optional Wake Lock).
 * Never registers window.blur, copy, contextmenu, or fullscreenchange strikes.
 */
export function useBattleIntegrity({
  quizId,
  enabled,
  sessionNonce,
  questionId,
  onStatusChange,
  onSessionSuperseded,
}: UseBattleIntegrityOptions): UseBattleIntegrityResult {
  const [sessionSuperseded, setSessionSuperseded] = useState(false);
  const [riskScore, setRiskScore] = useState(0);
  const [integrityStatus, setIntegrityStatus] = useState<IntegrityStatus>('ACTIVE');
  const [outageActive, setOutageActive] = useState(false);

  // Must stay number | null (never 0) so hiddenAtRef.current !== null stays accurate.
  const hiddenAtRef = useRef<number | null>(null);
  const cachedTokenRef = useRef<string | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const statusRef = useRef<IntegrityStatus>('ACTIVE');
  const sessionNonceRef = useRef<string | null>(sessionNonce ?? null);
  const questionIdRef = useRef<string | null>(questionId ?? null);
  const enabledRef = useRef(enabled);
  const onStatusChangeRef = useRef(onStatusChange);
  const onSessionSupersededRef = useRef(onSessionSuperseded);

  useEffect(() => {
    sessionNonceRef.current = sessionNonce ?? null;
    questionIdRef.current = questionId ?? null;
    enabledRef.current = enabled;
    onStatusChangeRef.current = onStatusChange;
    onSessionSupersededRef.current = onSessionSuperseded;
  });

  // Cache a fresh Firebase ID token so pagehide can attach Bearer auth synchronously.
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const refreshToken = async () => {
      try {
        const { auth } = initializeFirebase();
        const token = await auth.currentUser?.getIdToken();
        if (!cancelled && token) cachedTokenRef.current = token;
      } catch {
        // Best-effort token cache; sendBeacon remains available for cookie auth.
      }
    };
    void refreshToken();
    const timer = setInterval(() => { void refreshToken(); }, 4 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled, quizId]);

  const sendEvent = useCallback(
    async (
      eventType: IntegrityEventType,
      extra?: { disconnectGapMs?: number },
    ): Promise<void> => {
      if (!quizId || !enabledRef.current) return;
      try {
        let token = cachedTokenRef.current;
        if (!token) {
          try {
            const { auth } = initializeFirebase();
            token = (await auth.currentUser?.getIdToken()) ?? null;
            if (token) cachedTokenRef.current = token;
          } catch {
            // Allow cookie auth fallback.
          }
        }

        const payload: Record<string, unknown> = {
          quizId,
          eventType,
          ...(sessionNonceRef.current ? { sessionNonce: sessionNonceRef.current } : {}),
          ...(questionIdRef.current ? { questionId: questionIdRef.current } : {}),
          ...(extra?.disconnectGapMs !== undefined ? { disconnectGapMs: extra.disconnectGapMs } : {}),
        };

        const res = await fetch('/api/battle/anomaly', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(payload),
        });

        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.status === 409 && data.code === 'SESSION_SUPERSEDED') {
          setSessionSuperseded(true);
          onSessionSupersededRef.current?.();
          return;
        }
        if (!res.ok) return;

        if (typeof data.outageGuardActive === 'boolean') {
          setOutageActive(data.outageGuardActive);
        }
        if (typeof data.riskScore === 'number' && Number.isFinite(data.riskScore)) {
          setRiskScore(data.riskScore);
        }
        if (typeof data.integrityStatus === 'string') {
          const nextStatus = data.integrityStatus as IntegrityStatus;
          const previousStatus = statusRef.current;
          statusRef.current = nextStatus;
          setIntegrityStatus(nextStatus);
          if (nextStatus !== previousStatus) {
            onStatusChangeRef.current?.({
              riskScore: typeof data.riskScore === 'number' ? data.riskScore : 0,
              integrityStatus: nextStatus,
              previousStatus,
              frozenByOutage: data.frozenByOutage === true,
              cooledDown: data.cooledDown === true,
            });
          }
        }
      } catch {
        // Integrity reporting must never disrupt the gladiator's live battle UI.
      }
    },
    [quizId],
  );

  const acquireWakeLock = useCallback(async () => {
    if (typeof navigator === 'undefined') return;
    const nav = navigator as unknown as WakeLockHost;
    if (!nav.wakeLock || typeof nav.wakeLock.request !== 'function') return;
    if (wakeLockRef.current) return;
    try {
      const sentinel = await nav.wakeLock.request('screen');
      wakeLockRef.current = sentinel;
    } catch {
      // Unscored best-effort feature; safely ignore unsupported or denied wake lock.
    }
  }, []);

  const releaseWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current;
    wakeLockRef.current = null;
    if (sentinel) {
      void sentinel.release().catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!enabled || !quizId) {
      releaseWakeLock();
      return;
    }

    void acquireWakeLock();

    const handleVisibilityChange = () => {
      if (!enabledRef.current) return;
      if (document.hidden) {
        if (hiddenAtRef.current === null) {
          hiddenAtRef.current = Date.now();
          void sendEvent('HIDDEN_START');
        }
      } else {
        void acquireWakeLock();
        if (hiddenAtRef.current !== null) {
          hiddenAtRef.current = null;
          void sendEvent('HIDDEN_END');
        }
      }
    };

    const handlePageHide = () => {
      if (!enabledRef.current) return;
      if (hiddenAtRef.current === null) {
        hiddenAtRef.current = Date.now();
      }
      const payload: Record<string, unknown> = {
        quizId,
        eventType: 'PAGE_HIDE',
        ...(sessionNonceRef.current ? { sessionNonce: sessionNonceRef.current } : {}),
        ...(questionIdRef.current ? { questionId: questionIdRef.current } : {}),
      };
      dispatchPageHideIntegrity('/api/battle/anomaly', payload, cachedTokenRef.current);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      releaseWakeLock();
    };
  }, [enabled, quizId, sendEvent, acquireWakeLock, releaseWakeLock]);

  const reportReconnect = useCallback(
    async (disconnectGapMs?: number) => {
      if (!enabledRef.current) return;
      const computedGap =
        disconnectGapMs !== undefined
          ? disconnectGapMs
          : hiddenAtRef.current !== null
            ? Math.max(0, Date.now() - hiddenAtRef.current)
            : 0;
      hiddenAtRef.current = null;
      await sendEvent('RECONNECT_SAME_NONCE', { disconnectGapMs: computedGap });
    },
    [sendEvent],
  );

  return {
    sessionSuperseded,
    riskScore,
    integrityStatus,
    outageActive,
    reportReconnect,
  };
}
