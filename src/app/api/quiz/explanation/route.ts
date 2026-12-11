import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  COLLECTIONS,
  QUIZ_FINISHED,
  QUIZ_ARCHIVED,
  PS_BLOCKED,
} from '@/lib/constants';
import { runExplanationGeneration } from '@/ai/internal/ai-handlers';
import { createHash } from 'crypto';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';

export const runtime = 'nodejs';

const EXPLANATION_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function stableDocId(quizId: string, questionId: string, wrongOptionIndex: number): string {
  return createHash('sha256').update(quizId + questionId + String(wrongOptionIndex)).digest('hex').slice(0, 40);
}

function contentVersionHash(text: string, options: string[], correctIdx: number): string {
  return createHash('sha256').update(`${text}|${options.join('|')}|${correctIdx}`).digest('hex').slice(0, 20);
}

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
    const questionId = typeof body.questionId === 'string' ? body.questionId.trim() : '';
    const wrongOptionIndex = body.wrongOptionIndex;

    if (
      !quizId ||
      !questionId ||
      typeof wrongOptionIndex !== 'number' ||
      !Number.isInteger(wrongOptionIndex) ||
      wrongOptionIndex < 0
    ) {
      return NextResponse.json({ error: 'Missing or invalid quizId, questionId, or wrongOptionIndex' }, { status: 400 });
    }

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(quizId);
    const [quizSnap, questionSnap, answerKeySnap] = await Promise.all([
      quizRef.get(),
      quizRef.collection(COLLECTIONS.QUESTIONS).doc(questionId).get(),
      quizRef.collection(COLLECTIONS.ANSWER_KEYS).doc(questionId).get(),
    ]);

    if (!quizSnap.exists) {
      return NextResponse.json({ error: 'Arena not found' }, { status: 404 });
    }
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
          { error: 'Explanations are only unlocked after the battle finishes.' },
          { status: 403 }
        );
      }
    }

    if (!questionSnap.exists) {
      return NextResponse.json({ error: 'Question not found' }, { status: 404 });
    }

    const qData = questionSnap.data() as Record<string, unknown>;
    const options = Array.isArray(qData.options) ? (qData.options as string[]) : [];
    const text = String(qData.text || '');

    if (wrongOptionIndex >= options.length) {
      return NextResponse.json({ error: 'wrongOptionIndex out of range' }, { status: 400 });
    }

    const akData = answerKeySnap.data() as Record<string, unknown> | undefined;
    const correctIdx = typeof akData?.correct_option_index === 'number'
      ? (akData.correct_option_index as number)
      : 0;
    if (wrongOptionIndex === correctIdx) {
      return NextResponse.json({ error: 'Selected option is already the correct answer' }, { status: 400 });
    }

    const docId = stableDocId(quizId, questionId, wrongOptionIndex);
    const versionHash = contentVersionHash(text, options, correctIdx);
    const cacheRef = db.collection('ai_explanations').doc(docId);
    const cacheSnap = await cacheRef.get();
    if (cacheSnap.exists) {
      const cached = cacheSnap.data() as {
        explanation: string;
        sources?: string[];
        hash?: string;
        contentVersion?: string;
        expiresAt?: number;
      };
      const notExpired = !cached.expiresAt || cached.expiresAt > Date.now();
      const versionMatches = !cached.contentVersion || cached.contentVersion === versionHash;
      if (notExpired && versionMatches && cached.explanation && cached.explanation !== 'Explanation unavailable.') {
        return NextResponse.json({
          explanation: cached.explanation,
          cached: true,
          ...(cached.sources ? { sources: cached.sources } : {}),
          hash: cached.hash ?? docId,
        });
      }
    }

    // Consume rate-limit quota ONLY on cache miss
    const uidRl = await enforceRateLimit(`ai:explanation:${auth.uid}`, Limits.AI_EXPLANATION_PER_USER, {
      actor: auth.uid,
      actorRole: auth.role,
      target: `${quizId}:${questionId}`,
    });
    if (uidRl) return uidRl;

    const result = await runExplanationGeneration({
      questionText: text,
      options,
      correctAnswer: options[correctIdx] || 'Unknown',
      correctOptionIndex: correctIdx,
      wrongAnswer: options[wrongOptionIndex] || 'Unknown',
      wrongOptionIndex,
      uid: auth.uid,
      role: auth.role,
    });

    if (result.error) {
      if (result.error.includes('AI_DISABLED')) return NextResponse.json({ error: 'AI features are currently disabled by an administrator.' }, { status: 403 });
      if (result.error === 'UNAUTHORIZED') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      if (result.error === 'EXPLANATION_RATE_LIMITED') return NextResponse.json({ error: Limits.AI_EXPLANATION_PER_USER.message, retryAfter: 60 }, { status: 429, headers: { 'Retry-After': '60', 'X-RateLimit-Remaining': '0' } });
      if (result.error === 'EXPLANATION_TIMEOUT' || result.error.includes('TIMEOUT')) return NextResponse.json({ error: 'Explanation generation timed out. Please try again.' }, { status: 504 });
      if (result.error.includes('GEMINI_QUOTA_EXCEEDED') || result.error.includes('ALL_GEMINI_KEYS_EXHAUSTED') || result.error.includes('quota_exceeded')) {
        const m = result.error.match(/retry after ~?(\d+)s/i);
        const retryAfter = m ? parseInt(m[1], 10) : 60;
        return NextResponse.json({ error: 'AI quota exhausted. Please wait a few minutes before retrying.', retryAfter }, { status: 429, headers: { 'Retry-After': String(retryAfter), 'X-RateLimit-Remaining': '0' } });
      }
      return NextResponse.json({ error: result.error }, { status: 500 });
    }

    const sources = result.sources ?? [];
    if (result.explanation && result.explanation !== 'Explanation unavailable.') {
      try {
        await cacheRef.set({
          quizId,
          questionId,
          wrongOptionIndex,
          explanation: result.explanation,
          sources,
          hash: docId,
          contentVersion: versionHash,
          createdAt: Date.now(),
          expiresAt: Date.now() + EXPLANATION_CACHE_TTL_MS,
        });
      } catch {
        // Best-effort cache
      }
    }

    return NextResponse.json({ explanation: result.explanation, cached: false, sources, hash: docId });
  } catch (err: unknown) {
    console.error('[Explanation POST] Error:', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
