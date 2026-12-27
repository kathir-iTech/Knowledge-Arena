'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export const WS_APP_SUBPROTOCOL = 'quorena-v1';
export const WS_AUTH_SUBPROTOCOL_PREFIX = 'quorena-auth.';
const SAFE_SUBPROTOCOL_TOKEN_RE = /^[A-Za-z0-9\-_.]+$/;

export interface RealtimeLeaderboardEntry {
  uid: string;
  name: string;
  score: number;
  streak: number;
  rank: number;
}

export interface RealtimeStateSnapshot {
  battleId: string;
  status: 'waiting' | 'live' | 'paused' | 'finished';
  currentQuestionIndex: number;
  currentQuestionId: string | null;
  questionStartAtMs: number | null;
  participantCount: number;
  yourScore: number;
  yourStreak: number;
  yourRank?: number | null;
  leaderboard: RealtimeLeaderboardEntry[];
  serverTs: number;
}

export interface UseBattleSocketOptions {
  battleId: string;
  enabled: boolean;
  sessionNonce: string;
  getIdToken: () => Promise<string | null>;
}

export interface UseBattleSocketResult {
  wsConfigured: boolean;
  connected: boolean;
  reconnecting: boolean;
  fallbackToFirestore: boolean;
  sessionSuperseded: boolean;
  authError: string | null;
  lastSnapshot: RealtimeStateSnapshot | null;
  leaderboard: RealtimeLeaderboardEntry[];
  participantCount: number;
  yourRank: number | null;
  submitAnswer: (questionId: string, selectedOption: number) => boolean;
  sendPing: () => void;
}

const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;
const TERMINAL_AUTH_CLOSE_CODES = new Set([4003, 4004, 4009]);

export function resolveWsBaseUrl(rawValue = process.env.NEXT_PUBLIC_REALTIME_WS_URL): string | null {
  const raw = rawValue?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function buildBattleSocketUrl(baseUrl: string, battleId: string, sessionNonce: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/ws/${encodeURIComponent(battleId)}?nonce=${encodeURIComponent(sessionNonce)}`;
}

export function buildBattleSocketProtocols(token: string): [string, string] | null {
  const cleaned = token.trim();
  if (!cleaned || !SAFE_SUBPROTOCOL_TOKEN_RE.test(cleaned)) {
    return null;
  }
  return [WS_APP_SUBPROTOCOL, `${WS_AUTH_SUBPROTOCOL_PREFIX}${cleaned}`];
}

export function useBattleSocket({
  battleId,
  enabled,
  sessionNonce,
  getIdToken,
}: UseBattleSocketOptions): UseBattleSocketResult {
  const baseUrl = resolveWsBaseUrl();
  const wsConfigured = Boolean(baseUrl);

  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [fallbackToFirestore, setFallbackToFirestore] = useState(!wsConfigured);
  const [sessionSuperseded, setSessionSuperseded] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [lastSnapshot, setLastSnapshot] = useState<RealtimeStateSnapshot | null>(null);
  const [leaderboard, setLeaderboard] = useState<RealtimeLeaderboardEntry[]>([]);
  const [participantCount, setParticipantCount] = useState(0);
  const [yourRank, setYourRank] = useState<number | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const supersededRef = useRef(false);
  const terminalErrorRef = useRef(false);

  const getIdTokenRef = useRef(getIdToken);
  getIdTokenRef.current = getIdToken;

  useEffect(() => {
    if (!enabled || !baseUrl || !battleId || !sessionNonce) {
      setConnected(false);
      setReconnecting(false);
      setFallbackToFirestore(true);
      setAuthError(null);
      return;
    }

    let disposed = false;
    supersededRef.current = false;
    terminalErrorRef.current = false;
    retryCountRef.current = 0;
    setSessionSuperseded(false);
    setAuthError(null);
    setFallbackToFirestore(false);

    const scheduleReconnect = () => {
      if (disposed || supersededRef.current || terminalErrorRef.current) return;
      retryCountRef.current += 1;
      if (retryCountRef.current > MAX_RECONNECT_ATTEMPTS) {
        setReconnecting(false);
        setFallbackToFirestore(true);
        return;
      }
      setReconnecting(true);
      const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, retryCountRef.current - 1));
      const jitteredMs = Math.max(500, Math.floor(Math.random() * exp));
      retryTimerRef.current = setTimeout(() => {
        void connect();
      }, jitteredMs);
    };

    const connect = async () => {
      if (disposed || supersededRef.current || terminalErrorRef.current) return;
      const token = await getIdTokenRef.current().catch(() => null);
      if (disposed || !token) {
        scheduleReconnect();
        return;
      }

      const protocols = buildBattleSocketProtocols(token);
      if (!protocols) {
        scheduleReconnect();
        return;
      }

      const url = buildBattleSocketUrl(baseUrl, battleId, sessionNonce);
      let ws: WebSocket;
      try {
        // Keep the Firebase ID token out of URL query strings via RFC 6455 subprotocol negotiation.
        ws = new WebSocket(url, protocols);
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (disposed) {
          ws.close();
          return;
        }
        retryCountRef.current = 0;
        setConnected(true);
        setReconnecting(false);
        setFallbackToFirestore(false);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
          if (msg.type === 'STATE_SNAPSHOT') {
            const snap = msg as unknown as RealtimeStateSnapshot;
            setLastSnapshot(snap);
            setLeaderboard(Array.isArray(snap.leaderboard) ? snap.leaderboard : []);
            setParticipantCount(Number(snap.participantCount ?? 0));
            setYourRank(typeof snap.yourRank === 'number' ? snap.yourRank : null);
          } else if (msg.type === 'LEADERBOARD_DELTA') {
            setLeaderboard(Array.isArray(msg.entries) ? (msg.entries as RealtimeLeaderboardEntry[]) : []);
            setParticipantCount(Number(msg.participantCount ?? 0));
            if (typeof msg.yourRank === 'number') {
              setYourRank(msg.yourRank);
            } else if (msg.yourRank === null) {
              setYourRank(null);
            }
          } else if (msg.type === 'ACK') {
            if (typeof msg.yourRank === 'number') {
              setYourRank(msg.yourRank);
            } else if (msg.yourRank === null) {
              setYourRank(null);
            }
          } else if (msg.type === 'QUESTION_ADVANCED') {
            setLastSnapshot((prev) =>
              prev
                ? {
                    ...prev,
                    status: msg.status === 'paused' ? 'paused' : 'live',
                    currentQuestionIndex: Number(msg.currentQuestionIndex ?? prev.currentQuestionIndex),
                    currentQuestionId:
                      typeof msg.currentQuestionId === 'string' ? msg.currentQuestionId : null,
                    questionStartAtMs:
                      typeof msg.questionStartAtMs === 'number' ? msg.questionStartAtMs : prev.questionStartAtMs,
                  }
                : prev,
            );
          } else if (msg.type === 'BATTLE_PAUSED') {
            setLastSnapshot((prev) => (prev ? { ...prev, status: 'paused' } : prev));
          } else if (msg.type === 'BATTLE_RESUMED') {
            setLastSnapshot((prev) =>
              prev
                ? {
                    ...prev,
                    status: 'live',
                    currentQuestionIndex: Number(msg.currentQuestionIndex ?? prev.currentQuestionIndex),
                    currentQuestionId:
                      typeof msg.currentQuestionId === 'string' ? msg.currentQuestionId : prev.currentQuestionId,
                    questionStartAtMs:
                      typeof msg.questionStartAtMs === 'number' ? msg.questionStartAtMs : prev.questionStartAtMs,
                  }
                : prev,
            );
          } else if (msg.type === 'BATTLE_ENDED') {
            setLastSnapshot((prev) => (prev ? { ...prev, status: 'finished' } : prev));
          } else if (msg.type === 'SESSION_SUPERSEDED') {
            supersededRef.current = true;
            setSessionSuperseded(true);
            setConnected(false);
            setReconnecting(false);
          } else if (
            msg.type === 'ERROR' &&
            (msg.code === 'BLOCKED' ||
              msg.code === 'PRIVATE_ARENA' ||
              msg.code === 'DOMAIN_NOT_ALLOWED' ||
              msg.code === 'LATE_JOIN_DISABLED' ||
              msg.code === 'ARENA_FULL' ||
              msg.code === 'ARENA_FINISHED' ||
              msg.code === 'ROOM_NOT_INITIALIZED')
          ) {
            terminalErrorRef.current = true;
            setAuthError(typeof msg.message === 'string' ? msg.message : String(msg.code));
            setReconnecting(false);
            setFallbackToFirestore(true);
          }
        } catch {
          // Ignore malformed server frame.
        }
      };

      ws.onclose = (event) => {
        wsRef.current = null;
        setConnected(false);
        if (event.code === 4001) {
          supersededRef.current = true;
          setSessionSuperseded(true);
          setReconnecting(false);
          return;
        }
        if (TERMINAL_AUTH_CLOSE_CODES.has(event.code)) {
          terminalErrorRef.current = true;
          setAuthError(event.reason || 'Room connection declined');
          setReconnecting(false);
          setFallbackToFirestore(true);
          return;
        }
        scheduleReconnect();
      };

      ws.onerror = () => {
        // onclose handles reconnect/fallback cleanly.
      };
    };

    void connect();

    return () => {
      disposed = true;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (wsRef.current) {
        try {
          wsRef.current.close(1000, 'unmount');
        } catch {
          // Already closed.
        }
        wsRef.current = null;
      }
    };
  }, [battleId, baseUrl, enabled, sessionNonce]);

  const submitAnswer = useCallback((questionId: string, selectedOption: number): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: 'ANSWER', questionId, selectedOption, clientTimeMs: Date.now() }));
    return true;
  }, []);

  const sendPing = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'PING', ts: Date.now() }));
  }, []);

  return {
    wsConfigured,
    connected,
    reconnecting,
    fallbackToFirestore,
    sessionSuperseded,
    authError,
    lastSnapshot,
    leaderboard,
    participantCount,
    yourRank,
    submitAnswer,
    sendPing,
  };
}
