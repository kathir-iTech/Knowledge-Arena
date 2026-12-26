import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

const DEFAULT_ALLOWED_HOSTS = ['knowledge-arena.vercel.app'] as const;
const LOCAL_DEV_HOSTS = ['localhost', '127.0.0.1'] as const;

function normalizeHostname(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'null') return null;

  try {
    const withScheme = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function parseHeaderHostname(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function getAllowedAppHosts(req: NextRequest): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_HOSTS);

  const reqHost = normalizeHostname(req.nextUrl?.hostname ?? parseHeaderHostname(req.url));
  if (reqHost) allowed.add(reqHost);

  const envHostVars = [
    process.env.VERCEL_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    process.env.NEXT_PUBLIC_SITE_URL,
  ];
  for (const candidate of envHostVars) {
    const host = normalizeHostname(candidate);
    if (host) allowed.add(host);
  }

  const extraOrigins = process.env.ALLOWED_APP_ORIGINS;
  if (extraOrigins) {
    for (const part of extraOrigins.split(',')) {
      const host = normalizeHostname(part);
      if (host) allowed.add(host);
    }
  }

  if (
    process.env.NODE_ENV !== 'production' ||
    process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'
  ) {
    for (const localHost of LOCAL_DEV_HOSTS) {
      allowed.add(localHost);
    }
  }

  return allowed;
}

function matchesBearerSecret(authHeader: string | undefined, secret: string | undefined): boolean {
  if (!authHeader || !secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`, 'utf8');
  const actual = Buffer.from(authHeader, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function getRequestPathname(req: NextRequest): string {
  if (req.nextUrl?.pathname) return req.nextUrl.pathname;
  try {
    return new URL(req.url).pathname;
  } catch {
    return '';
  }
}

/**
 * Validates that incoming browser requests originate from a trusted app host
 * while permitting authenticated CRON_SECRET jobs, external MCP endpoints,
 * and non-browser / same-origin calls.
 */
export function isTrustedAppOrigin(req: NextRequest): boolean {
  const pathname = getRequestPathname(req);
  if (pathname === '/api/mcp' || pathname.startsWith('/api/mcp/')) {
    return true;
  }

  const cronSecret = process.env.CRON_SECRET?.trim();
  const authHeader = req.headers.get('authorization')?.trim();
  if (matchesBearerSecret(authHeader, cronSecret)) {
    return true;
  }

  const allowedHosts = getAllowedAppHosts(req);
  const originHeader = req.headers.get('origin');
  const refererHeader = req.headers.get('referer');

  if (originHeader !== null) {
    const originHost = parseHeaderHostname(originHeader);
    if (!originHost || !allowedHosts.has(originHost)) {
      return false;
    }
  }

  if (refererHeader !== null) {
    const refererHost = parseHeaderHostname(refererHeader);
    if (!refererHost || !allowedHosts.has(refererHost)) {
      return false;
    }
  }

  if (!originHeader && !refererHeader) {
    const secFetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
    if (secFetchSite === 'cross-site') {
      return false;
    }
  }

  return true;
}

export function assertTrustedOrigin(req: NextRequest): NextResponse | null {
  if (isTrustedAppOrigin(req)) return null;
  return NextResponse.json({ error: 'Forbidden origin' }, { status: 403 });
}
