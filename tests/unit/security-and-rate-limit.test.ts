import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeRateLimitKey, getClientIp, buildRateLimitHeaders } from '@/lib/rate-limiter';
import { isSecureRequest, isSameOriginRequest, cookieOptions } from '@/lib/session-cookie';
import { mapAiRouteError } from '@/lib/ai-route-utils';
import { NextRequest } from 'next/server';

test('sanitizeRateLimitKey prevents Firestore path traversal and handles oversized keys', () => {
  assert.equal(sanitizeRateLimitKey('../../users/admin'), '____users_admin');
  assert.equal(sanitizeRateLimitKey('ai:pdf:uid123'), 'ai:pdf:uid123');
  assert.ok(!sanitizeRateLimitKey('a/b/c..d').includes('/'));
  const huge = 'x'.repeat(300);
  const sanitized = sanitizeRateLimitKey(huge);
  assert.ok(sanitized.length <= 160);
  assert.notEqual(sanitized, sanitizeRateLimitKey(huge + 'y'));
});

test('getClientIp prefers trusted edge headers and takes rightmost x-forwarded-for', () => {
  const reqEdge = new Request('https://quorena.app/api/test', {
    headers: {
      'x-vercel-forwarded-for': '203.0.113.9',
      'x-forwarded-for': '1.2.3.4, 198.51.100.2',
    },
  });
  assert.equal(getClientIp(reqEdge), '203.0.113.9');

  const reqSpoofedXff = new Request('https://quorena.app/api/test', {
    headers: {
      'x-forwarded-for': '9.9.9.9, 198.51.100.7',
    },
  });
  assert.equal(getClientIp(reqSpoofedXff), '198.51.100.7');
});

test('buildRateLimitHeaders emits standard numeric headers', () => {
  const headers = buildRateLimitHeaders({ remaining: 3, resetAt: Date.now() + 10_000 });
  assert.equal(headers['X-RateLimit-Remaining'], '3');
  assert.ok(Number(headers['Retry-After']) >= 1);
});

test('session-cookie enforces same-origin CSRF checks and protocol-aware secure flags', () => {
  const sameOriginReq = new NextRequest('https://quorena.app/api/auth/session', {
    method: 'POST',
    headers: {
      host: 'quorena.app',
      origin: 'https://quorena.app',
      'sec-fetch-site': 'same-origin',
      'x-forwarded-proto': 'https',
    },
  });
  assert.equal(isSameOriginRequest(sameOriginReq), true);
  assert.equal(isSecureRequest(sameOriginReq), true);
  assert.equal(cookieOptions({}, sameOriginReq).sameSite, 'lax');
  assert.equal(cookieOptions({}, sameOriginReq).secure, true);

  const crossOriginReq = new NextRequest('https://quorena.app/api/auth/session', {
    method: 'POST',
    headers: {
      host: 'quorena.app',
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    },
  });
  assert.equal(isSameOriginRequest(crossOriginReq), false);

  const localHttpReq = new NextRequest('http://127.0.0.1:3000/api/auth/session');
  assert.equal(isSecureRequest(localHttpReq), false);
});

test('mapAiRouteError maps missing key, quota exhaustion, rate limits, timeouts, and disabled errors consistently', async () => {
  const opts = {
    rateLimitCode: 'COPILOT_RATE_LIMITED',
    rateLimitMessage: 'Rate limited. Try again in a minute.',
    timeoutMessage: 'Copilot timed out. Please try again.',
  };

  const missing = mapAiRouteError('GEMINI_API_KEY_MISSING: No Gemini API keys configured.', opts);
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), {
    error: 'Gemini AI API key is not configured on the server.',
    code: 'GEMINI_API_KEY_MISSING',
  });

  const disabled = mapAiRouteError('AI_DISABLED', opts);
  assert.equal(disabled.status, 403);

  const rl = mapAiRouteError('COPILOT_RATE_LIMITED', opts);
  assert.equal(rl.status, 429);
  assert.equal(rl.headers.get('Retry-After'), '60');

  const quota = mapAiRouteError('ALL_GEMINI_KEYS_EXHAUSTED: Retry after ~42s.', opts);
  assert.equal(quota.status, 429);
  assert.equal(quota.headers.get('Retry-After'), '42');
  assert.equal((await quota.json()).retryAfter, 42);

  const timeout = mapAiRouteError('COPILOT_TIMEOUT', opts);
  assert.equal(timeout.status, 504);

  const unknown = mapAiRouteError('UNEXPECTED_FAILURE', opts);
  assert.equal(unknown.status, 500);
});
