import test from 'node:test';
import assert from 'node:assert/strict';
import {
  _resetKeyResolverForTesting,
  getConfiguredKeys,
  getKeyIndex,
  getShortestCooldownMs,
  hasAvailableGeminiKey,
  isKeyRotationAllowed,
  markKeyCooldown,
  withGeminiKeyRotation,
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

test('key-resolver defaults to single-key Free Tier posture (ToS s.2(d)) and does not silently rotate', async () => {
  const prev = process.env.GEMINI_API_KEYS;
  const prevFlag = process.env.AI_ALLOW_KEY_ROTATION;
  process.env.GEMINI_API_KEYS = 'key-one-test,key-two-test,key-three-test';
  delete process.env.AI_ALLOW_KEY_ROTATION;
  _resetKeyResolverForTesting();
  try {
    assert.equal(isKeyRotationAllowed(), false);
    assert.deepEqual(getConfiguredKeys(), ['key-one-test']);
    assert.equal(hasAvailableGeminiKey(), true);
    assert.equal(getShortestCooldownMs(), 0);
    assert.equal(getKeyIndex('key-one-test'), 0);
    assert.equal(getKeyIndex('key-two-test'), -1);

    const usedKeys: string[] = [];
    await assert.rejects(
      withGeminiKeyRotation(async (apiKey) => {
        usedKeys.push(apiKey);
        throw Object.assign(new Error('HTTP 429 quota exceeded'), { status: 429 });
      }),
      /ALL_GEMINI_KEYS_EXHAUSTED|GEMINI_QUOTA_EXCEEDED/
    );
    assert.deepEqual(usedKeys, ['key-one-test']);
    assert.equal(hasAvailableGeminiKey(), false);
    assert.ok(getShortestCooldownMs() > 0);
  } finally {
    _resetKeyResolverForTesting();
    if (prev === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = prev;
    if (prevFlag === undefined) delete process.env.AI_ALLOW_KEY_ROTATION;
    else process.env.AI_ALLOW_KEY_ROTATION = prevFlag;
  }
});

test('key-resolver enables multi-key rotation only when AI_ALLOW_KEY_ROTATION=true', () => {
  const prev = process.env.GEMINI_API_KEYS;
  const prevFlag = process.env.AI_ALLOW_KEY_ROTATION;
  process.env.GEMINI_API_KEYS = 'key-one-test,key-two-test,key-three-test';
  process.env.AI_ALLOW_KEY_ROTATION = 'true';
  _resetKeyResolverForTesting();
  try {
    assert.equal(isKeyRotationAllowed(), true);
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
    if (prevFlag === undefined) delete process.env.AI_ALLOW_KEY_ROTATION;
    else process.env.AI_ALLOW_KEY_ROTATION = prevFlag;
  }
});
