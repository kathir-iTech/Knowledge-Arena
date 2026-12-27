import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, QUIZ_LIVE, PS_BLOCKED, BATTLE_MODE_INDEPENDENT } from '@/lib/constants';
import {
  evaluateQuestionForAll,
  finishBattle,
  isCreator,
  getMsOrNull,
  battleErrorResponse,
  sweepStaleLiveArena,
  findQuestionDocByIndex,
} from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { dispatchRealtimeSync, syncRoomEnd } from '@/lib/realtime-sync';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['commander', 'gladiator']);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rateLimitResponse = await enforceRateLimit(`battle:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => ({}));
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const quizSnap = await quizRef.get();
    if (!quizSnap.exists) throw new Error('Arena not found');
    const quiz = quizSnap.data() as DocumentData;

    if (await sweepStaleLiveArena(quizId, quiz)) {
      return NextResponse.json(
        { error: 'This battle was abandoned because it was inactive for too long.' },
        { status: 409 }
      );
    }

    if (auth.role === 'gladiator' && !isCreator(quiz, auth.uid)) {
      const partSnap = await quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid).get();
      if (!partSnap.exists) {
        throw new Error('You are not a member of this arena');
      }
      if (partSnap.data()?.status === PS_BLOCKED) {
        throw new Error('You are blocked from this arena');
      }
      if (quiz.battle_mode === BATTLE_MODE_INDEPENDENT) {
        throw new Error('Cannot auto-end independent mode battle directly');
      }
      if (quiz.status !== QUIZ_LIVE) {
        throw new Error(`Battle cannot end in state: ${quiz.status}`);
      }

      const index = quiz.current_question_index ?? 0;
      const questionCount = quiz.question_count ?? 0;
      if (index < questionCount - 1) {
        throw new Error('Battle can only end after the final question');
      }

      const startedAt = getMsOrNull(quiz.question_start_at);
      if (startedAt === null) {
        throw new Error('Question timer has not started yet');
      }
      const question = await findQuestionDocByIndex(quizRef, index);
      if (!question) {
        throw new Error('Question not found');
      }
      const timerMs = (question.data()?.timer || 30) * 1000;
      if (Date.now() - startedAt < timerMs) {
        throw new Error('Question timer has not expired yet');
      }
      await evaluateQuestionForAll(quizId, question.id, auth.uid, 'gladiator');
      await finishBattle(quizId, auth.uid, 'gladiator', { reason: 'auto_end_final_question' });
      dispatchRealtimeSync(syncRoomEnd(quizId, { reason: 'auto_end_final_question' }));
      return NextResponse.json({ ok: true });
    }

    if (!isCreator(quiz, auth.uid)) {
      throw new Error('Only the Commander can end this battle');
    }
    await finishBattle(quizId, auth.uid, 'commander');
    dispatchRealtimeSync(syncRoomEnd(quizId, { actorUid: auth.uid, actorRole: 'commander' }));
    return NextResponse.json({ ok: true });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
