import { NextRequest, NextResponse } from 'next/server';
import { getDecisionSupportSummary } from '@/ai/engines/decision-support-engine';
import { mapAiRouteError } from '@/lib/ai-route-utils';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { aiLogService } from '@/services/ai-log.service';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const originErr = assertTrustedOrigin(req);
  if (originErr) return originErr;

  const auth = await verifyFirebaseTokenWithAnyRole(req, ['commander', 'executive']);
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rl = await enforceRateLimit(`ai:decision-support:${auth.uid}`, Limits.AI_API_PER_USER, {
    actor: auth.uid,
    actorRole: auth.role,
    target: 'decision-support-summary',
  });
  if (rl) return rl;

  const start = Date.now();
  const forceRefresh =
    (req.nextUrl?.searchParams?.get('refresh') ?? new URL(req.url).searchParams.get('refresh')) === 'true';

  try {
    const result = await getDecisionSupportSummary(auth.uid, forceRefresh, { role: auth.role });

    if (!result.cached) {
      await aiLogService.record({
        userId: auth.uid,
        userRole: auth.role,
        model: result.model,
        fileCount: 0,
        fileTypes: ['decision-support'],
        questionCount: 0,
        difficulty: 'moderate',
        success: true,
        durationMs: Date.now() - start,
        metadata: { forceRefresh, fallback: result.fallback },
      });
    }

    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await aiLogService.record({
      userId: auth.uid,
      userRole: auth.role,
      model: 'unknown',
      fileCount: 0,
      fileTypes: ['decision-support'],
      questionCount: 0,
      difficulty: 'moderate',
      success: false,
      durationMs: Date.now() - start,
      error: msg,
      metadata: { forceRefresh },
    });

    return mapAiRouteError(msg, {
      rateLimitCode: 'DECISION_SUPPORT_RATE_LIMITED',
      rateLimitMessage: Limits.AI_API_PER_USER.message,
      timeoutMessage: 'Decision support summary timed out. Please try again.',
    });
  }
}
