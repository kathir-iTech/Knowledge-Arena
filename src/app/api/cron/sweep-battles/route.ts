import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  QUIZ_LIVE,
  QUIZ_PAUSED,
  QUIZ_STARTING,
  QUIZ_ABANDONED,
  QUIZ_ABANDONED_AFTER_MS,
} from '@/lib/constants';
import { abandonBattle, getMsOrNull, writeBattleLog } from '@/lib/battle-server';

export const runtime = 'nodejs';

const MAX_SWEEP_BATCH = 200;

export async function GET(req: NextRequest) {
  const auth = req.headers.get('Authorization') ?? '';
  const expected = `Bearer ${process.env.CRON_SECRET ?? ''}`;
  if (!process.env.CRON_SECRET || auth !== expected) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const db = getAdminDb();
  const now = Date.now();
  const snapshot = await db
    .collection(COLLECTIONS.QUIZZES)
    .where('status', 'in', [QUIZ_LIVE, QUIZ_PAUSED, QUIZ_STARTING])
    .orderBy('created_at', 'asc')
    .limit(MAX_SWEEP_BATCH)
    .get()
    .catch(() =>
      db
        .collection(COLLECTIONS.QUIZZES)
        .where('status', 'in', [QUIZ_LIVE, QUIZ_PAUSED, QUIZ_STARTING])
        .limit(MAX_SWEEP_BATCH)
        .get()
    );

  let swept = 0;
  let skipped = 0;
  const errors: string[] = [];

  for (const doc of snapshot.docs) {
    const quizId = doc.id;
    const data = doc.data() as DocumentData;
    const status = String(data.status ?? '');

    const activityAnchor =
      status === QUIZ_LIVE
        ? getMsOrNull(data.question_start_at)
        : status === QUIZ_PAUSED
          ? getMsOrNull(data.paused_at) ?? getMsOrNull(data.question_start_at)
          : getMsOrNull(data.started_at);

    const stale =
      activityAnchor !== null &&
      activityAnchor > 0 &&
      now - activityAnchor >= QUIZ_ABANDONED_AFTER_MS;

    if (!stale) {
      skipped++;
      continue;
    }

    try {
      if (status === QUIZ_LIVE || status === QUIZ_PAUSED) {
        await abandonBattle(quizId, 'system', 'system', { reason: `cron_sweep_${status}` });
      } else if (status === QUIZ_STARTING) {
        await doc.ref.update({
          status: QUIZ_ABANDONED,
          abandoned_at: now,
          question_start_at: null,
          paused_at: null,
        });
        await writeBattleLog({
          quizId,
          event: 'battle_abandoned',
          actor: 'system',
          actorRole: 'system',
          metadata: { reason: 'cron_sweep_starting_stuck' },
        });
      }
      swept++;
    } catch (err) {
      errors.push(`${quizId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return NextResponse.json({ ok: true, swept, skipped, errors });
}
