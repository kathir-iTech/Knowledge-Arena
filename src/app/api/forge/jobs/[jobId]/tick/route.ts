import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { runForgeTick } from '@/ai/flows/generate-quiz-pdf-flow';

export const runtime = 'nodejs';
export const maxDuration = 60;

function extractBearer(req: NextRequest): string | null {
  const header = req.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  try {
    const originBlock = assertTrustedOrigin(req);
    if (originBlock) return originBlock;

    const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }

    const idToken = extractBearer(req);
    if (!idToken) {
      return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }

    const { jobId } = await context.params;
    if (!jobId || jobId.length > 128) {
      return NextResponse.json({ error: 'INVALID_INPUT' }, { status: 400 });
    }

    const result = await runForgeTick({ jobId, idToken });
    if (result.status === 'not_found') {
      return NextResponse.json({ ...result, expired: true }, { status: 404 });
    }
    if (result.error === 'UNAUTHORIZED') {
      return NextResponse.json(result, { status: 401 });
    }
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    console.error('[Forge Tick POST] Error:', err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
