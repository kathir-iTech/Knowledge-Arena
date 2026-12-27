import type { LeaderboardEntry } from './types';

export const MAX_CLIENT_FRAME_BYTES = 8192;

export type ClientMessage =
  | { type: 'PING'; ts?: number }
  | { type: 'ANSWER'; questionId: string; selectedOption: number; clientTimeMs?: number }
  | { type: 'ADVANCE'; questionIndex: number }
  | { type: 'END' };

export type ServerMessage =
  | { type: 'PONG'; serverTs: number; clientTs?: number }
  | {
      type: 'STATE_SNAPSHOT';
      battleId: string;
      status: 'waiting' | 'live' | 'paused' | 'finished';
      currentQuestionIndex: number;
      currentQuestionId: string | null;
      questionStartAtMs: number | null;
      participantCount: number;
      yourScore: number;
      yourStreak: number;
      yourRank: number | null;
      leaderboard: LeaderboardEntry[];
      serverTs: number;
    }
  | {
      type: 'LEADERBOARD_DELTA';
      battleId: string;
      participantCount: number;
      entries: LeaderboardEntry[];
      yourRank: number | null;
      serverTs: number;
    }
  | {
      type: 'ACK';
      questionId: string;
      accepted: boolean;
      duplicate?: boolean;
      reason?: string;
      scoreDelta?: number;
      totalScore?: number;
      streak?: number;
      yourRank?: number | null;
    }
  | {
      type: 'QUESTION_ADVANCED';
      currentQuestionIndex: number;
      currentQuestionId: string | null;
      questionStartAtMs: number;
      status?: 'live' | 'paused';
    }
  | { type: 'BATTLE_PAUSED'; battleId: string; pausedAtMs: number; serverTs: number }
  | {
      type: 'BATTLE_RESUMED';
      battleId: string;
      currentQuestionIndex: number;
      currentQuestionId: string | null;
      questionStartAtMs: number | null;
      pausedMs: number;
      serverTs: number;
    }
  | { type: 'BATTLE_ENDED'; battleId: string; flushed: boolean; serverTs: number }
  | { type: 'SESSION_SUPERSEDED'; reason: string }
  | { type: 'ERROR'; code: string; message: string };

export function parseClientMessage(raw: string): { ok: true; message: ClientMessage } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Non-string frame rejected' };
  }
  const byteLen = new TextEncoder().encode(raw).byteLength;
  if (byteLen > MAX_CLIENT_FRAME_BYTES) {
    return { ok: false, error: `Frame exceeds ${MAX_CLIENT_FRAME_BYTES} byte limit` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Malformed JSON payload' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Expected JSON object frame' };
  }

  const obj = parsed as Record<string, unknown>;
  const type = obj.type;

  if (type === 'PING') {
    const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : undefined;
    return { ok: true, message: ts !== undefined ? { type: 'PING', ts } : { type: 'PING' } };
  }

  if (type === 'ANSWER') {
    const questionId = typeof obj.questionId === 'string' ? obj.questionId.trim() : '';
    const selectedOption = obj.selectedOption;
    if (!questionId || questionId.length > 128) {
      return { ok: false, error: 'Invalid questionId' };
    }
    if (
      typeof selectedOption !== 'number' ||
      !Number.isInteger(selectedOption) ||
      selectedOption < 0 ||
      selectedOption > 10
    ) {
      return { ok: false, error: 'Invalid selectedOption' };
    }
    const clientTimeMs =
      typeof obj.clientTimeMs === 'number' && Number.isFinite(obj.clientTimeMs)
        ? Math.floor(obj.clientTimeMs)
        : undefined;
    return {
      ok: true,
      message: {
        type: 'ANSWER',
        questionId,
        selectedOption,
        ...(clientTimeMs !== undefined ? { clientTimeMs } : {}),
      },
    };
  }

  if (type === 'ADVANCE') {
    const questionIndex = obj.questionIndex;
    if (
      typeof questionIndex !== 'number' ||
      !Number.isInteger(questionIndex) ||
      questionIndex < 0 ||
      questionIndex > 500
    ) {
      return { ok: false, error: 'Invalid questionIndex' };
    }
    return { ok: true, message: { type: 'ADVANCE', questionIndex } };
  }

  if (type === 'END') {
    return { ok: true, message: { type: 'END' } };
  }

  return { ok: false, error: 'Unsupported message type' };
}
