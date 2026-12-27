export type IntegrityEventType =
  | 'HIDDEN_START'
  | 'HIDDEN_END'
  | 'PAGE_HIDE'
  | 'RECONNECT_SAME_NONCE'
  | 'SESSION_SUPERSEDED';

export type IntegrityStatus =
  | 'ACTIVE'
  | 'REVIEW_YELLOW'
  | 'HIGH_RISK_RED'
  | 'COMMANDER_INVALIDATED';

export interface IntegrityEventRecord {
  type: IntegrityEventType;
  atMs: number;
  durationMs?: number;
  pointsDelta: number;
  scoreAfter: number;
  statusAfter: IntegrityStatus;
  cooledDown?: boolean;
  frozenByOutage?: boolean;
  questionId?: string | null;
  detail?: string | null;
}

export interface IntegrityState {
  riskScore: number;
  status: IntegrityStatus;
  lastScoredAtMs: number | null;
  hiddenAtMs: number | null;
  events: IntegrityEventRecord[];
}

export interface IntegrityTransitionInput {
  type: IntegrityEventType;
  nowMs: number;
  disconnectGapMs?: number;
  outageGuardActive?: boolean;
  questionId?: string | null;
  detail?: string | null;
}

export interface IntegrityTransitionResult {
  state: IntegrityState;
  event: IntegrityEventRecord;
  pointsDelta: number;
  cooledDown: boolean;
  frozenByOutage: boolean;
  statusChanged: boolean;
}

export interface OutageEventEntry {
  uid: string;
  atMs: number;
}

export interface OutageGuardInput {
  affectedUniqueUidsInLast10s: number;
  totalActiveParticipants: number;
  nowMs: number;
  outageUntilMs: number | null;
}

export interface OutageGuardResult {
  active: boolean;
  newlyActivated: boolean;
  outageUntilMs: number | null;
  thresholdCount: number;
}

export const INTEGRITY_COOLDOWN_MS = 30_000;
export const INTEGRITY_HIDDEN_SHORT_MS = 5_000;
export const INTEGRITY_HIDDEN_LONG_MS = 15_000;
export const INTEGRITY_RECONNECT_GAP_MS = 12_000;
export const INTEGRITY_REVIEW_THRESHOLD = 4;
export const INTEGRITY_HIGH_RISK_THRESHOLD = 6;
export const INTEGRITY_MAX_EVENTS = 50;

export const OUTAGE_WINDOW_MS = 10_000;
export const OUTAGE_DURATION_MS = 60_000;
export const OUTAGE_FRACTION_THRESHOLD = 0.1;
export const OUTAGE_MAX_TRACKED_ENTRIES = 500;

const VALID_EVENT_TYPES = new Set<string>([
  'HIDDEN_START',
  'HIDDEN_END',
  'PAGE_HIDE',
  'RECONNECT_SAME_NONCE',
  'SESSION_SUPERSEDED',
]);

const VALID_STATUSES = new Set<string>([
  'ACTIVE',
  'REVIEW_YELLOW',
  'HIGH_RISK_RED',
  'COMMANDER_INVALIDATED',
]);

const STATUS_RANK: Record<IntegrityStatus, number> = {
  ACTIVE: 0,
  REVIEW_YELLOW: 1,
  HIGH_RISK_RED: 2,
  COMMANDER_INVALIDATED: 3,
};

export function isIntegrityEventType(value: unknown): value is IntegrityEventType {
  return typeof value === 'string' && VALID_EVENT_TYPES.has(value);
}

export function createInitialIntegrityState(): IntegrityState {
  return {
    riskScore: 0,
    status: 'ACTIVE',
    lastScoredAtMs: null,
    hiddenAtMs: null,
    events: [],
  };
}

function asFiniteNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function normalizeIntegrityState(raw: unknown): IntegrityState {
  if (!raw || typeof raw !== 'object') {
    return createInitialIntegrityState();
  }
  const obj = raw as Record<string, unknown>;
  const rawScore = asFiniteNumberOrNull(obj.riskScore);
  const riskScore = rawScore !== null && rawScore > 0 ? Math.floor(rawScore) : 0;
  const rawStatus = typeof obj.status === 'string' && VALID_STATUSES.has(obj.status)
    ? (obj.status as IntegrityStatus)
    : 'ACTIVE';
  const status = deriveIntegrityStatus(riskScore, rawStatus);
  // Keep null when unset; never coerce to 0 or early events at low timestamps get swallowed.
  const lastScoredAtMs = asFiniteNumberOrNull(obj.lastScoredAtMs);
  const hiddenAtMs = asFiniteNumberOrNull(obj.hiddenAtMs);
  const rawEvents = Array.isArray(obj.events) ? obj.events : [];
  const events: IntegrityEventRecord[] = rawEvents
    .filter((entry): entry is IntegrityEventRecord => {
      if (!entry || typeof entry !== 'object') return false;
      const e = entry as Record<string, unknown>;
      return isIntegrityEventType(e.type) && typeof e.atMs === 'number' && Number.isFinite(e.atMs);
    })
    .slice(-INTEGRITY_MAX_EVENTS);

  return {
    riskScore,
    status,
    lastScoredAtMs,
    hiddenAtMs,
    events,
  };
}

export function deriveIntegrityStatus(
  riskScore: number,
  currentStatus: IntegrityStatus = 'ACTIVE',
): IntegrityStatus {
  if (currentStatus === 'COMMANDER_INVALIDATED') {
    return 'COMMANDER_INVALIDATED';
  }
  const thresholdStatus: IntegrityStatus =
    riskScore >= INTEGRITY_HIGH_RISK_THRESHOLD
      ? 'HIGH_RISK_RED'
      : riskScore >= INTEGRITY_REVIEW_THRESHOLD
        ? 'REVIEW_YELLOW'
        : 'ACTIVE';
  return STATUS_RANK[thresholdStatus] >= STATUS_RANK[currentStatus]
    ? thresholdStatus
    : currentStatus;
}

export function applyIntegrityEvent(
  current: IntegrityState,
  input: IntegrityTransitionInput,
): IntegrityTransitionResult {
  const nowMs = Number.isFinite(input.nowMs) ? Math.floor(input.nowMs) : Date.now();
  const base = normalizeIntegrityState(current);
  let nextHiddenAtMs = base.hiddenAtMs;
  let durationMs: number | undefined;
  let rawPoints = 0;

  switch (input.type) {
    case 'HIDDEN_START': {
      nextHiddenAtMs = nowMs;
      break;
    }
    case 'PAGE_HIDE': {
      nextHiddenAtMs = base.hiddenAtMs !== null ? base.hiddenAtMs : nowMs;
      break;
    }
    case 'HIDDEN_END': {
      if (base.hiddenAtMs !== null) {
        durationMs = Math.max(0, nowMs - base.hiddenAtMs);
        if (durationMs > INTEGRITY_HIDDEN_LONG_MS) {
          rawPoints = 3;
        } else if (durationMs > INTEGRITY_HIDDEN_SHORT_MS) {
          rawPoints = 2;
        }
      }
      nextHiddenAtMs = null;
      break;
    }
    case 'RECONNECT_SAME_NONCE': {
      const gap =
        typeof input.disconnectGapMs === 'number' && Number.isFinite(input.disconnectGapMs)
          ? Math.max(0, Math.floor(input.disconnectGapMs))
          : 0;
      durationMs = gap;
      if (gap > INTEGRITY_RECONNECT_GAP_MS) {
        rawPoints = 3;
      }
      nextHiddenAtMs = null;
      break;
    }
    case 'SESSION_SUPERSEDED': {
      rawPoints = 3;
      break;
    }
  }

  let pointsDelta = 0;
  let cooledDown = false;
  let frozenByOutage = false;
  let nextLastScoredAtMs = base.lastScoredAtMs;

  if (rawPoints > 0) {
    if (input.outageGuardActive) {
      frozenByOutage = true;
    } else if (
      base.lastScoredAtMs !== null &&
      nowMs - base.lastScoredAtMs < INTEGRITY_COOLDOWN_MS
    ) {
      cooledDown = true;
    } else {
      pointsDelta = rawPoints;
      nextLastScoredAtMs = nowMs;
    }
  }

  const nextRiskScore = base.riskScore + pointsDelta;
  const nextStatus = deriveIntegrityStatus(nextRiskScore, base.status);

  const event: IntegrityEventRecord = {
    type: input.type,
    atMs: nowMs,
    ...(durationMs !== undefined ? { durationMs } : {}),
    pointsDelta,
    scoreAfter: nextRiskScore,
    statusAfter: nextStatus,
    ...(cooledDown ? { cooledDown: true } : {}),
    ...(frozenByOutage ? { frozenByOutage: true } : {}),
    ...(input.questionId ? { questionId: input.questionId } : {}),
    ...(input.detail ? { detail: input.detail.slice(0, 160) } : {}),
  };

  const nextEvents = [...base.events, event].slice(-INTEGRITY_MAX_EVENTS);
  const nextState: IntegrityState = {
    riskScore: nextRiskScore,
    status: nextStatus,
    lastScoredAtMs: nextLastScoredAtMs,
    hiddenAtMs: nextHiddenAtMs,
    events: nextEvents,
  };

  return {
    state: nextState,
    event,
    pointsDelta,
    cooledDown,
    frozenByOutage,
    statusChanged: nextStatus !== base.status,
  };
}

export function shouldActivateOutageGuard(input: OutageGuardInput): OutageGuardResult {
  const nowMs = Number.isFinite(input.nowMs) ? Math.floor(input.nowMs) : Date.now();
  const total = Math.max(0, Math.floor(Number.isFinite(input.totalActiveParticipants) ? input.totalActiveParticipants : 0));
  const affected = Math.max(0, Math.floor(Number.isFinite(input.affectedUniqueUidsInLast10s) ? input.affectedUniqueUidsInLast10s : 0));
  const currentUntil = asFiniteNumberOrNull(input.outageUntilMs);
  const thresholdCount =
    total < 2
      ? Number.POSITIVE_INFINITY
      : Math.max(2, Math.ceil(total * OUTAGE_FRACTION_THRESHOLD));

  if (currentUntil !== null && currentUntil > nowMs) {
    return {
      active: true,
      newlyActivated: false,
      outageUntilMs: currentUntil,
      thresholdCount,
    };
  }

  if (total >= 2 && affected >= thresholdCount) {
    return {
      active: true,
      newlyActivated: true,
      outageUntilMs: nowMs + OUTAGE_DURATION_MS,
      thresholdCount,
    };
  }

  return {
    active: false,
    newlyActivated: false,
    outageUntilMs: null,
    thresholdCount,
  };
}

export function updateOutageEventWindow(
  rawEntries: unknown,
  uid: string,
  nowMs: number,
  windowMs: number = OUTAGE_WINDOW_MS,
): OutageEventEntry[] {
  const cutoff = nowMs - windowMs;
  const byUid = new Map<string, number>();

  if (Array.isArray(rawEntries)) {
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as Record<string, unknown>;
      if (typeof entry.uid !== 'string' || !entry.uid) continue;
      if (typeof entry.atMs !== 'number' || !Number.isFinite(entry.atMs)) continue;
      if (entry.atMs < cutoff) continue;
      const prev = byUid.get(entry.uid);
      if (prev === undefined || entry.atMs > prev) {
        byUid.set(entry.uid, Math.floor(entry.atMs));
      }
    }
  }

  if (uid) {
    byUid.set(uid, Math.floor(nowMs));
  }

  const out: OutageEventEntry[] = [];
  for (const [entryUid, atMs] of byUid) {
    out.push({ uid: entryUid, atMs });
  }
  out.sort((a, b) => a.atMs - b.atMs);
  return out.length > OUTAGE_MAX_TRACKED_ENTRIES
    ? out.slice(-OUTAGE_MAX_TRACKED_ENTRIES)
    : out;
}
