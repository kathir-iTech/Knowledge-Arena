const FIREBASE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const DEFAULT_JWKS_TTL_MS = 3600_000;
const CLOCK_SKEW_SEC = 30;

export interface VerifiedFirebaseToken {
  uid: string;
  email: string | null;
  name: string;
  role: 'commander' | 'gladiator' | 'executive';
  exp: number;
  iat: number;
}

interface CachedJwks {
  keys: JsonWebKey[];
  expiresAtMs: number;
}

let cachedJwks: CachedJwks | null = null;

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeBase64UrlJson(input: string): Record<string, unknown> {
  const bytes = base64UrlToBytes(input);
  const text = new TextDecoder().decode(bytes);
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JWT segment is not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function parseMaxAgeMs(header: string | null): number {
  if (!header) return DEFAULT_JWKS_TTL_MS;
  const match = /max-age=(\d+)/i.exec(header);
  if (!match) return DEFAULT_JWKS_TTL_MS;
  const sec = Number(match[1]);
  if (!Number.isFinite(sec) || sec <= 0) return DEFAULT_JWKS_TTL_MS;
  return Math.min(Math.max(sec, 60), 86400) * 1000;
}

export function resetJwksCache(): void {
  cachedJwks = null;
}

async function fetchJwks(
  fetchImpl: typeof fetch,
  nowMs: number,
  forceRefresh = false,
): Promise<JsonWebKey[]> {
  if (!forceRefresh && cachedJwks && cachedJwks.expiresAtMs > nowMs) {
    return cachedJwks.keys;
  }
  const res = await fetchImpl(FIREBASE_JWKS_URL, { method: 'GET' });
  if (!res.ok) {
    throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { keys?: JsonWebKey[] };
  if (!Array.isArray(data.keys) || data.keys.length === 0) {
    throw new Error('JWKS response missing keys');
  }
  cachedJwks = {
    keys: data.keys,
    expiresAtMs: nowMs + parseMaxAgeMs(res.headers.get('cache-control')),
  };
  return data.keys;
}

function normalizeRole(raw: unknown): 'commander' | 'gladiator' | 'executive' {
  if (raw === 'executive') return 'executive';
  if (raw === 'commander' || raw === 'teacher') return 'commander';
  return 'gladiator';
}

export async function verifyFirebaseIdToken(
  token: string,
  projectId: string,
  options?: { fetchImpl?: typeof fetch; nowMs?: number },
): Promise<VerifiedFirebaseToken> {
  if (!token || typeof token !== 'string') {
    throw new Error('Missing Firebase ID token');
  }
  if (!projectId) {
    throw new Error('Missing FIREBASE_PROJECT_ID');
  }
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error('Malformed JWT');
  }

  const header = decodeBase64UrlJson(parts[0]);
  if (header.alg !== 'RS256') {
    throw new Error(`Unsupported JWT algorithm: ${String(header.alg ?? 'none')}`);
  }
  const kid = typeof header.kid === 'string' ? header.kid : '';
  if (!kid) {
    throw new Error('JWT missing kid header');
  }

  const payload = decodeBase64UrlJson(parts[1]);
  const nowMs = options?.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;

  if (payload.aud !== projectId) {
    throw new Error('JWT aud mismatch');
  }
  if (payload.iss !== expectedIssuer) {
    throw new Error('JWT iss mismatch');
  }
  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  if (!sub || sub.length > 128) {
    throw new Error('JWT sub invalid');
  }
  const exp = typeof payload.exp === 'number' ? payload.exp : 0;
  const iat = typeof payload.iat === 'number' ? payload.iat : 0;
  if (!Number.isFinite(exp) || exp <= nowSec - CLOCK_SKEW_SEC) {
    throw new Error('JWT expired');
  }
  if (!Number.isFinite(iat) || iat > nowSec + CLOCK_SKEW_SEC) {
    throw new Error('JWT iat in future');
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  let keys = await fetchJwks(fetchImpl, nowMs, false);
  let jwk = keys.find((k) => (k as { kid?: string }).kid === kid);
  if (!jwk) {
    keys = await fetchJwks(fetchImpl, nowMs, true);
    jwk = keys.find((k) => (k as { kid?: string }).kid === kid);
  }
  if (!jwk) {
    throw new Error('Signing key not found for kid');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  const signingInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const signatureBytes = base64UrlToBytes(parts[2]);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signatureBytes as BufferSource,
    signingInput as BufferSource,
  );
  if (!valid) {
    throw new Error('JWT signature verification failed');
  }

  const email = typeof payload.email === 'string' ? payload.email : null;
  const name =
    typeof payload.name === 'string' && payload.name.trim().length > 0
      ? payload.name.trim().slice(0, 80)
      : email
        ? email.split('@')[0].slice(0, 80)
        : sub.slice(0, 12);

  return {
    uid: sub,
    email,
    name,
    role: normalizeRole(payload.role),
    exp,
    iat,
  };
}
