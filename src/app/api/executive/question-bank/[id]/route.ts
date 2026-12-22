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
    const { text, options, correctAnswerIndex, explanation, category, difficulty, tags } = await req.json();

    if (typeof text !== 'string' || text.trim().length < 5) {
      return NextResponse.json({ error: 'Question text is required (min 5 chars)' }, { status: 400 });
    }
    if (!options || !Array.isArray(options) || options.length < 2) {
      return NextResponse.json({ error: 'At least 2 options are required' }, { status: 400 });
    }
    if (typeof correctAnswerIndex !== 'number' || correctAnswerIndex < 0 || correctAnswerIndex >= options.length) {
      return NextResponse.json({ error: 'Invalid correctAnswerIndex' }, { status: 400 });
    }

    const ref = getAdminDb().collection(COLLECTIONS.QUESTION_BANK).doc(id);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Question not found' }, { status: 404 });
    }

    const now = Date.now();
    const stored = snap.data()!;
    const newCategory = (category && category.trim()) || 'General';
    const newTags = tags || '';
    await ref.update({
      text: text.trim(),
      options: options.map((o: string) => o.trim()),
      correctAnswerIndex,
      explanation: explanation?.trim() || '',
      category: newCategory,
      difficulty: difficulty || 'medium',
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
      metadata: { category: category || 'General', difficulty: difficulty || 'medium' },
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
