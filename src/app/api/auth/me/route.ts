import { NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE_NAME, verifySessionCookie } from '@/lib/session-cookie';
import { enforceRateLimit, getClientIp, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS } from '@/lib/constants';
import { normalizeRoleValue } from '@/lib/verify-auth';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const ip = getClientIp(req);
    const rateLimitResponse = await enforceRateLimit(`auth:me:${ip}`, Limits.READ_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const cookie = req.cookies.get(SESSION_COOKIE_NAME)?.value;
    if (!cookie) {
      return NextResponse.json({ error: 'Unauthorized', authenticated: false }, { status: 401 });
    }

    const decoded = await verifySessionCookie(cookie, true);
    const userSnap = await getAdminDb().collection(COLLECTIONS.USERS).doc(decoded.uid).get();
    const userData = userSnap.exists ? userSnap.data() ?? {} : null;

    if (userData && (userData.disabled === true || userData.deleted === true)) {
      return NextResponse.json({ error: 'Account disabled', authenticated: false }, { status: 403 });
    }

    const tokenRole = normalizeRoleValue((decoded as typeof decoded & { role?: unknown }).role);
    const docRole = normalizeRoleValue(userData?.role);

    return NextResponse.json({
      authenticated: true,
      uid: decoded.uid,
      email: decoded.email ?? null,
      role: docRole ?? tokenRole ?? null,
      mustChangePassword: userData?.mustChangePassword === true,
    });
  } catch {
    return NextResponse.json({ error: 'Unauthorized', authenticated: false }, { status: 401 });
  }
}
