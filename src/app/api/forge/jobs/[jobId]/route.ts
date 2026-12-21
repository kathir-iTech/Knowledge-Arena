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
  const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
  if (!auth) {
    return NextResponse.json({ error: 'UNAUTHORIZED' }, { status: 401 });
  }

  const { jobId } = await context.params;
  if (!jobId || jobId.length > 128) {
    return NextResponse.json({ error: 'INVALID_INPUT' }, { status: 400 });
  }

  const job = await forgeJobService.getJob(jobId);
  if (!job) {
    return NextResponse.json({ error: 'FORGE_JOB_NOT_FOUND' }, { status: 404 });
  }
  if (job.userId !== auth.uid && auth.role !== 'executive') {
    return NextResponse.json({ error: 'FORBIDDEN' }, { status: 403 });
  }

  return NextResponse.json({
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
  });
}
