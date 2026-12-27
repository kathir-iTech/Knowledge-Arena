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
import { isAuthorizedCron } from '@/lib/cron-auth';

export const runtime = 'nodejs';

const MAX_SWEEP_BATCH = 200;
const MAX_AI_JOB_SWEEP_BATCH = 50;
const MAX_DELETE_BATCH_OPS = 450;
const TTL_FLAT_COLLECTIONS = [
  COLLECTIONS.RATE_LIMITS,
  COLLECTIONS.FORGE_CACHE,
  COLLECTIONS.AI_TRANSLATIONS,
] as const;

async function cleanupExpiredFlatCollection(
  db: ReturnType<typeof getAdminDb>,
  collectionName: string,
  now: number,
): Promise<number> {
  const snap = await db
    .collection(collectionName)
    .where('expiresAt', '<', now)
    .select()
    .limit(MAX_SWEEP_BATCH)
    .get();
  if (snap.empty) return 0;

  const batch = db.batch();
  for (const doc of snap.docs) {
    batch.delete(doc.ref);
  }
  await batch.commit();
  return snap.docs.length;
}

async function cleanupExpiredAiJobs(
  db: ReturnType<typeof getAdminDb>,
  now: number,
  errors: string[],
): Promise<number> {
  const snap = await db
    .collection(COLLECTIONS.AI_JOBS)
    .where('expiresAt', '<', now)
    .select()
    .limit(MAX_AI_JOB_SWEEP_BATCH)
    .get();
  if (snap.empty) return 0;

  const hasRecursiveDelete =
    typeof (db as { recursiveDelete?: (ref: FirebaseFirestore.DocumentReference) => Promise<void> }).recursiveDelete === 'function';

  let removed = 0;
  for (const doc of snap.docs) {
    try {
      if (hasRecursiveDelete) {
        await db.recursiveDelete(doc.ref);
      } else {
        const payloadSnap = await doc.ref.collection('payload').select().get();
        for (let i = 0; i < payloadSnap.docs.length; i += MAX_DELETE_BATCH_OPS) {
          const chunk = payloadSnap.docs.slice(i, i + MAX_DELETE_BATCH_OPS);
          const batch = db.batch();
          for (const pDoc of chunk) {
            batch.delete(pDoc.ref);
          }
          if (i + MAX_DELETE_BATCH_OPS >= payloadSnap.docs.length) {
            batch.delete(doc.ref);
          }
          await batch.commit();
        }
        if (payloadSnap.empty) {
          await doc.ref.delete();
        }
      }
      removed++;
    } catch (err) {
      errors.push(`ttl:${COLLECTIONS.AI_JOBS}:${doc.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return removed;
}

export async function GET(req: NextRequest) {
  const auth = req.headers.get('Authorization') ?? '';
  if (!isAuthorizedCron(auth, process.env.CRON_SECRET)) {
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

  const ttlCleaned: Record<string, number> = {};
  for (const colName of TTL_FLAT_COLLECTIONS) {
    try {
      ttlCleaned[colName] = await cleanupExpiredFlatCollection(db, colName, now);
    } catch (err) {
      ttlCleaned[colName] = 0;
      errors.push(`ttl:${colName}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    ttlCleaned[COLLECTIONS.AI_JOBS] = await cleanupExpiredAiJobs(db, now, errors);
  } catch (err) {
    ttlCleaned[COLLECTIONS.AI_JOBS] = 0;
    errors.push(`ttl:${COLLECTIONS.AI_JOBS}: ${err instanceof Error ? err.message : String(err)}`);
  }

  return NextResponse.json({ ok: true, swept, skipped, ttlCleaned, errors });
}
