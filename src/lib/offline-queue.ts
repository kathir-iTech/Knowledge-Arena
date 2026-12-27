/**
 * Per-question offline submission queue backed by a Storage-compatible store
 * (sessionStorage in the browser). Keeps answers isolated per question ID with
 * TTL pruning so one failed request cannot overwrite or stall another.
 */

export const OFFLINE_QUEUE_TTL_MS = 5 * 60 * 1000;
export const MAX_OFFLINE_QUEUE_ENTRIES = 50;
export const OFFLINE_QUEUE_BACKOFF_BASE_MS = 3_000;
export const OFFLINE_QUEUE_BACKOFF_MAX_MS = 30_000;
export const MAX_OFFLINE_AUTO_RETRIES = 5;

export function offlineRetryDelayMs(attempts: number): number {
  const safeAttempts = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 0;
  return Math.min(
    OFFLINE_QUEUE_BACKOFF_MAX_MS,
    OFFLINE_QUEUE_BACKOFF_BASE_MS * (2 ** Math.min(safeAttempts, 4)),
  );
}

export interface QueuedSubmission {
  questionId: string;
  canonicalOption: number;
  savedAt: number;
  attempts: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function offlineQueueKey(quizId: string, userId: string): string {
  return `quorena_pending_submit_${quizId}_${userId}`;
}

export function isQueueableNetworkError(err: unknown, isOnline?: boolean): boolean {
  if (isOnline === false) return true;
  if (typeof isOnline === 'undefined' && typeof navigator !== 'undefined' && navigator.onLine === false) {
    return true;
  }
  if (!err) return false;
  if (err instanceof TypeError) return true;
  const e = err as { name?: unknown; message?: unknown };
  const name = typeof e.name === 'string' ? e.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const msg = typeof e.message === 'string' ? e.message : '';
  return /network|failed to fetch|load failed|timeout|timed out|aborted|offline/i.test(msg);
}

function isValidQueuedSubmission(value: unknown, expectedKey: string): value is QueuedSubmission {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const qid = typeof v.questionId === 'string' && v.questionId.trim() ? v.questionId.trim() : expectedKey;
  return (
    qid.length > 0 &&
    typeof v.canonicalOption === 'number' &&
    Number.isInteger(v.canonicalOption) &&
    v.canonicalOption >= 0 &&
    typeof v.savedAt === 'number' &&
    Number.isFinite(v.savedAt) &&
    v.savedAt > 0
  );
}

function pruneMap(
  raw: Record<string, unknown>,
  nowMs: number,
  ttlMs: number,
): Record<string, QueuedSubmission> {
  const fresh: QueuedSubmission[] = [];
  for (const [k, v] of Object.entries(raw)) {
    if (!isValidQueuedSubmission(v, k)) continue;
    const questionId =
      typeof (v as unknown as Record<string, unknown>).questionId === 'string' &&
      (v as QueuedSubmission).questionId.trim()
        ? (v as QueuedSubmission).questionId.trim()
        : k;
    if (nowMs - v.savedAt > ttlMs) continue;
    // Guard against wildly future-dated clock corruption beyond TTL.
    if (v.savedAt - nowMs > ttlMs) continue;
    const attempts =
      typeof v.attempts === 'number' && Number.isFinite(v.attempts) && v.attempts >= 0
        ? Math.floor(v.attempts)
        : 0;
    fresh.push({
      questionId,
      canonicalOption: v.canonicalOption,
      savedAt: v.savedAt,
      attempts,
    });
  }

  fresh.sort((a, b) => a.savedAt - b.savedAt);
  const kept = fresh.length > MAX_OFFLINE_QUEUE_ENTRIES
    ? fresh.slice(fresh.length - MAX_OFFLINE_QUEUE_ENTRIES)
    : fresh;

  const out: Record<string, QueuedSubmission> = {};
  for (const entry of kept) {
    out[entry.questionId] = entry;
  }
  return out;
}

export function readOfflineQueue(
  storage: StorageLike | null | undefined,
  key: string,
  nowMs: number = Date.now(),
  ttlMs: number = OFFLINE_QUEUE_TTL_MS,
): Record<string, QueuedSubmission> {
  if (!storage || !key) return {};
  let rawText: string | null = null;
  try {
    rawText = storage.getItem(key);
  } catch {
    return {};
  }
  if (!rawText) return {};
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      try { storage.removeItem(key); } catch {}
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    // Legacy single-entry format support: { qId, canonicalOption, savedAt }
    if (typeof obj.qId === 'string' && typeof obj.canonicalOption === 'number') {
      const legacyEntry: QueuedSubmission = {
        questionId: obj.qId,
        canonicalOption: obj.canonicalOption,
        savedAt: typeof obj.savedAt === 'number' && Number.isFinite(obj.savedAt) ? obj.savedAt : nowMs,
        attempts: 0,
      };
      return pruneMap({ [legacyEntry.questionId]: legacyEntry }, nowMs, ttlMs);
    }
    const pruned = pruneMap(obj, nowMs, ttlMs);
    if (Object.keys(pruned).length !== Object.keys(obj).length) {
      writeOfflineQueue(storage, key, pruned);
    }
    return pruned;
  } catch {
    try { storage.removeItem(key); } catch {}
    return {};
  }
}

function writeOfflineQueue(
  storage: StorageLike,
  key: string,
  map: Record<string, QueuedSubmission>,
): void {
  try {
    if (Object.keys(map).length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(map));
    }
  } catch {
    // Ignore storage quota or private-mode security errors cleanly.
  }
}

export function enqueueOfflineAnswer(
  storage: StorageLike | null | undefined,
  key: string,
  questionId: string,
  canonicalOption: number,
  nowMs: number = Date.now(),
  ttlMs: number = OFFLINE_QUEUE_TTL_MS,
): Record<string, QueuedSubmission> {
  if (!storage || !key || !questionId) return {};
  const map = readOfflineQueue(storage, key, nowMs, ttlMs);
  map[questionId] = {
    questionId,
    canonicalOption,
    savedAt: nowMs,
    attempts: map[questionId]?.attempts ?? 0,
  };
  const pruned = pruneMap(map, nowMs, ttlMs);
  writeOfflineQueue(storage, key, pruned);
  return pruned;
}

export function getOfflineAnswer(
  storage: StorageLike | null | undefined,
  key: string,
  questionId: string,
  nowMs: number = Date.now(),
  ttlMs: number = OFFLINE_QUEUE_TTL_MS,
): QueuedSubmission | null {
  if (!storage || !key || !questionId) return null;
  const map = readOfflineQueue(storage, key, nowMs, ttlMs);
  return map[questionId] ?? null;
}

export function removeOfflineAnswer(
  storage: StorageLike | null | undefined,
  key: string,
  questionId: string,
  nowMs: number = Date.now(),
  ttlMs: number = OFFLINE_QUEUE_TTL_MS,
): Record<string, QueuedSubmission> {
  if (!storage || !key || !questionId) return {};
  const map = readOfflineQueue(storage, key, nowMs, ttlMs);
  if (questionId in map) {
    delete map[questionId];
    writeOfflineQueue(storage, key, map);
  }
  return map;
}

export function recordOfflineRetryAttempt(
  storage: StorageLike | null | undefined,
  key: string,
  questionId: string,
  nowMs: number = Date.now(),
  ttlMs: number = OFFLINE_QUEUE_TTL_MS,
): QueuedSubmission | null {
  if (!storage || !key || !questionId) return null;
  const map = readOfflineQueue(storage, key, nowMs, ttlMs);
  const existing = map[questionId];
  if (!existing) return null;
  const updated: QueuedSubmission = {
    ...existing,
    attempts: existing.attempts + 1,
  };
  map[questionId] = updated;
  writeOfflineQueue(storage, key, map);
  return updated;
}

/**
 * One-time migration from pre-Batch-2 single-entry `localStorage` queue into
 * the per-question `sessionStorage` map. Preserves newer entries already
 * present in `sessionStorage` and clears the legacy `localStorage` key.
 */
export function migrateLegacyLocalStorageQueue(
  legacyStorage: StorageLike | null | undefined,
  targetStorage: StorageLike | null | undefined,
  key: string,
  nowMs: number = Date.now(),
  ttlMs: number = OFFLINE_QUEUE_TTL_MS,
): Record<string, QueuedSubmission> {
  if (!targetStorage || !key) return {};
  const target = readOfflineQueue(targetStorage, key, nowMs, ttlMs);
  if (!legacyStorage) return target;

  let rawLegacy: string | null = null;
  try {
    rawLegacy = legacyStorage.getItem(key);
  } catch {
    return target;
  }
  if (!rawLegacy) return target;

  const legacy = readOfflineQueue(legacyStorage, key, nowMs, ttlMs);
  let changed = false;
  for (const [qId, entry] of Object.entries(legacy)) {
    const existing = target[qId];
    if (!existing || entry.savedAt > existing.savedAt) {
      target[qId] = entry;
      changed = true;
    }
  }
  if (changed) {
    writeOfflineQueue(targetStorage, key, pruneMap(target, nowMs, ttlMs));
  }
  try {
    legacyStorage.removeItem(key);
  } catch {
    // Ignore storage removal errors cleanly.
  }
  return target;
}
