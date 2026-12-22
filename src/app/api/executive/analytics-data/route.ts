import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';

export const runtime = 'nodejs';
export const maxDuration = 60;

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const _rl = await enforceRateLimit(`executive:analytics:${auth.uid}`, Limits.READ_PER_USER);
    if (_rl) return _rl;
    const db = getAdminDb();

    const now = Date.now();
    const dayMs = 86400000;
    const last30Days = now - 30 * dayMs;

    const [usersSnap, quizzesSnap, questionsSnap, conversationsSnap] = await Promise.all([
      db.collection('users').select('role', 'createdAt', 'name', 'displayName').get(),
      db.collection('quizzes').select('created_at', 'created_by', 'participantCount', 'status').get(),
      db.collection('question_bank').select('subject', 'category', 'createdBy', 'source', 'created_at', 'createdAt').get(),
      db.collection('conversations').select('createdAt', 'messageCount').get(),
    ]);

    const users: DocumentData[] = usersSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const quizzes: DocumentData[] = quizzesSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const questions: DocumentData[] = questionsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
    const conversations: DocumentData[] = conversationsSnap.docs.map(d => ({ id: d.id, ...d.data() }));

    const localDateStr = (ts: number) => {
      const d = new Date(ts);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    };

    const dailyBattles: Record<string, number> = {};
    const weeklyBattles: Record<string, number> = {};
    const monthlyUsers: Record<string, number> = {};
    const commanderActivity: Record<string, number> = {};
    const gladiatorParticipation: Record<string, number> = {};
    const categoryUsage: Record<string, number> = {};
    const aiUsage: Record<string, number> = {};
    const messageActivity: Record<string, number> = {};

    const AI_QUESTION_SOURCES = new Set(['ai', 'ai_pdf_forge', 'ai_forge', 'pdf', 'pdf_forge', 'gemini']);
    const isAiQuestion = (q: DocumentData): boolean => {
      const source = typeof q.source === 'string' ? q.source.trim().toLowerCase() : '';
      const createdBy = (q.createdBy as string) || '';
      return createdBy === 'ai_import' || AI_QUESTION_SOURCES.has(source);
    };

    for (const q of quizzes) {
      const created = (q.created_at as number) || 0;
      if (created >= last30Days) {
        const ds = localDateStr(created);
        dailyBattles[ds] = (dailyBattles[ds] || 0) + 1;
      }
      const weekStart = new Date(created);
      weekStart.setDate(weekStart.getDate() - weekStart.getDay());
      weekStart.setHours(0, 0, 0, 0);
      const weekStr = localDateStr(weekStart.getTime());
      weeklyBattles[weekStr] = (weeklyBattles[weekStr] || 0) + 1;
      const creator = q.created_by as string;
      if (creator) commanderActivity[creator] = (commanderActivity[creator] || 0) + 1;
      const pc = q.participantCount as number;
      if (pc && created) {
        const ds = localDateStr(created);
        gladiatorParticipation[ds] = (gladiatorParticipation[ds] || 0) + pc;
      }
    }

    for (const u of users) {
      const created = (u.createdAt as number) || 0;
      if (created >= last30Days) {
        const ds = localDateStr(created);
        monthlyUsers[ds] = (monthlyUsers[ds] || 0) + 1;
      }
    }

    for (const q of questions) {
      const cat = (q.subject || q.category || 'General') as string;
      categoryUsage[cat] = (categoryUsage[cat] || 0) + 1;
      if (isAiQuestion(q)) {
        const created = (q.createdAt)?.toMillis?.() ?? (q.createdAt as number) ?? (q.created_at as number) ?? 0;
        if (created >= last30Days) {
          const ds = localDateStr(created);
          aiUsage[ds] = (aiUsage[ds] || 0) + 1;
        }
      }
    }

    for (const c of conversations) {
      const created = (c.createdAt)?.toMillis?.() ?? (c.createdAt as number) ?? 0;
      if (created >= last30Days) {
        const ds = localDateStr(created);
        messageActivity[ds] = (messageActivity[ds] || 0) + ((c.messageCount as number) || 1);
      }
    }

    const fillDateRange = (data: Record<string, number>, days: number): { date: string; value: number }[] => {
      const result: { date: string; value: number }[] = [];
      for (let i = days - 1; i >= 0; i--) {
        const d = new Date(now - i * dayMs);
        const ds = localDateStr(d.getTime());
        result.push({ date: ds, value: data[ds] || 0 });
      }
      return result;
    };

    const totalCommanders = users.filter(u => (u.role as string) === 'commander').length;
    const totalGladiators = users.filter(u => (u.role as string) === 'gladiator').length;

    return NextResponse.json({
      dailyBattles: fillDateRange(dailyBattles, 30),
      weeklyBattles: Object.entries(weeklyBattles).sort(([a], [b]) => a.localeCompare(b)).map(([date, value]) => ({ date, value })),
      monthlyUsers: fillDateRange(monthlyUsers, 30),
      commanderActivity: Object.entries(commanderActivity).sort(([, a], [, b]) => b - a).slice(0, 10).map(([id, count]) => {
        const u = users.find(us => us.id === id);
        return { name: ((u?.displayName as string) || (u?.name as string) || id).slice(0, 20), value: count };
      }),
      gladiatorParticipation: fillDateRange(gladiatorParticipation, 30),
      categoryUsage: Object.entries(categoryUsage).sort(([, a], [, b]) => b - a).slice(0, 10).map(([name, value]) => ({ name, value })),
      aiUsage: fillDateRange(aiUsage, 30),
      messageActivity: fillDateRange(messageActivity, 30),
      summary: {
        totalBattles: quizzes.length,
        totalUsers: users.length,
        totalCommanders,
        totalGladiators,
        totalQuestions: questions.length,
        totalConversations: conversations.length,
      },
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[AnalyticsData GET] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Analytics data fetch failed' }, { status: 500 });
  }
}