import { timingSafeEqual } from 'node:crypto';

/**
 * Timing-safe Bearer CRON_SECRET verifier shared across cron route handlers.
 */
export function isAuthorizedCron(
  authHeader: string | null | undefined,
  secret: string | undefined = process.env.CRON_SECRET,
): boolean {
  if (!secret || !secret.trim() || !authHeader) return false;
  const expected = Buffer.from(`Bearer ${secret}`, 'utf8');
  const actual = Buffer.from(authHeader, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
