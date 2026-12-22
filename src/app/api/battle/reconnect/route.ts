import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseToken } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { FieldValue } from 'firebase-admin/firestore';
import { COLLECTIONS, PS_BLOCKED, RECONNECT_SUSPICION_WINDOW_MS } from '@/lib/constants';
import { isBattleTerminal } from '@/lib/battle-machine';
import { writeBattleLog, getMsOrNull, isCreator, battleErrorResponse } from '@/lib/battle-server';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { logSecurityViolation } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseToken(req);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const rateLimitResponse = await enforceRateLimit(`battle:reconnect:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => ({}));
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    const sessionToken = typeof body.sessionToken === 'string' && body.sessionToken.length > 0 ? body.sessionToken : '';
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid);

    const [quizSnap, partSnap] = await Promise.all([quizRef.get(), partRef.get()]);
    if (!quizSnap.exists) {
      return NextResponse.json({ error: 'Arena not found' }, { status: 404 });
    }
    const quiz = quizSnap.data()!;
    if (isBattleTerminal(String(quiz.status ?? ''))) {
      return NextResponse.json({ ok: true, suspicious: false, sessionReplaced: false, terminal: true });
    }
    if (!partSnap.exists) {
      return NextResponse.json({ error: 'Participant not found' }, { status: 404 });
    }
    if (partSnap.data()?.status === PS_BLOCKED) {
      return NextResponse.json({ error: 'Participant is blocked from this arena' }, { status: 403 });
    }

    const now = Date.now();
    const lastReconnect = getMsOrNull(partSnap.data()?.last_reconnected_at);
    const suspicious =
      lastReconnect !== null && now - lastReconnect < RECONNECT_SUSPICION_WINDOW_MS;

    const storedSessionToken = partSnap.data()?.session_token;
    const sessionReplaced =
      sessionToken !== '' &&
      typeof storedSessionToken === 'string' &&
      storedSessionToken !== '' &&
      storedSessionToken !== sessionToken;

    if (suspicious) {
      logSecurityViolation(auth.uid, 'suspicious_reconnect', `quiz=${quizId}`, {
        quizId,
        reconnectWindowMs: now - (lastReconnect ?? now),
      });
    }
    if (sessionReplaced) {
      logSecurityViolation(auth.uid, 'session_replaced', `quiz=${quizId}`, { quizId });
    }

    await partRef.update({
      reconnect_count: FieldValue.increment(1),
      last_reconnected_at: now,
      ...(suspicious ? { suspicious_reconnects: FieldValue.increment(1) } : {}),
    });

    const actorRole = isCreator(quiz, auth.uid) ? 'commander' : (auth.role || 'gladiator');
    await writeBattleLog({
      quizId,
      event: 'reconnect',
      actor: auth.uid,
      actorRole,
      metadata: { suspicious, sessionReplaced },
    });

    return NextResponse.json({ ok: true, suspicious, sessionReplaced });
  } catch (err: unknown) {
    return battleErrorResponse(err);
  }
}
