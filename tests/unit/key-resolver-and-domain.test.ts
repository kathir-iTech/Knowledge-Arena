import test from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetKeyResolverForTesting,
  getKeyIndex,
  getShortestCooldownMs,
  hasAvailableGeminiKey,
  markKeyCooldown,
} from '@/ai/key-resolver';
import {
  LEGACY_STAFF_EMAIL_DOMAIN,
  STAFF_EMAIL_DOMAIN,
  mapStaffIdToEmail,
} from '@/lib/staff-login';

test('staff login defaults to quorena.app and supports explicit legacy fallback', () => {
  assert.equal(STAFF_EMAIL_DOMAIN, 'quorena.app');
  assert.equal(LEGACY_STAFF_EMAIL_DOMAIN, 'knowledgearena.app');
  assert.equal(mapStaffIdToEmail('admin_001_1'), 'admin_001_1@quorena.app');
  assert.equal(mapStaffIdToEmail('admin_001_1', LEGACY_STAFF_EMAIL_DOMAIN), 'admin_001_1@knowledgearena.app');
  assert.equal(mapStaffIdToEmail('teacher@psgitech.ac.in'), 'teacher@psgitech.ac.in');
});

test('key-resolver exposes rotation availability, key index, and shortest cooldown cleanly', () => {
  const prev = process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEYS = 'key-one-test,key-two-test,key-three-test';
  _resetKeyResolverForTesting();
  try {
    assert.equal(hasAvailableGeminiKey(), true);
    assert.equal(getShortestCooldownMs(), 0);
    assert.equal(getKeyIndex('key-two-test'), 1);
    assert.equal(getKeyIndex('missing-key'), -1);

    markKeyCooldown('key-one-test', 60_000);
    assert.equal(hasAvailableGeminiKey(), true);
    assert.equal(getShortestCooldownMs(), 0);

    markKeyCooldown('key-two-test', 45_000);
    markKeyCooldown('key-three-test', 30_000);
    assert.equal(hasAvailableGeminiKey(), false);
    const wait = getShortestCooldownMs();
    assert.ok(wait > 15_000 && wait <= 31_000, `unexpected shortest cooldown: ${wait}`);
  } finally {
    _resetKeyResolverForTesting();
    if (prev === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prev;
  }
});
