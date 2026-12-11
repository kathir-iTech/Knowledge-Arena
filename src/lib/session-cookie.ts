import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import type { DecodedIdToken } from 'firebase-admin/auth';
import type { NextRequest } from 'next/server';

export const SESSION_COOKIE_NAME = '__session';
export const SESSION_COOKIE_MAX_AGE_MS = 60 * 60 * 1000;
export const SESSION_COOKIE_MAX_AGE_S = 60 * 60;
export const SESSION_COOKIE_EXPIRES_IN_MS = 60 * 60 * 1000;

export async function createSessionCookie(idToken: string): Promise<string> {
  return getAdminAuth().createSessionCookie(idToken, {
    expiresIn: SESSION_COOKIE_EXPIRES_IN_MS,
  });
}

export async function verifySessionCookie(
  cookie: string,
  checkRevoked = true,
): Promise<DecodedIdToken> {
  return getAdminAuth().verifySessionCookie(cookie, checkRevoked);
}

/**
 * Revokes Firebase Auth refresh tokens AND records a revocation timestamp in
 * `revoked_tokens/{uid}` as an immediate defense-in-depth backstop.
 */
export async function revokeUserTokens(uid: string): Promise<void> {
  if (!uid) return;
  await getAdminAuth().revokeRefreshTokens(uid);
  try {
    await getAdminDb().collection('revoked_tokens').doc(uid).set(
      { revokedAt: Date.now() },
      { merge: true }
    );
  } catch (err) {
    console.warn('[Session] Failed to record revoked_tokens entry:', err);
  }
}

export interface SessionCookieOptions {
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'strict' | 'lax' | 'none';
  maxAge?: number;
  path?: string;
}

export function isSecureRequest(req?: NextRequest | Request): boolean {
  if (!req) return process.env.NODE_ENV === 'production';
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  try {
    const url = new URL(req.url);
    if (url.protocol === 'https:') return true;
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return false;
  } catch {
    // fall through
  }
  return process.env.NODE_ENV === 'production';
}

/**
 * Basic CSRF defense for cookie-mutating auth endpoints: rejects explicit
 * cross-origin browser requests while allowing same-origin and non-browser callers.
 */
export function isSameOriginRequest(req: NextRequest): boolean {
  const secFetchSite = req.headers.get('sec-fetch-site')?.toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'same-site' && secFetchSite !== 'none') {
    return false;
  }
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  const origin = req.headers.get('origin');
  if (origin && host) {
    try {
      const originHost = new URL(origin).host;
      if (originHost !== host) return false;
    } catch {
      return false;
    }
  }
  const referer = req.headers.get('referer');
  if (!origin && referer && host) {
    try {
      const refHost = new URL(referer).host;
      if (refHost !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function cookieOptions(
  opts: SessionCookieOptions = {},
  req?: NextRequest | Request
): {
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'strict' | 'lax' | 'none';
  maxAge: number;
  path: string;
} {
  return {
    httpOnly: opts.httpOnly ?? true,
    secure: opts.secure ?? isSecureRequest(req),
    sameSite: opts.sameSite ?? 'lax',
    maxAge: opts.maxAge ?? SESSION_COOKIE_MAX_AGE_S,
    path: opts.path ?? '/',
  };
}
