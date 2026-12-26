import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { POST as rateLimitPost } from '@/app/api/rate-limit/check/route';

function walkRoutes(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkRoutes(full));
    } else if (entry.name === 'route.ts') {
      out.push(full);
    }
  }
  return out;
}

test('all mutating API route handlers enforce origin checks before auth or body parsing', () => {
  const apiDir = path.join(process.cwd(), 'src', 'app', 'api');
  const routeFiles = walkRoutes(apiDir);
  assert.ok(routeFiles.length > 0, 'Expected API route files to exist');

  const violations: string[] = [];
  for (const file of routeFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);

    if (/export\s+(?:const|let|var)\s+(?:POST|PUT|PATCH|DELETE)\b/.test(src)) {
      violations.push(`${rel} (unsupported non-function mutating export)`);
    }
    for (const m of src.matchAll(/export\s+function\s+(POST|PUT|PATCH|DELETE)\b/g)) {
      violations.push(`${rel} (${m[1]} non-async export)`);
    }

    const handlers = [...src.matchAll(/export\s+async\s+function\s+(POST|PUT|PATCH|DELETE)\s*\(([^)]*)\)\s*\{/g)];
    for (const match of handlers) {
      const startIdx = match.index ?? 0;
      const nextExport = src.indexOf('\nexport ', startIdx + 10);
      const handlerBody = src.slice(startIdx, nextExport > -1 ? nextExport : src.length);
      const paramName = (match[2].split(/[,:]/)[0] || 'req').trim();
      const bodyPreview = handlerBody.slice(0, 500);
      const assertRe = new RegExp(`const\\s+(\\w+)\\s*=\\s*assertTrustedOrigin\\(\\s*${paramName}\\s*\\)`);
      const sameOriginRe = new RegExp(`if\\s*\\(\\s*!isSameOriginRequest\\(\\s*${paramName}\\s*\\)\\s*\\)`);
      const assertMatch = bodyPreview.match(assertRe);
      const returnsOnAssert = assertMatch
        ? new RegExp(`if\\s*\\(\\s*${assertMatch[1]}\\s*\\)\\s*return\\s+${assertMatch[1]}`).test(bodyPreview)
        : false;
      const hasDirectGuard = returnsOnAssert || sameOriginRe.test(bodyPreview);
      const delegatesToGuarded =
        new RegExp(`return\\s+(?:POST|PUT|PATCH|DELETE)\\(\\s*${paramName}\\s*\\)`).test(bodyPreview) &&
        (src.includes(`assertTrustedOrigin(${paramName})`) || src.includes(`isSameOriginRequest(${paramName})`));

      if (!hasDirectGuard && !delegatesToGuarded) {
        violations.push(`${rel} (${match[1]})`);
        continue;
      }

      if (hasDirectGuard) {
        const guardIdx = Math.min(
          ...[handlerBody.indexOf('assertTrustedOrigin('), handlerBody.indexOf('isSameOriginRequest(')].filter(
            (i) => i >= 0
          )
        );
        const authIdx = handlerBody.indexOf('verifyFirebase');
        const jsonIdx = handlerBody.indexOf('.json(');
        if (authIdx >= 0 && authIdx < guardIdx) {
          violations.push(`${rel} (${match[1]} auth before origin guard)`);
        }
        if (jsonIdx >= 0 && jsonIdx < guardIdx) {
          violations.push(`${rel} (${match[1]} body parse before origin guard)`);
        }
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Mutating API handlers missing valid early origin guard: ${violations.join(', ')}`
  );
});

test('assertTrustedOrigin blocks foreign, null, empty, referer, wrong-secret, and cross-site requests and allows trusted ones', () => {
  const foreign = new NextRequest('https://knowledge-arena.vercel.app/api/battle/join', {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
  });
  const foreignRes = assertTrustedOrigin(foreign);
  assert.ok(foreignRes, 'Expected foreign origin to be rejected');
  assert.equal(foreignRes.status, 403);

  const nullOrigin = new NextRequest('https://knowledge-arena.vercel.app/api/rate-limit/check', {
    method: 'POST',
    headers: { origin: 'null' },
  });
  assert.equal(assertTrustedOrigin(nullOrigin)?.status, 403);

  const emptyOrigin = new NextRequest('https://knowledge-arena.vercel.app/api/rate-limit/check', {
    method: 'POST',
    headers: { origin: '' },
  });
  assert.equal(assertTrustedOrigin(emptyOrigin)?.status, 403);

  const foreignReferer = new NextRequest('https://knowledge-arena.vercel.app/api/battle/join', {
    method: 'POST',
    headers: { referer: 'https://evil.example/phish' },
  });
  assert.equal(assertTrustedOrigin(foreignReferer)?.status, 403);

  const crossSite = new NextRequest('https://knowledge-arena.vercel.app/api/arena/notify', {
    method: 'POST',
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(assertTrustedOrigin(crossSite)?.status, 403);

  const sameOrigin = new NextRequest('https://knowledge-arena.vercel.app/api/battle/join', {
    method: 'POST',
    headers: { origin: 'https://knowledge-arena.vercel.app' },
  });
  assert.equal(assertTrustedOrigin(sameOrigin), null);

  const noBrowserHeaders = new NextRequest('https://knowledge-arena.vercel.app/api/battle/join', {
    method: 'POST',
  });
  assert.equal(assertTrustedOrigin(noBrowserHeaders), null);

  const mcpExternalOrigin = new NextRequest('https://knowledge-arena.vercel.app/api/mcp', {
    method: 'POST',
    headers: { origin: 'https://gemini.google.com', 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(assertTrustedOrigin(mcpExternalOrigin), null);

  const mcpLookalikeOrigin = new NextRequest('https://knowledge-arena.vercel.app/api/mcp-evil', {
    method: 'POST',
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(assertTrustedOrigin(mcpLookalikeOrigin)?.status, 403);

  const prevSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-cron-secret-value';
  try {
    const cronReq = new NextRequest('https://knowledge-arena.vercel.app/api/forge/jobs', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        authorization: 'Bearer test-cron-secret-value',
      },
    });
    assert.equal(assertTrustedOrigin(cronReq), null);

    const badSecretReq = new NextRequest('https://knowledge-arena.vercel.app/api/forge/jobs', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        authorization: 'Bearer test-cron-secret-valuX',
      },
    });
    assert.equal(assertTrustedOrigin(badSecretReq)?.status, 403);

    const wrongLenSecretReq = new NextRequest('https://knowledge-arena.vercel.app/api/forge/jobs', {
      method: 'POST',
      headers: {
        origin: 'https://evil.example',
        authorization: 'Bearer short',
      },
    });
    assert.equal(assertTrustedOrigin(wrongLenSecretReq)?.status, 403);
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});

test('POST /api/rate-limit/check returns 400 without console.error on empty, malformed, or non-object JSON', async () => {
  const originalError = console.error;
  const logged: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    for (const rawBody of ['', '{invalid', 'null', '[]', '"hello"']) {
      const req = new NextRequest('https://knowledge-arena.vercel.app/api/rate-limit/check', {
        method: 'POST',
        headers: {
          origin: 'https://knowledge-arena.vercel.app',
          'content-type': 'application/json',
        },
        body: rawBody,
      });
      const res = await rateLimitPost(req);
      assert.equal(res.status, 400, `Expected 400 for body=${JSON.stringify(rawBody)}`);
    }
    assert.deepEqual(logged, [], 'Malformed client JSON should not emit console.error logs');
  } finally {
    console.error = originalError;
  }
});
