import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import { auditService } from '@/services/audit.service';
import { COLLECTIONS } from '@/lib/constants';
import { buildSearchTokens } from '@/lib/quiz-sets';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

const ALLOWED_DIFFICULTIES = new Set(['easy', 'moderate', 'medium', 'hard']);
const MAX_QUESTION_TEXT_LEN = 4000;
const MAX_OPTIONS_COUNT = 10;
const MAX_OPTION_LEN = 1000;
const MAX_EXPLANATION_LEN = 4000;
const MAX_CATEGORY_LEN = 120;
const MAX_TAGS_LEN = 500;

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { id } = await params;
    const snap = await getAdminDb().collection(COLLECTIONS.QUESTION_BANK).doc(id).get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Question not found' }, { status: 404 });
    }

    const data = snap.data()!;
    return NextResponse.json({
      question: {
        id,
        text: data.text || data.question_text || '',
        options: data.options || [],
        correctAnswerIndex: data.correctAnswerIndex ?? null,
        explanation: data.explanation || '',
        category: data.category || data.subject || 'General',
        difficulty: data.difficulty || 'medium',
        tags: data.tags || '',
        source: data.source || 'manual',
        createdBy: data.createdBy || null,
        createdAt: data.createdAt?.toMillis?.() ?? data.createdAt ?? null,
        updatedAt: data.updatedAt?.toMillis?.() ?? data.updatedAt ?? null,
      },
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[QuestionBank GET single] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rateLimitResponse = await enforceRateLimit(`write:${auth.uid}`, Limits.WRITE_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const { id } = await params;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const { text, options, correctAnswerIndex, explanation, category, difficulty, tags } = body as Record<string, unknown>;

    if (typeof text !== 'string' || text.trim().length < 5 || text.trim().length > MAX_QUESTION_TEXT_LEN) {
      return NextResponse.json(
        { error: `Question text is required (5-${MAX_QUESTION_TEXT_LEN} chars)` },
        { status: 400 }
      );
    }
    if (!Array.isArray(options) || options.length < 2 || options.length > MAX_OPTIONS_COUNT) {
      return NextResponse.json(
        { error: `Between 2 and ${MAX_OPTIONS_COUNT} options are required` },
        { status: 400 }
      );
    }
    const sanitizedOptions: string[] = [];
    for (let i = 0; i < options.length; i++) {
      const opt = options[i];
      if (typeof opt !== 'string') {
        return NextResponse.json({ error: `Option ${i + 1} must be a string` }, { status: 400 });
      }
      const trimmedOpt = opt.trim();
      if (!trimmedOpt || trimmedOpt.length > MAX_OPTION_LEN) {
        return NextResponse.json(
          { error: `Option ${i + 1} must be 1-${MAX_OPTION_LEN} characters` },
          { status: 400 }
        );
      }
      sanitizedOptions.push(trimmedOpt);
    }
    if (
      typeof correctAnswerIndex !== 'number' ||
      !Number.isInteger(correctAnswerIndex) ||
      correctAnswerIndex < 0 ||
      correctAnswerIndex >= sanitizedOptions.length
    ) {
      return NextResponse.json({ error: 'Invalid correctAnswerIndex' }, { status: 400 });
    }
    if (explanation !== undefined && explanation !== null && (typeof explanation !== 'string' || explanation.trim().length > MAX_EXPLANATION_LEN)) {
      return NextResponse.json(
        { error: `Explanation must be a string up to ${MAX_EXPLANATION_LEN} characters` },
        { status: 400 }
      );
    }
    if (category !== undefined && category !== null && (typeof category !== 'string' || category.trim().length > MAX_CATEGORY_LEN)) {
      return NextResponse.json(
        { error: `Category must be a string up to ${MAX_CATEGORY_LEN} characters` },
        { status: 400 }
      );
    }
    if (tags !== undefined && tags !== null && (typeof tags !== 'string' || tags.trim().length > MAX_TAGS_LEN)) {
      return NextResponse.json(
        { error: `Tags must be a string up to ${MAX_TAGS_LEN} characters` },
        { status: 400 }
      );
    }
    let newDifficulty = 'medium';
    if (difficulty !== undefined && difficulty !== null && difficulty !== '') {
      if (typeof difficulty !== 'string' || !ALLOWED_DIFFICULTIES.has(difficulty.trim().toLowerCase())) {
        return NextResponse.json(
          { error: 'Invalid difficulty. Allowed: easy, moderate, medium, hard' },
          { status: 400 }
        );
      }
      newDifficulty = difficulty.trim().toLowerCase();
    }

    const ref = getAdminDb().collection(COLLECTIONS.QUESTION_BANK).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Question not found' }, { status: 404 });
    }

    const now = Date.now();
    const stored = snap.data()!;
    const newCategory = (typeof category === 'string' && category.trim()) || 'General';
    const newTags = typeof tags === 'string' ? tags.trim() : '';
    const newExplanation = typeof explanation === 'string' ? explanation.trim() : '';
    await ref.update({
      text: text.trim(),
      options: sanitizedOptions,
      correctAnswerIndex,
      explanation: newExplanation,
      category: newCategory,
      difficulty: newDifficulty,
      tags: newTags,
      updatedAt: Timestamp.fromMillis(now),
      searchTokens: buildSearchTokens(stored.title, newCategory, newTags),
    });

    await auditService.record({
      timestamp: now,
      actor: auth.uid,
      actorRole: 'executive',
      action: 'question_bank_updated',
      target: id,
      metadata: { category: newCategory, difficulty: newDifficulty },
    });

    return NextResponse.json({ success: true, id });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[QuestionBank PATCH] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rateLimitResponse = await enforceRateLimit(`write:${auth.uid}`, Limits.WRITE_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const { id } = await params;
    const ref = getAdminDb().collection(COLLECTIONS.QUESTION_BANK).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Question not found' }, { status: 404 });
    }

    await ref.delete();
    await auditService.record({
      timestamp: Date.now(),
      actor: auth.uid,
      actorRole: 'executive',
      action: 'question_bank_deleted',
      target: id,
      metadata: { category: snap.data()?.category || null },
    });

    return NextResponse.json({ success: true, id });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[QuestionBank DELETE] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
