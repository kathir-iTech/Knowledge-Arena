import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole, markUidRevokedInCache } from '@/lib/verify-auth';
import { getAdminDb, getAdminAuth } from '@/lib/firebase-admin';
import { auditService } from '@/services/audit.service';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { validatePasswordStrength } from '@/lib/password-policy';
import { revokeUserTokens, SESSION_COOKIE_NAME, verifySessionCookie } from '@/lib/session-cookie';
import { logAuthFailure } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';

const MAX_AUTH_AGE_MS = 5 * 60 * 1000;

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = await verifyFirebaseTokenWithRole(req, 'executive');
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const userDoc = await getAdminDb().collection('users').doc(auth.uid).get();
    if (!userDoc.exists) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    const data = userDoc.data()!;
    const firebaseUser = await getAdminAuth().getUser(auth.uid);

    const auditSnap = await getAdminDb().collection('auditLogs')
      .where('actor', '==', auth.uid)
      .orderBy('timestamp', 'desc')
      .limit(100)
      .get();

    const recentActivity = auditSnap.docs.map(d => ({
      id: d.id,
      action: d.data().action,
      target: d.data().target,
      timestamp: d.data().timestamp,
    }));

    return NextResponse.json({
      profile: {
        uid: auth.uid,
        name: data.name || '',
        email: data.email || auth.email || '',
        avatar: data.avatar || '',
        role: data.role || 'executive',
        lastLogin: firebaseUser.metadata.lastSignInTime || null,
        createdAt: firebaseUser.metadata.creationTime || null,
        lastActivity: recentActivity[0]?.timestamp || null,
        actionCount: recentActivity.length,
      },
      recentActivity: recentActivity.slice(0, 20),
    }, { headers: { 'Cache-Control': 'private, max-age=30, stale-while-revalidate=120' } });
  } catch (err) {
    const e = err as { message?: string };
    console.error('[Profile] Error:', e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const auth = await verifyFirebaseTokenWithRole(req, 'executive');
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const rateLimitResponse = await enforceRateLimit(`write:${auth.uid}`, Limits.WRITE_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const body = await req.json();
    const updateData: Record<string, unknown> = {};

    if (body.name !== undefined) {
      if (typeof body.name !== 'string' || body.name.trim().length < 1 || body.name.length > 100) {
        return NextResponse.json({ error: 'Invalid name' }, { status: 400 });
      }
      updateData.name = body.name.trim();
    }

    if (body.avatar !== undefined) {
      if (typeof body.avatar !== 'string' || body.avatar.length > 10) {
        return NextResponse.json({ error: 'Invalid avatar' }, { status: 400 });
      }
      updateData.avatar = body.avatar;
    }

    if (body.password !== undefined) {
      if (typeof body.password !== 'string') {
        return NextResponse.json({ error: 'Invalid password' }, { status: 400 });
      }
      const authHeader = req.headers.get('Authorization');
      const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      const cookie = req.cookies.get(SESSION_COOKIE_NAME)?.value ?? null;
      const decoded = bearer
        ? await getAdminAuth().verifyIdToken(bearer, true).catch(() => null)
        : cookie
          ? await verifySessionCookie(cookie, true).catch(() => null)
          : null;
      const authTimeMs = decoded && typeof decoded.auth_time === 'number' ? decoded.auth_time * 1000 : 0;
      if (!authTimeMs || Date.now() - authTimeMs > MAX_AUTH_AGE_MS) {
        logAuthFailure(`auth:${auth.uid}`, 'stale_auth_time_for_executive_password_change', 'unauthorized_access', auth.uid, 'executive');
        return NextResponse.json(
          { error: 'Your session is too old. Sign in again before changing your password.' },
          { status: 403 }
        );
      }
      const passwordCheck = validatePasswordStrength(body.password);
      if (!passwordCheck.valid) {
        return NextResponse.json({ error: passwordCheck.errors.join(' ') }, { status: 400 });
      }
      await getAdminAuth().updateUser(auth.uid, { password: body.password });
      await revokeUserTokens(auth.uid);
      markUidRevokedInCache(auth.uid);
    }

    if (Object.keys(updateData).length > 0) {
      await getAdminDb().collection('users').doc(auth.uid).update(updateData);
    }

    await auditService.record({
      timestamp: Date.now(),
      actor: auth.uid,
      actorRole: 'executive',
      action: 'profile_updated',
      target: auth.uid,
      metadata: { updatedFields: Object.keys(body) },
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    const e = err as { message?: string };
    console.error('[Profile] Update error:', e?.message);
    return NextResponse.json({ error: 'Failed to update profile' }, { status: 500 });
  }
}
