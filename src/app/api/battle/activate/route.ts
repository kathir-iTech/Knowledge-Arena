import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  QUIZ_LIVE,
  PS_BLOCKED,
  BATTLE_MODE_INDEPENDENT,
  STARTING_TRANSITION_MS,
} from '@/lib/constants';
import {
  assertQuizTransition,
  shuffledOrder,
  buildPerQuestionOptionShuffle,
} from '@/lib/battle-machine';
import { selectNextQuestion } from '@/lib/cat-engine';
import {
  writeBattleLog,
  getMsOrNull,
  isCreator,
  battleErrorResponse,
  toCatBank,
  findQuestionDocByIndex,
} from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { dispatchRealtimeSync, syncRoomInitFromFirestore } from '@/lib/realtime-sync';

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
    let didActivate = false;
    await db.runTransaction(async (tx) => {
      const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
      const snap = await tx.get(quizRef);
      if (!snap.exists) throw new Error('Arena not found');
      const quiz = snap.data() as DocumentData;

      if (!isCreator(quiz, auth.uid)) {
        const memberSnap = await tx.get(
          quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid)
        );
        if (!memberSnap.exists) {
          throw new Error('You are not a member of this arena');
        }
        if (memberSnap.data()?.status === PS_BLOCKED) {
          throw new Error('You are blocked from this arena');
        }
      }

      const currentStatus = String(quiz.status ?? '');
      if (currentStatus === QUIZ_LIVE) return;
      assertQuizTransition(currentStatus, QUIZ_LIVE);

      const startedAt = getMsOrNull(quiz.started_at);
      if (startedAt === null || Date.now() - startedAt < STARTING_TRANSITION_MS) {
        throw new Error('Battle has not finished its starting countdown yet');
      }

      const now = Date.now();
      const pendingPartUpdates: Array<{ ref: FirebaseFirestore.DocumentReference; data: DocumentData }> = [];
      let syncFirstQuestionRef: FirebaseFirestore.DocumentReference | null = null;

      if (quiz.battle_mode === BATTLE_MODE_INDEPENDENT) {
        const [qSnap, partsSnap] = await Promise.all([
          tx.get(quizRef.collection(COLLECTIONS.QUESTIONS).select('options', 'questionStats', 'sort_index').orderBy('sort_index')),
          tx.get(quizRef.collection(COLLECTIONS.PARTICIPANTS).select('status', 'current_question_index', 'question_order', 'option_shuffle')),
        ]);
        const questions = qSnap.docs.map(d => ({
          id: d.id,
          optionCount: Array.isArray(d.data()?.options) ? d.data().options.length : 4,
        }));
        const questionIds = questions.map(q => q.id);
        const isAdaptiveCat = quiz.start_config?.adaptive_cat === true;
        const firstCatItem = isAdaptiveCat ? selectNextQuestion(0, [], toCatBank(qSnap.docs)) : null;

        for (const pSnap of partsSnap.docs) {
          if (pSnap.id === quiz.created_by || pSnap.data()?.status === PS_BLOCKED) continue;
          const pData = pSnap.data() ?? {};
          const partUpdate: DocumentData = {
            current_question_index:
              typeof pData.current_question_index === 'number' && pData.current_question_index >= 0
                ? pData.current_question_index
                : 0,
            question_start_at: now,
            question_paused_ms: 0,
          };
          if (!Array.isArray(pData.question_order) || pData.question_order.length === 0) {
            if (isAdaptiveCat && firstCatItem) {
              partUpdate.question_order = [firstCatItem.questionId];
              partUpdate.cat_theta = 0;
              partUpdate.adaptive_correct_count = 0;
            } else {
              partUpdate.question_order = shuffledOrder(questionIds);
            }
          }
          if (!pData.option_shuffle || typeof pData.option_shuffle !== 'object') {
            partUpdate.option_shuffle = buildPerQuestionOptionShuffle(questions);
          }
          pendingPartUpdates.push({ ref: pSnap.ref, data: partUpdate });
        }
      } else {
        const firstQuestion = await findQuestionDocByIndex(quizRef, 0, tx);
        syncFirstQuestionRef = firstQuestion?.ref ?? null;
      }

      didActivate = true;
      tx.update(quizRef, {
        status: QUIZ_LIVE,
        current_question_index: 0,
        question_start_at: now,
        question_paused_ms: 0,
        commander_absent_since: null,
      });
      if (syncFirstQuestionRef) {
        tx.update(syncFirstQuestionRef, {
          started_at: now,
          question_paused_ms: 0,
        });
      }
      for (const pu of pendingPartUpdates) {
        tx.update(pu.ref, pu.data);
      }
    });

    if (didActivate) {
      await writeBattleLog({ quizId, event: 'battle_activated', actor: auth.uid, actorRole: auth.role });
      dispatchRealtimeSync(syncRoomInitFromFirestore(quizId));
    }
    return NextResponse.json({ ok: true, alreadyLive: !didActivate });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
