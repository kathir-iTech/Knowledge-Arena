import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  QUIZ_FINISHED,
  QUIZ_ARCHIVED,
  PS_BLOCKED,
} from '@/lib/constants';
import { runMindmapGeneration } from '@/ai/internal/ai-handlers';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { createHash } from 'crypto';

export const runtime = 'nodejs';

const MINDMAP_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function POST(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization');
    const idToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const auth = await verifyFirebaseTokenWithAnyRole(
      idToken || req,
      ['gladiator', 'commander', 'executive']
    );
    if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({}));
    const quizId = typeof body.quizId === 'string' ? body.quizId.trim() : '';
    if (!quizId) return NextResponse.json({ error: 'Missing quizId' }, { status: 400 });

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const quizSnap = await quizRef.get();
    if (!quizSnap.exists) return NextResponse.json({ error: 'Arena not found' }, { status: 404 });

    const quizData = quizSnap.data() as Record<string, unknown>;
    const status = String(quizData.status ?? '');
    const isCreator = typeof quizData.created_by === 'string' && quizData.created_by === auth.uid;
    const isExec = auth.role === 'executive';

    if (!isExec && !isCreator) {
      const partSnap = await quizRef.collection(COLLECTIONS.PARTICIPANTS).doc(auth.uid).get();
      if (!partSnap.exists || partSnap.data()?.status === PS_BLOCKED) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      if (status !== QUIZ_FINISHED && status !== QUIZ_ARCHIVED) {
        return NextResponse.json(
          { error: 'Mind map is only available after the battle finishes.' },
          { status: 403 }
        );
      }
    }

    const quizTitle = String(quizData.title || 'Quiz');
    const [questionsSnap, answerKeysSnap] = await Promise.all([
      quizRef.collection(COLLECTIONS.QUESTIONS).orderBy('sort_index').get(),
      quizRef.collection(COLLECTIONS.ANSWER_KEYS).get(),
    ]);

    const akMap = new Map<string, number>();
    for (const d of answerKeysSnap.docs) {
      const v = d.data().correct_option_index;
      if (typeof v === 'number') akMap.set(d.id, v);
    }

    const questions = questionsSnap.docs.map(d => {
      const data = d.data();
      const options = (data.options as string[]) || [];
      const correctIdx = akMap.get(d.id) ?? 0;
      return {
        text: String(data.text || ''),
        correctAnswer: options[correctIdx] || 'Unknown',
      };
    }).filter(q => q.text.length > 0);

    if (questions.length === 0) {
      return NextResponse.json({ error: 'No questions found' }, { status: 400 });
    }

    const hash = createHash('sha256')
      .update(quizId + ':' + quizTitle + ':' + questions.map(q => q.text + '|' + q.correctAnswer).join('||'))
      .digest('hex')
      .slice(0, 40);
    const cacheRef = db.collection('ai_mindmaps').doc(hash);
    const cached = await cacheRef.get();
    if (cached.exists) {
      const data = cached.data() as { title: string; nodes: unknown; connections: unknown; expiresAt?: number };
      if (!data.expiresAt || data.expiresAt > Date.now()) {
        return NextResponse.json({ title: data.title, nodes: data.nodes, connections: data.connections, cached: true });
      }
    }

    // Consume rate-limit quota ONLY on cache miss
    const uidRl = await enforceRateLimit(`ai:mindmap:${auth.uid}`, Limits.AI_MINDMAP_PER_USER, {
      actor: auth.uid,
      actorRole: auth.role,
      target: quizId,
    });
    if (uidRl) return uidRl;

    const result = await runMindmapGeneration({
      quizTitle,
      questions,
      uid: auth.uid,
      role: auth.role,
    });

    if (result.error) {
      if (result.error.includes('AI_DISABLED')) return NextResponse.json({ error: 'AI features are currently disabled by an administrator.' }, { status: 403 });
      if (result.error === 'UNAUTHORIZED') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      if (result.error === 'MINDMAP_RATE_LIMITED') return NextResponse.json({ error: Limits.AI_MINDMAP_PER_USER.message, retryAfter: 60 }, { status: 429, headers: { 'Retry-After': '60', 'X-RateLimit-Remaining': '0' } });
      if (result.error === 'MINDMAP_TIMEOUT' || result.error.includes('TIMEOUT')) return NextResponse.json({ error: 'Mind map generation timed out. Please try again.' }, { status: 504 });
      if (result.error.includes('GEMINI_QUOTA_EXCEEDED') || result.error.includes('ALL_GEMINI_KEYS_EXHAUSTED') || result.error.includes('quota_exceeded')) {
        const m = result.error.match(/retry after ~?(\d+)s/i);
        const retryAfter = m ? parseInt(m[1], 10) : 60;
        return NextResponse.json({ error: 'AI quota exhausted. Please wait a few minutes before retrying.', retryAfter }, { status: 429, headers: { 'Retry-After': String(retryAfter), 'X-RateLimit-Remaining': '0' } });
      }
      return NextResponse.json({ error: result.error }, { status: 500 });
    }

    try {
      await cacheRef.set({
        quizId,
        title: result.title,
        nodes: result.nodes,
        connections: result.connections,
        createdAt: Date.now(),
        expiresAt: Date.now() + MINDMAP_CACHE_TTL_MS,
        hash,
      });
    } catch {
      // Best-effort cache
    }

    return NextResponse.json({
      title: result.title,
      nodes: result.nodes,
      connections: result.connections,
      cached: false,
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[MindMap POST] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
