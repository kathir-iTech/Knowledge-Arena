import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import {
  formatCsvCell,
  sanitizeAnalyticsExportPayload,
  sanitizeAuditLogExportRow,
  sanitizeBattleExportRow,
  sanitizeQuestionBankExportRow,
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

function normalizeDomain(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function extractEmailDomain(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const parts = raw.trim().toLowerCase().split('@');
  return parts.length === 2 && parts[0] && parts[1] ? parts[1] : '';
}

function userMatchesDomain(data: Record<string, unknown>, domain: string): boolean {
  if (!domain) return true;
  const inst = normalizeDomain(data.institution_domain);
  if (inst) return inst === domain;
  return extractEmailDomain(data.email) === domain;
}

async function loadDomainScope(
  db: FirebaseFirestore.Firestore,
  execUid: string,
): Promise<{ execDomain: string; allowedUserIds: Set<string> | null }> {
  const execSnap = await db.collection('users').doc(execUid).get();
  const execDomain = normalizeDomain(execSnap.data()?.institution_domain);
  if (!execDomain) {
    return { execDomain: '', allowedUserIds: null };
  }
  const usersSnap = await db.collection('users').get();
  const allowedUserIds = new Set<string>();
  for (const d of usersSnap.docs) {
    if (userMatchesDomain(d.data() as Record<string, unknown>, execDomain)) {
      allowedUserIds.add(d.id);
    }
  }
  allowedUserIds.add(execUid);
  return { execDomain, allowedUserIds };
}

function buildCreatorAliasMap(ids: Iterable<string>): Map<string, string> {
  const unique = [...new Set(ids)].filter(Boolean).sort();
  const width = Math.max(2, String(unique.length).length);
  const map = new Map<string, string>();
  unique.forEach((id, idx) => {
    map.set(id, `user-${String(idx + 1).padStart(width, '0')}`);
  });
  return map;
}

const exportHandlers: Record<
  string,
  (
    db: FirebaseFirestore.Firestore,
    mode: UserExportMode,
    scope: { execDomain: string; allowedUserIds: Set<string> | null },
  ) => Promise<Record<string, unknown>[]>
> = {
  users: async (db, mode, scope) => {
    const snap = await db.collection('users').get();
    const docs = scope.execDomain
      ? snap.docs.filter((d) => userMatchesDomain(d.data() as Record<string, unknown>, scope.execDomain))
      : snap.docs;
    const total = docs.length;
    return docs.map((d, index) =>
      sanitizeUserExportRow(d.id, d.data() as Record<string, unknown>, { mode, index, total }),
    );
  },
  questions: async (db, mode, scope) => {
    const snap = await db.collection('question_bank').get();
    const docs = scope.execDomain
      ? snap.docs.filter((d) => {
          const data = d.data() as Record<string, unknown>;
          const qDomain = normalizeDomain(data.institution_domain);
          if (qDomain) return qDomain === scope.execDomain;
          const createdBy = typeof data.createdBy === 'string' ? data.createdBy : '';
          return createdBy ? Boolean(scope.allowedUserIds?.has(createdBy)) : false;
        })
      : snap.docs;
    const creatorAliasMap =
      mode === 'deidentified'
        ? buildCreatorAliasMap(docs.map((d) => String(d.data()?.createdBy ?? '')))
        : undefined;
    return docs.map((d) =>
      sanitizeQuestionBankExportRow(d.id, d.data() as Record<string, unknown>, { mode, creatorAliasMap }),
    );
  },
  battles: async (db, mode, scope) => {
    const snap = await db.collection('quizzes').get();
    const docs = scope.execDomain
      ? snap.docs.filter((d) => {
          const data = d.data() as Record<string, unknown>;
          const battleDomain = normalizeDomain(data.allowed_gladiator_domain);
          if (battleDomain) return battleDomain === scope.execDomain;
          const createdBy = typeof data.created_by === 'string' ? data.created_by : '';
          return createdBy ? Boolean(scope.allowedUserIds?.has(createdBy)) : false;
        })
      : snap.docs;
    const creatorAliasMap =
      mode === 'deidentified'
        ? buildCreatorAliasMap(docs.map((d) => String(d.data()?.created_by ?? '')))
        : undefined;
    return docs.map((d) =>
      sanitizeBattleExportRow(d.id, d.data() as Record<string, unknown>, { mode, creatorAliasMap }),
    );
  },
  'audit-logs': async (db, mode, scope) => {
    const snap = await db.collection('auditLogs').orderBy('timestamp', 'desc').limit(10000).get();
    const docs = scope.execDomain
      ? snap.docs.filter((d) => {
          const actor = typeof d.data()?.actor === 'string' ? d.data().actor : '';
          return actor ? Boolean(scope.allowedUserIds?.has(actor)) : false;
        })
      : snap.docs;
    const creatorAliasMap =
      mode === 'deidentified'
        ? buildCreatorAliasMap(docs.map((d) => String(d.data()?.actor ?? '')))
        : undefined;
    return docs.map((d) =>
      sanitizeAuditLogExportRow(d.id, d.data() as Record<string, unknown>, { mode, creatorAliasMap }),
    );
  },
  analytics: async (db, mode, scope) => {
    const [usersSnap, quizzesSnap] = await Promise.all([
      db.collection('users').get(),
      db.collection('quizzes').get(),
    ]);
    const userDocs = scope.execDomain
      ? usersSnap.docs.filter((d) => userMatchesDomain(d.data() as Record<string, unknown>, scope.execDomain))
      : usersSnap.docs;
    const quizDocs = scope.execDomain
      ? quizzesSnap.docs.filter((d) => {
          const data = d.data() as Record<string, unknown>;
          const battleDomain = normalizeDomain(data.allowed_gladiator_domain);
          if (battleDomain) return battleDomain === scope.execDomain;
          const createdBy = typeof data.created_by === 'string' ? data.created_by : '';
          return createdBy ? Boolean(scope.allowedUserIds?.has(createdBy)) : false;
        })
      : quizzesSnap.docs;
    return sanitizeAnalyticsExportPayload(
      userDocs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> })),
      quizDocs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> })),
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
    const scope = await loadDomainScope(db, auth.uid);
    const data = await exportHandlers[type](db, mode, scope);

    const modeSuffix = mode === 'deidentified' ? '-deidentified' : '';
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
