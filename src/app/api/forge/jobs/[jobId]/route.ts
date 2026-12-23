import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { forgeJobService } from '@/services/forge-job.service';
import { AI_JOB_DONE } from '@/lib/constants';

export const runtime = 'nodejs';
export const maxDuration = 30;

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
    }

    const { jobId } = await context.params;
    if (!jobId || jobId.length > 128) {
      return NextResponse.json({ error: 'INVALID_INPUT' }, { status: 400 });
    }

    const job = await forgeJobService.getJob(jobId);
    if (!job || (typeof job.expiresAt === 'number' && job.expiresAt < Date.now())) {
      return NextResponse.json(
        { error: 'Job expired or not found', expired: true },
        { status: 404, headers: { 'Cache-Control': 'no-store' } }
      );
    }
    if (job.userId !== auth.uid && auth.role !== 'executive') {
      return NextResponse.json({ error: 'FORBIDDEN' }, { status: 403 });
    }

    return NextResponse.json(
      {
        jobId: job.id,
        status: job.status,
        generatedCount: job.generatedCount,
        questionCount: job.questionCount,
        progressNote: job.progressNote,
        engine: job.engine,
        error: job.error,
        difficulty: job.difficulty,
        questions: job.status === AI_JOB_DONE ? (job.questions ?? []) : [],
        updatedAt: job.updatedAt,
        expiresAt: job.expiresAt,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (err) {
    console.error('[Forge Job GET] Error:', err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
