import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { createForgeJob } from '@/ai/flows/generate-quiz-pdf-flow';
import { getConfiguredKeys } from '@/ai/key-resolver';

export const runtime = 'nodejs';
export const maxDuration = 60;

function extractBearer(req: NextRequest): string | null {
  const header = req.headers.get('Authorization') || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

function mapCreateErrorStatus(code: string): number {
  switch (code) {
    case 'UNAUTHORIZED':
      return 401;
    case 'AI_DISABLED':
      return 403;
    case 'FORGE_RATE_LIMITED':
      return 429;
    case 'PDF_TOO_LARGE':
      return 413;
    case 'INVALID_INPUT':
    case 'PDF_CONTENT_TOO_SHORT':
    case 'PDF_UNSUPPORTED':
      return 400;
    default:
      return 500;
  }
}

export async function POST(req: NextRequest) {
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

  let body: {
    documents?: unknown;
    difficulty?: 'easy' | 'moderate' | 'hard';
    questionCount?: number;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'INVALID_INPUT' }, { status: 400 });
  }

  try {
    const result = await createForgeJob({
      documents: (body.documents ?? []) as Parameters<typeof createForgeJob>[0]['documents'],
      difficulty: body.difficulty ?? 'moderate',
      questionCount: Number(body.questionCount ?? 10),
      idToken,
    });

    if (result.error) {
      return NextResponse.json(
        { ...result, keyCount: getConfiguredKeys().length },
        { status: mapCreateErrorStatus(result.error) }
      );
    }

    return NextResponse.json({
      ...result,
      keyCount: getConfiguredKeys().length,
    });
  } catch (err) {
    console.error('[Forge Jobs POST] Error:', err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
