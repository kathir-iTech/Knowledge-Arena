import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, PS_PLAYING, PS_BLOCKED } from '@/lib/constants';
import { scoreAnomaly, type AnomalyVector } from '@/lib/anomaly';
import {
  quizConfigRef,
  governanceConfigFrom,
  normalizeGovernanceConfig,
} from '@/lib/battle-server';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

const ANOMALY_LOG_THRESHOLD = 0.4;
const ANOMALY_AUTO_FLAG_THRESHOLD = 1.25;

function sanitizeVector(raw: unknown): AnomalyVector {
  const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const deltas = Array.isArray(v.keystrokeDeltasMs)
    ? v.keystrokeDeltasMs
        .slice(0, 50)
        .filter((x): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 120_000)
    : [];
  const focusLostCount =
    typeof v.focusLostCount === 'number' && Number.isFinite(v.focusLostCount)
      ? Math.max(0, Math.min(100, Math.floor(v.focusLostCount)))
      : 0;
  const elapsedMs =
    typeof v.elapsedMs === 'number' && Number.isFinite(v.elapsedMs)
      ? Math.max(0, Math.min(600_000, v.elapsedMs))
      : 0;
  const readingMinMs =
    typeof v.readingMinMs === 'number' && Number.isFinite(v.readingMinMs)
      ? Math.max(0, Math.min(120_000, v.readingMinMs))
      : 0;
  return {
    keystrokeDeltasMs: deltas,
    focusLostCount,
    elapsedMs,
    readingMinMs,
  };
}

/**
 * Asynchronous telemetry-only endpoint for behavioral anomaly scoring (`scoreAnomaly`).
 * Never blocks submissions; logs scored anomalies to `security_logs` and optionally
 * marks a participant `flagged` when commander `anti_cheat_strictness === 'auto_flag'`.
 */
export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['gladiator', 'commander']);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rl = await enforceRateLimit(`battle:anomaly:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rl) return rl;

    const body = await req.json().catch(() => ({}));
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : undefined;
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const vector = sanitizeVector(body.vector);
    const computed = scoreAnomaly(vector);
    const rounded = Number(computed.toFixed(3));

    if (rounded < ANOMALY_LOG_THRESHOLD) {
      return NextResponse.json({ ok: true, score: rounded, logged: false, flagged: false });
    }

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid);

    const [cfgSnap, partSnap] = await Promise.all([
      quizConfigRef(quizId).get(),
      partRef.get(),
    ]);
    if (!partSnap.exists) {
      return NextResponse.json({ ok: true, score: rounded, logged: false, flagged: false });
    }
    const part = (partSnap.data() ?? {}) as DocumentData;
    if (part.status === PS_BLOCKED) {
      return NextResponse.json({ ok: true, score: rounded, logged: false, flagged: false });
    }

    const gov = normalizeGovernanceConfig(governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined));
    const shouldFlag =
      gov.anti_cheat_strictness === 'auto_flag' &&
      rounded >= ANOMALY_AUTO_FLAG_THRESHOLD &&
      part.status === PS_PLAYING;

    const prevScore = typeof part.anomaly_score === 'number' && Number.isFinite(part.anomaly_score)
      ? part.anomaly_score
      : 0;
    const partUpdate: DocumentData = {
      anomaly_score: Math.max(prevScore, rounded),
      anomaly_flags_count: FieldValue.increment(1),
    };
    if (shouldFlag) {
      partUpdate.status = 'flagged';
    }
    await partRef.update(partUpdate);

    const bucket = Math.floor(Date.now() / 15_000);
    logSecurityEventThrottled(`anomaly:${quizId}:${auth.uid}:${bucket}`, {
      event: 'behavioral_anomaly',
      actor: auth.uid,
      actorRole: auth.role,
      target: quizId,
      detail: `score=${rounded} focusLost=${vector.focusLostCount} elapsedMs=${Math.round(vector.elapsedMs)}/${Math.round(vector.readingMinMs)}`,
      metadata: {
        quizId,
        questionId: questionId ?? null,
        score: rounded,
        focusLostCount: vector.focusLostCount,
        elapsedMs: Math.round(vector.elapsedMs),
        readingMinMs: Math.round(vector.readingMinMs),
        keystrokeCount: vector.keystrokeDeltasMs.length,
        strictness: gov.anti_cheat_strictness,
        autoFlagged: shouldFlag,
      },
    });

    return NextResponse.json({ ok: true, score: rounded, logged: true, flagged: shouldFlag });
  } catch (err) {
    console.error('[BattleAnomaly] Telemetry error:', err);
    return NextResponse.json({ ok: false, error: 'Telemetry failed' }, { status: 200 });
  }
}
