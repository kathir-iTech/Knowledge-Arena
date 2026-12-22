import { NextRequest, NextResponse } from 'next/server';
import { Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseToken } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  PS_BLOCKED,
  PS_PLAYING,
  ROOM_CODE_LENGTH,
  BATTLE_MODE_INDEPENDENT,
} from '@/lib/constants';
import {
  canJoinArena,
  isBattleActive,
  shuffledOrder,
  buildPerQuestionOptionShuffle,
} from '@/lib/battle-machine';
import { selectNextQuestion } from '@/lib/cat-engine';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import {
  quizConfigRef,
  normalizeGovernanceConfig,
  governanceConfigFrom,
  writeBattleLog,
  toCatBank,
} from '@/lib/battle-server';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const auth = await verifyFirebaseToken(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const rateLimitResponse = await enforceRateLimit(`battle:join:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  const body = await req.json().catch(() => ({}));
  const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : undefined;
  const sessionToken = typeof body.sessionToken === 'string' && body.sessionToken.trim().length > 0
    ? body.sessionToken.trim().slice(0, 128)
    : undefined;

  if (!quizId || quizId.length !== ROOM_CODE_LENGTH) {
    return NextResponse.json({ error: 'Invalid quiz code' }, { status: 400 });
  }

  try {
    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid);
    const userRef = db.collection(COLLECTIONS.USERS).doc(auth.uid);

    let isNewJoin = false;
    let joinedRole: string = auth.role || 'gladiator';

    await db.runTransaction(async (tx) => {
      const [quizSnap, cfgSnap, userSnap, existingPartSnap, partsSnap] = await Promise.all([
        tx.get(quizRef),
        tx.get(quizConfigRef(quizId)),
        tx.get(userRef),
        tx.get(partRef),
        tx.get(quizRef.collection(COLLECTIONS.PARTICIPANTS)),
      ]);

      if (!quizSnap.exists) throw new Error('Quiz not found');
      const quizData = quizSnap.data() as DocumentData;
      const status = String(quizData.status ?? '');
      const isCreatorUser = typeof quizData.created_by === 'string' && quizData.created_by === auth.uid;
      if (isCreatorUser) joinedRole = 'commander';

      if (userSnap.exists && (userSnap.data()?.disabled === true || userSnap.data()?.deleted === true)) {
        throw new Error('Your account has been disabled. Please contact an administrator.');
      }

      if (existingPartSnap.exists && existingPartSnap.data()?.status === PS_BLOCKED) {
        logSecurityEventThrottled(`battle_join_denied:${quizId}:${auth.uid}`, {
          event: 'battle_join_denied',
          actor: auth.uid,
          target: quizId,
          detail: 'blocked_participant_join',
        });
        throw new Error('You have been removed from this arena by the Commander.');
      }

      const gov = normalizeGovernanceConfig(governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined));
      if (!isCreatorUser && !canJoinArena(status)) {
        if (!(isBattleActive(status) && (gov.allow_late_join || existingPartSnap.exists))) {
          throw new Error(
            isBattleActive(status)
              ? 'This battle has already started. Late joining is not permitted.'
              : 'This arena is no longer accepting participants.'
          );
        }
      }

      const allowedDomainRaw = quizData.allowed_gladiator_domain as string | null | undefined;
      const allowedDomain = typeof allowedDomainRaw === 'string' ? allowedDomainRaw.trim().toLowerCase() : '';
      if (allowedDomain && !isCreatorUser) {
        const docEmail = userSnap.exists ? userSnap.data()?.email : null;
        const emailRaw = auth.email || (typeof docEmail === 'string' ? docEmail : '');
        const emailLower = emailRaw.trim().toLowerCase();
        const parts = emailLower.split('@');
        const emailDomain = parts.length === 2 ? parts[1] : '';
        if (emailDomain !== allowedDomain) {
          logSecurityEventThrottled(`battle_join_denied:${quizId}:${auth.uid}`, {
            event: 'battle_join_denied',
            actor: auth.uid,
            target: quizId,
            detail: `domain_mismatch:${emailDomain || 'unknown'}`,
          });
          throw new Error(`This battle is only open to @${allowedDomain} students.`);
        }
      }

      const activeGladiatorCount = partsSnap.docs.filter(
        d => d.id !== quizData.created_by && d.data()?.status !== PS_BLOCKED
      ).length;

      const maxPartsRaw = quizData.max_participants;
      const maxParts =
        typeof maxPartsRaw === 'number' && Number.isFinite(maxPartsRaw) && maxPartsRaw > 0
          ? Math.floor(maxPartsRaw)
          : null;
      if (!existingPartSnap.exists && !isCreatorUser && maxParts !== null && activeGladiatorCount >= maxParts) {
        throw new Error('This arena is full. Please contact your Commander.');
      }

      const isActiveIndependent =
        quizData.battle_mode === BATTLE_MODE_INDEPENDENT && isBattleActive(status) && !isCreatorUser;
      let independentInit: {
        question_order?: string[];
        option_shuffle?: Record<string, number[]>;
        current_question_index?: number;
        question_start_at?: number;
      } | null = null;

      if (
        isActiveIndependent &&
        (!existingPartSnap.exists || !Array.isArray(existingPartSnap.data()?.question_order))
      ) {
        const qSnap = await tx.get(quizRef.collection(COLLECTIONS.QUESTIONS).orderBy('sort_index'));
        const questions = qSnap.docs.map(d => ({
          id: d.id,
          optionCount: Array.isArray(d.data()?.options) ? d.data().options.length : 4,
        }));
        const isAdaptiveCat = quizData.start_config?.adaptive_cat === true;
        const firstCatItem = isAdaptiveCat ? selectNextQuestion(0, [], toCatBank(qSnap.docs)) : null;
        independentInit = {
          question_order: isAdaptiveCat && firstCatItem ? [firstCatItem.questionId] : shuffledOrder(questions.map(q => q.id)),
          option_shuffle: buildPerQuestionOptionShuffle(questions),
          current_question_index:
            existingPartSnap.exists &&
            typeof existingPartSnap.data()?.current_question_index === 'number' &&
            existingPartSnap.data()!.current_question_index >= 0
              ? existingPartSnap.data()!.current_question_index
              : 0,
          question_start_at: existingPartSnap.exists && existingPartSnap.data()?.question_start_at
            ? existingPartSnap.data()?.question_start_at
            : Date.now(),
          ...(isAdaptiveCat ? { cat_theta: 0, adaptive_correct_count: 0 } : {}),
        };
      }

      if (existingPartSnap.exists) {
        const update: DocumentData = {
          lastSeen: Timestamp.now(),
          ...(independentInit ?? {}),
        };
        if (sessionToken) update.session_token = sessionToken;
        if (name && !existingPartSnap.data()?.name) update.name = name;
        tx.update(partRef, update);
        if (!isCreatorUser) {
          tx.update(quizRef, { participantCount: activeGladiatorCount });
        }
        return;
      }

      isNewJoin = true;
      const newParticipant: DocumentData = {
        user_id: auth.uid,
        score: 0,
        status: PS_PLAYING,
        violations_count: 0,
        ready: false,
        lastSeen: Timestamp.now(),
        ...(independentInit ?? {}),
      };
      if (sessionToken) newParticipant.session_token = sessionToken;
      if (name) newParticipant.name = name;

      tx.set(partRef, newParticipant);
      tx.update(quizRef, {
        participantCount: isCreatorUser ? activeGladiatorCount : activeGladiatorCount + 1,
      });
    });

    if (isNewJoin && joinedRole === 'gladiator') {
      await writeBattleLog({
        quizId,
        event: 'gladiator_joined',
        actor: auth.uid,
        actorRole: joinedRole,
      });
    }

    return NextResponse.json({ ok: true, joined: true, isNewJoin });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to join arena';
    if (
      message.includes('not found') ||
      message.includes('disabled') ||
      message.includes('removed') ||
      message.includes('only open to') ||
      message.includes('full') ||
      message.includes('already started') ||
      message.includes('no longer accepting')
    ) {
      const status = message.includes('not found') ? 404 : message.includes('full') || message.includes('started') || message.includes('accepting') ? 409 : 403;
      return NextResponse.json({ error: message }, { status });
    }
    console.error('[BattleJoin] Error:', err);
    return NextResponse.json({ error: 'Failed to join arena' }, { status: 500 });
  }
}
