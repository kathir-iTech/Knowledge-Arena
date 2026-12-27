import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { decodeSetId, fetchSetDocs, summarizeSet } from '@/lib/quiz-sets';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import {
  normalizeCorrectIndices,
  normalizeExportTags,
  safeExportFilenameStem,
  type ExportQuestion,
} from '@/lib/exporters/types';
import { buildMoodleXml } from '@/lib/exporters/moodle-xml';
import { buildQti12Zip } from '@/lib/exporters/qti12';
import { toRfc4180Csv } from '@/lib/exporters/gradebook-csv';

export const runtime = 'nodejs';

const VALID_FORMATS = new Set(['json', 'moodle-xml', 'qti12', 'csv']);

export async function GET(req: NextRequest, { params }: { params: Promise<{ setId: string }> }) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rateLimitResponse = await enforceRateLimit(`export:${auth.uid}`, Limits.EXECUTIVE_EXPORT_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const { searchParams } = new URL(req.url);
    const format = (searchParams.get('format') || 'json').trim().toLowerCase();
    if (!VALID_FORMATS.has(format)) {
      return NextResponse.json(
        { error: 'Invalid format. Expected json, moodle-xml, qti12, or csv.' },
        { status: 400 },
      );
    }

    const { setId } = await params;
    const key = decodeSetId(setId);
    if (!key) {
      return NextResponse.json({ error: 'Invalid set id' }, { status: 400 });
    }

    const docs = await fetchSetDocs(setId);
    if (!docs.length) {
      return NextResponse.json({ error: 'Quiz set not found' }, { status: 404 });
    }

    const set = summarizeSet(key, docs);
    const setTitle = set?.title || 'Untitled Quiz Set';
    const setCategory = set?.category || 'General';
    const safeName = safeExportFilenameStem(setTitle, 'quiz-set');

    const questions = docs.map(d => {
      const data = d.data;
      return {
        id: d.id,
        text: String(data.text || data.question_text || ''),
        options: Array.isArray(data.options) ? data.options.map((o: unknown) => String(o ?? '')) : [],
        correctAnswerIndex: data.correctAnswerIndex ?? null,
        correctAnswerIndices: data.correctAnswerIndices ?? data.correct_option_indices ?? null,
        explanation: String(data.explanation || ''),
        difficulty: String(data.difficulty || 'medium'),
        tags: data.tags || '',
        category: String(data.category || setCategory),
        points: typeof data.points === 'number' && Number.isFinite(data.points) && data.points > 0 ? data.points : 1,
      };
    });

    const commonHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    if (format === 'moodle-xml' || format === 'qti12') {
      const exportQuestions: ExportQuestion[] = questions.map((q) => ({
        id: q.id,
        text: q.text,
        options: q.options,
        correctIndices: normalizeCorrectIndices(q.options.length, q.correctAnswerIndex, q.correctAnswerIndices),
        explanation: q.explanation,
        difficulty: q.difficulty,
        tags: q.tags,
        category: q.category,
        points: q.points,
      }));

      if (format === 'moodle-xml') {
        const xml = buildMoodleXml(exportQuestions);
        return new NextResponse(xml, {
          status: 200,
          headers: {
            ...commonHeaders,
            'Content-Type': 'application/xml; charset=utf-8',
            'Content-Disposition': `attachment; filename="${safeName}.xml"`,
          },
        });
      }

      const zipBytes = buildQti12Zip({
        id: setId,
        title: setTitle,
        questions: exportQuestions,
      });
      return new NextResponse(Buffer.from(zipBytes), {
        status: 200,
        headers: {
          ...commonHeaders,
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${safeName}-qti12.zip"`,
        },
      });
    }

    if (format === 'csv') {
      const maxOptions = questions.reduce((max, q) => Math.max(max, q.options.length), 4);
      const headers = [
        'Question',
        ...Array.from({ length: maxOptions }, (_, i) => `Option ${String.fromCharCode(65 + i)}`),
        'Correct Answer(s)',
        'Explanation',
        'Difficulty',
        'Category',
        'Tags',
      ];
      const rows = questions.map((q) => {
        const correctIndices = normalizeCorrectIndices(q.options.length, q.correctAnswerIndex, q.correctAnswerIndices);
        const correctLabels = correctIndices.map((idx) => String.fromCharCode(65 + idx)).join(';');
        const optionCells = Array.from({ length: maxOptions }, (_, i) => q.options[i] ?? '');
        return [
          q.text,
          ...optionCells,
          correctLabels,
          q.explanation,
          q.difficulty,
          q.category,
          normalizeExportTags(q.tags).join(', '),
        ];
      });
      const csv = toRfc4180Csv(headers, rows);
      return new NextResponse(csv, {
        status: 200,
        headers: {
          ...commonHeaders,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safeName}.csv"`,
        },
      });
    }

    const payload = {
      kind: 'quiz_set',
      version: 1,
      exportedAt: new Date().toISOString(),
      set: {
        title: setTitle,
        category: setCategory,
        source: set?.source || 'manual',
        createdAt: set?.createdAt ?? null,
        questionCount: questions.length,
      },
      questions: questions.map((q) => ({
        text: q.text,
        options: q.options,
        correctAnswerIndex: q.correctAnswerIndex,
        explanation: q.explanation,
        difficulty: q.difficulty,
        tags: q.tags,
      })),
    };

    return new NextResponse(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        ...commonHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${safeName}.json"`,
      },
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[QuizSets EXPORT] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
