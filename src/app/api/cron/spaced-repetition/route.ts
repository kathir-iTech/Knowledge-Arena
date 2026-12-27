import { NextRequest, NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  QUIZ_CONFIG_SETTINGS_DOC,
  QUIZ_WAITING,
  BATTLE_MODE_INDEPENDENT,
  PS_BLOCKED,
  ROLE_GLADIATOR,
  ROOM_CODE_LENGTH,
  ROOM_CODE_RETRIES,
  DEFAULT_SCORE_MAX,
  DEFAULT_SCORE_MIN,
  DEFAULT_WRONG_PENALTY,
  DEFAULT_SKIP_PENALTY,
  DEFAULT_TIME_DECAY,
  DEFAULT_STREAK_MULTIPLIER,
  DEFAULT_TIME_LIMIT_SECONDS,
} from '@/lib/constants';
import { getKeyHealth } from '@/ai/key-resolver';
import { isAuthorizedCron } from '@/lib/cron-auth';

export const runtime = 'nodejs';

// R2-36 / Feature 36: Spaced-repetition practice bot (budget-capped, zero AI quota).
// Creates at most MAX_PER_NIGHT practice arenas per UTC day from bank-sampled
// weak-area content. Gated by platform_settings (spacedRepetitionEnabled !== false),
// getKeyHealth (skip night when all keys cooling), and a per-run TTL sweep.
// Practice arenas are regular quizzes docs (source: 'spaced_repetition', tournamentId null)
// so rules/analytics/replay work unchanged. Quota: never starve interactive Forge.
const MAX_PER_NIGHT = 2;
const RUN_WINDOW_MS = 30000;
const PRACTICE_QUESTION_COUNT = 5;
const RECENT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const SYSTEM_CREATOR_ID = 'spaced_repetition_bot';
const ROOM_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

interface BankQuestion {
  id: string;
  text: string;
  options: string[];
  correctAnswerIndex: number;
  category: string;
  difficulty: string;
}

interface CandidateGladiator {
  uid: string;
  lastFinishedAt: number;
  quizScores: Array<{ quizId: string; score: number }>;
}

interface CreatedPracticeQuiz {
  quizId: string;
  uid: string;
  questionCount: number;
  title: string;
}

function toMsOrNull(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw && typeof (raw as { toMillis?: () => number }).toMillis === 'function') {
    const ms = (raw as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function derivePracticeRoomCode(utcDay: string, uid: string, attempt = 0): string {
  const digest = createHash('sha256')
    .update(`spaced_repetition:${utcDay}:${uid}:${attempt}`)
    .digest();
  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    code += ROOM_ALPHABET[digest[i] % ROOM_ALPHABET.length];
  }
  return code;
}

function deterministicScore(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function normalizeBankQuestion(id: string, data: Record<string, unknown>): BankQuestion | null {
  const text = String(data.text ?? data.question_text ?? '').trim();
  const rawOptions = Array.isArray(data.options) ? data.options : [];
  const options = rawOptions
    .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
    .map((o) => o.trim());

  const rawCorrect =
    typeof data.correctAnswerIndex === 'number'
      ? data.correctAnswerIndex
      : typeof data.correct_option_index === 'number'
        ? data.correct_option_index
        : -1;

  if (!text || options.length < 2 || !Number.isInteger(rawCorrect) || rawCorrect < 0 || rawCorrect >= options.length) {
    return null;
  }

  const category =
    typeof data.category === 'string' && data.category.trim()
      ? data.category.trim()
      : typeof data.subject === 'string' && data.subject.trim()
        ? data.subject.trim()
        : 'General';
  const difficulty =
    typeof data.difficulty === 'string' && data.difficulty.trim()
      ? data.difficulty.trim()
      : 'medium';

  return {
    id,
    text,
    options,
    correctAnswerIndex: rawCorrect,
    category,
    difficulty,
  };
}

function selectPracticeQuestions(
  bankItems: BankQuestion[],
  weakCategories: Set<string>,
  utcDay: string,
  uid: string,
): BankQuestion[] {
  const ranked = [...bankItems].sort((a, b) => {
    const aWeak = weakCategories.has(a.category) ? 1 : 0;
    const bWeak = weakCategories.has(b.category) ? 1 : 0;
    if (aWeak !== bWeak) return bWeak - aWeak;
    const hashA = deterministicScore(`${utcDay}:${uid}:${a.id}`);
    const hashB = deterministicScore(`${utcDay}:${uid}:${b.id}`);
    return hashA < hashB ? -1 : hashA > hashB ? 1 : 0;
  });
  return ranked.slice(0, Math.min(PRACTICE_QUESTION_COUNT, ranked.length));
}

function isSpacedRepetitionEnabled(settingsData: Record<string, unknown> | undefined): boolean {
  if (!settingsData) return true;
  if (settingsData.spacedRepetitionEnabled === false) return false;
  const ai = settingsData.ai as Record<string, unknown> | undefined;
  if (ai?.spacedRepetitionEnabled === false) return false;
  const battle = settingsData.battle as Record<string, unknown> | undefined;
  if (battle?.spacedRepetitionEnabled === false) return false;
  return true;
}

export async function GET(req: NextRequest) {
  const auth = req.headers.get('Authorization') ?? '';
  if (!isAuthorizedCron(auth, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startedAt = Date.now();
  const utcDay = new Date(startedAt).toISOString().slice(0, 10);

  try {
    const db = getAdminDb();

    const settingsSnap = await db
      .collection(COLLECTIONS.PLATFORM_SETTINGS)
      .doc('global')
      .get()
      .catch(() => null);
    if (settingsSnap?.exists && !isSpacedRepetitionEnabled(settingsSnap.data() as Record<string, unknown> | undefined)) {
      return NextResponse.json({
        ok: true,
        utcDay,
        skipped: 'disabled_by_settings',
        created: [],
        scheduled: [],
      });
    }

    const health = getKeyHealth();
    const available = health.filter((h) => !h.inCooldown).length;
    if (health.length > 0 && available === 0) {
      return NextResponse.json({
        ok: true,
        utcDay,
        skipped: 'all_keys_cooling',
        created: [],
        scheduled: [],
      });
    }

    const since = startedAt - RECENT_WINDOW_MS;
    let snap: FirebaseFirestore.QuerySnapshot;
    try {
      snap = await db
        .collectionGroup(COLLECTIONS.PARTICIPANTS)
        .where('finished_at', '>=', since)
        .limit(50)
        .get();
    } catch (queryErr) {
      const msg = queryErr instanceof Error ? queryErr.message : String(queryErr);
      const code = (queryErr as { code?: unknown })?.code;
      const isMissingIndex =
        code === 9 ||
        code === 'FAILED_PRECONDITION' ||
        /FAILED_PRECONDITION|index/i.test(msg);
      if (!isMissingIndex) {
        throw queryErr;
      }
      console.warn(
        '[SpacedRepetition] Indexed participants query unavailable; falling back to bounded scan filtered by finished_at:',
        msg,
      );
      snap = await db.collectionGroup(COLLECTIONS.PARTICIPANTS).limit(500).get();
    }

    const candidateMap = new Map<string, CandidateGladiator>();
    for (const d of snap.docs) {
      const data = (d.data() ?? {}) as Record<string, unknown>;
      if (data.status === PS_BLOCKED) continue;

      const uid = String(data.user_id ?? d.id).trim();
      if (!uid || uid === SYSTEM_CREATOR_ID) continue;

      const finishedAtMs = toMsOrNull(data.finished_at);
      if (finishedAtMs === null || finishedAtMs < since) continue;

      const quizId = d.ref?.parent?.parent?.id ?? '';
      const score = typeof data.score === 'number' && Number.isFinite(data.score) ? data.score : 0;

      const existing = candidateMap.get(uid);
      if (!existing) {
        candidateMap.set(uid, {
          uid,
          lastFinishedAt: finishedAtMs,
          quizScores: quizId ? [{ quizId, score }] : [],
        });
      } else {
        existing.lastFinishedAt = Math.max(existing.lastFinishedAt, finishedAtMs);
        if (quizId) existing.quizScores.push({ quizId, score });
      }
    }

    const rawCandidates = [...candidateMap.values()].sort((a, b) => b.lastFinishedAt - a.lastFinishedAt);
    const eligibleCandidates: CandidateGladiator[] = [];
    for (const candidate of rawCandidates) {
      if (Date.now() - startedAt > RUN_WINDOW_MS) break;
      const userSnap = await db.collection(COLLECTIONS.USERS).doc(candidate.uid).get().catch(() => null);
      if (userSnap?.exists) {
        const uData = (userSnap.data() ?? {}) as Record<string, unknown>;
        if (uData.disabled === true || uData.deleted === true) continue;
        if (typeof uData.role === 'string' && uData.role !== ROLE_GLADIATOR) continue;
      }
      eligibleCandidates.push(candidate);
    }

    if (eligibleCandidates.length === 0) {
      return NextResponse.json({
        ok: true,
        utcDay,
        skipped: 'no_eligible_gladiators',
        created: [],
        scheduled: [],
      });
    }

    const bankSnap = await db.collection(COLLECTIONS.QUESTION_BANK).limit(200).get();
    const bankItems = bankSnap.docs
      .map((d) => normalizeBankQuestion(d.id, (d.data() ?? {}) as Record<string, unknown>))
      .filter((q): q is BankQuestion => q !== null);

    if (bankItems.length === 0) {
      return NextResponse.json({
        ok: true,
        utcDay,
        skipped: 'question_bank_empty',
        created: [],
        scheduled: [],
      });
    }

    const existingSrSnap = await db
      .collection(COLLECTIONS.QUIZZES)
      .where('practice_date', '==', utcDay)
      .limit(50)
      .get()
      .catch(() => null);

    const existingTodayUids = new Set<string>();
    let existingTodayCount = 0;
    for (const doc of existingSrSnap?.docs ?? []) {
      const d = (doc.data() ?? {}) as Record<string, unknown>;
      if (d.source === 'spaced_repetition' && d.practice_date === utcDay) {
        existingTodayCount++;
        if (typeof d.target_uid === 'string' && d.target_uid.trim()) {
          existingTodayUids.add(d.target_uid.trim());
        }
      }
    }

    const created: CreatedPracticeQuiz[] = [];
    const skippedExisting: string[] = [];

    for (const candidate of eligibleCandidates) {
      if (Date.now() - startedAt > RUN_WINDOW_MS) break;

      const { uid } = candidate;
      if (existingTodayUids.has(uid)) {
        skippedExisting.push(uid);
        continue;
      }
      if (existingTodayCount + created.length >= MAX_PER_NIGHT) break;

      const weakCategories = new Set<string>();
      const lowestQuizIds = [...candidate.quizScores]
        .sort((a, b) => a.score - b.score)
        .slice(0, 5)
        .map((q) => q.quizId)
        .filter(Boolean);
      if (lowestQuizIds.length > 0 && typeof db.getAll === 'function') {
        const refs = [...new Set(lowestQuizIds)].map((id) => db.collection(COLLECTIONS.QUIZZES).doc(id));
        const quizSnaps = await db.getAll(...refs).catch(() => []);
        for (const qs of quizSnaps) {
          if (!qs.exists) continue;
          const cat = (qs.data() as Record<string, unknown> | undefined)?.category;
          if (typeof cat === 'string' && cat.trim()) {
            weakCategories.add(cat.trim());
          }
        }
      }

      const selected = selectPracticeQuestions(bankItems, weakCategories, utcDay, uid);
      if (selected.length === 0) break;

      let roomCode: string | null = null;
      let alreadyExists = false;
      for (let attempt = 0; attempt < ROOM_CODE_RETRIES; attempt++) {
        const candidateCode = derivePracticeRoomCode(utcDay, uid, attempt);
        const docSnap = await db.collection(COLLECTIONS.QUIZZES).doc(candidateCode).get();
        if (!docSnap.exists) {
          roomCode = candidateCode;
          break;
        }
        const existingData = (docSnap.data() ?? {}) as Record<string, unknown>;
        if (
          existingData.source === 'spaced_repetition' &&
          existingData.target_uid === uid &&
          existingData.practice_date === utcDay
        ) {
          alreadyExists = true;
          break;
        }
      }

      if (alreadyExists) {
        existingTodayUids.add(uid);
        skippedExisting.push(uid);
        continue;
      }
      if (!roomCode) continue;

      const primaryCategory = selected[0]?.category || 'General';
      const primaryDifficulty = selected[0]?.difficulty || 'medium';
      const title = `Practice: ${primaryCategory} (${utcDay})`;
      const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(roomCode);

      const wrote = await db.runTransaction(async (tx) => {
        const snapTx = await tx.get(quizRef);
        if (snapTx.exists) return false;

        const createdAt = Date.now();
        tx.set(quizRef, {
          title,
          status: QUIZ_WAITING,
          current_question_index: -1,
          question_count: selected.length,
          created_by: SYSTEM_CREATOR_ID,
          created_at: createdAt,
          battle_mode: BATTLE_MODE_INDEPENDENT,
          allowed_gladiator_domain: null,
          source: 'spaced_repetition',
          tournamentId: null,
          target_uid: uid,
          practice_date: utcDay,
          idempotency_key: `${utcDay}:${uid}`,
          category: primaryCategory,
          difficulty: primaryDifficulty,
          participantCount: 0,
        });

        tx.set(quizRef.collection(COLLECTIONS.QUIZ_CONFIG).doc(QUIZ_CONFIG_SETTINGS_DOC), {
          scoring_config: {
            score_max: DEFAULT_SCORE_MAX,
            score_min: DEFAULT_SCORE_MIN,
            wrong_penalty: DEFAULT_WRONG_PENALTY,
            skip_penalty: DEFAULT_SKIP_PENALTY,
            time_decay: DEFAULT_TIME_DECAY,
            streak_multiplier: DEFAULT_STREAK_MULTIPLIER,
            time_limit_seconds: DEFAULT_TIME_LIMIT_SECONDS,
          },
          governance_config: {
            reveal_timing: 'after_timer',
            show_live_leaderboard: false,
            allow_late_join: true,
            negative_marking: false,
            anti_cheat_strictness: 'warn_only',
          },
          skipped_question_ids: [],
          created_by: SYSTEM_CREATOR_ID,
        });

        selected.forEach((item, index) => {
          const qId = `sr_q_${index}_${item.id.slice(0, 12)}`;
          tx.set(quizRef.collection(COLLECTIONS.QUESTIONS).doc(qId), {
            text: item.text,
            options: item.options,
            timer: DEFAULT_TIME_LIMIT_SECONDS,
            sort_index: index,
            created_by: SYSTEM_CREATOR_ID,
            bank_question_id: item.id,
            category: item.category,
            difficulty: item.difficulty,
          });
          tx.set(quizRef.collection(COLLECTIONS.ANSWER_KEYS).doc(qId), {
            correct_option_index: item.correctAnswerIndex,
            created_by: SYSTEM_CREATOR_ID,
          });
        });

        return true;
      });

      existingTodayUids.add(uid);
      if (wrote) {
        created.push({
          quizId: roomCode,
          uid,
          questionCount: selected.length,
          title,
        });
      } else {
        skippedExisting.push(uid);
      }
    }

    return NextResponse.json({
      ok: true,
      utcDay,
      created,
      scheduled: created.map((c) => c.uid),
      skippedExisting,
    });
  } catch (err) {
    console.error('[SpacedRepetition] Error:', err instanceof Error ? err.message : String(err));
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
