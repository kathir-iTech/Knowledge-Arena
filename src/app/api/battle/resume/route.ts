import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, QUIZ_LIVE, BATTLE_MODE_INDEPENDENT } from '@/lib/constants';
import { assertQuizTransition } from '@/lib/battle-machine';
import {
  writeBattleLog,
  isCreator,
  getMs,
  getMsOrNull,
  battleErrorResponse,
  sweepStaleLiveArena,
  findQuestionDocByIndex,
} from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { dispatchRealtimeSync, syncRoomResume } from '@/lib/realtime-sync';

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

    let pausedMs = 0;
    let didResume = false;
    let resumedStartAtMs: number | undefined;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(quizRef);
      if (!snap.exists) throw new Error('Arena not found');
      const quiz = snap.data() as DocumentData;
      if (!isCreator(quiz, auth.uid)) {
        throw new Error('Only the Commander can resume this arena');
      }
      const status = String(quiz.status ?? '');
      if (status === QUIZ_LIVE) {
        return;
      }
      assertQuizTransition(status, QUIZ_LIVE);

      const now = Date.now();
      const pausedAtMs = getMsOrNull(quiz.paused_at);
      pausedMs = pausedAtMs !== null ? Math.max(0, now - pausedAtMs) : 0;

      // Firestore requires ALL transaction reads BEFORE ANY writes.
      const pendingPartUpdates: Array<{ ref: FirebaseFirestore.DocumentReference; data: DocumentData }> = [];
      let activeQuestionUpdate: { ref: FirebaseFirestore.DocumentReference; data: DocumentData } | null = null;
      if (quiz.battle_mode === BATTLE_MODE_INDEPENDENT) {
        const partsSnap = await tx.get(
          quizRef.collection(COLLECTIONS.PARTICIPANTS).select('question_start_at')
        );
        for (const pSnap of partsSnap.docs) {
          const pData = pSnap.data() as DocumentData;
          if (pData?.question_start_at) {
            pendingPartUpdates.push({
              ref: pSnap.ref,
              data: {
                question_start_at: getMs(pData.question_start_at) + pausedMs,
                question_paused_ms: FieldValue.increment(pausedMs),
              },
            });
          }
        }
      } else if (pausedMs > 0) {
        const activeIdx =
          typeof quiz.current_question_index === 'number' && quiz.current_question_index >= 0
            ? quiz.current_question_index
            : 0;
        const activeQ = await findQuestionDocByIndex(quizRef, activeIdx, tx);
        const activeQStartedAt = activeQ ? getMsOrNull(activeQ.data()?.started_at) : null;
        if (activeQ && activeQStartedAt !== null && activeQStartedAt > 0) {
          activeQuestionUpdate = {
            ref: activeQ.ref,
            data: {
              started_at: activeQStartedAt + pausedMs,
              question_paused_ms: FieldValue.increment(pausedMs),
            },
          };
        }
      }

      didResume = true;
      const update: DocumentData = {
        status: QUIZ_LIVE,
        paused_at: null,
        paused_ms: (quiz.paused_ms || 0) + pausedMs,
        question_paused_ms: FieldValue.increment(pausedMs),
        commander_absent_since: null,
      };
      if (quiz.question_start_at) {
        resumedStartAtMs = getMs(quiz.question_start_at) + pausedMs;
        update.question_start_at = resumedStartAtMs;
      }
      tx.update(quizRef, update);
      if (activeQuestionUpdate) {
        tx.update(activeQuestionUpdate.ref, activeQuestionUpdate.data);
      }
      for (const pu of pendingPartUpdates) {
        tx.update(pu.ref, pu.data);
      }
    });

    if (didResume) {
      await writeBattleLog({
        quizId,
        event: 'battle_resumed',
        actor: auth.uid,
        actorRole: 'commander',
        metadata: { pausedMs },
      });
      dispatchRealtimeSync(syncRoomResume(quizId, {
        pausedMs,
        ...(resumedStartAtMs !== undefined ? { questionStartAtMs: resumedStartAtMs } : {}),
        actorUid: auth.uid,
        actorRole: 'commander',
      }));
    }
    return NextResponse.json({ ok: true, pausedMs, alreadyResumed: !didResume });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
