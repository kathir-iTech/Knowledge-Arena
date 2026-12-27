import { NextRequest, NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import {
  COLLECTIONS,
  PS_BLOCKED,
  PS_FINISHED,
  BATTLE_MODE_INDEPENDENT,
} from '@/lib/constants';
import { canSubmitAnswer } from '@/lib/battle-machine';
import {
  battleErrorResponse,
  loadQuizDoc,
  sweepStaleLiveArena,
} from '@/lib/battle-server';
import { logSecurityViolation } from '@/lib/security-log';
import {
  canonicalSubmissionPayload,
  hmacHex,
  isSubmissionTimestampFresh,
  submissionKey,
} from '@/lib/submit-answer';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

const MAX_OPTION_INDEX = 3;

interface ParticipantData {
  status?: string;
  session_token?: string;
  session_nonce?: string;
  question_order?: string[];
  current_question_index?: number;
}

interface QuizData {
  status?: string;
  battle_mode?: string;
  current_question_index?: number;
}

function safeEqual(hexA: string, hexB: string): boolean {
  if (hexA.length !== hexB.length || hexA.length === 0) return false;
  return timingSafeEqual(Buffer.from(hexA, 'hex'), Buffer.from(hexB, 'hex'));
}

function parseOptionalSessionNonce(raw: unknown): { value?: string; invalid: boolean } {
  if (raw === undefined || raw === null) return { invalid: false };
  if (typeof raw !== 'string') return { invalid: true };
  const trimmed = raw.trim();
  if (!trimmed) return { invalid: false };
  if (trimmed.length < 8 || trimmed.length > 128) return { invalid: true };
  return { value: trimmed, invalid: false };
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['gladiator', 'commander']);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rateLimitResponse = await enforceRateLimit(`battle:submit:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : '';
    const selectedOption = body.selectedOption;
    const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
    const clientTime = body.clientTime;
    const signature = typeof body.signature === 'string' ? body.signature.trim() : '';
    const parsedSessionNonce = parseOptionalSessionNonce(body.sessionNonce);

    if (!quizId || !questionId) {
      return NextResponse.json({ error: 'Missing quizId or questionId' }, { status: 400 });
    }
    if (parsedSessionNonce.invalid) {
      return NextResponse.json({ error: 'Invalid sessionNonce' }, { status: 400 });
    }
    const sessionNonce = parsedSessionNonce.value;
    if (
      typeof selectedOption !== 'number' ||
      !Number.isInteger(selectedOption) ||
      selectedOption < 0 ||
      selectedOption > MAX_OPTION_INDEX
    ) {
      return NextResponse.json({ error: 'Invalid selected_option' }, { status: 400 });
    }
    if (!nonce || nonce.length < 8 || nonce.length > 128) {
      return NextResponse.json({ error: 'Invalid nonce' }, { status: 400 });
    }
    if (typeof clientTime !== 'number' || !isSubmissionTimestampFresh(clientTime)) {
      logSecurityViolation(auth.uid, 'stale_submission_timestamp', `quiz=${quizId} question=${questionId}`, {
        quizId,
        questionId,
        clientTime,
        serverTime: Date.now(),
      });
      return NextResponse.json({ error: 'Submission timestamp expired — refresh and retry' }, { status: 400 });
    }
    if (!signature || signature.length < 32) {
      return NextResponse.json({ error: 'Missing submission signature' }, { status: 400 });
    }

    const db = getAdminDb();

    const { ref: quizRef, data: quiz } = await loadQuizDoc(quizId);
    if (await sweepStaleLiveArena(quizId, quiz)) {
      return NextResponse.json(
        { error: 'This battle was abandoned because it was inactive for too long.' },
        { status: 409 }
      );
    }
    if (!canSubmitAnswer(String(quiz.status ?? ''))) {
      throw new Error('Battle is not live');
    }

    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid);
    const partSnap = await partRef.get();
    if (!partSnap.exists) {
      throw new Error('You are not a member of this arena');
    }
    const participant = (partSnap.data() ?? {}) as ParticipantData;
    if (participant.status === PS_BLOCKED) {
      throw new Error('blocked from this arena');
    }
    if (participant.status === PS_FINISHED) {
      return NextResponse.json({ error: 'You have already finished this battle' }, { status: 409 });
    }
    if (
      sessionNonce &&
      typeof participant.session_nonce === 'string' &&
      participant.session_nonce.length > 0 &&
      participant.session_nonce !== sessionNonce
    ) {
      return NextResponse.json(
        { error: 'Session moved to another tab or device', code: 'SESSION_SUPERSEDED' },
        { status: 409 },
      );
    }

    const sessionToken = typeof participant.session_token === 'string' ? participant.session_token : '';
    if (!sessionToken) {
      logSecurityViolation(auth.uid, 'missing_submission_key', `quiz=${quizId} question=${questionId}`, {
        quizId,
        questionId,
      });
      return NextResponse.json({ error: 'Battle session token missing — please rejoin the battle' }, { status: 403 });
    }
    const expected = await hmacHex(
      submissionKey(sessionToken, auth.uid, quizId),
      canonicalSubmissionPayload({ quizId, questionId, selectedOption, nonce, clientTime })
    );
    if (!safeEqual(expected.toLowerCase(), signature.toLowerCase())) {
      logSecurityViolation(auth.uid, 'invalid_submission_signature', `quiz=${quizId} question=${questionId}`, {
        quizId,
        questionId,
        nonce,
      });
      return NextResponse.json({ error: 'Submission signature verification failed' }, { status: 403 });
    }

    const qRef = quizRef.collection(COLLECTIONS.QUESTIONS).doc(questionId);
    const subRef = qRef.collection(COLLECTIONS.SUBMISSIONS).doc(auth.uid);

    const outcome = await db.runTransaction(async (t) => {
      const [quizSnap, pSnapTx, qSnap, subSnap] = await Promise.all([
        t.get(quizRef),
        t.get(partRef),
        t.get(qRef),
        t.get(subRef),
      ]);
      if (!quizSnap.exists) throw new Error('Arena not found');
      const quizData = (quizSnap.data() ?? {}) as QuizData;
      if (!canSubmitAnswer(String(quizData.status ?? ''))) throw new Error('Battle is not live');

      if (!pSnapTx.exists) throw new Error('You are not a member of this arena');
      const partData = (pSnapTx.data() ?? {}) as ParticipantData;
      if (partData.status === PS_BLOCKED) throw new Error('blocked from this arena');
      if (partData.status === PS_FINISHED) {
        return { code: 'finished' as const, alreadySubmitted: false };
      }
      if (
        sessionNonce &&
        typeof partData.session_nonce === 'string' &&
        partData.session_nonce.length > 0 &&
        partData.session_nonce !== sessionNonce
      ) {
        return { code: 'superseded' as const, alreadySubmitted: false };
      }

      if (subSnap.exists) {
        return { code: 'ok' as const, alreadySubmitted: true };
      }

      if (!qSnap.exists) {
        return { code: 'wrong-question' as const, alreadySubmitted: false };
      }
      const qData = qSnap.data();
      if (qData?.closed === true || qData?.scored === true) {
        return { code: 'wrong-question' as const, alreadySubmitted: false };
      }

      const order = Array.isArray(partData.question_order)
        ? (partData.question_order as string[])
        : null;
      const partIndex = typeof partData.current_question_index === 'number'
        ? partData.current_question_index
        : 0;
      let isCurrent = false;
      if (order && order.length > 0) {
        isCurrent = partIndex >= 0 && partIndex < order.length && order[partIndex] === questionId;
      } else {
        const sortIndex = qData?.sort_index;
        const quizIndex = typeof quizData.current_question_index === 'number'
          ? quizData.current_question_index
          : 0;
        const mode = quizData.battle_mode || BATTLE_MODE_INDEPENDENT;
        isCurrent =
          typeof sortIndex === 'number' &&
          sortIndex === quizIndex &&
          (mode !== BATTLE_MODE_INDEPENDENT || !order);
      }
      if (!isCurrent) {
        return { code: 'wrong-question' as const, alreadySubmitted: false };
      }

      t.set(subRef, {
        question_id: questionId,
        user_id: auth.uid,
        selected_option: selectedOption,
        submittedAt: Timestamp.now(),
        clientTime: Math.floor(clientTime),
      });
      return { code: 'ok' as const, alreadySubmitted: false };
    });

    if (outcome.code === 'finished') {
      return NextResponse.json({ error: 'You have already finished this battle' }, { status: 409 });
    }
    if (outcome.code === 'superseded') {
      return NextResponse.json(
        { error: 'Session moved to another tab or device', code: 'SESSION_SUPERSEDED' },
        { status: 409 },
      );
    }
    if (outcome.code === 'wrong-question') {
      logSecurityViolation(auth.uid, 'submission_wrong_question', `quiz=${quizId} question=${questionId}`, {
        quizId,
        questionId,
      });
      return NextResponse.json({ error: 'That is not the current question' }, { status: 409 });
    }
    return NextResponse.json({ ok: true, alreadySubmitted: outcome.alreadySubmitted });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
