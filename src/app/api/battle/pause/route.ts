import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, QUIZ_PAUSED } from '@/lib/constants';
import { assertQuizTransition } from '@/lib/battle-machine';
import { writeBattleLog, isCreator, battleErrorResponse, sweepStaleLiveArena } from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { dispatchRealtimeSync, syncRoomPause } from '@/lib/realtime-sync';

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
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const preSnap = await quizRef.get();
    if (!preSnap.exists) throw new Error('Arena not found');
    if (await sweepStaleLiveArena(quizId, preSnap.data() as DocumentData)) {
      return NextResponse.json(
        { error: 'This battle was abandoned because it was inactive for too long.' },
        { status: 409 }
      );
    }

    let didPause = false;
    let pausedAtMs: number | undefined;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(quizRef);
      if (!snap.exists) throw new Error('Arena not found');
      const quiz = snap.data() as DocumentData;
      if (!isCreator(quiz, auth.uid)) {
        throw new Error('Only the Commander can pause this arena');
      }
      const status = String(quiz.status ?? '');
      if (status === QUIZ_PAUSED) return;
      assertQuizTransition(status, QUIZ_PAUSED);

      didPause = true;
      pausedAtMs = Date.now();
      tx.update(quizRef, {
        status: QUIZ_PAUSED,
        paused_at: pausedAtMs,
        commander_absent_since: null,
      });
    });

    if (didPause) {
      await writeBattleLog({ quizId, event: 'battle_paused', actor: auth.uid, actorRole: 'commander' });
      dispatchRealtimeSync(syncRoomPause(quizId, { pausedAtMs, actorUid: auth.uid, actorRole: 'commander' }));
    }
    return NextResponse.json({ ok: true, alreadyPaused: !didPause });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
