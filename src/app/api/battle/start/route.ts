import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, QUIZ_STARTING, PS_BLOCKED } from '@/lib/constants';
import { assertQuizTransition } from '@/lib/battle-machine';
import { writeBattleLog, isCreator, battleErrorResponse } from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { dispatchRealtimeSync, syncRoomInitFromFirestore } from '@/lib/realtime-sync';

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
    await db.runTransaction(async (tx) => {
      const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
      const snap = await tx.get(quizRef);
      if (!snap.exists) throw new Error('Arena not found');
      const quiz = snap.data() as DocumentData;
      if (!isCreator(quiz, auth.uid)) {
        throw new Error('Only the Commander can start this arena');
      }

      const currentStatus = String(quiz.status ?? '');
      if (currentStatus === QUIZ_STARTING) return;
      assertQuizTransition(currentStatus, QUIZ_STARTING);

      const qSnap = await tx.get(quizRef.collection(COLLECTIONS.QUESTIONS).limit(1));
      if (qSnap.empty) {
        throw new Error('Cannot start an arena with no questions');
      }

      if (quiz.start_config?.require_all_ready === true) {
        const partsSnap = await tx.get(quizRef.collection(COLLECTIONS.PARTICIPANTS).select('ready', 'status'));
        const gladiators = partsSnap.docs.filter(
          d => d.id !== quiz.created_by && d.data()?.status !== PS_BLOCKED
        );
        if (gladiators.length === 0) {
          throw new Error('Cannot start: waiting for at least one gladiator to join');
        }
        const unready = gladiators.some(d => d.data()?.ready !== true);
        if (unready) {
          throw new Error('All gladiators must be ready before starting');
        }
      }

      tx.update(quizRef, {
        status: QUIZ_STARTING,
        started_at: Date.now(),
        commander_absent_since: null,
      });
    });

    await writeBattleLog({ quizId, event: 'battle_started', actor: auth.uid, actorRole: 'commander' });
    dispatchRealtimeSync(syncRoomInitFromFirestore(quizId));
    return NextResponse.json({ ok: true });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
