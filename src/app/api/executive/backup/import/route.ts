import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { auditService } from '@/services/audit.service';
import { Timestamp } from 'firebase-admin/firestore';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';
export const maxDuration = 60;

const ALLOWED_COLLECTIONS = new Set([
  'users', 'question_bank', 'quizzes',
  'auditLogs', 'announcements', 'conversations', 'platform_settings', 'executive_requests',
]);
const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_IMPORT_DOCS = 2000;
const BATCH_CHUNK_SIZE = 400;

function restoreTimestamps(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    return value.map(v => restoreTimestamps(v, seen));
  }
  if (value && typeof value === 'object') {
    if (seen.has(value)) return value;
    seen.add(value);
    const obj = value as Record<string, unknown>;
    if (
      typeof obj._seconds === 'number' &&
      typeof obj._nanoseconds === 'number' &&
      Object.keys(obj).every(k => k === '_seconds' || k === '_nanoseconds')
    ) {
      return Timestamp.fromMillis(obj._seconds * 1000 + Math.round(obj._nanoseconds / 1000));
    }
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      result[key] = restoreTimestamps(val, seen);
    }
    return result;
  }
  return value;
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'executive');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rateLimitResponse = await enforceRateLimit(
      `executive:backup:${auth.uid}`,
      Limits.EXECUTIVE_EXPORT_PER_USER,
      { actor: auth.uid, actorRole: 'executive', target: 'backup/import' }
    );
    if (rateLimitResponse) return rateLimitResponse;

    const backup = await req.json().catch(() => null);
    if (!backup?.metadata?.collections || !Array.isArray(backup.metadata.collections) || !backup?.data) {
      return NextResponse.json({ error: 'Invalid backup format' }, { status: 400 });
    }

    if (backup.metadata.version !== '1.0') {
      return NextResponse.json({ error: 'Unsupported backup version' }, { status: 400 });
    }

    const db = getAdminDb();
    const collections = backup.metadata.collections as unknown[];
    for (const name of collections) {
      if (typeof name !== 'string' || !ALLOWED_COLLECTIONS.has(name)) {
        return NextResponse.json({ error: `Collection '${String(name)}' is not allowed for import` }, { status: 400 });
      }
    }

    const pendingWrites: Array<{ collection: string; id: string; data: Record<string, unknown> }> = [];
    for (const name of collections as string[]) {
      const docs = backup.data[name];
      if (!Array.isArray(docs)) {
        return NextResponse.json({ error: `Invalid documents array for '${name}'` }, { status: 400 });
      }
      for (const rawDoc of docs) {
        if (!rawDoc || typeof rawDoc !== 'object' || Array.isArray(rawDoc)) {
          return NextResponse.json({ error: `Invalid document entry in '${name}'` }, { status: 400 });
        }
        const { id, ...data } = rawDoc as { id?: unknown; [key: string]: unknown };
        if (typeof id !== 'string' || !SAFE_DOC_ID_RE.test(id)) {
          return NextResponse.json({ error: `Invalid document id in '${name}'` }, { status: 400 });
        }
        pendingWrites.push({
          collection: name,
          id,
          data: restoreTimestamps(data) as Record<string, unknown>,
        });
        if (pendingWrites.length > MAX_IMPORT_DOCS) {
          return NextResponse.json({ error: `Import exceeds max limit of ${MAX_IMPORT_DOCS} documents` }, { status: 400 });
        }
      }
    }

    for (let i = 0; i < pendingWrites.length; i += BATCH_CHUNK_SIZE) {
      const batch = db.batch();
      const slice = pendingWrites.slice(i, i + BATCH_CHUNK_SIZE);
      for (const item of slice) {
        batch.set(db.collection(item.collection).doc(item.id), item.data, { merge: true });
      }
      await batch.commit();
    }

    await auditService.record({
      timestamp: Date.now(),
      actor: auth.uid,
      actorRole: 'executive',
      action: 'backup_imported',
      target: typeof backup.metadata.id === 'string' ? backup.metadata.id.slice(0, 128) : 'unknown',
      metadata: { collections: (collections as string[]).join(','), totalDocs: pendingWrites.length },
    });

    return NextResponse.json({ success: true, totalDocs: pendingWrites.length, collections: collections.length });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Backup Import] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Import failed' }, { status: 500 });
  }
}
