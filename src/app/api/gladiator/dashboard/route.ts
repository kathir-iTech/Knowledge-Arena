import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { enforceMemoryRateLimit, Limits } from '@/lib/rate-limiter';
import {
  COLLECTIONS,
  QUIZ_WAITING,
  QUIZ_LIVE,
  QUIZ_FINISHED,
  PS_FINISHED,
} from '@/lib/constants';
import { updateUserStatsSummary, type UserStatsSummary } from '@/lib/battle-server';

export const runtime = 'nodejs';

interface PracticeArenaSummary {
  quizId: string;
  title: string;
  category: string;
  difficulty: string;
  questionCount: number;
  practiceDate: string;
  createdAt: number;
}

function isMissingIndexError(err: unknown): boolean {
  const e = err as { code?: string | number; message?: string };
  return (
    e?.code === 'FAILED_PRECONDITION' ||
    e?.code === 9 ||
    /index/i.test(String(e?.message ?? ''))
  );
}

function toPracticeArenaSummary(d: FirebaseFirestore.QueryDocumentSnapshot): PracticeArenaSummary {
  const data = d.data();
  return {
    quizId: d.id,
    title: typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'Practice Arena',
    category: typeof data.category === 'string' && data.category.trim() ? data.category.trim() : 'General',
    difficulty: typeof data.difficulty === 'string' && data.difficulty.trim() ? data.difficulty.trim() : 'medium',
    questionCount: Number(data.question_count || 0),
    practiceDate: typeof data.practice_date === 'string' ? data.practice_date : '',
    createdAt: Number(data.created_at || 0),
  };
}

async function fetchPracticeArenas(
  db: ReturnType<typeof getAdminDb>,
  uid: string,
): Promise<PracticeArenaSummary[]> {
  try {
    const snap = await db.collection(COLLECTIONS.QUIZZES)
      .where('target_uid', '==', uid)
      .where('source', '==', 'spaced_repetition')
      .where('status', '==', QUIZ_WAITING)
      .orderBy('created_at', 'desc')
      .select('title', 'category', 'difficulty', 'question_count', 'practice_date', 'created_at', 'source', 'status')
      .limit(3)
      .get();
    return snap.docs.map(toPracticeArenaSummary);
  } catch (err) {
    if (!isMissingIndexError(err)) {
      console.warn('[GladiatorDashboard] practice arenas query failed:', err instanceof Error ? err.message : String(err));
      return [];
    }
    const fallbackSnap = await db.collection(COLLECTIONS.QUIZZES)
      .where('target_uid', '==', uid)
      .select('title', 'category', 'difficulty', 'question_count', 'practice_date', 'created_at', 'source', 'status')
      .limit(100)
      .get()
      .catch(() => null);
    return (fallbackSnap?.docs ?? [])
      .filter((d) => {
        const data = d.data();
        return data.source === 'spaced_repetition' && data.status === QUIZ_WAITING;
      })
      .map(toPracticeArenaSummary)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 3);
  }
}

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'gladiator');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const _rl = enforceMemoryRateLimit(`gladiator:dashboard:${auth.uid}`, Limits.READ_PER_USER);
    if (_rl) return _rl;

    const db = getAdminDb();
    const [summarySnap, practiceArenas] = await Promise.all([
      db.collection(COLLECTIONS.USERS).doc(auth.uid).collection('stats').doc('summary').get().catch(() => null),
      fetchPracticeArenas(db, auth.uid),
    ]);

    const USER_SUMMARY_TTL_MS = 2 * 60 * 1000;
    const cachedSummary = summarySnap?.exists ? (summarySnap.data() as Partial<UserStatsSummary>) : null;
    const cachedSummaryUpdatedAt = typeof cachedSummary?.updatedAt === 'number' ? cachedSummary.updatedAt : 0;
    if (
      cachedSummary &&
      cachedSummary.version === 1 &&
      Array.isArray(cachedSummary.recentBattles) &&
      cachedSummaryUpdatedAt > 0 &&
      Date.now() - cachedSummaryUpdatedAt >= 0 &&
      Date.now() - cachedSummaryUpdatedAt < USER_SUMMARY_TTL_MS
    ) {
      return NextResponse.json({
        stats: {
          totalBattles: Number(cachedSummary.totalBattles ?? 0),
          finishedCount: Number(cachedSummary.finishedCount ?? 0),
          wins: Number(cachedSummary.wins ?? 0),
          averageScore: Number(cachedSummary.averageScore ?? 0),
          accuracy: Number(cachedSummary.accuracy ?? 0),
          answersRecorded: Number(cachedSummary.answersRecorded ?? 0),
        },
        recentBattles: cachedSummary.recentBattles.slice(0, 10),
        activeBattle: cachedSummary.activeBattle ?? null,
        practiceArenas,
      }, { headers: { 'Cache-Control': 'private, max-age=10, stale-while-revalidate=60' } });
    }

    const participantsSnap = await db.collectionGroup(COLLECTIONS.PARTICIPANTS)
      .where('user_id', '==', auth.uid)
      .select('user_id', 'score', 'status')
      .get();

    const totalBattles = participantsSnap.docs.length;
    if (totalBattles === 0) {
      const emptySummary: UserStatsSummary = {
        version: 1,
        totalBattles: 0,
        finishedCount: 0,
        wins: 0,
        averageScore: 0,
        accuracy: 0,
        answersRecorded: 0,
        recentBattles: [],
        activeBattle: null,
        updatedAt: Date.now(),
      };
      void updateUserStatsSummary(auth.uid, emptySummary);
      return NextResponse.json({
        stats: { totalBattles: 0, finishedCount: 0, wins: 0, averageScore: 0, accuracy: 0, answersRecorded: 0 },
        recentBattles: [],
        activeBattle: null,
        practiceArenas,
      }, { headers: { 'Cache-Control': 'private, max-age=10, stale-while-revalidate=60' } });
    }

    const participantData = participantsSnap.docs.map(d => ({ id: d.id, data: d.data(), ref: d.ref }));
    const quizIds = [...new Set(participantData.map(p => p.ref.parent.parent?.id).filter(Boolean) as string[])];

    const quizMap = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < quizIds.length; i += 30) {
      const chunk = quizIds.slice(i, i + 30);
      const snap = await db.getAll(...chunk.map(id => db.collection(COLLECTIONS.QUIZZES).doc(id)));
      for (const d of snap) {
        if (d.exists) quizMap.set(d.id, d.data()!);
      }
    }

    let totalScore = 0;
    let finishedCount = 0;
    let activeBattleId: string | null = null;
    let activeBattleTitle: string | null = null;
    const recentBattles: Array<{ quizId: string; title: string; score: number; status: string; created_at: number }> = [];

    for (const p of participantData) {
      const quizId = p.ref.parent.parent?.id;
      if (!quizId) continue;
      const quizData = quizMap.get(quizId);
      if (!quizData) continue;

      const isFinished = p.data.status === PS_FINISHED || quizData.status === QUIZ_FINISHED;
      if (isFinished) {
        totalScore += (p.data.score as number) || 0;
        finishedCount++;
      }
      recentBattles.push({
        quizId,
        title: (quizData.title as string) || 'Untitled',
        score: (p.data.score as number) || 0,
        status: (quizData.status as string) || 'unknown',
        created_at: (quizData.created_at as number) || 0,
      });
      if (!activeBattleId && quizData.status === QUIZ_LIVE) {
        activeBattleId = quizId;
        activeBattleTitle = (quizData.title as string) || 'Active Battle';
      }
    }

    const avgScore = finishedCount > 0 ? Math.round(totalScore / finishedCount) : 0;
    recentBattles.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

    // Compute real wins (top score > 0 among non-creator participants) and real
    // answer accuracy (correct / answered across submissions) on the last 10 finished battles.
    const finishedBattles = recentBattles
      .filter(b => b.status === QUIZ_FINISHED)
      .slice(0, 10);
    let wins = 0;
    let totalAnswered = 0;
    let totalCorrect = 0;

    if (finishedBattles.length > 0) {
      const [participantSnaps, answerKeySnaps] = await Promise.all([
        Promise.allSettled(
          finishedBattles.map(b =>
            db.collection(COLLECTIONS.QUIZZES).doc(b.quizId).collection(COLLECTIONS.PARTICIPANTS)
              .select('user_id', 'score')
              .get()
          )
        ),
        Promise.allSettled(
          finishedBattles.map(b =>
            db.collection(COLLECTIONS.QUIZZES).doc(b.quizId).collection(COLLECTIONS.ANSWER_KEYS).get()
          )
        ),
      ]);

      const submissionRefs: Array<{ ref: FirebaseFirestore.DocumentReference; correctIdx: number }> = [];

      finishedBattles.forEach((battle, idx) => {
        const quizData = quizMap.get(battle.quizId);
        const creatorId = typeof quizData?.created_by === 'string' ? quizData.created_by : '';

        const pSnap = participantSnaps[idx];
        if (pSnap?.status === 'fulfilled' && !pSnap.value.empty) {
          let maxScore = 0;
          let myScore = 0;
          for (const doc of pSnap.value.docs) {
            const pData = doc.data();
            const uid = typeof pData.user_id === 'string' && pData.user_id ? pData.user_id : doc.id;
            if (creatorId && uid === creatorId) continue;
            const score = typeof pData.score === 'number' && Number.isFinite(pData.score) ? pData.score : 0;
            if (score > maxScore) maxScore = score;
            if (uid === auth.uid) myScore = score;
          }
          if (myScore > 0 && myScore >= maxScore) {
            wins++;
          }
        }

        const kSnap = answerKeySnaps[idx];
        if (kSnap?.status === 'fulfilled' && !kSnap.value.empty) {
          for (const kDoc of kSnap.value.docs) {
            const correctIdx = kDoc.data()?.correct_option_index;
            if (typeof correctIdx !== 'number') continue;
            submissionRefs.push({
              ref: db
                .collection(COLLECTIONS.QUIZZES)
                .doc(battle.quizId)
                .collection(COLLECTIONS.QUESTIONS)
                .doc(kDoc.id)
                .collection(COLLECTIONS.SUBMISSIONS)
                .doc(auth.uid),
              correctIdx,
            });
          }
        }
      });

      for (let i = 0; i < submissionRefs.length; i += 100) {
        const chunk = submissionRefs.slice(i, i + 100);
        const snaps = await db.getAll(...chunk.map(item => item.ref)).catch(() => []);
        snaps.forEach((snap, idx) => {
          if (!snap.exists) return;
          const selected = snap.data()?.selected_option;
          if (typeof selected !== 'number') return;
          totalAnswered++;
          if (selected === chunk[idx].correctIdx) totalCorrect++;
        });
      }
    }

    const summary: UserStatsSummary = {
      version: 1,
      totalBattles,
      finishedCount,
      wins,
      averageScore: avgScore,
      accuracy: totalAnswered > 0 ? Math.round((totalCorrect / totalAnswered) * 100) : 0,
      answersRecorded: totalAnswered,
      recentBattles: recentBattles.slice(0, 10),
      activeBattle: activeBattleId ? { id: activeBattleId, title: activeBattleTitle } : null,
      updatedAt: Date.now(),
    };
    void updateUserStatsSummary(auth.uid, summary);

    return NextResponse.json({
      stats: {
        totalBattles: summary.totalBattles,
        finishedCount: summary.finishedCount,
        wins: summary.wins,
        averageScore: summary.averageScore,
        accuracy: summary.accuracy,
        answersRecorded: summary.answersRecorded,
      },
      recentBattles: summary.recentBattles,
      activeBattle: summary.activeBattle,
      practiceArenas,
    }, { headers: { 'Cache-Control': 'private, max-age=10, stale-while-revalidate=60' } });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[GladiatorDashboard] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
