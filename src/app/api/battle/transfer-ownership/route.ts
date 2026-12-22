import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, PS_BLOCKED, ROLE_COMMANDER } from '@/lib/constants';
import { isBattleTerminal } from '@/lib/battle-machine';
import { writeBattleLog, isCreator, battleErrorResponse } from '@/lib/battle-server';
import { notificationService } from '@/services/notification.service';
import { assertTrustedOrigin } from '@/lib/origin-guard';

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
    const newOwnerId = typeof body.newOwnerId === 'string' ? body.newOwnerId.trim() : '';
    if (!quizId || !newOwnerId) {
      return NextResponse.json({ error: 'Missing quizId or newOwnerId' }, { status: 400 });
    }

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const quizSnap = await quizRef.get();
    if (!quizSnap.exists) throw new Error('Arena not found');
    const quiz = quizSnap.data() as DocumentData;
    if (!isCreator(quiz, auth.uid)) {
      throw new Error('Only the Commander can transfer ownership');
    }
    if (isBattleTerminal(String(quiz.status ?? ''))) {
      throw new Error(`Cannot transfer ownership in state: ${quiz.status}`);
    }
    if (quiz.created_by === newOwnerId) {
      throw new Error('This commander already owns this arena');
    }

    const targetUserRef = db.collection(COLLECTIONS.USERS).doc(newOwnerId);
    const targetUserSnap = await targetUserRef.get();
    if (!targetUserSnap.exists) {
      throw new Error('Target commander is not a registered user');
    }
    const targetUserData = targetUserSnap.data() ?? {};
    if (targetUserData.disabled === true || targetUserData.deleted === true) {
      throw new Error('Target commander account is disabled');
    }
    if (targetUserData.role !== ROLE_COMMANDER) {
      throw new Error('Only a Commander can take ownership of an arena');
    }

    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(newOwnerId);
    const partSnap = await partRef.get();
    if (partSnap.exists && partSnap.data()?.status === PS_BLOCKED) {
      throw new Error('Target commander is blocked from this arena');
    }

    const now = Date.now();
    await quizRef.update({
      created_by: newOwnerId,
      owner_transferred_at: now,
    });

    const link = `/battle/${quizId}`;
    await notificationService.create({
      userId: newOwnerId,
      type: 'ownership_transferred',
      title: 'Arena Ownership Transferred',
      description: `You are now the Commander of arena ${quizId}.`,
      createdAt: now,
      link,
    });
    await notificationService.create({
      userId: quiz.created_by,
      type: 'ownership_transferred',
      title: 'Arena Ownership Transferred',
      description: `Ownership of arena ${quizId} was transferred to another Commander.`,
      createdAt: now,
      link,
    });

    await writeBattleLog({
      quizId,
      event: 'ownership_transferred',
      actor: auth.uid,
      actorRole: 'commander',
      metadata: { from: quiz.created_by, to: newOwnerId },
    });

    return NextResponse.json({ ok: true });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
