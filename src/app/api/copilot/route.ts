import { NextRequest, NextResponse } from 'next/server';
import { runCopilotGeneration } from '@/ai/internal/ai-handlers';
import { getAiPlatformConfig } from '@/ai/runtime';
import { hasKeys } from '@/ai/key-resolver';
import { mapAiRouteError } from '@/lib/ai-route-utils';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const auth = await verifyFirebaseTokenWithAnyRole(bearer || req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!hasKeys()) {
      return NextResponse.json(
        { configured: false, status: 'missing_key' },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
    const aiConfig = await getAiPlatformConfig();
    if (aiConfig.enabled === false) {
      return NextResponse.json(
        { configured: false, status: 'ai_disabled' },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }
    return NextResponse.json(
      { configured: true, status: 'ready' },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    console.error('[Copilot API GET] Error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const originErr = assertTrustedOrigin(req);
    if (originErr) return originErr;

    const body = await req.json().catch(() => null);
    if (!body || typeof body.userMessage !== 'string' || !body.userMessage.trim()) {
      return NextResponse.json({ error: 'userMessage is required' }, { status: 400 });
    }
    if (body.userMessage.length > 2000) {
      return NextResponse.json({ error: 'userMessage must be <= 2000 characters' }, { status: 400 });
    }
    if (typeof body.questionContext === 'string' && body.questionContext.length > 4000) {
      return NextResponse.json({ error: 'questionContext must be <= 4000 characters' }, { status: 400 });
    }
    if (typeof body.titleContext === 'string' && body.titleContext.length > 200) {
      return NextResponse.json({ error: 'titleContext must be <= 200 characters' }, { status: 400 });
    }

    const authHeader = req.headers.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const authTarget = bearer ? bearer : req;

    const auth = await verifyFirebaseTokenWithAnyRole(authTarget, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const uidRl = await enforceRateLimit(`ai:copilot:${auth.uid}`, Limits.AI_COPILOT_PER_USER, {
      actor: auth.uid,
      actorRole: auth.role,
      target: 'copilot',
    });
    if (uidRl) return uidRl;

    const difficulty =
      body.difficulty === 'easy' || body.difficulty === 'moderate' || body.difficulty === 'hard'
        ? body.difficulty
        : undefined;
    const domain = typeof body.domain === 'string' && body.domain.trim() ? body.domain.slice(0, 80) : undefined;

    const result = await runCopilotGeneration({
      userMessage: body.userMessage,
      questionContext: typeof body.questionContext === 'string' ? body.questionContext : undefined,
      titleContext: typeof body.titleContext === 'string' ? body.titleContext : undefined,
      domain,
      difficulty,
      uid: auth.uid,
      role: auth.role,
    });

    if (result.error) {
      return mapAiRouteError(result.error, {
        rateLimitCode: 'COPILOT_RATE_LIMITED',
        rateLimitMessage: 'Rate limited. Try again in a minute.',
        timeoutMessage: 'Copilot timed out. Please try again.',
      });
    }

    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    console.error('[Copilot API] Error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
