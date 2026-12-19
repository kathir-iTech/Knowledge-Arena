import { NextRequest, NextResponse } from 'next/server';
import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import {
  createSessionCookie,
  SESSION_COOKIE_NAME,
  cookieOptions,
  isSameOriginRequest,
} from '@/lib/session-cookie';
import { enforceRateLimit, getClientIp, Limits } from '@/lib/rate-limiter';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { normalizeRoleValue } from '@/lib/verify-auth';
import { COLLECTIONS } from '@/lib/constants';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    if (!isSameOriginRequest(req)) {
      return NextResponse.json({ error: 'Cross-origin session request rejected' }, { status: 403 });
    }

    const ip = getClientIp(req);
    const rateLimitResponse = await enforceRateLimit(`auth:session:${ip}`, Limits.SESSION_SYNC_PER_IP, {
      actor: ip,
      target: 'auth:session',
    });
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : null;
    if (!idToken) {
      return NextResponse.json({ error: 'idToken is required' }, { status: 400 });
    }

    let decoded;
    try {
      decoded = await getAdminAuth().verifyIdToken(idToken, true);
    } catch {
      logSecurityEventThrottled(`login_failed:session:${ip}`, {
        event: 'login_failed',
        actor: ip,
        detail: 'invalid_id_token_on_session_create',
      });
      return NextResponse.json({ error: 'Invalid or revoked credentials' }, { status: 401 });
    }

    const userSnap = await getAdminDb().collection(COLLECTIONS.USERS).doc(decoded.uid).get();
    if (!userSnap.exists) {
      return NextResponse.json({ error: 'User profile not found' }, { status: 403 });
    }
    const userData = userSnap.data() ?? {};
    if (userData.disabled === true || userData.deleted === true) {
      logSecurityEventThrottled(`login_failed:disabled:${decoded.uid}`, {
        event: 'login_failed',
        actor: decoded.uid,
        detail: 'disabled_or_deleted_account',
      });
      return NextResponse.json({ error: 'Account is disabled' }, { status: 403 });
    }

    const role = normalizeRoleValue(userData.role);
    const currentClaimRole = (decoded as typeof decoded & { role?: unknown }).role;
    if (role && currentClaimRole !== role) {
      await getAdminAuth().setCustomUserClaims(decoded.uid, { role }).catch(() => {});
    }

    const sessionCookie = await createSessionCookie(idToken);
    logSecurityEventThrottled(`login_success:${decoded.uid}`, {
      event: 'login_success',
      actor: decoded.uid,
      actorRole: role ?? undefined,
      detail: 'session_cookie_minted',
    });

    const response = NextResponse.json({ success: true, role: role ?? null });
    response.cookies.set(SESSION_COOKIE_NAME, sessionCookie, cookieOptions({}, req));
    return response;
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Session] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Failed to create session' }, { status: 500 });
  }
}
