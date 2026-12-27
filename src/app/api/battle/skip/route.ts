import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { FieldValue, type DocumentData, type DocumentReference } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  QUIZ_LIVE,
  QUIZ_PAUSED,
  QUIZ_FINISHED,
  PS_BLOCKED,
  PS_FINISHED,
  BATTLE_MODE_INDEPENDENT,
} from '@/lib/constants';
import { assertQuizTransition } from '@/lib/battle-machine';
import {
  writeBattleLog,
  isCreator,
  normalizeSkipConfig,
  scoringConfigFrom,
  quizConfigRef,
  evaluateQuestionForAll,
  battleErrorResponse,
  notifyBattleCompleted,
  sweepStaleLiveArena,
  writeQuestionStats,
  awardBattleAchievements,
  findQuestionDocByIndex,
  writeFinalQuizSummary,
  updatePlatformStatsOnFinish,
} from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { dispatchRealtimeSync, syncRoomAdvance, syncRoomEnd } from '@/lib/realtime-sync';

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
    const requestedFromIndex = typeof body.expectedFromIndex === 'number' && Number.isInteger(body.expectedFromIndex)
      ? body.expectedFromIndex
      : null;
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);

    const preSnap = await quizRef.get();
    if (!preSnap.exists) throw new Error('Arena not found');
    const preQuiz = preSnap.data() as DocumentData;
    if (await sweepStaleLiveArena(quizId, preQuiz)) {
      return NextResponse.json(
        { error: 'This battle was abandoned because it was inactive for too long.' },
        { status: 409 }
      );
    }
    if (!isCreator(preQuiz, auth.uid)) {
      throw new Error('Only the Commander can skip a question');
    }
    if (preQuiz.battle_mode === BATTLE_MODE_INDEPENDENT) {
      throw new Error('Cannot skip questions in independent mode');
    }
    if (preQuiz.status !== QUIZ_LIVE && preQuiz.status !== QUIZ_PAUSED) {
      throw new Error(`Cannot skip a question in state: ${preQuiz.status}`);
    }

    const expectedIndex = requestedFromIndex ?? (preQuiz.current_question_index ?? 0);
    const targetQuestion = await findQuestionDocByIndex(quizRef, expectedIndex);
    if (!targetQuestion) {
      throw new Error('No question to skip');
    }

    // Seal the question from new /api/battle/submit arrivals BEFORE evaluating
    // existing submissions, closing the evaluate->skip submission race window.
    await targetQuestion.ref.set({ closed: true }, { merge: true });
    await evaluateQuestionForAll(quizId, targetQuestion.id, auth.uid, 'commander');

    let skippedQuestionId = '';
    let ended = false;
    let alreadySkipped = false;
    let nextQuestionIndex = 0;
    let nextQuestionStartAtMs: number | undefined;
    let nextQuizStatus: 'live' | 'paused' = 'live';

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(quizRef);
      if (!snap.exists) throw new Error('Arena not found');
      const quiz = snap.data() as DocumentData;
      if (!isCreator(quiz, auth.uid)) {
        throw new Error('Only the Commander can skip a question');
      }
      if (quiz.battle_mode === BATTLE_MODE_INDEPENDENT) {
        throw new Error('Cannot skip questions in independent mode');
      }
      if (quiz.status !== QUIZ_LIVE && quiz.status !== QUIZ_PAUSED) {
        throw new Error(`Cannot skip a question in state: ${quiz.status}`);
      }

      const index = quiz.current_question_index ?? 0;
      if (index !== expectedIndex) {
        alreadySkipped = true;
        return;
      }

      const question = await findQuestionDocByIndex(quizRef, index, tx);
      if (!question) throw new Error('No question to skip');
      skippedQuestionId = question.id;

      let questionCount =
        typeof quiz.question_count === 'number' && Number.isFinite(quiz.question_count)
          ? quiz.question_count
          : null;
      if (questionCount === null) {
        const countSnap = await tx.get(quizRef.collection(COLLECTIONS.QUESTIONS).select());
        questionCount = countSnap.size;
      }
      const now = Date.now();
      const nextIndex = index + 1;
      nextQuestionIndex = nextIndex;
      ended = nextIndex >= questionCount;
      nextQuestionStartAtMs = ended ? undefined : now;
      nextQuizStatus = quiz.status === QUIZ_PAUSED ? 'paused' : 'live';
      let nextQuestionRef: DocumentReference | null = null;
      if (!ended) {
        const nextQuestion = await findQuestionDocByIndex(quizRef, nextIndex, tx);
        nextQuestionRef = nextQuestion?.ref ?? null;
      }
      if (ended) {
        assertQuizTransition(String(quiz.status), QUIZ_FINISHED);
      }

      const cfgRef = quizConfigRef(quizId);
      const cfgSnap = await tx.get(cfgRef);
      const config = normalizeSkipConfig(scoringConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined, quiz));

      const partsSnap = await tx.get(quizRef.collection(COLLECTIONS.PARTICIPANTS).select('status'));
      const participantUpdates: Array<{ ref: DocumentReference; data: DocumentData }> = [];
      for (const pSnap of partsSnap.docs) {
        if (pSnap.id === quiz.created_by || pSnap.data()?.status === PS_BLOCKED) continue;
        const updates: DocumentData = {
          skipped_question_ids: FieldValue.arrayUnion(question.id),
        };
        if (ended && pSnap.data()?.status !== PS_FINISHED) {
          updates.status = PS_FINISHED;
          updates.finished_at = now;
        }
        if (config.skip_penalty > 0) {
          const subSnap = await tx.get(
            quizRef
              .collection(COLLECTIONS.QUESTIONS).doc(question.id)
              .collection(COLLECTIONS.SUBMISSIONS).doc(pSnap.id)
          );
          if (!subSnap.exists) {
            updates.score = FieldValue.increment(-config.skip_penalty);
          }
        }
        participantUpdates.push({ ref: pSnap.ref, data: updates });
      }

      const quizUpdate: DocumentData = {
        current_question_index: nextIndex,
        question_start_at: ended ? null : now,
        question_paused_ms: 0,
        commander_absent_since: null,
      };
      if (quiz.status === QUIZ_PAUSED && !ended) {
        quizUpdate.paused_at = now;
      }
      if (ended) {
        quizUpdate.status = QUIZ_FINISHED;
        quizUpdate.ended_at = now;
        quizUpdate.paused_at = null;
      }

      tx.update(quizRef, quizUpdate);
      if (cfgSnap.exists) {
        tx.update(cfgRef, { skipped_question_ids: FieldValue.arrayUnion(question.id) });
      } else {
        tx.set(cfgRef, { skipped_question_ids: [question.id], scoring_config: quiz.scoring_config ?? null });
      }
      tx.update(question.ref, { skipped: true, closed: true });
      if (nextQuestionRef) {
        tx.update(nextQuestionRef, { started_at: now, question_paused_ms: 0 });
      }
      for (const pu of participantUpdates) {
        tx.update(pu.ref, pu.data);
      }
    });

    if (alreadySkipped) {
      return NextResponse.json({ ok: true, ended: false, alreadySkipped: true });
    }

    await writeBattleLog({
      quizId,
      event: 'question_skipped',
      actor: auth.uid,
      actorRole: 'commander',
      metadata: { questionId: skippedQuestionId },
    });
    if (ended) {
      await writeBattleLog({
        quizId,
        event: 'battle_finished',
        actor: auth.uid,
        actorRole: 'commander',
        metadata: { reason: 'question_skipped_last' },
      });
      const allQuestionIdsSnap = await quizRef.collection(COLLECTIONS.QUESTIONS).select().get();
      await Promise.allSettled(
        allQuestionIdsSnap.docs.map(d => writeQuestionStats(quizId, d.id))
      );
      await Promise.allSettled([
        writeFinalQuizSummary(quizId),
        notifyBattleCompleted(quizId),
        awardBattleAchievements(quizId),
        updatePlatformStatsOnFinish(quizId),
      ]);
      dispatchRealtimeSync(syncRoomEnd(quizId, { reason: 'question_skipped_last', actorUid: auth.uid, actorRole: 'commander' }));
    } else {
      dispatchRealtimeSync(syncRoomAdvance(quizId, {
        questionIndex: nextQuestionIndex,
        ...(nextQuestionStartAtMs !== undefined ? { questionStartAtMs: nextQuestionStartAtMs } : {}),
        status: nextQuizStatus,
        actorUid: auth.uid,
        actorRole: 'commander',
      }));
    }
    return NextResponse.json({ ok: true, ended });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
