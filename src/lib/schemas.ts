import type { BattleMode } from './constants';

export interface QuestionDoc {
  id: string;
  text: string;
  options: string[];
  timer: number;
  sort_index: number;
}

export interface StartConfig {
  require_all_ready?: boolean;
  adaptive_cat?: boolean;
  squads_enabled?: boolean;
}

export interface ScoringConfig {
  score_max?: number;
  score_min?: number;
  wrong_penalty?: number;
  skip_penalty?: number;
  time_decay?: boolean;
}

export interface LeaderboardSnapshotEntry {
  user_id: string;
  name?: string;
  avatar?: string;
  score: number;
  status: 'playing' | 'finished' | 'blocked' | 'flagged';
  rank: number;
}

export interface LeaderboardSnapshot {
  entries: LeaderboardSnapshotEntry[];
  total: number;
  avgScore: number;
  maxScore: number;
  updatedAt: number;
}

export interface ValidatedQuiz {
  id: string;
  title: string;
  status: 'waiting' | 'ready' | 'starting' | 'live' | 'paused' | 'finished' | 'archived' | 'abandoned';
  created_by: string;
  participantCount?: number;
  leaderboard_snapshot?: LeaderboardSnapshot;
  current_question_index?: number;
  question_count?: number;
  question_start_at?: number | null;
  created_at?: number;
  archived?: boolean;
  commanderLastSeen?: unknown;
  battle_mode?: BattleMode;
  start_config?: StartConfig;
  // Phase 94: scoring_config and quiz-level skipped_question_ids moved to the
  // gated quizzes/{quizId}/config/settings document. The optional fields below
  // are kept for reading LEGACY data still carrying them on the parent doc;
  // new arenas never expose them here.
  scoring_config?: ScoringConfig;
  paused_at?: number | null;
  paused_ms?: number;
  started_at?: number | null;
  ended_at?: number | null;
  // Phase 115B: set when a zombie-battle sweep marks a live arena 'abandoned'.
  abandoned_at?: number | null;
  skipped_question_ids?: string[];
  owner_transferred_at?: number | null;
  questions_updated_at?: number | null;
  questions_updated_by?: string | null;
}

export interface ValidatedParticipant {
  user_id: string;
  status: 'playing' | 'finished' | 'blocked' | 'flagged';
  score: number;
  name?: string;
  avatar?: string;
  violations_count?: number;
  lastSeen?: unknown;
  ready?: boolean;
  session_token?: string;
  current_question_index?: number;
  question_start_at?: number | null;
  question_order?: string[];
  option_shuffle?: Record<string, number[]>;
  answered_question_ids?: string[];
  skipped_question_ids?: string[];
  timed_out_question_ids?: string[];
  reconnect_count?: number;
  suspicious_reconnects?: number;
  last_reconnected_at?: number | null;
  finished_at?: number | null;
  squad_id?: string | null;
  squad_name?: string | null;
  cat_theta?: number | null;
  adaptive_correct_count?: number;
  anomaly_score?: number;
  anomaly_flags_count?: number;
}
