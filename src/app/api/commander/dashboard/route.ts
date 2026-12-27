import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { QUIZ_WAITING, QUIZ_LIVE, QUIZ_FINISHED } from '@/lib/constants';
import { getShardedParticipantCount } from '@/lib/battle-server';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'commander');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const _rl = await enforceRateLimit(`commander:dashboard:${auth.uid}`, Limits.READ_PER_USER);
    if (_rl) return _rl;

    const quizzesSnap = await getAdminDb().collection('quizzes')
      .where('created_by', '==', auth.uid)
      .select('status', 'title', 'participantCount', 'created_at', 'winnerName', 'score', 'created_by')
      .limit(500)
      .get();

    const requestsSnap = await getAdminDb().collection('executive_requests')
      .where('commanderId', '==', auth.uid)
      .where('status', '==', 'pending')
      .limit(100)
      .get();

    const allQuizzes: Array<{ id: string } & DocumentData> = quizzesSnap.docs.map(
    (doc): { id: string } & DocumentData => ({ id: doc.id, ...doc.data() })
  );

    const activeBattles = allQuizzes.filter(q => q.status === QUIZ_LIVE);
    const upcomingBattles = allQuizzes.filter(q => q.status === QUIZ_WAITING);
    const recentBattles = allQuizzes
      .filter(q => q.status === QUIZ_FINISHED)
      .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))
      .slice(0, 10);

    const totalParticipants = new Set<string>();
    const finishedScores: number[] = [];
    const participantPromises = allQuizzes
      .filter(q => q.status === QUIZ_FINISHED)
      .map(q =>
        getAdminDb().collection('quizzes').doc(q.id).collection('participants').select('user_id', 'score').get()
          .then(snap => {
            snap.docs.forEach(p => {
              const pData = p.data();
              const uid = pData.user_id || p.id;
              if (q.created_by && uid === q.created_by) return;
              totalParticipants.add(uid);
              if (typeof pData.score === 'number' && Number.isFinite(pData.score)) {
                finishedScores.push(pData.score);
              }
            });
          })
          .catch(() => {})
      );
    await Promise.allSettled(participantPromises);

    const avgScore = finishedScores.length > 0
      ? Math.round(finishedScores.reduce((a, b) => a + b, 0) / finishedScores.length)
      : 0;

    const liveAndUpcoming = [...activeBattles, ...upcomingBattles].slice(0, 20);
    const liveCounts = new Map<string, number>();
    await Promise.allSettled(
      liveAndUpcoming.map(async (q) => {
        const count = await getShardedParticipantCount(q.id, q);
        liveCounts.set(q.id, count);
      }),
    );

    return NextResponse.json({
      totalBattles: allQuizzes.length,
      activeBattles: activeBattles.map(q => ({ id: q.id, title: q.title, participantCount: liveCounts.get(q.id) ?? q.participantCount ?? 0, createdAt: q.created_at })),
      upcomingBattles: upcomingBattles.map(q => ({ id: q.id, title: q.title, participantCount: liveCounts.get(q.id) ?? q.participantCount ?? 0, createdAt: q.created_at })),
      recentBattles: recentBattles.map(q => ({ id: q.id, title: q.title, participantCount: q.participantCount || 0, winnerName: q.winnerName || null, createdAt: q.created_at, score: q.score })),
      stats: {
        totalBattles: allQuizzes.length,
        activeCount: activeBattles.length,
        completedCount: allQuizzes.filter(q => q.status === QUIZ_FINISHED).length,
        totalParticipants: totalParticipants.size,
        averageScore: avgScore,
      },
      pendingRequestsCount: requestsSnap.docs.length,
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[CommanderDashboard] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}