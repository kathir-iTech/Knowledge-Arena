import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { DocumentData } from 'firebase-admin/firestore';
import { logAuthFailure } from '@/lib/security-log';
import { hasPermission as hasCapPermission, type CapabilityName } from '@/lib/permissions';
import { getClientIp } from '@/lib/rate-limiter';
import { SESSION_COOKIE_NAME, verifySessionCookie } from '@/lib/session-cookie';
import { ROLE_COMMANDER, ROLE_EXECUTIVE, ROLE_GLADIATOR, type Role } from '@/lib/constants';

export function hasPermission(
  roleOrMask: string | number | null | undefined,
  cap: CapabilityName,
): boolean {
  return hasCapPermission(roleOrMask, cap);
}

const revokedCache = new Map<string, { revokedAt: number; at: number }>();
const REVOKED_CACHE_TTL_MS = 30 * 1000;

export function markUidRevokedInCache(uid: string, revokedAt = Date.now()): void {
  if (!uid) return;
  revokedCache.set(uid, { revokedAt, at: Date.now() });
}

export async function isRevoked(uid: string, issuedAtMs?: number): Promise<boolean> {
  if (!uid) return false;
  const now = Date.now();
  const cached = revokedCache.get(uid);
  let revokedAt = 0;
  if (cached && now - cached.at < REVOKED_CACHE_TTL_MS) {
    revokedAt = cached.revokedAt;
  } else {
    try {
      const snap = await getAdminDb().collection('revoked_tokens').doc(uid).get();
      revokedAt = snap.exists ? Number((snap.data() as Record<string, unknown>)?.revokedAt ?? 0) : 0;
      if (!Number.isFinite(revokedAt)) revokedAt = 0;
      revokedCache.set(uid, { revokedAt, at: now });
    } catch {
      return false;
    }
  }
  if (!revokedAt) return false;
  if (typeof issuedAtMs === 'number' && Number.isFinite(issuedAtMs)) return revokedAt > issuedAtMs;
  return true;
}

export interface AuthResult {
  uid: string;
  email: string | null;
  role?: string | null;
}

export interface VerifyAuthOptions {
  allowMustChangePassword?: boolean;
}

function isRequest(value: unknown): value is Request {
  return typeof value === 'object' && value !== null && 'headers' in value;
}

function failureKey(tokenOrRequest: string | Request): string {
  if (isRequest(tokenOrRequest)) {
    return getClientIp(tokenOrRequest);
  }
  return 'raw-token';
}

function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const val = part.slice(idx + 1).trim();
      return val ? decodeURIComponent(val) : null;
    }
  }
  return null;
}

export function normalizeRoleValue(raw: unknown): Role | null {
  if (raw === 'teacher' || raw === ROLE_COMMANDER) return ROLE_COMMANDER;
  if (raw === 'student' || raw === ROLE_GLADIATOR) return ROLE_GLADIATOR;
  if (raw === ROLE_EXECUTIVE) return ROLE_EXECUTIVE;
  return null;
}

async function decodeTokenOrSession(
  tokenOrRequest: string | Request,
): Promise<{ decoded: DecodedIdToken } | null> {
  let idToken: string | null = null;
  let sessionCookie: string | null = null;

  if (typeof tokenOrRequest === 'string') {
    idToken = tokenOrRequest;
  } else {
    const authHeader = tokenOrRequest.headers.get('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      idToken = authHeader.slice(7).trim();
    } else {
      sessionCookie = extractCookieValue(tokenOrRequest.headers.get('cookie'), SESSION_COOKIE_NAME);
    }
  }

  if (!idToken && !sessionCookie) {
    if (typeof tokenOrRequest !== 'string') {
      logAuthFailure(`auth:${failureKey(tokenOrRequest)}`, 'missing_credentials');
    }
    return null;
  }

  try {
    const decoded = idToken
      ? await getAdminAuth().verifyIdToken(idToken, true)
      : await verifySessionCookie(sessionCookie!, true);

    const issuedAtMs = typeof decoded.iat === 'number' ? decoded.iat * 1000 : undefined;
    if (await isRevoked(decoded.uid, issuedAtMs)) {
      if (typeof tokenOrRequest !== 'string') {
        logAuthFailure(`auth:${decoded.uid}`, 'token_revoked', 'invalid_token', decoded.uid);
      }
      return null;
    }

    return { decoded };
  } catch {
    if (typeof tokenOrRequest !== 'string') {
      logAuthFailure(`auth:${failureKey(tokenOrRequest)}`, 'invalid_or_revoked_token');
    }
    return null;
  }
}

async function loadActiveUserDoc(
  uid: string,
  tokenOrRequest: string | Request,
  options?: VerifyAuthOptions,
): Promise<{ data: DocumentData; role: Role | null } | null> {
  try {
    const userDoc = await getAdminDb().collection('users').doc(uid).get();
    if (!userDoc.exists) return null;
    const data = userDoc.data() ?? {};

    if (data.disabled === true || data.deleted === true) {
      if (typeof tokenOrRequest !== 'string') {
        logAuthFailure(`auth:${uid}`, 'account_disabled_or_deleted', 'unauthorized_access', uid);
      }
      return null;
    }

    if (!options?.allowMustChangePassword && data.mustChangePassword === true) {
      if (typeof tokenOrRequest !== 'string') {
        logAuthFailure(`auth:${uid}`, 'must_change_password', 'unauthorized_access', uid);
      }
      return null;
    }

    const role = normalizeRoleValue(data.role);
    return { data, role };
  } catch {
    return null;
  }
}

export async function verifyFirebaseToken(token: string, options?: VerifyAuthOptions): Promise<AuthResult | null>;
export async function verifyFirebaseToken(request: Request, options?: VerifyAuthOptions): Promise<AuthResult | null>;
export async function verifyFirebaseToken(
  tokenOrRequest: string | Request,
  options?: VerifyAuthOptions,
): Promise<AuthResult | null> {
  const verified = await decodeTokenOrSession(tokenOrRequest);
  if (!verified) return null;
  const { decoded } = verified;

  const user = await loadActiveUserDoc(decoded.uid, tokenOrRequest, options);
  if (!user) return null;

  const tokenRole = normalizeRoleValue((decoded as DecodedIdToken & { role?: unknown }).role);
  return {
    uid: decoded.uid,
    email: decoded.email ?? null,
    role: user.role ?? tokenRole,
  };
}

export async function verifyFirebaseTokenWithRole(
  tokenOrRequest: string | Request,
  requiredRole: 'executive' | 'commander' | 'gladiator',
  options?: VerifyAuthOptions,
): Promise<AuthResult | null> {
  return verifyFirebaseTokenWithAnyRole(tokenOrRequest, [requiredRole], options);
}

export async function verifyFirebaseTokenWithAnyRole(
  tokenOrRequest: string | Request,
  roles: readonly ('executive' | 'commander' | 'gladiator')[],
  options?: VerifyAuthOptions,
): Promise<(AuthResult & { role: string }) | null> {
  const verified = await decodeTokenOrSession(tokenOrRequest);
  if (!verified) return null;
  const { decoded } = verified;

  const user = await loadActiveUserDoc(decoded.uid, tokenOrRequest, options);
  if (!user) return null;

  // Authoritative role is stored in Firestore users/{uid}; top-level token claim
  // (`decoded.role`) serves only as fallback if Firestore role is absent.
  const tokenRole = normalizeRoleValue((decoded as DecodedIdToken & { role?: unknown }).role);
  const role = user.role ?? tokenRole;

  if (!role || !(roles as readonly string[]).includes(role)) {
    if (typeof tokenOrRequest !== 'string') {
      logAuthFailure(
        `role:${decoded.uid}`,
        `role_mismatch:allowed_${roles.join('|')}`,
        'unauthorized_access',
        decoded.uid,
        role ?? undefined,
      );
    }
    return null;
  }

  return { uid: decoded.uid, email: decoded.email ?? null, role };
}
