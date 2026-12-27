import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb, getAdminRtdb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  QUIZ_LIVE,
  PS_BLOCKED,
  BATTLE_MODE_INDEPENDENT,
  COMMANDER_PRESENCE_WINDOW_MS,
} from '@/lib/constants';
import {
  evaluateQuestionForAll,
  advanceQuestion,
  writeBattleLog,
  battleErrorResponse,
  loadQuizDoc,
  sweepStaleLiveArena,
  getMsOrNull,
  findQuestionDocByIndex,
} from '@/lib/battle-server';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['gladiator']);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rateLimitResponse = await enforceRateLimit(`battle:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => ({}));
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);

    const partSnap = await quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid).get();
    if (!partSnap.exists) {
      return NextResponse.json({ error: 'You are not a member of this arena' }, { status: 403 });
    }
    if (partSnap.data()?.status === PS_BLOCKED) {
      return NextResponse.json({ error: 'You are blocked from this arena' }, { status: 403 });
    }

    const { data: quiz } = await loadQuizDoc(quizId);
    if (await sweepStaleLiveArena(quizId, quiz)) {
      return NextResponse.json(
        { error: 'This battle was abandoned because it was inactive for too long.' },
        { status: 409 }
      );
    }
    if (quiz.battle_mode === BATTLE_MODE_INDEPENDENT) {
      return NextResponse.json({ error: 'Cannot auto-advance in independent mode' }, { status: 400 });
    }
    if (quiz.status !== QUIZ_LIVE) {
      return NextResponse.json(
        { error: `Auto-advance requires a live arena (state: ${quiz.status})` },
        { status: 409 }
      );
    }

    const commanderUid = quiz.created_by;
    if (!commanderUid || commanderUid === auth.uid) {
      return NextResponse.json({ error: 'No Commander to advance for this arena' }, { status: 409 });
    }

    const index = quiz.current_question_index ?? 0;
    const currentQuestion = await findQuestionDocByIndex(quizRef, index);
    if (!currentQuestion) {
      return NextResponse.json({ error: 'No active question to advance' }, { status: 409 });
    }

    const startedAt = getMsOrNull(quiz.question_start_at);
    const timerMs = (currentQuestion.data()?.timer || 30) * 1000;
    const now = Date.now();
    if (startedAt === null || now < startedAt + timerMs) {
      return NextResponse.json({ error: 'Question timer has not expired yet' }, { status: 409 });
    }

    const commanderPresence = await getAdminRtdb().ref(`presence/${quizId}/${commanderUid}`).get();
    if (commanderPresence.exists() && commanderPresence.val() !== false && commanderPresence.val()?.online !== false) {
      if (quiz.commander_absent_since) {
        await quizRef.update({ commander_absent_since: null }).catch(() => {});
      }
      return NextResponse.json({ error: 'Commander is present' }, { status: 409 });
    }

    // Server-authoritative Commander absence grace window:
    // Allow immediate advance if timer expired >= COMMANDER_PRESENCE_WINDOW_MS ago,
    // otherwise require an observed server absence record lasting COMMANDER_PRESENCE_WINDOW_MS.
    const expiredForMs = now - (startedAt + timerMs);
    const absentSinceMs = getMsOrNull(quiz.commander_absent_since);
    if (expiredForMs < COMMANDER_PRESENCE_WINDOW_MS) {
      if (absentSinceMs === null) {
        await quizRef.update({ commander_absent_since: now });
        return NextResponse.json(
          { error: 'Commander grace window active — retry shortly', retryAfterMs: COMMANDER_PRESENCE_WINDOW_MS },
          { status: 409 }
        );
      }
      const absentForMs = now - absentSinceMs;
      if (absentForMs < COMMANDER_PRESENCE_WINDOW_MS) {
        return NextResponse.json(
          {
            error: 'Commander grace window active — retry shortly',
            retryAfterMs: COMMANDER_PRESENCE_WINDOW_MS - absentForMs,
          },
          { status: 409 }
        );
      }
    }

    await evaluateQuestionForAll(quizId, currentQuestion.id, auth.uid, 'gladiator');
    const outcome = await advanceQuestion(quizId, index);
    if (outcome.alreadyAdvanced) {
      return NextResponse.json({ ok: true, ended: false, nextIndex: outcome.nextIndex, alreadyAdvanced: true });
    }

    await writeBattleLog({
      quizId,
      event: 'question_advanced',
      actor: auth.uid,
      actorRole: 'gladiator',
      metadata: { auto: true, nextIndex: outcome.nextIndex },
    });
    if (outcome.ended) {
      await writeBattleLog({
        quizId,
        event: 'battle_finished',
        actor: auth.uid,
        actorRole: 'gladiator',
        metadata: { reason: 'commander_auto_advance_final' },
      });
    }

    return NextResponse.json({ ok: true, ended: outcome.ended, nextIndex: outcome.nextIndex });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
