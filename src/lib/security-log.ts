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

const eventThrottle = new Map<string, number>();
const THROTTLE_WINDOW_MS = 60_000;

function pruneThrottleMap(map: Map<string, number>, now: number): void {
  if (map.size <= 5000) return;
  for (const [k, t] of map) {
    if (now - t > THROTTLE_WINDOW_MS) map.delete(k);
  }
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

export async function recordSecurityEvent(entry: SecurityEventEntry): Promise<void> {
  const actor = entry.actor || 'anonymous';
  dispatchSIEM({
    type: entry.event,
    actor,
    detail: entry.detail ?? null,
    metadata: entry.metadata ?? null,
  });

  try {
    await getAdminDb().collection(COLLECTIONS.SECURITY_LOGS).add({
      event: entry.event,
      actor,
      actorRole: entry.actorRole ?? null,
      target: entry.target ?? null,
      detail: entry.detail ?? null,
      metadata: entry.metadata ?? null,
      timestamp: Date.now(),
      createdAt: Timestamp.now(),
    });
  } catch (err) {
    console.error('[SecurityLog] write failed:', err);
  }
}

export function logSecurityEventThrottled(key: string, entry: SecurityEventEntry): void {
  const now = Date.now();
  const last = eventThrottle.get(key);
  if (last && now - last < THROTTLE_WINDOW_MS) return;
  eventThrottle.set(key, now);
  pruneThrottleMap(eventThrottle, now);
  void recordSecurityEvent(entry);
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
