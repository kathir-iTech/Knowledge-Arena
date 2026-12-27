import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS } from '@/lib/constants';
import { logSecurityEventThrottled } from '@/lib/security-log';

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
  message?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetAt: number;
}

/**
 * Normalizes a rate-limit key into a valid single-segment Firestore document ID.
 * Rejects path traversal (`/`, `..`) and oversized keys that would otherwise throw
 * on `.doc(key)` and silently fail-open.
 */
export function sanitizeRateLimitKey(rawKey: string): string {
  const trimmed = String(rawKey || 'anonymous').trim();
  const safe = trimmed.replace(/[^a-zA-Z0-9:._@-]/g, '_').replace(/\.{2,}/g, '_');
  if (safe.length > 0 && safe.length <= 160 && safe !== '.' && safe !== '..') {
    return safe;
  }
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
  const prefix = safe.slice(0, 80) || 'key';
  return `${prefix}_${digest}`;
}

class FirestoreRateLimiter {
  async check(
    key: string,
    config: RateLimitConfig
  ): Promise<RateLimitResult> {
    const now = Date.now();
    const windowStart = Math.floor(now / config.windowMs) * config.windowMs;
    const windowEnd = windowStart + config.windowMs;
    const docId = sanitizeRateLimitKey(key);
    const db = getAdminDb();
    const ref = db.collection(COLLECTIONS.RATE_LIMITS).doc(docId);

    try {
      const result = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const data = snap.exists ? snap.data() : null;
        const stale = !data || typeof data.windowStart !== 'number' || now >= data.windowStart + config.windowMs;

        if (stale) {
          tx.set(ref, {
            windowStart,
            count: 1,
            expiresAt: windowEnd,
          });
          return {
            allowed: true,
            remaining: config.maxRequests - 1,
            resetAt: windowEnd,
          };
        }

        const count = typeof data.count === 'number' ? data.count : 0;
        if (count >= config.maxRequests) {
          return {
            allowed: false,
            remaining: 0,
            resetAt: data.windowStart + config.windowMs,
          };
        }

        tx.update(ref, {
          count: count + 1,
          expiresAt: windowEnd,
        });
        return {
          allowed: true,
          remaining: config.maxRequests - (count + 1),
          resetAt: windowEnd,
        };
      });

      return result;
    } catch (err) {
      console.warn(`[RateLimiter] Firestore unavailable; failing open for key "${docId}":`, err);
      return { allowed: true, remaining: Infinity, resetAt: 0 };
    }
  }

  async clear(key: string): Promise<void> {
    const docId = sanitizeRateLimitKey(key);
    try {
      await getAdminDb().collection(COLLECTIONS.RATE_LIMITS).doc(docId).delete();
    } catch (err) {
      console.warn(`[RateLimiter] clear failed for key "${docId}":`, err);
    }
  }
}

export const rateLimiter = new FirestoreRateLimiter();

interface MemoryBucket {
  timestamps: number[];
  windowMs: number;
}

export const DEFAULT_MEMORY_RATE_LIMIT_MAX_KEYS = 2000;

/**
 * Bounded in-memory sliding-window rate limiter for non-billing read endpoints.
 * Keeps read traffic off Firestore `rate_limits` transactions while bounding
 * memory growth via expired-bucket sweeping and LRU eviction.
 */
export class BoundedMemoryRateLimiter {
  private readonly buckets = new Map<string, MemoryBucket>();
  private readonly maxKeys: number;

  constructor(maxKeys: number = DEFAULT_MEMORY_RATE_LIMIT_MAX_KEYS) {
    this.maxKeys = Math.max(1, Math.floor(maxKeys));
  }

  get size(): number {
    return this.buckets.size;
  }

  private evictIfNeeded(now: number): void {
    if (this.buckets.size < this.maxKeys) return;
    for (const [k, bucket] of this.buckets.entries()) {
      const latest = bucket.timestamps[bucket.timestamps.length - 1] ?? 0;
      if (bucket.timestamps.length === 0 || now - latest >= bucket.windowMs) {
        this.buckets.delete(k);
      }
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }

  check(
    key: string,
    config: RateLimitConfig,
    now: number = Date.now(),
  ): RateLimitResult {
    const safeKey = sanitizeRateLimitKey(key);
    const windowMs = Math.max(1, Math.floor(config.windowMs));
    const maxRequests = Math.max(1, Math.floor(config.maxRequests));
    const cutoff = now - windowMs;

    const existing = this.buckets.get(safeKey);
    const timestamps = existing ? existing.timestamps.filter(ts => ts > cutoff) : [];

    if (existing) {
      // Refresh LRU insertion order.
      this.buckets.delete(safeKey);
    } else {
      this.evictIfNeeded(now);
    }

    if (timestamps.length >= maxRequests) {
      this.buckets.set(safeKey, { timestamps, windowMs });
      return {
        allowed: false,
        remaining: 0,
        resetAt: timestamps[0] + windowMs,
      };
    }

    timestamps.push(now);
    this.buckets.set(safeKey, { timestamps, windowMs });
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - timestamps.length),
      resetAt: timestamps[0] + windowMs,
    };
  }

  clear(key?: string): void {
    if (key === undefined) {
      this.buckets.clear();
      return;
    }
    this.buckets.delete(sanitizeRateLimitKey(key));
  }
}

export const memoryRateLimiter = new BoundedMemoryRateLimiter();

export const Limits = {
  LOGIN_PER_IP: { maxRequests: 25, windowMs: 60000, message: 'Too many login attempts from this network. Please wait 1 minute.' },
  LOGIN_PER_EMAIL: { maxRequests: 5, windowMs: 60000, message: 'Too many login attempts for this account. Please wait 1 minute.' },
  SIGNUP_PER_IP: { maxRequests: 5, windowMs: 60000, message: 'Too many signup attempts. Please wait 1 minute.' },
  AI_API_PER_USER: { maxRequests: 10, windowMs: 60000, message: 'AI request limit reached (10/min). Please wait.' },
  BATTLE_ACTION_PER_USER: { maxRequests: 30, windowMs: 60000, message: 'Too many battle actions. Please slow down.' },
  SECURITY_LOG_PER_USER: { maxRequests: 10, windowMs: 60000, message: 'Too many security events. Please wait.' },
  AUDIT_WRITE_PER_USER: { maxRequests: 10, windowMs: 60000, message: 'Too many audit writes. Please slow down.' },
  MESSAGE_POST_PER_USER: { maxRequests: 20, windowMs: 60000, message: 'Too many messages. Please slow down.' },
  WRITE_PER_USER: { maxRequests: 15, windowMs: 60000, message: 'Too many operations. Please slow down.' },
  SESSION_SYNC_PER_IP: { maxRequests: 60, windowMs: 60000, message: 'Too many session requests from this network. Please wait 1 minute.' },
  ADMIN_WRITE_PER_IP: { maxRequests: 10, windowMs: 60000, message: 'Too many account operations. Please wait.' },
  EXECUTIVE_EXPORT_PER_USER: { maxRequests: 5, windowMs: 60000, message: 'Export limit reached (5/min). Please wait.' },
  READ_PER_USER: { maxRequests: 30, windowMs: 60000, message: 'Too many requests. Please slow down.' },
  SEARCH_PER_USER: { maxRequests: 20, windowMs: 60000, message: 'Search rate limit reached (20/min). Please wait.' },
  AI_COPILOT_PER_USER: { maxRequests: 10, windowMs: 60000, message: 'Copilot rate limit exceeded (10/min). Please try again shortly.' },
  AI_MINDMAP_PER_USER: { maxRequests: 5, windowMs: 60000, message: 'Mind map rate limit exceeded (5/min). Please wait.' },
  AI_EXPLANATION_PER_USER: { maxRequests: 30, windowMs: 60000, message: 'Explanation rate limit exceeded (30/min). Please wait.' },
  MCP_PER_IP: { maxRequests: 60, windowMs: 60000, message: 'Too many MCP requests from this network. Please wait.' },
} as const;

export function getClientIp(req: Request): string {
  const vercel = req.headers.get('x-vercel-forwarded-for');
  if (vercel) return vercel.split(',')[0].trim();
  const cf = req.headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const realIp = req.headers.get('x-real-ip');
  if (realIp) return realIp.trim();
  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    // Rightmost address added by the outermost trusted reverse proxy resists
    // client-prepended X-Forwarded-For spoofing.
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return '127.0.0.1';
}

export function buildRateLimitHeaders(result: { remaining: number; resetAt: number }) {
  const retryAfterSec = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
  return {
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(Math.ceil(result.resetAt / 1000)),
    'Retry-After': String(retryAfterSec),
  };
}

export function enforceMemoryRateLimit(
  key: string,
  config: RateLimitConfig,
  meta?: { actor?: string; actorRole?: string; target?: string }
): NextResponse | null {
  const result = memoryRateLimiter.check(key, config);
  if (result.allowed) return null;
  logSecurityEventThrottled(`rate_limited:${key}`, {
    event: 'rate_limited',
    actor: meta?.actor ?? key,
    actorRole: meta?.actorRole,
    target: meta?.target ?? key,
    detail: config.message ?? 'Rate limit exceeded.',
    metadata: { key, maxRequests: config.maxRequests, windowMs: config.windowMs },
  });
  const headers = buildRateLimitHeaders(result);
  return NextResponse.json(
    {
      error: config.message ?? 'Rate limit exceeded.',
      retryAfter: parseInt(headers['Retry-After'], 10),
    },
    { status: 429, headers }
  );
}

export async function enforceRateLimit(
  key: string,
  config: RateLimitConfig,
  meta?: { actor?: string; actorRole?: string; target?: string }
): Promise<NextResponse | null> {
  const result = await rateLimiter.check(key, config);
  if (result.allowed) return null;
  logSecurityEventThrottled(`rate_limited:${key}`, {
    event: 'rate_limited',
    actor: meta?.actor ?? key,
    actorRole: meta?.actorRole,
    target: meta?.target ?? key,
    detail: config.message ?? 'Rate limit exceeded.',
    metadata: { key, maxRequests: config.maxRequests, windowMs: config.windowMs },
  });
  const headers = buildRateLimitHeaders(result);
  return NextResponse.json(
    {
      error: config.message ?? 'Rate limit exceeded.',
      retryAfter: parseInt(headers['Retry-After'], 10),
    },
    { status: 429, headers }
  );
}
