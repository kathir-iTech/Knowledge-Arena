import { NextRequest, NextResponse } from 'next/server';
import { rateLimiter, Limits, getClientIp, buildRateLimitHeaders } from '@/lib/rate-limiter';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

const VALID_TYPES = ['login', 'signup', 'login_failed'] as const;
type CheckType = (typeof VALID_TYPES)[number];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
  }

  try {
    const { type, identifier } = body as { type?: unknown; identifier?: unknown };

    if (typeof type !== 'string' || !VALID_TYPES.includes(type as CheckType)) {
      return NextResponse.json({ error: 'Invalid rate limit type.' }, { status: 400 });
    }

    const ip = getClientIp(req);

    if (identifier !== undefined && identifier !== null) {
      if (typeof identifier !== 'string' || identifier.length > 254 || (identifier.trim().length > 0 && !EMAIL_PATTERN.test(identifier.trim()))) {
        return NextResponse.json({ error: 'Invalid identifier format.' }, { status: 400 });
      }
    }
    const cleanEmail = typeof identifier === 'string' && identifier.trim().length > 0
      ? identifier.trim().toLowerCase()
      : null;

    if (type === 'login_failed') {
      logSecurityEventThrottled(`login_failed:${ip}:${cleanEmail ?? 'unknown'}`, {
        event: 'login_failed',
        actor: cleanEmail ?? ip,
        target: cleanEmail ?? undefined,
        detail: 'client_reported_invalid_credentials',
        metadata: { ip },
      });
      return NextResponse.json({ recorded: true });
    }

    if (type === 'login') {
      const ipResult = await rateLimiter.check(`login:ip:${ip}`, Limits.LOGIN_PER_IP);
      if (!ipResult.allowed) {
        logSecurityEventThrottled(`rate_limited:login:ip:${ip}`, {
          event: 'rate_limited',
          actor: ip,
          target: 'login:ip',
          detail: Limits.LOGIN_PER_IP.message,
        });
        return NextResponse.json(
          { error: Limits.LOGIN_PER_IP.message, retryAfter: Math.ceil((ipResult.resetAt - Date.now()) / 1000) },
          { status: 429, headers: buildRateLimitHeaders(ipResult) }
        );
      }

      if (cleanEmail) {
        const emailResult = await rateLimiter.check(`login:email:${cleanEmail}`, Limits.LOGIN_PER_EMAIL);
        if (!emailResult.allowed) {
          logSecurityEventThrottled(`rate_limited:login:email:${cleanEmail}`, {
            event: 'rate_limited',
            actor: cleanEmail,
            target: 'login:email',
            detail: Limits.LOGIN_PER_EMAIL.message,
            metadata: { ip },
          });
          return NextResponse.json(
            { error: Limits.LOGIN_PER_EMAIL.message, retryAfter: Math.ceil((emailResult.resetAt - Date.now()) / 1000) },
            { status: 429, headers: buildRateLimitHeaders(emailResult) }
          );
        }
      }
    }

    if (type === 'signup') {
      const ipResult = await rateLimiter.check(`signup:ip:${ip}`, Limits.SIGNUP_PER_IP);
      if (!ipResult.allowed) {
        logSecurityEventThrottled(`rate_limited:signup:ip:${ip}`, {
          event: 'rate_limited',
          actor: ip,
          target: 'signup:ip',
          detail: Limits.SIGNUP_PER_IP.message,
        });
        return NextResponse.json(
          { error: Limits.SIGNUP_PER_IP.message, retryAfter: Math.ceil((ipResult.resetAt - Date.now()) / 1000) },
          { status: 429, headers: buildRateLimitHeaders(ipResult) }
        );
      }
    }

    return NextResponse.json({ allowed: true });
  } catch (err: unknown) {
    console.error('[RateLimitCheck] Error:', err);
    return NextResponse.json({ error: 'Invalid request.' }, { status: 400 });
  }
}
