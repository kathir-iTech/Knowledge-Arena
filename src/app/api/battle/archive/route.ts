import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, QUIZ_ARCHIVED } from '@/lib/constants';
import { assertQuizTransition } from '@/lib/battle-machine';
import { writeBattleLog, isCreator, battleErrorResponse } from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'commander');
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rateLimitResponse = await enforceRateLimit(`battle:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => ({}));
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const db = getAdminDb();
    let didArchive = false;
    await db.runTransaction(async (tx) => {
      const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
      const snap = await tx.get(quizRef);
      if (!snap.exists) throw new Error('Arena not found');
      const quiz = snap.data() as DocumentData;
      if (!isCreator(quiz, auth.uid)) {
        throw new Error('Only the Commander can archive this arena');
      }
      const status = String(quiz.status ?? '');
      if (status === QUIZ_ARCHIVED) return;
      assertQuizTransition(status, QUIZ_ARCHIVED);

      didArchive = true;
      tx.update(quizRef, { status: QUIZ_ARCHIVED, archived: true });
    });

    if (didArchive) {
      await writeBattleLog({ quizId, event: 'battle_archived', actor: auth.uid, actorRole: 'commander' });
    }
    return NextResponse.json({ ok: true, alreadyArchived: !didArchive });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
