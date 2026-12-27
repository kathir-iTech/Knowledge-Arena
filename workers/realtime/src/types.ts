export interface SqlCursor {
  toArray(): Array<Record<string, unknown>>;
  one(): Record<string, unknown>;
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: unknown[]): SqlCursor;
}

export interface DurableObjectStorageLike {
  sql: SqlStorageLike;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

export interface HibernatableWebSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
  acceptWebSocket(ws: HibernatableWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): HibernatableWebSocket[];
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
}

export interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface WorkerEnv {
  BATTLE_ROOM: DurableObjectNamespaceLike;
  FIREBASE_PROJECT_ID: string;
  ALLOWED_ORIGINS: string;
  INTERNAL_SYNC_SECRET?: string;
  FIREBASE_CLIENT_EMAIL?: string;
  FIREBASE_PRIVATE_KEY?: string;
  DEV_ALLOW_LOCALHOST?: string;
}

export interface SocketAttachment {
  uid: string;
  displayName: string;
  email?: string | null;
  role: 'commander' | 'gladiator' | 'executive';
  sessionNonce: string;
  connectedAtMs: number;
}

export interface RoomQuestion {
  id: string;
  correctOptionIndex: number;
  timerSeconds: number;
}

export interface RoomScoringConfig {
  scoreMax: number;
  scoreMin: number;
  wrongPenalty: number;
  timeDecay: boolean;
  streakMultiplier: number;
  timeLimitSeconds: number;
}

export interface RoomInitPayload {
  battleId: string;
  title: string;
  creatorUid: string;
  questions: RoomQuestion[];
  scoring: RoomScoringConfig;
  currentQuestionIndex?: number;
  questionStartAtMs?: number | null;
  status?: 'waiting' | 'live' | 'paused' | 'finished';
  allowedDomains?: string[];
  targetUid?: string | null;
  blockedUids?: string[];
  allowLateJoin?: boolean;
  maxParticipants?: number | null;
}

export interface RoomAdvancePayload {
  questionIndex?: number;
  questionStartAtMs?: number;
  status?: 'live' | 'paused';
  actorUid?: string;
  actorRole?: 'commander' | 'gladiator' | 'executive';
}

export interface RoomPausePayload {
  pausedAtMs?: number;
  actorUid?: string;
  actorRole?: 'commander' | 'gladiator' | 'executive';
}

export interface RoomResumePayload {
  pausedMs?: number;
  questionStartAtMs?: number;
  actorUid?: string;
  actorRole?: 'commander' | 'gladiator' | 'executive';
}

export interface RoomEndPayload {
  reason?: string;
  actorUid?: string;
  actorRole?: 'commander' | 'gladiator' | 'executive';
}

export interface RoomBlockPayload {
  uid: string;
  blocked?: boolean;
  reason?: string;
  actorUid?: string;
  actorRole?: 'commander' | 'gladiator' | 'executive';
}

export interface LeaderboardEntry {
  uid: string;
  name: string;
  score: number;
  streak: number;
  rank: number;
}
