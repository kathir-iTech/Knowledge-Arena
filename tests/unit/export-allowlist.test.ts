import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  USER_EXPORT_ALLOWLIST,
  sanitizeUserExportRow,
  sanitizeAnalyticsExportPayload,
} from '@/lib/exporters/gradebook-csv';

describe('executive export allowlist and de-identification', () => {
  const rawUserDoc = {
    displayName: 'Dr. Alice',
    name: 'Alice',
    email: 'alice@college.edu',
    role: 'commander',
    institution_domain: 'college.edu',
    department: 'CSE',
    disabled: false,
    deleted: false,
    mustChangePassword: false,
    onboarding_complete: true,
    createdAt: { toMillis: () => 1700000000000 },
    lastActive: 1700000100000,
    // Arbitrary / sensitive fields that MUST be stripped:
    passwordHash: 'scrypt$secret',
    sessionToken: 'tok_live_123',
    apiKey: 'DUMMY_TEST_API_KEY_NOT_REAL',
    refreshTokens: ['rt1'],
    internalFlags: { shadowBanned: true },
    customArbitraryField: 'leak-me',
  };

  it('exports only explicitly allowlisted user fields and strips secrets/internals', () => {
    const row = sanitizeUserExportRow('uid_alice', rawUserDoc, { mode: 'standard', index: 0, total: 1 });

    assert.equal(row.id, 'uid_alice');
    assert.equal(row.email, 'alice@college.edu');
    assert.equal(row.displayName, 'Dr. Alice');
    assert.equal(row.role, 'commander');
    assert.equal(row.createdAt, 1700000000000);

    for (const forbidden of [
      'passwordHash',
      'sessionToken',
      'apiKey',
      'refreshTokens',
      'internalFlags',
      'customArbitraryField',
    ]) {
      assert.equal(forbidden in row, false, `Field ${forbidden} must be stripped`);
    }

    const allowedKeys = new Set<string>(['id', ...USER_EXPORT_ALLOWLIST]);
    for (const key of Object.keys(row)) {
      assert.equal(allowedKeys.has(key), true, `Unexpected exported field: ${key}`);
    }
  });

  it('masks PII in deidentified mode for both users and analytics exports', () => {
    const maskedUser = sanitizeUserExportRow('uid_alice', rawUserDoc, {
      mode: 'deidentified',
      index: 0,
      total: 12,
    });
    assert.equal(maskedUser.id, 'user-01');
    assert.equal(maskedUser.displayName, 'User-01');
    assert.equal(maskedUser.name, 'User-01');
    assert.equal(maskedUser.email, 'user-01@redacted.invalid');
    assert.equal('passwordHash' in maskedUser, false);
    assert.equal(maskedUser.role, 'commander');

    const analytics = sanitizeAnalyticsExportPayload(
      [{ id: 'uid_alice', data: rawUserDoc }],
      [
        {
          id: 'quiz_1',
          data: {
            title: 'Midterm Quiz',
            status: 'finished',
            created_by: 'uid_alice',
            question_count: 10,
            participantCount: 25,
            internalSecretNote: 'do-not-export',
          },
        },
      ],
      '2026-12-27T00:00:00.000Z',
      { mode: 'deidentified' },
    );

    assert.equal(analytics.length, 1);
    assert.equal(analytics[0].mode, 'deidentified');
    assert.equal(analytics[0].users.includes('alice@college.edu'), false);
    assert.equal(analytics[0].users.includes('uid_alice'), false);
    assert.equal(analytics[0].users.includes('passwordHash'), false);
    assert.equal(analytics[0].battles.includes('uid_alice'), false);
    assert.equal(analytics[0].battles.includes('do-not-export'), false);

    const parsedBattles = JSON.parse(analytics[0].battles) as Array<{ created_by: string }>;
    assert.equal(parsedBattles[0].created_by, 'user-01');
  });
});
