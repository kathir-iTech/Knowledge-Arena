import { NextRequest, NextResponse } from 'next/server';
import { FieldValue, type DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS, QUIZ_LIVE, PS_PLAYING, PS_BLOCKED, PS_FLAGGED } from '@/lib/constants';
import { scoreAnomaly, type AnomalyVector } from '@/lib/anomaly';
import {
  quizConfigRef,
  governanceConfigFrom,
  normalizeGovernanceConfig,
  resolveViolationOutcome,
  writeBattleLog,
  getMsOrNull,
  VIOLATION_MAX_STRIKES,
  VIOLATION_DEBOUNCE_MS,
} from '@/lib/battle-server';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

const ANOMALY_LOG_THRESHOLD = 0.4;
const ANOMALY_AUTO_FLAG_THRESHOLD = 1.25;

const VALID_VIOLATION_KINDS = new Set([
  'tab_switch',
  'window_blur',
  'fullscreen_exit',
  'copy_attempt',
  'context_menu',
  'focus_loss',
]);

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
 * Dual-mode endpoint:
 * 1) Direct violation strike (`kind` provided): server-authoritative transactional
 *    counting, debouncing, `battle_logs` + `security_logs` auditing, and automatic
 *    `warn` / `flag` / `block` enforcement based on `governance_config.anti_cheat_strictness`.
 *    Never trusts client-supplied counts or statuses.
 * 2) Behavioral anomaly telemetry (no `kind`): async `scoreAnomaly` telemetry logging;
 *    optionally flags when `anti_cheat_strictness === 'auto_flag'`.
 */
export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  let isDirectViolation = false;
  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['gladiator', 'commander']);
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const rl = await enforceRateLimit(`battle:anomaly:${auth.uid}`, Limits.BATTLE_ACTION_PER_USER);
    if (rl) return rl;

    const body = await req.json().catch(() => ({}));
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : undefined;
    const rawKind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
    const detail = typeof body.detail === 'string' ? body.detail.trim().slice(0, 160) : undefined;
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const partRef = quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid);

    // ── Mode 1: Direct server-authoritative violation strike ──────────────
    if (rawKind) {
      isDirectViolation = true;
      if (!VALID_VIOLATION_KINDS.has(rawKind)) {
        return NextResponse.json({ error: 'Invalid violation kind' }, { status: 400 });
      }

      const now = Date.now();
      let txResult: {
        notLive?: boolean;
        notParticipant?: boolean;
        isCreator?: boolean;
        debounced: boolean;
        alreadyTerminal: boolean;
        violationsCount: number;
        maxViolations: number;
        action: 'warn' | 'flag' | 'block';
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
            debounced: false,
            alreadyTerminal: false,
            violationsCount: 0,
            maxViolations: VIOLATION_MAX_STRIKES,
            action: 'warn',
            status: 'playing',
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        if (quizSnap.data()?.created_by === auth.uid) {
          txResult = {
            isCreator: true,
            debounced: false,
            alreadyTerminal: false,
            violationsCount: 0,
            maxViolations: VIOLATION_MAX_STRIKES,
            action: 'warn',
            status: PS_PLAYING,
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        if (!partSnap.exists) {
          txResult = {
            notParticipant: true,
            debounced: false,
            alreadyTerminal: false,
            violationsCount: 0,
            maxViolations: VIOLATION_MAX_STRIKES,
            action: 'warn',
            status: 'unknown',
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        const part = (partSnap.data() ?? {}) as DocumentData;
        const currentCount =
          typeof part.violations_count === 'number' && Number.isFinite(part.violations_count)
            ? Math.max(0, Math.floor(part.violations_count))
            : 0;
        const currentStatus = typeof part.status === 'string' ? part.status : PS_PLAYING;

        if (currentStatus === PS_BLOCKED || currentStatus === PS_FLAGGED) {
          txResult = {
            debounced: false,
            alreadyTerminal: true,
            violationsCount: currentCount,
            maxViolations: VIOLATION_MAX_STRIKES,
            action: currentStatus === PS_BLOCKED ? 'block' : 'flag',
            status: currentStatus,
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        const lastViolationMs = getMsOrNull(part.last_violation_at);
        if (lastViolationMs !== null && now - lastViolationMs < VIOLATION_DEBOUNCE_MS) {
          txResult = {
            debounced: true,
            alreadyTerminal: false,
            violationsCount: currentCount,
            maxViolations: VIOLATION_MAX_STRIKES,
            action: 'warn',
            status: currentStatus,
            strictness: gov.anti_cheat_strictness,
          };
          return;
        }

        const nextCount = currentCount + 1;
        const outcome = resolveViolationOutcome(
          gov.anti_cheat_strictness,
          nextCount,
          VIOLATION_MAX_STRIKES,
        );

        tx.update(partRef, {
          violations_count: nextCount,
          status: outcome.status,
          last_violation_at: now,
          last_violation_kind: rawKind,
        });

        txResult = {
          debounced: false,
          alreadyTerminal: false,
          violationsCount: nextCount,
          maxViolations: VIOLATION_MAX_STRIKES,
          action: outcome.action,
          status: outcome.status,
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
          violationsCount: resolved.violationsCount,
          maxViolations: resolved.maxViolations,
          action: resolved.action,
          status: resolved.status,
          strictness: resolved.strictness,
        });
      }

      if (!resolved.debounced && !resolved.alreadyTerminal) {
        await writeBattleLog({
          quizId,
          event: resolved.action === 'block' ? 'gladiator_blocked' : 'violation_recorded',
          actor: auth.uid,
          actorRole: auth.role,
          metadata: {
            kind: rawKind,
            questionId: questionId ?? null,
            detail: detail ?? null,
            violationsCount: resolved.violationsCount,
            maxViolations: resolved.maxViolations,
            action: resolved.action,
            status: resolved.status,
            strictness: resolved.strictness,
          },
        }).catch(() => {});

        logSecurityEventThrottled(`violation:${quizId}:${auth.uid}:${resolved.violationsCount}`, {
          event: 'security_violation',
          actor: auth.uid,
          actorRole: auth.role,
          target: quizId,
          detail: `${rawKind} (${resolved.violationsCount}/${resolved.maxViolations}) -> ${resolved.action}`,
          metadata: {
            quizId,
            questionId: questionId ?? null,
            kind: rawKind,
            detail: detail ?? null,
            violationsCount: resolved.violationsCount,
            maxViolations: resolved.maxViolations,
            action: resolved.action,
            strictness: resolved.strictness,
          },
        });
      }

      return NextResponse.json({
        ok: true,
        debounced: resolved.debounced,
        violationsCount: resolved.violationsCount,
        maxViolations: resolved.maxViolations,
        action: resolved.action,
        status: resolved.status,
        strictness: resolved.strictness,
        logged: !resolved.debounced && !resolved.alreadyTerminal,
        flagged: resolved.status === PS_FLAGGED,
      });
    }

    // ── Mode 2: Async behavioral anomaly telemetry ────────────────────────
    const vector = sanitizeVector(body.vector);
    const computed = scoreAnomaly(vector);
    const rounded = Number(computed.toFixed(3));

    if (rounded < ANOMALY_LOG_THRESHOLD) {
      return NextResponse.json({ ok: true, score: rounded, logged: false, flagged: false });
    }

    const [cfgSnap, partSnap] = await Promise.all([
      quizConfigRef(quizId).get(),
      partRef.get(),
    ]);
    if (!partSnap.exists) {
      return NextResponse.json({ ok: true, score: rounded, logged: false, flagged: false });
    }
    const part = (partSnap.data() ?? {}) as DocumentData;
    const gov = normalizeGovernanceConfig(governanceConfigFrom(cfgSnap.exists ? cfgSnap.data() : undefined));
    const currentViolations =
      typeof part.violations_count === 'number' && Number.isFinite(part.violations_count)
        ? Math.max(0, Math.floor(part.violations_count))
        : 0;
    const currentStatus = typeof part.status === 'string' ? part.status : PS_PLAYING;

    if (currentStatus === PS_BLOCKED) {
      return NextResponse.json({
        ok: true,
        score: rounded,
        logged: false,
        flagged: false,
        violationsCount: currentViolations,
        maxViolations: VIOLATION_MAX_STRIKES,
        action: 'block',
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
      violationsCount: currentViolations,
      maxViolations: VIOLATION_MAX_STRIKES,
      action: shouldFlag ? 'flag' : 'warn',
      status: nextStatus,
      strictness: gov.anti_cheat_strictness,
    });
  } catch (err) {
    console.error('[BattleAnomaly] Error:', err);
    if (isDirectViolation) {
      return NextResponse.json({ ok: false, error: 'Failed to record violation' }, { status: 500 });
    }
    return NextResponse.json({ ok: false, error: 'Telemetry failed' }, { status: 200 });
  }
}
