'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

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
  lastSnapshot: RealtimeStateSnapshot | null;
  leaderboard: RealtimeLeaderboardEntry[];
  participantCount: number;
  submitAnswer: (questionId: string, selectedOption: number) => boolean;
  sendPing: () => void;
}

const MAX_RECONNECT_ATTEMPTS = 5;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15_000;

function resolveWsBaseUrl(): string | null {
  const raw = process.env.NEXT_PUBLIC_REALTIME_WS_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') return null;
    return raw.replace(/\/+$/, '');
  } catch {
    return null;
  }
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
  const [lastSnapshot, setLastSnapshot] = useState<RealtimeStateSnapshot | null>(null);
  const [leaderboard, setLeaderboard] = useState<RealtimeLeaderboardEntry[]>([]);
  const [participantCount, setParticipantCount] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const retryCountRef = useRef(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const supersededRef = useRef(false);

  const getIdTokenRef = useRef(getIdToken);
  getIdTokenRef.current = getIdToken;

  useEffect(() => {
    if (!enabled || !baseUrl || !battleId || !sessionNonce) {
      setConnected(false);
      setReconnecting(false);
      setFallbackToFirestore(true);
      return;
    }

    let disposed = false;
    supersededRef.current = false;
    retryCountRef.current = 0;
    setSessionSuperseded(false);
    setFallbackToFirestore(false);

    const scheduleReconnect = () => {
      if (disposed || supersededRef.current) return;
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
      if (disposed || supersededRef.current) return;
      const token = await getIdTokenRef.current().catch(() => null);
      if (disposed || !token) {
        scheduleReconnect();
        return;
      }

      const url = `${baseUrl}/ws/${encodeURIComponent(battleId)}?nonce=${encodeURIComponent(sessionNonce)}&token=${encodeURIComponent(token)}`;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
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
          } else if (msg.type === 'LEADERBOARD_DELTA') {
            setLeaderboard(Array.isArray(msg.entries) ? (msg.entries as RealtimeLeaderboardEntry[]) : []);
            setParticipantCount(Number(msg.participantCount ?? 0));
          } else if (msg.type === 'SESSION_SUPERSEDED') {
            supersededRef.current = true;
            setSessionSuperseded(true);
            setConnected(false);
            setReconnecting(false);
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
    lastSnapshot,
    leaderboard,
    participantCount,
    submitAnswer,
    sendPing,
  };
}
