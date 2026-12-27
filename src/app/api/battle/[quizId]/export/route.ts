import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { COLLECTIONS, PS_BLOCKED } from '@/lib/constants';
import { isCreator } from '@/lib/battle-server';
import {
  normalizeCorrectIndices,
  safeExportFilenameStem,
  type ExportQuestion,
  type ExportSubmissionAnswer,
  type ExportSubmissionRow,
} from '@/lib/exporters/types';
import { buildMoodleXml } from '@/lib/exporters/moodle-xml';
import { buildQti12Zip } from '@/lib/exporters/qti12';
import { buildGradebookCsv } from '@/lib/exporters/gradebook-csv';

export const runtime = 'nodejs';

const VALID_FORMATS = new Set(['moodle-xml', 'qti12', 'gradebook-csv']);

function formatAnswerLabel(selected: unknown, options: readonly string[]): string {
  if (Array.isArray(selected)) {
    return selected
      .filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < options.length)
      .map((idx) => options[idx])
      .join('; ');
  }
  if (typeof selected === 'number' && Number.isInteger(selected) && selected >= 0 && selected < options.length) {
    return options[selected];
  }
  return '';
}

function isSelectionCorrect(selected: unknown, correctIndices: readonly number[]): boolean {
  if (correctIndices.length === 0) return false;
  if (Array.isArray(selected)) {
    const picked = [...new Set(selected.filter((v): v is number => typeof v === 'number' && Number.isInteger(v)))].sort(
      (a, b) => a - b,
    );
    return picked.length === correctIndices.length && picked.every((v, i) => v === correctIndices[i]);
  }
  return correctIndices.length === 1 && typeof selected === 'number' && selected === correctIndices[0];
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ quizId: string }> },
) {
  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['commander', 'executive']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rateLimitResponse = await enforceRateLimit(
      `battle:export:${auth.uid}`,
      Limits.EXECUTIVE_EXPORT_PER_USER,
    );
    if (rateLimitResponse) return rateLimitResponse;

    const { quizId } = await params;
    const cleanQuizId = String(quizId || '').trim();
    if (!cleanQuizId || cleanQuizId.length > 128) {
      return NextResponse.json({ error: 'Invalid quizId' }, { status: 400 });
    }

    const { searchParams } = new URL(req.url);
    const format = (searchParams.get('format') || '').trim().toLowerCase();
    if (!VALID_FORMATS.has(format)) {
      return NextResponse.json(
        { error: 'Invalid format. Expected moodle-xml, qti12, or gradebook-csv.' },
        { status: 400 },
      );
    }

    const deidentifiedRaw = (searchParams.get('deidentified') || '').trim().toLowerCase();
    const deidentified = deidentifiedRaw === '1' || deidentifiedRaw === 'true';

    const db = getAdminDb();
    const quizRef = db.collection(COLLECTIONS.QUIZZES).doc(cleanQuizId);
    const quizSnap = await quizRef.get();
    if (!quizSnap.exists) {
      return NextResponse.json({ error: 'Arena not found' }, { status: 404 });
    }

    const quizData = (quizSnap.data() ?? {}) as Record<string, unknown>;
    if (auth.role !== 'executive' && !isCreator(quizData, auth.uid)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const title = typeof quizData.title === 'string' && quizData.title.trim()
      ? quizData.title.trim()
      : `Battle ${cleanQuizId}`;
    const stem = safeExportFilenameStem(title, `battle-${cleanQuizId}`);

    const [questionsSnap, answerKeysSnap] = await Promise.all([
      quizRef.collection(COLLECTIONS.QUESTIONS).orderBy('sort_index').get(),
      quizRef.collection(COLLECTIONS.ANSWER_KEYS).get(),
    ]);

    const answerKeyMap = new Map<string, { single?: unknown; multiple?: unknown }>();
    for (const akDoc of answerKeysSnap.docs) {
      const akData = (akDoc.data() ?? {}) as Record<string, unknown>;
      answerKeyMap.set(akDoc.id, {
        single: akData.correct_option_index ?? akData.correctAnswerIndex,
        multiple: akData.correct_option_indices ?? akData.correctIndices,
      });
    }

    const questions: ExportQuestion[] = questionsSnap.docs.map((qDoc) => {
      const d = (qDoc.data() ?? {}) as Record<string, unknown>;
      const options = Array.isArray(d.options) ? d.options.map((o) => String(o ?? '')) : [];
      const ak = answerKeyMap.get(qDoc.id);
      const correctIndices = normalizeCorrectIndices(
        options.length,
        ak?.single ?? d.correct_option_index ?? d.correctAnswerIndex,
        ak?.multiple ?? d.correct_option_indices ?? d.correctIndices,
      );
      return {
        id: qDoc.id,
        text: String(d.text ?? d.question_text ?? ''),
        options,
        correctIndices,
        explanation: typeof d.explanation === 'string' ? d.explanation : '',
        difficulty: typeof d.difficulty === 'string' ? d.difficulty : 'medium',
        tags: typeof d.tags === 'string' || Array.isArray(d.tags) ? d.tags : '',
        category: typeof d.category === 'string' ? d.category : undefined,
        points: typeof d.points === 'number' && Number.isFinite(d.points) && d.points > 0 ? d.points : 1,
      };
    });

    const commonHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    if (format === 'moodle-xml') {
      const xml = buildMoodleXml(questions);
      return new NextResponse(xml, {
        status: 200,
        headers: {
          ...commonHeaders,
          'Content-Type': 'application/xml; charset=utf-8',
          'Content-Disposition': `attachment; filename="${stem}-moodle.xml"`,
        },
      });
    }

    if (format === 'qti12') {
      const zipBytes = buildQti12Zip({
        id: cleanQuizId,
        title,
        questions,
      });
      return new NextResponse(Buffer.from(zipBytes), {
        status: 200,
        headers: {
          ...commonHeaders,
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${stem}-qti12.zip"`,
        },
      });
    }

    // gradebook-csv
    const creatorId = typeof quizData.created_by === 'string' ? quizData.created_by : '';
    const [participantsSnap, ...submissionSnaps] = await Promise.all([
      quizRef.collection(COLLECTIONS.PARTICIPANTS).get(),
      ...questionsSnap.docs.map((qDoc) => qDoc.ref.collection(COLLECTIONS.SUBMISSIONS).get()),
    ]);

    const perUserAnswers = new Map<string, ExportSubmissionAnswer[]>();
    const perUserCorrect = new Map<string, number>();
    const perUserAnswered = new Map<string, number>();

    questions.forEach((q, idx) => {
      const qSnap = submissionSnaps[idx];
      if (!qSnap) return;
      for (const sDoc of qSnap.docs) {
        const sData = (sDoc.data() ?? {}) as Record<string, unknown>;
        const selected = sData.selected_option_indices ?? sData.selected_option;
        const isAnswered =
          (Array.isArray(selected) && selected.length > 0) ||
          (typeof selected === 'number' && selected >= 0);
        if (!isAnswered) continue;

        const correct = isSelectionCorrect(selected, q.correctIndices);
        const uid = sDoc.id;
        perUserAnswered.set(uid, (perUserAnswered.get(uid) ?? 0) + 1);
        if (correct) {
          perUserCorrect.set(uid, (perUserCorrect.get(uid) ?? 0) + 1);
        }
        const list = perUserAnswers.get(uid) ?? [];
        list.push({
          questionId: q.id || `q_${idx}`,
          answerGiven: formatAnswerLabel(selected, q.options),
          correct,
        });
        perUserAnswers.set(uid, list);
      }
    });

    const participantRows = participantsSnap.docs
      .filter((pDoc) => pDoc.id !== creatorId && pDoc.data()?.status !== PS_BLOCKED)
      .map((pDoc) => {
        const pData = (pDoc.data() ?? {}) as Record<string, unknown>;
        return {
          uid: pDoc.id,
          name: String(pData.name || pData.displayName || pDoc.id.slice(0, 6)),
          email: typeof pData.email === 'string' ? pData.email : null,
          score: typeof pData.score === 'number' && Number.isFinite(pData.score) ? pData.score : 0,
          status: typeof pData.status === 'string' ? pData.status : '',
          violationsCount:
            typeof pData.violations_count === 'number' && Number.isFinite(pData.violations_count)
              ? pData.violations_count
              : 0,
        };
      })
      .sort((a, b) => b.score - a.score);

    // Hydrate emails from users collection only when non-deidentified export is requested.
    const emailMap = new Map<string, string>();
    if (!deidentified && participantRows.length > 0) {
      for (let i = 0; i < participantRows.length; i += 100) {
        const chunk = participantRows.slice(i, i + 100);
        const userSnaps = await db
          .getAll(...chunk.map((r) => db.collection(COLLECTIONS.USERS).doc(r.uid)))
          .catch(() => []);
        for (const uSnap of userSnaps) {
          if (!uSnap.exists) continue;
          const uEmail = uSnap.data()?.email;
          if (typeof uEmail === 'string' && uEmail) {
            emailMap.set(uSnap.id, uEmail);
          }
        }
      }
    }

    const gradebookRows: ExportSubmissionRow[] = participantRows.map((p, idx) => {
      const answeredCount = perUserAnswered.get(p.uid) ?? 0;
      const correctCount = perUserCorrect.get(p.uid) ?? 0;
      return {
        rank: idx + 1,
        gladiatorId: p.uid,
        gladiatorName: p.name,
        email: deidentified ? null : (p.email ?? emailMap.get(p.uid) ?? null),
        score: p.score,
        correctCount,
        answeredCount,
        totalQuestions: questions.length,
        accuracyPercent: answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0,
        status: p.status,
        violationsCount: p.violationsCount,
        answers: perUserAnswers.get(p.uid) ?? [],
      };
    });

    const csv = buildGradebookCsv(gradebookRows, { deidentified, questions });
    const suffix = deidentified ? '-gradebook-deidentified' : '-gradebook';

    return new NextResponse(csv, {
      status: 200,
      headers: {
        ...commonHeaders,
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${stem}${suffix}.csv"`,
      },
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Battle EXPORT] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
