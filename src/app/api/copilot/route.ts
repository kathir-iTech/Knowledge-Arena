import { NextRequest, NextResponse } from 'next/server';
import { runCopilotGeneration } from '@/ai/internal/ai-handlers';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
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
      const err = result.error;
      if (err.includes('AI_DISABLED')) return NextResponse.json({ error: 'AI features are currently disabled by an administrator.' }, { status: 403 });
      if (err === 'UNAUTHORIZED') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      if (err === 'COPILOT_RATE_LIMITED') return NextResponse.json({ error: 'Rate limited. Try again in a minute.', retryAfter: 60 }, { status: 429, headers: { 'Retry-After': '60', 'X-RateLimit-Remaining': '0' } });
      if (err === 'COPILOT_TIMEOUT') return NextResponse.json({ error: 'Copilot timed out. Please try again.' }, { status: 504 });
      if (err.includes('GEMINI_QUOTA_EXCEEDED') || err.includes('ALL_GEMINI_KEYS_EXHAUSTED') || err.includes('quota_exceeded')) {
        const m = err.match(/retry after ~?(\d+)s/i);
        const retryAfter = m ? parseInt(m[1], 10) : 60;
        return NextResponse.json({ error: 'AI quota exhausted. Please wait a few minutes before retrying.', retryAfter }, { status: 429, headers: { 'Retry-After': String(retryAfter), 'X-RateLimit-Remaining': '0' } });
      }
      if (err.includes('TIMEOUT') || err.includes('timed out')) return NextResponse.json({ error: 'Copilot timed out. Please try again.' }, { status: 504 });
      return NextResponse.json({ error: err }, { status: 500 });
    }

    return NextResponse.json(result, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    console.error('[Copilot API] Error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
