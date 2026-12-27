import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb, getAdminAuth, getAdminRtdb } from '@/lib/firebase-admin';
import { enforceMemoryRateLimit, Limits } from '@/lib/rate-limiter';
import { getConfiguredKeys, getKeyHealth } from '@/ai/key-resolver';
import { getShardedParticipantCount } from '@/lib/battle-server';
import { QUIZ_WAITING, QUIZ_READY, QUIZ_LIVE, QUIZ_PAUSED, QUIZ_FINISHED, PS_BLOCKED } from '@/lib/constants';

export const runtime = 'nodejs';
export const maxDuration = 60;

interface HealthCheck {
  status: 'healthy' | 'warning' | 'offline';
  latency?: number;
}

async function getSystemHealth() {
  const checks: Record<string, HealthCheck> = {};

  // Authentication — use listUsers(1) as a real, cheap Admin Auth probe
  try {
    const start = Date.now();
    await getAdminAuth().listUsers(1);
    checks.auth = { status: 'healthy', latency: Date.now() - start };
  } catch {
    checks.auth = { status: 'offline' };
  }

  // Firestore / Database
  try {
    const start = Date.now();
    await getAdminDb().collection('users').limit(1).get();
    checks.firestore = { status: 'healthy', latency: Date.now() - start };
  } catch {
    checks.firestore = { status: 'offline' };
  }

  // Messaging — verify conversations collection is accessible
  try {
    const start = Date.now();
    await getAdminDb().collection('conversations').limit(1).get();
    checks.messaging = { status: 'healthy', latency: Date.now() - start };
  } catch {
    checks.messaging = { status: 'warning' };
  }

  // AI — check via centralized key-resolver (supports multi-key GEMINI_API_KEYS + legacy fallback)
  const keyCount = getConfiguredKeys().length;
  const hasGeminiKey = keyCount > 0;
  if (hasGeminiKey) {
    const health = getKeyHealth();
    const available = health.filter(h => !h.inCooldown).length;
    // healthy if at least one key available; warning if all in cooldown
    checks.ai = available > 0 ? { status: 'healthy' } : { status: 'warning' };
  } else {
    checks.ai = { status: 'warning' };
  }

  // Realtime Database — lightweight presence read with bounded timeout
  try {
    const start = Date.now();
    await Promise.race([
      getAdminRtdb().ref('presence').limitToFirst(1).once('value'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('RTDB probe timeout')), 4000)),
    ]);
    checks.rtdb = { status: 'healthy', latency: Date.now() - start };
  } catch {
    checks.rtdb = { status: 'offline' };
  }

  // Storage — Cloud Storage is optional/unused on Firebase Spark BYOK (zero runtime dependency)
  checks.storage = { status: 'healthy' };

  return checks;
}

const WORKSPACE_LOGS_TTL_MS = 60 * 1000;

interface WorkspaceLogsSummary {
  cachedAt: number;
  recentActivity: Array<{
    id: string;
    timestamp: unknown;
    actor: unknown;
    actorRole: unknown;
    action: unknown;
    target: unknown;
    metadata: Record<string, unknown>;
  }>;
  lastBackupAt: number | null;
  latestAiFailures: Array<{
    id: string;
    model: string;
    error: string | null;
    createdAt: number;
  }>;
  aiSummary: {
    total: number;
    failures: number;
    successRate: number | null;
    avgDurationMs: number;
    topModel: string | null;
  };
  failedLogins24h: number;
  recentSecurityEvents: Array<{
    id: string;
    event: unknown;
    actor: unknown;
    actorRole: unknown;
    target: unknown;
    detail: unknown;
    metadata: Record<string, unknown>;
    timestamp: number | null;
  }>;
}

let cachedLogsSummary: WorkspaceLogsSummary | null = null;

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const _rl = enforceMemoryRateLimit(`executive:workspace:${auth.uid}`, Limits.READ_PER_USER);
    if (_rl) return _rl;

    const now = Date.now();
    const dayStart = new Date();
    dayStart.setHours(0, 0, 0, 0);
    const weekStart = new Date(dayStart);
    weekStart.setDate(weekStart.getDate() - weekStart.getDay());
    const dayMs = 86400000;

    const db = getAdminDb();
    const platformStatsRef = db.collection('platform_stats').doc('global');
    const logsFresh =
      cachedLogsSummary !== null &&
      now - cachedLogsSummary.cachedAt >= 0 &&
      now - cachedLogsSummary.cachedAt < WORKSPACE_LOGS_TTL_MS;

    const statsSnap = await platformStatsRef.get().catch(() => null);
    let logsSummary: WorkspaceLogsSummary;

    if (logsFresh && cachedLogsSummary) {
      logsSummary = cachedLogsSummary;
    } else {
      const [auditSnap, aiLogsSnap, securitySnap] = await Promise.all([
        db.collection('auditLogs')
          .orderBy('timestamp', 'desc')
          .select('timestamp', 'actor', 'actorRole', 'action', 'target', 'metadata')
          .limit(50)
          .get(),
        db.collection('ai_logs')
          .orderBy('createdAt', 'desc')
          .select('createdAt', 'success', 'model', 'durationMs', 'error')
          .limit(200)
          .get(),
        db.collection('security_logs')
          .orderBy('createdAt', 'desc')
          .select('event', 'actor', 'actorRole', 'target', 'detail', 'metadata', 'createdAt', 'timestamp')
          .limit(100)
          .get(),
      ]);

      const recentActivity = auditSnap.docs.map(d => {
        const data = d.data();
        return {
          id: d.id,
          timestamp: data.timestamp,
          actor: data.actor,
          actorRole: data.actorRole,
          action: data.action,
          target: data.target,
          metadata: data.metadata || {},
        };
      });

      const lastBackupAt = auditSnap.docs
        .map(d => ({ action: d.data().action, timestamp: d.data().timestamp || 0 }))
        .find(a => a.action === 'backup_created')?.timestamp ?? null;

      const aiLogs = aiLogsSnap.docs
        .map(d => {
          const data = d.data();
          return {
            id: d.id,
            createdAt: data.createdAt?.toMillis?.() ?? data.createdAt ?? 0,
            success: !!data.success,
            model: data.model || 'unknown',
            durationMs: data.durationMs || 0,
            error: data.error || null,
          };
        })
        .filter(l => l.createdAt >= now - 30 * dayMs);
      const aiFailures = aiLogs.filter(l => !l.success);
      const aiSummary = {
        total: aiLogs.length,
        failures: aiFailures.length,
        successRate: aiLogs.length > 0 ? Math.round(((aiLogs.length - aiFailures.length) / aiLogs.length) * 100) : null,
        avgDurationMs: aiLogs.length > 0 ? Math.round(aiLogs.reduce((s, l) => s + l.durationMs, 0) / aiLogs.length) : 0,
        topModel: aiLogs.length > 0
          ? Object.entries(aiLogs.reduce<Record<string, number>>((acc, l) => {
              acc[l.model] = (acc[l.model] || 0) + 1;
              return acc;
            }, {})).sort(([, a], [, b]) => b - a)[0][0]
          : null,
      };

      const securityEntries = securitySnap.docs.map(d => {
        const data = d.data();
        return {
          id: d.id,
          event: data.event,
          actor: data.actor,
          actorRole: data.actorRole || null,
          target: data.target || null,
          detail: data.detail || null,
          metadata: data.metadata || {},
          timestamp: data.createdAt?.toMillis?.() ?? data.timestamp ?? null,
        };
      });
      const failedLogins24h = securityEntries.filter(s => s.event === 'login_failed' && s.timestamp && s.timestamp >= now - dayMs).length;

      logsSummary = {
        cachedAt: now,
        recentActivity,
        lastBackupAt,
        latestAiFailures: aiFailures.slice(0, 5).map(f => ({
          id: f.id,
          model: f.model,
          error: f.error,
          createdAt: f.createdAt,
        })),
        aiSummary,
        failedLogins24h,
        recentSecurityEvents: securityEntries.slice(0, 5),
      };
      cachedLogsSummary = logsSummary;
    }

    const {
      recentActivity,
      lastBackupAt,
      latestAiFailures,
      aiSummary,
      failedLogins24h,
      recentSecurityEvents,
    } = logsSummary;

    const PLATFORM_STATS_TTL_MS = 5 * 60 * 1000;
    const cachedStats = statsSnap?.exists ? (statsSnap.data() as Record<string, unknown>) : null;
    const cachedUpdatedAt = typeof cachedStats?.updatedAt === 'number' ? cachedStats.updatedAt : 0;
    const isStatsFresh =
      Boolean(cachedStats) &&
      cachedStats?.version === 1 &&
      cachedUpdatedAt > 0 &&
      now - cachedUpdatedAt >= 0 &&
      now - cachedUpdatedAt < PLATFORM_STATS_TTL_MS;
    if (cachedStats && isStatsFresh) {
      const [liveCounts, systemHealth] = await Promise.all([
        Promise.allSettled([
          db.collection('quizzes').where('status', '==', QUIZ_LIVE).count().get(),
          db.collection('quizzes').where('status', 'in', [QUIZ_WAITING, QUIZ_READY]).count().get(),
          db.collection('quizzes').where('status', '==', QUIZ_PAUSED).count().get(),
        ]),
        getSystemHealth(),
      ]);
      const liveActive = liveCounts[0]?.status === 'fulfilled'
        ? liveCounts[0].value.data().count
        : Number(cachedStats.activeBattles ?? 0);
      const liveWaiting = liveCounts[1]?.status === 'fulfilled'
        ? liveCounts[1].value.data().count
        : Number(cachedStats.waitingBattles ?? 0);
      const livePaused = liveCounts[2]?.status === 'fulfilled'
        ? liveCounts[2].value.data().count
        : Number(cachedStats.pausedBattles ?? 0);
      return NextResponse.json({
        executives: Number(cachedStats.executives ?? 0),
        commanders: Number(cachedStats.commanders ?? 0),
        activeCommanders: Number(cachedStats.activeCommanders ?? 0),
        disabledCommanders: Number(cachedStats.disabledCommanders ?? 0),
        gladiators: Number(cachedStats.gladiators ?? 0),
        activeGladiators: Number(cachedStats.activeGladiators ?? 0),
        disabledGladiators: Number(cachedStats.disabledGladiators ?? 0),
        totalUsers: Number(cachedStats.totalUsers ?? 0),
        questionBank: Number(cachedStats.questionBank ?? 0),
        questionsImported: Number(cachedStats.questionsImported ?? 0),
        questionsAddedThisWeek: Number(cachedStats.questionsAddedThisWeek ?? 0),
        battles: Number(cachedStats.battles ?? 0),
        completedBattles: Number(cachedStats.completedBattles ?? 0),
        activeBattles: liveActive,
        waitingBattles: liveWaiting,
        pausedBattles: livePaused,
        battlesToday: Number(cachedStats.battlesToday ?? 0),
        battlesThisWeek: Number(cachedStats.battlesThisWeek ?? 0),
        newUsersToday: Number(cachedStats.newUsersToday ?? 0),
        newUsersThisWeek: Number(cachedStats.newUsersThisWeek ?? 0),
        mostActiveCommander: cachedStats.mostActiveCommander ?? null,
        averageBattleScore: Number(cachedStats.averageBattleScore ?? 0),
        averageBattleDuration: Number(cachedStats.averageBattleDuration ?? 0),
        messages: Number(cachedStats.messages ?? 0),
        conversations: Number(cachedStats.conversations ?? 0),
        announcements: Number(cachedStats.announcements ?? 0),
        unreadRequests: Number(cachedStats.unreadRequests ?? 0),
        recentBattles: Array.isArray(cachedStats.recentBattles) ? cachedStats.recentBattles : [],
        activeCommandersList: Array.isArray(cachedStats.activeCommandersList) ? cachedStats.activeCommandersList : [],
        recentRequests: Array.isArray(cachedStats.recentRequests) ? cachedStats.recentRequests : [],
        recentActivity,
        latestAiFailures,
        aiSummary,
        failedLogins24h,
        recentSecurityEvents,
        lastBackupAt,
        realtime: {
          liveBattles: liveActive,
          connections: Number(cachedStats.realtimeConnections ?? 0),
        },
        storage: {
          configured: !!process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
          bucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || null,
        },
        systemHealth,
      });
    }

    const [
      executivesSnap,
      commandersSnap,
      gladiatorsSnap,
      questionsSnap,
      quizzesSnap,
      conversationsSnap,
      announcementsSnap,
      requestsSnap,
    ] = await Promise.all([
      db.collection('users').where('role', '==', 'executive').select('createdAt').get(),
      db.collection('users').where('role', '==', 'commander').select('displayName', 'name', 'disabled', 'deleted', 'createdAt', 'lastActive').get(),
      db.collection('users').where('role', '==', 'gladiator').select('displayName', 'name', 'disabled', 'createdAt', 'lastActive').get(),
      db.collection('question_bank').select('createdBy', 'source', 'category', 'createdAt').limit(5000).get(),
      db.collection('quizzes').select('title', 'status', 'created_by', 'created_at', 'finished_at', 'ended_at', 'participantCount', 'question_count', 'difficulty').limit(2000).get(),
      db.collection('conversations').select('messageCount').get(),
      db.collection('announcements').select().get(),
      db.collection('executive_requests').select('status', 'createdAt', 'title', 'commanderId', 'commanderEmail', 'type').get(),
    ]);

    const totalCommanders = commandersSnap.docs.length;
    const activeCommanders = commandersSnap.docs.filter(d => !d.data().disabled && !d.data().deleted).length;
    const disabledCommanders = commandersSnap.docs.filter(d => d.data().disabled && !d.data().deleted).length;

    const totalGladiators = gladiatorsSnap.docs.length;
    const activeGladiators = gladiatorsSnap.docs.filter(d => !d.data().disabled).length;
    const disabledGladiators = totalGladiators - activeGladiators;

    const totalBattles = quizzesSnap.docs.length;
    const completedBattles = quizzesSnap.docs.filter(d => d.data().status === QUIZ_FINISHED).length;
    const activeBattles = quizzesSnap.docs.filter(d => d.data().status === QUIZ_LIVE).length;
    const waitingBattles = quizzesSnap.docs.filter(d => d.data().status === QUIZ_WAITING || d.data().status === QUIZ_READY).length;
    const pausedBattles = quizzesSnap.docs.filter(d => d.data().status === QUIZ_PAUSED).length;

    const battlesToday = quizzesSnap.docs.filter(d => (d.data().created_at || 0) >= dayStart.getTime()).length;
    const battlesThisWeek = quizzesSnap.docs.filter(d => (d.data().created_at || 0) >= weekStart.getTime()).length;

    const allUserDocs = [...executivesSnap.docs, ...commandersSnap.docs, ...gladiatorsSnap.docs];
    const newUsersToday = allUserDocs.filter(d => (d.data().createdAt || 0) >= dayStart.getTime()).length;
    const newUsersThisWeek = allUserDocs.filter(d => (d.data().createdAt || 0) >= weekStart.getTime()).length;

    // Questions imported (from question_bank) — any AI/PDF source other than manually added
    const AI_QUESTION_SOURCES = new Set(['ai', 'ai_pdf_forge', 'ai_forge', 'pdf', 'pdf_forge', 'gemini']);
    const aiImportedCount = questionsSnap.docs.filter(d => {
      const data = d.data();
      const src = typeof data.source === 'string' ? data.source.trim().toLowerCase() : '';
      return data.createdBy === 'ai_import' || AI_QUESTION_SOURCES.has(src);
    }).length;
    const questionsAddedThisWeek = questionsSnap.docs.filter(d => {
      const t = d.data().createdAt?.toMillis?.() ?? d.data().createdAt ?? 0;
      return t >= weekStart.getTime();
    }).length;

    // Most active commander
    const commanderArenaCount: Record<string, { count: number; name: string }> = {};
    quizzesSnap.docs.forEach(d => {
      const data = d.data();
      const creator = data.created_by;
      if (creator) {
        if (!commanderArenaCount[creator]) {
          const userDoc = commandersSnap.docs.find(c => c.id === creator);
          const uData = userDoc?.data() || {};
          commanderArenaCount[creator] = { count: 0, name: uData.displayName || uData.name || 'Commander' };
        }
        commanderArenaCount[creator].count++;
      }
    });
    const sortedCommanders = Object.entries(commanderArenaCount).sort(([, a], [, b]) => b.count - a.count);
    const mostActiveCommander = sortedCommanders[0]
      ? { uid: sortedCommanders[0][0], name: sortedCommanders[0][1].name, arenaCount: sortedCommanders[0][1].count }
      : null;

    // Average battle score — includes zero scores so the average is not inflated
    let totalScore = 0;
    let scoredParticipants = 0;
    const finishedQuizIds = quizzesSnap.docs
      .filter(d => d.data().status === QUIZ_FINISHED)
      .map(d => d.id);

    if (finishedQuizIds.length > 0) {
      const db = getAdminDb();
      for (let i = 0; i < finishedQuizIds.length; i += 30) {
        const chunk = finishedQuizIds.slice(i, i + 30);
        const partResults = await Promise.allSettled(
          chunk.map(quizId =>
            db.collection('quizzes').doc(quizId).collection('participants').select('score').get()
          )
        );
        for (const result of partResults) {
          if (result.status === 'fulfilled') {
            result.value.docs.forEach(p => {
              totalScore += p.data().score || 0;
              scoredParticipants++;
            });
          } else {
            console.error('[Workspace] Failed to fetch participants:', result.reason?.name, result.reason?.message);
          }
        }
      }
    }
    const averageBattleScore = scoredParticipants > 0 ? Math.round(totalScore / scoredParticipants) : 0;

    // Average battle duration (battle-server writes `ended_at`; legacy docs may carry `finished_at`)
    let totalDuration = 0;
    let durationCount = 0;
    quizzesSnap.docs.forEach(d => {
      const data = d.data();
      const completedAt = data.finished_at ?? data.ended_at;
      if (data.status === QUIZ_FINISHED && typeof data.created_at === 'number' && typeof completedAt === 'number' && completedAt >= data.created_at) {
        totalDuration += (completedAt - data.created_at);
        durationCount++;
      }
    });
    const avgDurationMinutes = durationCount > 0
      ? Math.round((totalDuration / durationCount) / 60000)
      : 0;

    const messagesCount = conversationsSnap.docs.reduce((sum, d) => {
      return sum + (d.data().messageCount || 0);
    }, 0);

    const unreadRequests = requestsSnap.docs.filter(d => d.data().status === 'pending').length;

    // Recent battles (last 5 by created_at, any status); hydrate sharded counts for active/waiting battles.
    const sortedQuizzes = [...quizzesSnap.docs]
      .sort((a, b) => (b.data().created_at || 0) - (a.data().created_at || 0))
      .slice(0, 5);
    const recentBattles = await Promise.all(
      sortedQuizzes.map(async d => {
        const data = d.data();
        const creatorDoc = commandersSnap.docs.find(c => c.id === data.created_by);
        const uData = creatorDoc?.data() || {};
        const participantCount =
          data.status === QUIZ_FINISHED
            ? Number(data.participantCount || 0)
            : await getShardedParticipantCount(d.id, data).catch(() => Number(data.participantCount || 0));
        return {
          id: d.id,
          title: data.title || 'Untitled Battle',
          commanderName: uData.displayName || uData.name || 'Unknown Commander',
          status: data.status || 'unknown',
          participantCount,
          createdAt: data.created_at || 0,
          difficulty: data.difficulty || 'medium',
        };
      }),
    );

    // Active commanders list (sorted by arena count)
    const activeCommandersList = Object.entries(commanderArenaCount)
      .sort(([, a], [, b]) => b.count - a.count)
      .slice(0, 10)
      .map(([uid, info]) => {
        const doc = commandersSnap.docs.find(c => c.id === uid);
        const data = doc?.data() || {};
        return {
          uid,
          name: info.name,
          arenaCount: info.count,
          disabled: !!data.disabled,
          lastActive: data.lastActive || null,
        };
      });

    // Recent requests (last 5)
    const sortedRequests = [...requestsSnap.docs]
      .sort((a, b) => (b.data().createdAt || 0) - (a.data().createdAt || 0))
      .slice(0, 5);
    const recentRequests = sortedRequests.map(d => {
      const data = d.data();
      const commanderDoc = commandersSnap.docs.find(c => c.id === data.commanderId);
      const uData = commanderDoc?.data() || {};
      return {
        id: d.id,
        title: data.title || 'Untitled Request',
        commanderName: uData.displayName || uData.name || data.commanderEmail || 'Unknown',
        status: data.status || 'pending',
        createdAt: data.createdAt || 0,
        type: data.type || 'general',
      };
    });

    // Realtime: playing participants across live quizzes
    const liveQuizIds = quizzesSnap.docs
      .filter(d => d.data().status === QUIZ_LIVE)
      .map(d => d.id);
    let realtimeConnections = 0;
    if (liveQuizIds.length > 0) {
      const partResults = await Promise.allSettled(
        liveQuizIds.map(quizId =>
          db.collection('quizzes').doc(quizId).collection('participants').select('status').get()
        )
      );
      partResults.forEach(result => {
        if (result.status === 'fulfilled') {
          realtimeConnections += result.value.docs.filter(p => p.data().status !== PS_BLOCKED).length;
        }
      });
    }

    // Backfill platform_stats/global non-blockingly so subsequent workspace loads avoid full scans.
    const totalUsers = totalCommanders + totalGladiators + executivesSnap.docs.length;
    const statsSnapshot = {
      version: 1,
      executives: executivesSnap.docs.length,
      commanders: totalCommanders,
      activeCommanders,
      disabledCommanders,
      gladiators: totalGladiators,
      activeGladiators,
      disabledGladiators,
      totalUsers,
      questionBank: questionsSnap.docs.length,
      questionsImported: aiImportedCount,
      questionsAddedThisWeek,
      battles: totalBattles,
      completedBattles,
      activeBattles,
      waitingBattles,
      pausedBattles,
      battlesToday,
      battlesThisWeek,
      newUsersToday,
      newUsersThisWeek,
      mostActiveCommander,
      totalScoreSum: totalScore,
      totalScoredParticipants: scoredParticipants,
      averageBattleScore,
      totalDurationMs: totalDuration,
      durationCount,
      averageBattleDuration: avgDurationMinutes,
      messages: messagesCount,
      conversations: conversationsSnap.docs.length,
      announcements: announcementsSnap.docs.length,
      unreadRequests,
      recentBattles,
      activeCommandersList,
      recentRequests,
      realtimeConnections,
      updatedAt: now,
    };
    void platformStatsRef.set(statsSnapshot, { merge: true }).catch((err) => {
      console.warn('[Workspace] platform_stats backfill failed:', err instanceof Error ? err.message : String(err));
    });

    const systemHealth = await getSystemHealth();

    return NextResponse.json({
      executives: executivesSnap.docs.length,
      commanders: totalCommanders,
      activeCommanders,
      disabledCommanders,
      gladiators: totalGladiators,
      activeGladiators,
      disabledGladiators,
      totalUsers,
      questionBank: questionsSnap.docs.length,
      questionsImported: aiImportedCount,
      questionsAddedThisWeek,
      battles: totalBattles,
      completedBattles,
      activeBattles,
      waitingBattles,
      pausedBattles,
      battlesToday,
      battlesThisWeek,
      newUsersToday,
      newUsersThisWeek,
      mostActiveCommander,
      averageBattleScore,
      averageBattleDuration: avgDurationMinutes,
      messages: messagesCount,
      conversations: conversationsSnap.docs.length,
      announcements: announcementsSnap.docs.length,
      unreadRequests,
      recentBattles,
      activeCommandersList,
      recentRequests,
      recentActivity,
      latestAiFailures,
      aiSummary,
      failedLogins24h,
      recentSecurityEvents,
      lastBackupAt,
      realtime: {
        liveBattles: liveQuizIds.length,
        connections: realtimeConnections,
      },
      storage: {
        configured: !!process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
        bucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || null,
      },
      systemHealth,
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Workspace] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}