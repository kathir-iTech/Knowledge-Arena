import { NextRequest, NextResponse } from 'next/server';
import { getAdminAuth } from '@/lib/firebase-admin';
import {
  SESSION_COOKIE_NAME,
  cookieOptions,
  isSameOriginRequest,
  revokeUserTokens,
  verifySessionCookie,
} from '@/lib/session-cookie';
import { enforceRateLimit, getClientIp, Limits } from '@/lib/rate-limiter';
import { markUidRevokedInCache } from '@/lib/verify-auth';
import { recordSecurityEvent } from '@/lib/security-log';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const clearCookie = (res: NextResponse) => {
    res.cookies.set(SESSION_COOKIE_NAME, '', cookieOptions({ maxAge: 0 }, req));
    return res;
  };

  try {
    if (!isSameOriginRequest(req)) {
      return NextResponse.json({ error: 'Cross-origin logout rejected' }, { status: 403 });
    }

    const ip = getClientIp(req);
    const rateLimitResponse = await enforceRateLimit(`auth:logout:${ip}`, Limits.SESSION_SYNC_PER_IP, {
      actor: ip,
      target: 'auth:logout',
    });
    if (rateLimitResponse) return rateLimitResponse;

    const authHeader = req.headers.get('Authorization');
    const idToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    const sessionCookie = req.cookies.get(SESSION_COOKIE_NAME)?.value ?? null;

    let uid: string | null = null;
    let role: string | undefined;

    if (idToken) {
      try {
        const decoded = await getAdminAuth().verifyIdToken(idToken, false);
        uid = decoded.uid;
        const r = (decoded as typeof decoded & { role?: unknown }).role;
        if (typeof r === 'string') role = r;
      } catch (err) {
        console.warn('[Logout] Bearer token verification failed during logout:', err);
      }
    }

    if (!uid && sessionCookie) {
      try {
        const decoded = await verifySessionCookie(sessionCookie, false);
        uid = decoded.uid;
        const r = (decoded as typeof decoded & { role?: unknown }).role;
        if (typeof r === 'string') role = r;
      } catch (err) {
        console.warn('[Logout] Session cookie verification failed during logout:', err);
      }
    }

    if (uid) {
      await revokeUserTokens(uid);
      markUidRevokedInCache(uid);
      void recordSecurityEvent({
        event: 'logout',
        actor: uid,
        actorRole: role,
        detail: 'user_logout_tokens_revoked',
      });
    }

    return clearCookie(NextResponse.json({ success: true }));
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Logout] Error:', e?.name, e?.message);
    return clearCookie(NextResponse.json({ success: true }));
  }
}
