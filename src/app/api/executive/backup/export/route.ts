import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { getAdminDb } from '@/lib/firebase-admin';
import { auditService } from '@/services/audit.service';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';
export const maxDuration = 60;

// NOTE: This endpoint exports ONLY top-level Firestore collections listed below.
// Nested subcollections (e.g., quizzes/*/questions, answerKeys, participants,
// submissions, config; conversations/*/messages; executive_requests/*/responses;
// users/*/stats, users/*/achievements) are NOT included in this JSON backup.
// For full disaster recovery, use Firestore managed export; for battle items and
// results, use per-battle LMS/Gradebook exports.
const EXCLUDED_SUBCOLLECTIONS = [
  'quizzes/*/questions',
  'quizzes/*/questions/*/submissions',
  'quizzes/*/answerKeys',
  'quizzes/*/participants',
  'quizzes/*/config',
  'conversations/*/messages',
  'executive_requests/*/responses',
  'users/*/stats',
  'users/*/achievements',
] as const;

interface BackupData {
  metadata: {
    id: string;
    exportedAt: string;
    exportedBy: string;
    version: string;
    scope: 'top_level_collections_only';
    collections: string[];
    excludedSubcollections: readonly string[];
  };
  data: Record<string, { id: string; [key: string]: unknown }[]>;
  warnings: string[];
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const auth = await verifyFirebaseTokenWithRole(req, 'executive');
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rateLimitResponse = await enforceRateLimit(`executive:backup:${auth.uid}`, Limits.EXECUTIVE_EXPORT_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const db = getAdminDb();
    const timestamp = Date.now();
    const backupId = `backup_${timestamp}`;

    const collections = ['users', 'question_bank', 'quizzes', 'auditLogs', 'conversations', 'announcements', 'platform_settings', 'executive_requests'];

    const backup: BackupData = {
      metadata: {
        id: backupId,
        exportedAt: new Date(timestamp).toISOString(),
        exportedBy: auth.uid,
        version: '1.1',
        scope: 'top_level_collections_only',
        collections,
        excludedSubcollections: EXCLUDED_SUBCOLLECTIONS,
      },
      data: {},
      warnings: [
        'Top-level collections only: nested subcollections (quiz questions, answer keys, submissions, participants, messages, user stats/achievements) are NOT included.',
      ],
    };

    for (const name of collections) {
      try {
        const snap = await db.collection(name).get();
        backup.data[name] = snap.docs.map(d => ({ id: d.id, ...d.data() })) as { id: string; [key: string]: unknown }[];
  } catch (err) {
    const e = err as { message?: string };
    console.error(`[Backup Export] Failed to export collection "${name}":`, e?.message);
    backup.data[name] = [];
    backup.warnings.push(`Failed to export collection "${name}"`);
      }
    }

    await auditService.record({
      timestamp,
      actor: auth.uid,
      actorRole: 'executive',
      action: 'backup_created',
      target: backupId,
      metadata: { collections: collections.join(',') },
    });

    return NextResponse.json(backup);
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Backup Export] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Backup failed' }, { status: 500 });
  }
}
