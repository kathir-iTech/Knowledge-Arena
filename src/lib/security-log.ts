import * as nextServer from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import { COLLECTIONS } from '@/lib/constants';

export type SecurityEventType =
  | 'login_success'
  | 'login_failed'
  | 'logout'
  | 'invalid_token'
  | 'unauthorized_access'
  | 'session_replaced'
  | 'duplicate_session'
  | 'suspicious_reconnect'
  | 'battle_join_denied'
  | 'rate_limited'
  | 'behavioral_anomaly'
  | 'security_violation';

const DIRECT_SECURITY_EVENT_SET = new Set<string>([
  'login_success',
  'login_failed',
  'logout',
  'invalid_token',
  'unauthorized_access',
  'session_replaced',
  'duplicate_session',
  'suspicious_reconnect',
  'battle_join_denied',
  'rate_limited',
  'behavioral_anomaly',
  'security_violation',
]);

export interface SecurityEventEntry {
  event: SecurityEventType;
  actor: string;
  actorRole?: string;
  target?: string;
  detail?: string;
  metadata?: Record<string, unknown>;
}

export const SECURITY_LOG_WRITE_TIMEOUT_MS = 4000;

const eventThrottle = new Map<string, number>();
const THROTTLE_WINDOW_MS = 60_000;

function pruneThrottleMap(map: Map<string, number>, now: number): void {
  if (map.size <= 5000) return;
  for (const [k, t] of map) {
    if (now - t > THROTTLE_WINDOW_MS) map.delete(k);
  }
}

export function resetSecurityLogThrottleForTest(): void {
  eventThrottle.clear();
}

export function formatSecurityLogError(err: unknown): string {
  if (err instanceof Error) {
    return err.message.replace(/\s+/g, ' ').trim().slice(0, 200) || err.name;
  }
  if (
    err &&
    typeof err === 'object' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    return (err as { message: string }).message.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Unknown error';
  }
  return String(err).replace(/\s+/g, ' ').trim().slice(0, 200) || 'Unknown error';
}

function extractErrorText(err: { message?: unknown; details?: unknown }): string {
  const msg = typeof err.message === 'string' ? err.message : '';
  const details = typeof err.details === 'string' ? err.details : '';
  return `${msg} ${details}`;
}

export function isDeadlineExceededError(err: unknown): boolean {
  if (typeof err === 'string') {
    return /DEADLINE_EXCEEDED|deadline exceeded|ETIMEDOUT|timed out/i.test(err);
  }
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; details?: unknown };
  if (
    e.code === 4 ||
    e.code === 'DEADLINE_EXCEEDED' ||
    e.code === 'deadline-exceeded' ||
    e.code === 'ETIMEDOUT'
  ) {
    return true;
  }
  return /DEADLINE_EXCEEDED|deadline exceeded|ETIMEDOUT|timed out/i.test(extractErrorText(e));
}

export function isTransientSecurityLogError(err: unknown): boolean {
  if (isDeadlineExceededError(err)) return true;
  if (typeof err === 'string') {
    return /UNAVAILABLE|ABORTED|RESOURCE_EXHAUSTED|ECONNRESET|ECONNREFUSED/i.test(err);
  }
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown; details?: unknown };
  if (
    e.code === 14 ||
    e.code === 10 ||
    e.code === 8 ||
    e.code === 'UNAVAILABLE' ||
    e.code === 'unavailable' ||
    e.code === 'ABORTED' ||
    e.code === 'aborted' ||
    e.code === 'RESOURCE_EXHAUSTED' ||
    e.code === 'ECONNRESET' ||
    e.code === 'ECONNREFUSED'
  ) {
    return true;
  }
  return /UNAVAILABLE|ABORTED|RESOURCE_EXHAUSTED|ECONNRESET|ECONNREFUSED/i.test(extractErrorText(e));
}

/** Bounds fire-and-forget Firestore writes so stalled RPCs fail fast without leaking timers or unhandled rejections. */
export function withWriteTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number = SECURITY_LOG_WRITE_TIMEOUT_MS,
): Promise<T> {
  const boundedMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : SECURITY_LOG_WRITE_TIMEOUT_MS;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`DEADLINE_EXCEEDED: security_log write timed out after ${boundedMs}ms`));
    }, boundedMs);

    Promise.resolve(operation).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function dispatchSIEM(event: {
  type: string;
  actor?: string | null;
  detail?: string | null;
  metadata?: Record<string, unknown> | null;
}): void {
  // R2-39 fire-and-forget import (never awaited in request path by convention).
  // Dynamic import avoids a hard dep cycle with lib/siem in hot paths.
  void import('@/lib/siem')
    .then((m) =>
      m.dispatchSIEM({
        type: event.type,
        actor: event.actor ?? 'anonymous',
        detail: event.detail ?? null,
        metadata: event.metadata ?? null,
        createdAt: Date.now(),
      }),
    )
    .catch(() => {});
}

export async function recordSecurityEvent(
  entry: SecurityEventEntry,
  options?: { timeoutMs?: number },
): Promise<void> {
  const actor = entry.actor || 'anonymous';
  try {
    dispatchSIEM({
      type: entry.event,
      actor,
      detail: entry.detail ?? null,
      metadata: entry.metadata ?? null,
    });
  } catch {
    // Non-blocking SIEM dispatch
  }

  try {
    await withWriteTimeout(
      getAdminDb().collection(COLLECTIONS.SECURITY_LOGS).add({
        event: entry.event,
        actor,
        actorRole: entry.actorRole ?? null,
        target: entry.target ?? null,
        detail: entry.detail ?? null,
        metadata: entry.metadata ?? null,
        timestamp: Date.now(),
        createdAt: Timestamp.now(),
      }),
      options?.timeoutMs,
    );
  } catch (err) {
    const concise = formatSecurityLogError(err);
    if (isTransientSecurityLogError(err)) {
      console.warn(`[SecurityLog] transient write failure (${entry.event}): ${concise}`);
    } else {
      console.error(`[SecurityLog] write failed (${entry.event}): ${concise}`);
    }
  }
}

export function logSecurityEventThrottled(key: string, entry: SecurityEventEntry): void {
  const now = Date.now();
  const last = eventThrottle.get(key);
  if (last && now - last < THROTTLE_WINDOW_MS) return;
  eventThrottle.set(key, now);
  pruneThrottleMap(eventThrottle, now);
  const flush = () =>
    recordSecurityEvent(entry).catch((err) => {
      console.warn(`[SecurityLog] fire-and-forget write failed: ${formatSecurityLogError(err)}`);
    });
  const maybeAfter = (nextServer as { after?: (task: () => unknown) => void }).after;
  if (typeof maybeAfter === 'function') {
    try {
      maybeAfter(flush);
      return;
    } catch {
      // Outside Next.js request scope (e.g., CLI scripts or unit tests)
    }
  }
  void flush();
}

export function logAuthFailure(
  key: string,
  detail: string,
  event: SecurityEventType = 'invalid_token',
  actor = 'anonymous',
  actorRole?: string,
): void {
  logSecurityEventThrottled(`${event}:${key}`, {
    event,
    actor,
    actorRole,
    detail,
  });
}

export function logSecurityViolation(
  actor: string,
  kind: string,
  detail: string,
  metadata?: Record<string, unknown>,
): void {
  const mappedEvent: SecurityEventType = DIRECT_SECURITY_EVENT_SET.has(kind)
    ? (kind as SecurityEventType)
    : 'security_violation';
  logSecurityEventThrottled(`${mappedEvent}:${actor}:${kind}`, {
    event: mappedEvent,
    actor: actor || 'anonymous',
    detail: mappedEvent === 'security_violation' ? `${kind}: ${detail}` : detail,
    metadata,
  });
}
