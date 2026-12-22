import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseToken } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, PS_BLOCKED } from '@/lib/constants';
import { canJoinArena, isBattleActive } from '@/lib/battle-machine';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { quizConfigRef, normalizeGovernanceConfig, governanceConfigFrom } from '@/lib/battle-server';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const auth = await verifyFirebaseToken(req);
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const rateLimitResponse = await enforceRateLimit(`battle:can-join:${auth.uid}`, Limits.READ_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  const body = await req.json().catch(() => ({}));
  const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
  if (!quizId) return NextResponse.json({ allowed: false, reason: 'Missing quizId' }, { status: 400 });

  try {
    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const [quizSnap, cfgSnap, partSnap] = await Promise.all([
      quizRef.get(),
      quizConfigRef(quizId).get(),
      quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid).get(),
    ]);

    if (!quizSnap.exists) {
      return NextResponse.json({ allowed: false, reason: 'Quiz not found' }, { status: 404 });
    }
    const quizData = quizSnap.data() as Record<string, unknown>;
    const status = String(quizData.status ?? '');

    if (typeof quizData.created_by === 'string' && quizData.created_by === auth.uid) {
      return NextResponse.json({ allowed: true, reason: null });
    }

    if (partSnap.exists && (partSnap.data()?.status as string) === PS_BLOCKED) {
      logSecurityEventThrottled(`battle_join_denied:${quizId}:${auth.uid}`, {
        event: 'battle_join_denied',
        actor: auth.uid,
        target: quizId,
        detail: 'blocked_participant',
      });
      return NextResponse.json(
        { allowed: false, reason: 'You have been removed from this arena by the Commander.' }
      );
    }

    const gov = normalizeGovernanceConfig(governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined));
    const canJoin = canJoinArena(status) || (isBattleActive(status) && (gov.allow_late_join || partSnap.exists));
    if (!canJoin) {
      const reason = isBattleActive(status)
        ? 'This battle has already started. Late joining is not permitted.'
        : 'This arena is no longer accepting participants.';
      logSecurityEventThrottled(`battle_join_denied:${quizId}:${auth.uid}`, {
        event: 'battle_join_denied',
        actor: auth.uid,
        target: quizId,
        detail: `invalid_status:${status}`,
      });
      return NextResponse.json({ allowed: false, reason });
    }

    const maxPartsRaw = quizData.max_participants;
    const maxParts =
      typeof maxPartsRaw === 'number' && Number.isFinite(maxPartsRaw) && maxPartsRaw > 0
        ? Math.floor(maxPartsRaw)
        : null;
    if (maxParts !== null && !partSnap.exists) {
      let count = typeof quizData.participantCount === 'number' && Number.isFinite(quizData.participantCount)
        ? quizData.participantCount
        : null;
      if (count === null) {
        const partsSnap = await quizRef.collection(COLLECTIONS.PARTICIPANTS).get();
        count = partsSnap.docs.filter(d => d.id !== quizData.created_by && d.data()?.status !== PS_BLOCKED).length;
      }
      if (count >= maxParts) {
        return NextResponse.json({ allowed: false, reason: 'This arena is full. Please contact your Commander.' });
      }
    }

    const allowedDomainRaw = quizData.allowed_gladiator_domain as string | null | undefined;
    const allowedDomain = typeof allowedDomainRaw === 'string' ? allowedDomainRaw.trim().toLowerCase() : '';
    if (allowedDomain) {
      const emailLower = typeof auth.email === 'string' ? auth.email.trim().toLowerCase() : '';
      const parts = emailLower.split('@');
      const emailDomain = parts.length === 2 ? parts[1] : '';
      if (emailDomain !== allowedDomain) {
        logSecurityEventThrottled(`battle_join_denied:${quizId}:${auth.uid}`, {
          event: 'battle_join_denied',
          actor: auth.uid,
          target: quizId,
          detail: `domain_mismatch:${emailDomain || 'unknown'}`,
        });
        return NextResponse.json({
          allowed: false,
          reason: `Your domain ${emailDomain || 'unknown'} doesn't match ${allowedDomain}. This battle is only open to @${allowedDomain} students.`,
        });
      }
    }

    return NextResponse.json({ allowed: true, reason: null });
  } catch (err) {
    console.error('[CanJoin] Error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
