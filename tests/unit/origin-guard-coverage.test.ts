import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { assertTrustedOrigin } from '@/lib/origin-guard';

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

test('all mutating API route handlers enforce origin checks', () => {
  const apiDir = path.join(process.cwd(), 'src', 'app', 'api');
  const routeFiles = walkRoutes(apiDir);
  assert.ok(routeFiles.length > 0, 'Expected API route files to exist');

  const violations: string[] = [];
  for (const file of routeFiles) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(process.cwd(), file);
    const handlers = [...src.matchAll(/export\s+async\s+function\s+(POST|PUT|PATCH|DELETE)\s*\([^)]*\)\s*\{/g)];
    for (const match of handlers) {
      const startIdx = match.index ?? 0;
      const bodyPreview = src.slice(startIdx, startIdx + 360);
      const delegatesToGuarded =
        /return\s+(?:POST|PUT|PATCH|DELETE)\s*\(\s*req\s*\)/.test(bodyPreview) &&
        (src.includes('assertTrustedOrigin(req)') || src.includes('isSameOriginRequest(req)'));
      const callsGuard =
        bodyPreview.includes('assertTrustedOrigin(req)') ||
        bodyPreview.includes('isSameOriginRequest(req)');
      if (!callsGuard && !delegatesToGuarded) {
        violations.push(`${rel} (${match[1]})`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Mutating API handlers missing origin guard: ${violations.join(', ')}`
  );
});

test('assertTrustedOrigin blocks foreign, null, and cross-site requests and allows trusted ones', () => {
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
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
  }
});
