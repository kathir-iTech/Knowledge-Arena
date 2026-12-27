import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import { randomUUID } from 'crypto';
import { auditService } from '@/services/audit.service';
import { COLLECTIONS, MAX_BATCH_OPS } from '@/lib/constants';
import { buildSearchTokens } from '@/lib/quiz-sets';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

const PAGE_SIZE = 50;
const ALLOWED_DIFFICULTIES = new Set(['easy', 'moderate', 'medium', 'hard']);
const MAX_QUESTION_TEXT_LEN = 4000;
const MAX_OPTIONS_COUNT = 10;
const MAX_OPTION_LEN = 1000;
const MAX_EXPLANATION_LEN = 4000;
const MAX_CATEGORY_LEN = 120;
const MAX_TAGS_LEN = 500;
const MAX_SOURCE_LEN = 80;

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const q = searchParams.get('q')?.trim().toLowerCase() || '';
    const category = searchParams.get('category')?.trim() || '';
    const difficulty = searchParams.get('difficulty')?.trim() || '';
    const cursor = searchParams.get('cursor');

    let query = getAdminDb().collection(COLLECTIONS.QUESTION_BANK).orderBy('createdAt', 'desc').limit(PAGE_SIZE + 1);
    if (category) query = query.where('category', '==', category);
    if (difficulty) query = query.where('difficulty', '==', difficulty);
    if (cursor) {
      const cursorDoc = await getAdminDb().collection(COLLECTIONS.QUESTION_BANK).doc(cursor).get();
      if (cursorDoc.exists) {
        query = query.startAfter(cursorDoc);
      }
    }

    const snap = await query.get();
    const hasMore = snap.docs.length > PAGE_SIZE;
    const docs = snap.docs.slice(0, PAGE_SIZE);

    const questions = docs
      .filter(d => !q || (d.data().text || '').toLowerCase().includes(q) || (d.data().category || '').toLowerCase().includes(q))
      .map(d => {
        const data = d.data();
        return {
          id: d.id,
          text: data.text || data.question_text || '',
          category: data.category || data.subject || 'General',
          difficulty: data.difficulty || 'medium',
          source: data.source || 'manual',
          createdBy: data.createdBy || null,
          createdAt: data.createdAt?.toMillis?.() ?? data.createdAt ?? null,
          questionCount: null,
        };
      });

    const nextCursor = hasMore && docs.length > 0 ? docs[docs.length - 1].id : null;

    return NextResponse.json({ questions, nextCursor, hasMore });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[QuestionBank GET] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rateLimitResponse = await enforceRateLimit(`write:${auth.uid}`, Limits.WRITE_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { questions, category, difficulty, tags, source, title, importSessionId } = body as Record<string, unknown>;

    if (!Array.isArray(questions) || questions.length === 0) {
      return NextResponse.json({ error: 'questions array is required' }, { status: 400 });
    }
    if (questions.length > MAX_BATCH_OPS) {
      return NextResponse.json({ error: `Cannot import more than ${MAX_BATCH_OPS} questions at once` }, { status: 400 });
    }

    if (title !== undefined && title !== null && (typeof title !== 'string' || title.trim().length > 120)) {
      return NextResponse.json({ error: 'title must be a string of at most 120 characters' }, { status: 400 });
    }
    if (importSessionId !== undefined && importSessionId !== null && (typeof importSessionId !== 'string' || !importSessionId.trim() || importSessionId.length > 100)) {
      return NextResponse.json({ error: 'importSessionId must be a string of at most 100 characters' }, { status: 400 });
    }
    if (category !== undefined && category !== null && (typeof category !== 'string' || category.trim().length > MAX_CATEGORY_LEN)) {
      return NextResponse.json({ error: `category must be a string up to ${MAX_CATEGORY_LEN} characters` }, { status: 400 });
    }
    if (tags !== undefined && tags !== null && (typeof tags !== 'string' || tags.trim().length > MAX_TAGS_LEN)) {
      return NextResponse.json({ error: `tags must be a string up to ${MAX_TAGS_LEN} characters` }, { status: 400 });
    }
    if (source !== undefined && source !== null && (typeof source !== 'string' || source.trim().length > MAX_SOURCE_LEN)) {
      return NextResponse.json({ error: `source must be a string up to ${MAX_SOURCE_LEN} characters` }, { status: 400 });
    }
    let normalizedDifficulty = 'medium';
    if (difficulty !== undefined && difficulty !== null && difficulty !== '') {
      if (typeof difficulty !== 'string' || !ALLOWED_DIFFICULTIES.has(difficulty.trim().toLowerCase())) {
        return NextResponse.json({ error: 'Invalid difficulty. Allowed: easy, moderate, medium, hard' }, { status: 400 });
      }
      normalizedDifficulty = difficulty.trim().toLowerCase();
    }

    const sanitizedQuestions: Array<{
      text: string;
      options: string[];
      correctAnswerIndex: number;
      explanation: string;
    }> = [];

    for (let qi = 0; qi < questions.length; qi++) {
      const rawQ = questions[qi];
      if (!rawQ || typeof rawQ !== 'object' || Array.isArray(rawQ)) {
        return NextResponse.json({ error: `Question ${qi + 1} must be an object` }, { status: 400 });
      }
      const q = rawQ as Record<string, unknown>;
      if (typeof q.text !== 'string' || q.text.trim().length < 5 || q.text.trim().length > MAX_QUESTION_TEXT_LEN) {
        return NextResponse.json({ error: `Question ${qi + 1} text is required (5-${MAX_QUESTION_TEXT_LEN} chars)` }, { status: 400 });
      }
      if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > MAX_OPTIONS_COUNT) {
        return NextResponse.json({ error: `Question ${qi + 1} must have between 2 and ${MAX_OPTIONS_COUNT} options` }, { status: 400 });
      }
      const sanitizedOptions: string[] = [];
      for (let oi = 0; oi < q.options.length; oi++) {
        const opt = q.options[oi];
        if (typeof opt !== 'string') {
          return NextResponse.json({ error: `Question ${qi + 1} option ${oi + 1} must be a string` }, { status: 400 });
        }
        const trimmedOpt = opt.trim();
        if (!trimmedOpt || trimmedOpt.length > MAX_OPTION_LEN) {
          return NextResponse.json({ error: `Question ${qi + 1} option ${oi + 1} must be 1-${MAX_OPTION_LEN} characters` }, { status: 400 });
        }
        sanitizedOptions.push(trimmedOpt);
      }
      if (
        typeof q.correctAnswerIndex !== 'number' ||
        !Number.isInteger(q.correctAnswerIndex) ||
        q.correctAnswerIndex < 0 ||
        q.correctAnswerIndex >= sanitizedOptions.length
      ) {
        return NextResponse.json({ error: `Question ${qi + 1} must have a valid integer correctAnswerIndex` }, { status: 400 });
      }
      if (q.explanation !== undefined && q.explanation !== null && (typeof q.explanation !== 'string' || q.explanation.trim().length > MAX_EXPLANATION_LEN)) {
        return NextResponse.json({ error: `Question ${qi + 1} explanation must be a string up to ${MAX_EXPLANATION_LEN} characters` }, { status: 400 });
      }
      sanitizedQuestions.push({
        text: q.text.trim(),
        options: sanitizedOptions,
        correctAnswerIndex: q.correctAnswerIndex,
        explanation: typeof q.explanation === 'string' ? q.explanation.trim() : '',
      });
    }

    const db = getAdminDb();
    const batch = db.batch();
    const now = Date.now();
    const normalizedTitle = typeof title === 'string' ? title.trim() : '';
    const normalizedCategory = (typeof category === 'string' && category.trim()) || 'General';
    const normalizedTags = typeof tags === 'string' ? tags.trim() : '';
    const normalizedSource = (typeof source === 'string' && source.trim()) || 'ai_pdf_forge';
    const sessionId = typeof importSessionId === 'string' && importSessionId.trim() ? importSessionId.trim() : randomUUID();
    const savedIds: string[] = [];

    for (const q of sanitizedQuestions) {
      const docRef = db.collection(COLLECTIONS.QUESTION_BANK).doc();
      batch.set(docRef, {
        text: q.text,
        options: q.options,
        correctAnswerIndex: q.correctAnswerIndex,
        explanation: q.explanation,
        category: normalizedCategory,
        difficulty: normalizedDifficulty,
        tags: normalizedTags,
        source: normalizedSource,
        title: normalizedTitle,
        importSessionId: sessionId,
        createdBy: auth.uid,
        createdAt: Timestamp.fromMillis(now),
        updatedAt: Timestamp.fromMillis(now),
        searchTokens: buildSearchTokens(normalizedTitle, normalizedCategory, normalizedTags),
      });
      savedIds.push(docRef.id);
    }

    await batch.commit();

    await auditService.record({
      timestamp: now,
      actor: auth.uid,
      actorRole: 'executive',
      action: 'question_bank_import',
      target: 'question_bank',
      metadata: {
        count: sanitizedQuestions.length,
        category: normalizedCategory,
        difficulty: normalizedDifficulty,
        source: normalizedSource,
        importSessionId: sessionId,
      },
    });

    return NextResponse.json({ success: true, saved: savedIds.length, ids: savedIds, importSessionId: sessionId });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[QuestionBank POST] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
