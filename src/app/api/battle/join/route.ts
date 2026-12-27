import { NextRequest, NextResponse } from 'next/server';
import { Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseToken } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  PS_BLOCKED,
  PS_FINISHED,
  PS_FLAGGED,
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
  canGladiatorAccessArena,
  getMsOrNull,
  participantShardId,
  sumParticipantShards,
} from '@/lib/battle-server';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import {
  applyIntegrityEvent,
  createInitialIntegrityState,
  normalizeIntegrityState,
} from '@/lib/integrity/stateMachine';

export const runtime = 'nodejs';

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

  const auth = await verifyFirebaseToken(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const rateLimitResponse = await enforceRateLimit(`battle:join:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : undefined;
  const sessionToken = typeof body.sessionToken === 'string' && body.sessionToken.trim().length > 0
    ? body.sessionToken.trim().slice(0, 128)
    : undefined;
  const parsedNonce = parseOptionalSessionNonce(body.sessionNonce);

  if (!quizId || quizId.length !== ROOM_CODE_LENGTH) {
    return NextResponse.json({ error: 'Invalid quiz code' }, { status: 400 });
  }
  if (parsedNonce.invalid) {
    return NextResponse.json({ error: 'Invalid sessionNonce' }, { status: 400 });
  }
  const sessionNonce = parsedNonce.value;

  try {
    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid);
    const userRef = db.collection(COLLECTIONS.USERS).doc(auth.uid);

    let isNewJoin = false;
    let joinedRole: string = auth.role || 'gladiator';
    let sessionSuperseded = false;
    let supersededPointsDelta = 0;
    let supersededRiskScore = 0;
    let supersededStatus: string = 'ACTIVE';
    let responseSessionNonce: string | undefined = sessionNonce;

    await db.runTransaction(async (tx) => {
      const [quizSnap, cfgSnap, userSnap, existingPartSnap] = await Promise.all([
        tx.get(quizRef),
        tx.get(quizConfigRef(quizId)),
        tx.get(userRef),
        tx.get(partRef),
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

      const docEmail = userSnap.exists ? userSnap.data()?.email : null;
      const emailRaw = auth.email || (typeof docEmail === 'string' ? docEmail : '');
      const access = canGladiatorAccessArena(quizData, auth.uid, emailRaw);
      if (!access.allowed) {
        logSecurityEventThrottled(`battle_join_denied:${quizId}:${auth.uid}`, {
          event: 'battle_join_denied',
          actor: auth.uid,
          target: quizId,
          detail: quizData.target_uid ? 'private_arena_mismatch' : 'domain_mismatch',
        });
        throw new Error(access.reason || 'You do not have access to this battle.');
      }

      const maxPartsRaw = quizData.max_participants;
      const maxParts =
        typeof maxPartsRaw === 'number' && Number.isFinite(maxPartsRaw) && maxPartsRaw > 0
          ? Math.floor(maxPartsRaw)
          : null;
      const shardsInitialized = quizData.participantShardsInit === true;
      let targetShardRef: FirebaseFirestore.DocumentReference | null = null;
      let nextShardCount = 1;
      let legacyBaselineToSeed = 0;

      if (!existingPartSnap.exists && !isCreatorUser) {
        const shardId = participantShardId(auth.uid);
        targetShardRef = quizRef.collection(COLLECTIONS.META_SHARDS).doc(shardId);
        const shouldReadAllShards = maxParts !== null || !shardsInitialized;
        const [shardSnap, allShardsSnap] = await Promise.all([
          tx.get(targetShardRef),
          shouldReadAllShards ? tx.get(quizRef.collection(COLLECTIONS.META_SHARDS)) : Promise.resolve(null),
        ]);

        const rawShardCount = shardSnap.exists ? shardSnap.data()?.count : 0;
        const currentShardCount =
          typeof rawShardCount === 'number' && Number.isFinite(rawShardCount) && rawShardCount > 0
            ? Math.floor(rawShardCount)
            : 0;
        nextShardCount = currentShardCount + 1;

        if (allShardsSnap) {
          const legacyRaw = quizData.participantCount;
          const legacyCount =
            typeof legacyRaw === 'number' && Number.isFinite(legacyRaw) && legacyRaw > 0
              ? Math.floor(legacyRaw)
              : 0;
          const currentActiveCount = allShardsSnap.empty
            ? legacyCount
            : sumParticipantShards(allShardsSnap.docs);
          if (allShardsSnap.empty && legacyCount > 0) {
            legacyBaselineToSeed = legacyCount;
          }
          if (maxParts !== null && currentActiveCount >= maxParts) {
            throw new Error('This arena is full. Please contact your Commander.');
          }
        }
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
        const existingData = (existingPartSnap.data() ?? {}) as DocumentData;
        const update: DocumentData = {
          lastSeen: Timestamp.now(),
          ...(independentInit ?? {}),
        };
        if (sessionToken) update.session_token = sessionToken;
        if (name && !existingData.name) update.name = name;

        const existingNonce = typeof existingData.session_nonce === 'string' ? existingData.session_nonce : '';
        if (sessionNonce) {
          if (
            !isCreatorUser &&
            existingNonce &&
            existingNonce !== sessionNonce &&
            existingData.status !== PS_BLOCKED &&
            existingData.status !== PS_FINISHED
          ) {
            const now = Date.now();
            const outageUntilMs = getMsOrNull(quizData.integrity_outage_until_ms);
            const outageGuardActive = outageUntilMs !== null && outageUntilMs > now;
            const transition = applyIntegrityEvent(
              normalizeIntegrityState(existingData.integrity_state),
              {
                type: 'SESSION_SUPERSEDED',
                nowMs: now,
                outageGuardActive,
                detail: 'join_new_session_nonce',
              },
            );
            update.integrity_state = transition.state;
            if (
              transition.state.status === 'HIGH_RISK_RED' ||
              transition.state.status === 'COMMANDER_INVALIDATED'
            ) {
              update.status = PS_FLAGGED;
            }
            sessionSuperseded = true;
            supersededPointsDelta = transition.pointsDelta;
            supersededRiskScore = transition.state.riskScore;
            supersededStatus = transition.state.status;
          }
          update.session_nonce = sessionNonce;
          responseSessionNonce = sessionNonce;
        } else if (existingNonce) {
          responseSessionNonce = existingNonce;
        }

        tx.update(partRef, update);
        return;
      }

      isNewJoin = true;
      const newParticipant: DocumentData = {
        user_id: auth.uid,
        score: 0,
        status: PS_PLAYING,
        violations_count: 0,
        integrity_state: createInitialIntegrityState(),
        ready: false,
        lastSeen: Timestamp.now(),
        ...(independentInit ?? {}),
      };
      if (sessionToken) newParticipant.session_token = sessionToken;
      if (sessionNonce) newParticipant.session_nonce = sessionNonce;
      if (name) newParticipant.name = name;

      tx.set(partRef, newParticipant);
      if (targetShardRef) {
        if (legacyBaselineToSeed > 0) {
          tx.set(quizRef.collection(COLLECTIONS.META_SHARDS).doc('legacy'), {
            count: legacyBaselineToSeed,
          });
        }
        tx.set(targetShardRef, { count: nextShardCount }, { merge: true });
        if (!shardsInitialized) {
          tx.update(quizRef, { participantShardsInit: true });
        }
      }
    });

    if (isNewJoin && joinedRole === 'gladiator') {
      await writeBattleLog({
        quizId,
        event: 'gladiator_joined',
        actor: auth.uid,
        actorRole: joinedRole,
      });
    }

    if (sessionSuperseded) {
      await writeBattleLog({
        quizId,
        event: 'violation_recorded',
        actor: auth.uid,
        actorRole: joinedRole,
        metadata: {
          integrityEventType: 'SESSION_SUPERSEDED',
          source: 'join',
          pointsDelta: supersededPointsDelta,
          riskScore: supersededRiskScore,
          integrityStatus: supersededStatus,
        },
      }).catch(() => {});

      logSecurityEventThrottled(`session_superseded:${quizId}:${auth.uid}:${supersededRiskScore}`, {
        event: 'session_replaced',
        actor: auth.uid,
        actorRole: joinedRole,
        target: quizId,
        detail: `SESSION_SUPERSEDED on join (+${supersededPointsDelta}) -> ${supersededStatus}`,
        metadata: {
          quizId,
          pointsDelta: supersededPointsDelta,
          riskScore: supersededRiskScore,
          integrityStatus: supersededStatus,
        },
      });
    }

    return NextResponse.json({
      ok: true,
      joined: true,
      isNewJoin,
      ...(responseSessionNonce ? { sessionNonce: responseSessionNonce } : {}),
      ...(sessionSuperseded ? { sessionSuperseded: true } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to join arena';
    if (
      message.includes('not found') ||
      message.includes('disabled') ||
      message.includes('removed') ||
      message.includes('only open to') ||
      message.includes('private practice arena') ||
      message.includes('do not have access') ||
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
