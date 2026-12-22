import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, BATTLE_MODE_INDEPENDENT } from '@/lib/constants';
import {
  evaluateQuestionForAll,
  evaluateQuestionForUser,
  endBattleIfAllFinished,
  isCreator,
  battleErrorResponse,
  sweepStaleLiveArena,
} from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';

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
    const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : '';
    if (!quizId || !questionId) {
      return NextResponse.json({ error: 'Missing quizId or questionId' }, { status: 400 });
    }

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

    const mode = quiz.battle_mode || 'synchronized';
    const qDoc = await quizRef.collection(COLLECTIONS.QUESTIONS).doc(questionId).get();
    if (!qDoc.exists) throw new Error('Question not found');

    if (auth.role === 'commander' && isCreator(quiz, auth.uid)) {
      await evaluateQuestionForAll(quizId, questionId, auth.uid, 'commander');
      return NextResponse.json({ ok: true });
    }

    if (auth.role === 'gladiator' || (auth.role === 'commander' && !isCreator(quiz, auth.uid))) {
      if (mode !== BATTLE_MODE_INDEPENDENT) {
        return NextResponse.json(
          { error: 'Independent evaluation requires independent battle mode' },
          { status: 400 }
        );
      }
      const { allFinished } = await evaluateQuestionForUser(quizId, questionId, auth.uid);
      if (allFinished) {
        await endBattleIfAllFinished(quizId);
      }
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
