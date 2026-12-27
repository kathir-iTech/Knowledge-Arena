import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  formatCsvCell,
  sanitizeAnalyticsExportPayload,
  sanitizeUserExportRow,
  type UserExportMode,
} from '@/lib/exporters/gradebook-csv';

export const runtime = 'nodejs';
export const maxDuration = 60;

function toCSV(data: Record<string, unknown>[]): string {
  if (!data.length) return '';
  const headerSet = new Set<string>();
  for (const row of data) {
    for (const key of Object.keys(row)) headerSet.add(key);
  }
  const headers = Array.from(headerSet);
  const lines = [headers.map((h) => formatCsvCell(h)).join(',')];
  for (const row of data) {
    lines.push(headers.map((h) => formatCsvCell(row[h])).join(','));
  }
  return lines.join('\r\n');
}

function toJSON(data: Record<string, unknown>[]): string {
  return JSON.stringify(data, null, 2);
}

const exportHandlers: Record<
  string,
  (db: FirebaseFirestore.Firestore, mode: UserExportMode) => Promise<Record<string, unknown>[]>
> = {
  users: async (db, mode) => {
    const snap = await db.collection('users').get();
    const total = snap.docs.length;
    return snap.docs.map((d, index) =>
      sanitizeUserExportRow(d.id, d.data() as Record<string, unknown>, { mode, index, total }),
    );
  },
  questions: async (db) => {
    const snap = await db.collection('question_bank').get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  },
  battles: async (db) => {
    const snap = await db.collection('quizzes').get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  },
  'audit-logs': async (db) => {
    const snap = await db.collection('auditLogs').orderBy('timestamp', 'desc').limit(10000).get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() }));
  },
  analytics: async (db, mode) => {
    const [usersSnap, quizzesSnap] = await Promise.all([
      db.collection('users').get(),
      db.collection('quizzes').get(),
    ]);
    return sanitizeAnalyticsExportPayload(
      usersSnap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> })),
      quizzesSnap.docs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> })),
      new Date().toISOString(),
      { mode },
    );
  },
};

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rateLimitResponse = await enforceRateLimit(`executive:export:${auth.uid}`, Limits.EXECUTIVE_EXPORT_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const { searchParams } = new URL(req.url);
    const type = searchParams.get('type') || '';
    const format = searchParams.get('format') || 'json';
    const modeParam = (searchParams.get('mode') || 'standard').trim().toLowerCase();
    const mode: UserExportMode = modeParam === 'deidentified' ? 'deidentified' : 'standard';

    if (!type || !exportHandlers[type]) {
      return NextResponse.json({ error: `Invalid export type: ${type}. Valid: ${Object.keys(exportHandlers).join(', ')}` }, { status: 400 });
    }

    if (format !== 'csv' && format !== 'json') {
      return NextResponse.json({ error: 'Format must be csv or json' }, { status: 400 });
    }
    const db = getAdminDb();
    const data = await exportHandlers[type](db, mode);

    const modeSuffix = mode === 'deidentified' && (type === 'users' || type === 'analytics') ? '-deidentified' : '';
    const filename = `${type}${modeSuffix}-export-${new Date().toISOString().split('T')[0]}.${format}`;
    const commonHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    if (format === 'csv') {
      const csv = toCSV(data);
      return new NextResponse(csv, {
        headers: {
          ...commonHeaders,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
        },
      });
    }

    const json = toJSON(data);
    return new NextResponse(json, {
      headers: {
        ...commonHeaders,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Export] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Export failed' }, { status: 500 });
  }
}
