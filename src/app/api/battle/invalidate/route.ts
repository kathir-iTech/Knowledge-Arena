import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, PS_FLAGGED } from '@/lib/constants';
import { writeBattleLog } from '@/lib/battle-server';
import { recordSecurityEvent } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { normalizeIntegrityState } from '@/lib/integrity/stateMachine';

export const runtime = 'nodejs';

const MIN_RATIONALE_LENGTH = 10;
const MAX_RATIONALE_LENGTH = 500;

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const auth = await verifyFirebaseTokenWithAnyRole(req, ['commander', 'executive']);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const rl = await enforceRateLimit(`battle:invalidate:${auth.uid}`, Limits.WRITE_PER_USER, {
    actor: auth.uid,
    actorRole: auth.role,
  });
  if (rl) return rl;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
  const participantUid = typeof body.participantUid === 'string' ? body.participantUid.trim() : '';
  const rationale = typeof body.rationale === 'string' ? body.rationale.trim() : '';

  if (!quizId || !participantUid) {
    return NextResponse.json({ error: 'Missing quizId or participantUid' }, { status: 400 });
  }
  if (rationale.length < MIN_RATIONALE_LENGTH || rationale.length > MAX_RATIONALE_LENGTH) {
    return NextResponse.json(
      { error: `Rationale must be between ${MIN_RATIONALE_LENGTH} and ${MAX_RATIONALE_LENGTH} characters` },
      { status: 400 },
    );
  }

  try {
    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(participantUid);
    const now = Date.now();

    const txResult = await db.runTransaction(async (tx) => {
      const [quizSnap, partSnap] = await Promise.all([
        tx.get(quizRef),
        tx.get(partRef),
      ]);

      if (!quizSnap.exists) {
        return { errorStatus: 404 as const, errorMessage: 'Arena not found', riskScore: 0 };
      }

      const quizData = (quizSnap.data() ?? {}) as DocumentData;
      const isAuthorized = auth.role === 'executive' || quizData.created_by === auth.uid;
      if (!isAuthorized) {
        return {
          errorStatus: 403 as const,
          errorMessage: 'Only the arena Commander or an executive can invalidate an attempt',
          riskScore: 0,
        };
      }

      if (!partSnap.exists) {
        return { errorStatus: 404 as const, errorMessage: 'Participant not found', riskScore: 0 };
      }

      const partData = (partSnap.data() ?? {}) as DocumentData;
      const currentIntegrity = normalizeIntegrityState(partData.integrity_state);
      const nextIntegrity = {
        ...currentIntegrity,
        status: 'COMMANDER_INVALIDATED' as const,
      };

      tx.update(partRef, {
        integrity_state: nextIntegrity,
        status: PS_FLAGGED,
        invalidated_rationale: rationale,
        invalidated_by: auth.uid,
        invalidated_at: now,
      });

      return { errorStatus: null, errorMessage: '', riskScore: nextIntegrity.riskScore };
    });

    if (txResult.errorStatus !== null) {
      return NextResponse.json({ error: txResult.errorMessage }, { status: txResult.errorStatus });
    }
    const { riskScore } = txResult;

    await Promise.all([
      writeBattleLog({
        quizId,
        event: 'violation_recorded',
        actor: auth.uid,
        actorRole: auth.role,
        metadata: {
          action: 'commander_invalidated',
          participantUid,
          rationale,
          riskScore,
          invalidatedBy: auth.uid,
          invalidatedAt: now,
        },
      }),
      recordSecurityEvent({
        event: 'security_violation',
        actor: auth.uid,
        actorRole: auth.role,
        target: participantUid,
        detail: `commander_invalidated quiz=${quizId} participant=${participantUid}: ${rationale.slice(0, 120)}`,
        metadata: {
          quizId,
          participantUid,
          action: 'commander_invalidated',
          rationale,
          riskScore,
          invalidatedAt: now,
        },
      }),
    ]);

    return NextResponse.json({
      ok: true,
      quizId,
      participantUid,
      status: PS_FLAGGED,
      integrityStatus: 'COMMANDER_INVALIDATED',
      riskScore,
      rationale,
      invalidatedBy: auth.uid,
      invalidatedAt: now,
    });
  } catch (err) {
    console.error('[BattleInvalidate] Error:', err);
    return NextResponse.json({ error: 'Failed to invalidate attempt' }, { status: 500 });
  }
}
