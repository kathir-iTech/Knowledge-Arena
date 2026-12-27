import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, Timestamp, type DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, QUIZ_LIVE, PS_PLAYING, PS_BLOCKED, PS_FLAGGED, PS_FINISHED } from '@/lib/constants';
import { scoreAnomaly, type AnomalyVector } from '@/lib/anomaly';
import {
  quizConfigRef,
  governanceConfigFrom,
  normalizeGovernanceConfig,
  writeBattleLog,
  getMsOrNull,
  getShardedParticipantCount,
} from '@/lib/battle-server';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import {
  applyIntegrityEvent,
  normalizeIntegrityState,
  shouldActivateOutageGuard,
  updateOutageEventWindow,
  type IntegrityEventType,
  type IntegrityStatus,
} from '@/lib/integrity/stateMachine';

export const runtime = 'nodejs';

const ANOMALY_LOG_THRESHOLD = 0.4;
const ANOMALY_AUTO_FLAG_THRESHOLD = 1.25;
const MAX_CLIENT_DISCONNECT_GAP_MS = 3_600_000;

const CLIENT_ALLOWED_EVENT_TYPES = new Set<IntegrityEventType>([
  'HIDDEN_START',
  'HIDDEN_END',
  'PAGE_HIDE',
  'RECONNECT_SAME_NONCE',
]);

// Legacy strike kinds are accepted only to ignore cleanly without penalizing or kicking.
const LEGACY_DROPPED_KINDS = new Set([
  'tab_switch',
  'window_blur',
  'fullscreen_exit',
  'copy_attempt',
  'context_menu',
  'focus_loss',
]);

function parseOptionalSessionNonce(raw: unknown): { value?: string; invalid: boolean } {
  if (raw === undefined || raw === null) return { invalid: false };
  if (typeof raw !== 'string') return { invalid: true };
  const trimmed = raw.trim();
  if (!trimmed) return { invalid: false };
  if (trimmed.length < 8 || trimmed.length > 128) return { invalid: true };
  return { value: trimmed, invalid: false };
}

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

function mapParticipantStatus(
  currentStatus: string,
  integrityStatus: IntegrityStatus,
): string {
  // Never auto-write PS_BLOCKED; only escalate HIGH_RISK_RED / COMMANDER_INVALIDATED to PS_FLAGGED.
  if (currentStatus === PS_BLOCKED || currentStatus === PS_FINISHED) {
    return currentStatus;
  }
  if (integrityStatus === 'HIGH_RISK_RED' || integrityStatus === 'COMMANDER_INVALIDATED') {
    return PS_FLAGGED;
  }
  return currentStatus;
}

/**
 * Dual-mode non-blocking integrity endpoint:
 * 1) Mode 1 (`eventType` provided): runs the visibility-only risk-budget state machine
 *    transactionally on `partRef`, tracks the Room-Wide Outage Guard on `quizRef`,
 *    and enforces `sessionNonce` match when present. Never auto-writes `PS_BLOCKED`.
 * 2) Mode 2 (behavioral anomaly vector, no `eventType`): non-blocking telemetry logging.
 */
export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  let isIntegrityEvent = false;
  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['gladiator', 'commander']);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rl = await enforceRateLimit(`battle:anomaly:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rl) return rl;

    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    const questionId = typeof body.questionId === 'string' ? body.questionId.trim().slice(0, 128) : undefined;
    const detail = typeof body.detail === 'string' ? body.detail.trim().slice(0, 160) : undefined;
    const rawEventType = typeof body.eventType === 'string' ? body.eventType.trim().toUpperCase() : '';
    const rawLegacyKind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
    const parsedNonce = parseOptionalSessionNonce(body.sessionNonce);
    const rawDisconnectGapMs =
      typeof body.disconnectGapMs === 'number' && Number.isFinite(body.disconnectGapMs) && body.disconnectGapMs >= 0
        ? Math.min(MAX_CLIENT_DISCONNECT_GAP_MS, Math.floor(body.disconnectGapMs))
        : undefined;

    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });
    if (parsedNonce.invalid) return NextResponse.json({ error: 'Invalid sessionNonce' }, { status: 400 });
    const sessionNonce = parsedNonce.value;

    // Handle deprecated legacy `kind` payloads cleanly without penalizing or kicking.
    if (!rawEventType && rawLegacyKind) {
      if (LEGACY_DROPPED_KINDS.has(rawLegacyKind)) {
        return NextResponse.json({
          ok: true,
          ignored: true,
          reason: 'legacy_signal_dropped',
          action: 'none',
        });
      }
      return NextResponse.json({ error: 'Invalid integrity event type' }, { status: 400 });
    }

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid);

    // ── Mode 1: Visibility-only risk-budget state machine ─────────────────
    if (rawEventType) {
      isIntegrityEvent = true;
      if (!CLIENT_ALLOWED_EVENT_TYPES.has(rawEventType as IntegrityEventType)) {
        return NextResponse.json({ error: 'Invalid integrity event type' }, { status: 400 });
      }
      const eventType = rawEventType as IntegrityEventType;
      const now = Date.now();
      const preShardedCount = await getShardedParticipantCount(quizId, null).catch(() => 0);

      let txResult: {
        notLive?: boolean;
        notParticipant?: boolean;
        isCreator?: boolean;
        superseded?: boolean;
        outageGuardActive: boolean;
        outageNewlyActivated: boolean;
        riskScore: number;
        integrityStatus: IntegrityStatus;
        pointsDelta: number;
        cooledDown: boolean;
        frozenByOutage: boolean;
        status: string;
        strictness: 'warn_only' | 'auto_flag';
      } | null = null;

      await db.runTransaction(async (tx) => {
        const [quizSnap, cfgSnap, partSnap] = await Promise.all([
          tx.get(quizRef),
          tx.get(quizConfigRef(quizId)),
          tx.get(partRef),
        ]);

        const gov = normalizeGovernanceConfig(
          governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined),
        );

        if (!quizSnap.exists || String(quizSnap.data()?.status ?? '') !== QUIZ_LIVE) {
          txResult = {
            notLive: true,
            outageGuardActive: false,
            outageNewlyActivated: false,
            riskScore: 0,
            integrityStatus: 'ACTIVE',
            pointsDelta: 0,
            cooledDown: false,
            frozenByOutage: false,
            status: PS_PLAYING,
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        const quizData = (quizSnap.data() ?? {}) as DocumentData;
        if (quizData.created_by === auth.uid) {
          txResult = {
            isCreator: true,
            outageGuardActive: false,
            outageNewlyActivated: false,
            riskScore: 0,
            integrityStatus: 'ACTIVE',
            pointsDelta: 0,
            cooledDown: false,
            frozenByOutage: false,
            status: PS_PLAYING,
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        if (!partSnap.exists) {
          txResult = {
            notParticipant: true,
            outageGuardActive: false,
            outageNewlyActivated: false,
            riskScore: 0,
            integrityStatus: 'ACTIVE',
            pointsDelta: 0,
            cooledDown: false,
            frozenByOutage: false,
            status: 'unknown',
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        const part = (partSnap.data() ?? {}) as DocumentData;
        const currentStatus = typeof part.status === 'string' ? part.status : PS_PLAYING;
        const currentIntegrity = normalizeIntegrityState(part.integrity_state);
        const currentOutageUntilMs = getMsOrNull(quizData.integrity_outage_until_ms);
        const existingOutageActive = currentOutageUntilMs !== null && currentOutageUntilMs > now;
        const storedNonce = typeof part.session_nonce === 'string' ? part.session_nonce : '';

        // Enforce sessionNonce lock when provided and participant already has a bound nonce.
        if (sessionNonce && storedNonce && storedNonce !== sessionNonce) {
          const transition = applyIntegrityEvent(currentIntegrity, {
            type: 'SESSION_SUPERSEDED',
            nowMs: now,
            outageGuardActive: existingOutageActive,
            questionId: questionId ?? null,
            detail: detail ?? 'session_nonce_mismatch',
          });
          const nextStatus = mapParticipantStatus(currentStatus, transition.state.status);
          tx.update(partRef, {
            integrity_state: transition.state,
            status: nextStatus,
            lastSeen: Timestamp.now(),
          });
          txResult = {
            superseded: true,
            outageGuardActive: existingOutageActive,
            outageNewlyActivated: false,
            riskScore: transition.state.riskScore,
            integrityStatus: transition.state.status,
            pointsDelta: transition.pointsDelta,
            cooledDown: transition.cooledDown,
            frozenByOutage: transition.frozenByOutage,
            status: nextStatus,
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        const totalActiveParticipants =
          preShardedCount > 0
            ? preShardedCount
            : typeof quizData.participantCount === 'number' && Number.isFinite(quizData.participantCount) && quizData.participantCount > 0
              ? Math.floor(quizData.participantCount)
              : 1;
        const nextOutageEvents = updateOutageEventWindow(
          quizData.integrity_outage_events,
          auth.uid,
          now,
        );
        const outage = shouldActivateOutageGuard({
          affectedUniqueUidsInLast10s: nextOutageEvents.length,
          totalActiveParticipants,
          nowMs: now,
          outageUntilMs: currentOutageUntilMs,
        });

        tx.update(quizRef, {
          integrity_outage_events: nextOutageEvents,
          integrity_outage_until_ms: outage.outageUntilMs,
        });

        const disconnectGapMs =
          eventType === 'RECONNECT_SAME_NONCE'
            ? currentIntegrity.hiddenAtMs !== null
              ? Math.max(0, now - currentIntegrity.hiddenAtMs)
              : (rawDisconnectGapMs ?? 0)
            : undefined;

        const transition = applyIntegrityEvent(currentIntegrity, {
          type: eventType,
          nowMs: now,
          disconnectGapMs,
          outageGuardActive: outage.active,
          questionId: questionId ?? null,
          detail: detail ?? null,
        });

        const nextStatus = mapParticipantStatus(currentStatus, transition.state.status);
        const partUpdate: DocumentData = {
          integrity_state: transition.state,
          status: nextStatus,
          lastSeen: Timestamp.now(),
        };
        if (sessionNonce && !storedNonce) {
          partUpdate.session_nonce = sessionNonce;
        }
        tx.update(partRef, partUpdate);

        txResult = {
          outageGuardActive: outage.active,
          outageNewlyActivated: outage.newlyActivated,
          riskScore: transition.state.riskScore,
          integrityStatus: transition.state.status,
          pointsDelta: transition.pointsDelta,
          cooledDown: transition.cooledDown,
          frozenByOutage: transition.frozenByOutage,
          status: nextStatus,
          strictness: gov.anti_cheat_strictness,
        };
      });

      const resolved = txResult!;
      if (resolved.notParticipant) {
        return NextResponse.json({ error: 'You are not a member of this arena' }, { status: 403 });
      }
      if (resolved.notLive || resolved.isCreator) {
        return NextResponse.json({
          ok: true,
          ignored: true,
          riskScore: resolved.riskScore,
          integrityStatus: resolved.integrityStatus,
          outageGuardActive: resolved.outageGuardActive,
          status: resolved.status,
          strictness: resolved.strictness,
        });
      }

      if (resolved.superseded || resolved.pointsDelta > 0) {
        const loggedType = resolved.superseded ? 'SESSION_SUPERSEDED' : eventType;
        await writeBattleLog({
          quizId,
          event: 'violation_recorded',
          actor: auth.uid,
          actorRole: auth.role,
          metadata: {
            integrityEventType: loggedType,
            questionId: questionId ?? null,
            detail: detail ?? null,
            pointsDelta: resolved.pointsDelta,
            riskScore: resolved.riskScore,
            integrityStatus: resolved.integrityStatus,
            cooledDown: resolved.cooledDown,
            frozenByOutage: resolved.frozenByOutage,
            outageGuardActive: resolved.outageGuardActive,
            status: resolved.status,
            strictness: resolved.strictness,
          },
        }).catch(() => {});

        logSecurityEventThrottled(`integrity:${quizId}:${auth.uid}:${loggedType}:${resolved.riskScore}`, {
          event: 'security_violation',
          actor: auth.uid,
          actorRole: auth.role,
          target: quizId,
          detail: `${loggedType} (+${resolved.pointsDelta}) -> ${resolved.integrityStatus} (risk=${resolved.riskScore})`,
          metadata: {
            quizId,
            questionId: questionId ?? null,
            integrityEventType: loggedType,
            pointsDelta: resolved.pointsDelta,
            riskScore: resolved.riskScore,
            integrityStatus: resolved.integrityStatus,
            outageGuardActive: resolved.outageGuardActive,
          },
        });
      }

      if (resolved.superseded) {
        return NextResponse.json(
          {
            error: 'SESSION_SUPERSEDED',
            code: 'SESSION_SUPERSEDED',
            riskScore: resolved.riskScore,
            integrityStatus: resolved.integrityStatus,
            pointsDelta: resolved.pointsDelta,
            cooledDown: resolved.cooledDown,
            frozenByOutage: resolved.frozenByOutage,
            outageGuardActive: resolved.outageGuardActive,
            status: resolved.status,
          },
          { status: 409 },
        );
      }

      return NextResponse.json({
        ok: true,
        eventType,
        riskScore: resolved.riskScore,
        integrityStatus: resolved.integrityStatus,
        pointsDelta: resolved.pointsDelta,
        cooledDown: resolved.cooledDown,
        frozenByOutage: resolved.frozenByOutage,
        outageGuardActive: resolved.outageGuardActive,
        outageNewlyActivated: resolved.outageNewlyActivated,
        status: resolved.status,
        strictness: resolved.strictness,
        flagged: resolved.status === PS_FLAGGED,
      });
    }

    // ── Mode 2: Non-blocking behavioral anomaly telemetry ─────────────────
    const vector = sanitizeVector(body.vector);
    const computed = scoreAnomaly(vector);
    const rounded = Number(computed.toFixed(3));

    const [cfgSnap, partSnap] = await Promise.all([
      quizConfigRef(quizId).get(),
      partRef.get(),
    ]);
    if (!partSnap.exists) {
      return NextResponse.json({ ok: true, score: rounded, logged: false, flagged: false });
    }
    const part = (partSnap.data() ?? {}) as DocumentData;
    const storedNonce = typeof part.session_nonce === 'string' ? part.session_nonce : '';
    if (sessionNonce && storedNonce && storedNonce !== sessionNonce) {
      return NextResponse.json({ error: 'SESSION_SUPERSEDED', code: 'SESSION_SUPERSEDED' }, { status: 409 });
    }

    if (rounded < ANOMALY_LOG_THRESHOLD) {
      return NextResponse.json({ ok: true, score: rounded, logged: false, flagged: false });
    }

    const gov = normalizeGovernanceConfig(governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined));
    const currentStatus = typeof part.status === 'string' ? part.status : PS_PLAYING;

    if (currentStatus === PS_BLOCKED) {
      return NextResponse.json({
        ok: true,
        score: rounded,
        logged: false,
        flagged: false,
        action: 'none',
        status: currentStatus,
        strictness: gov.anti_cheat_strictness,
      });
    }

    const shouldFlag =
      gov.anti_cheat_strictness === 'auto_flag' &&
      rounded >= ANOMALY_AUTO_FLAG_THRESHOLD &&
      currentStatus === PS_PLAYING;

    const prevScore = typeof part.anomaly_score === 'number' && Number.isFinite(part.anomaly_score)
      ? part.anomaly_score
      : 0;
    const partUpdate: DocumentData = {
      anomaly_score: Math.max(prevScore, rounded),
      anomaly_flags_count: FieldValue.increment(1),
    };
    const nextStatus = shouldFlag ? PS_FLAGGED : currentStatus;
    if (shouldFlag) {
      partUpdate.status = PS_FLAGGED;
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

    return NextResponse.json({
      ok: true,
      score: rounded,
      logged: true,
      flagged: shouldFlag,
      action: shouldFlag ? 'flag' : 'observe',
      status: nextStatus,
      strictness: gov.anti_cheat_strictness,
    });
  } catch (err) {
    console.error('[BattleAnomaly] Error:', err);
    if (isIntegrityEvent) {
      return NextResponse.json({ ok: false, error: 'Failed to record integrity event' }, { status: 500 });
    }
    return NextResponse.json({ ok: false, error: 'Telemetry failed' }, { status: 200 });
  }
}
