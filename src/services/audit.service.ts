import { getAdminDb } from '@/lib/firebase-admin';
import { Timestamp } from 'firebase-admin/firestore';
import { COLLECTIONS, DEFAULT_PAGE_LIMIT } from '@/lib/constants';

export interface AuditEntry {
  timestamp: number;
  actor: string;
  actorRole: string;
  action: string;
  target: string;
  metadata?: Record<string, unknown>;
}

export const auditService = {
  async record(entry: AuditEntry): Promise<void> {
    try {
      await getAdminDb().collection(COLLECTIONS.AUDIT_LOGS).add({
        ...entry,
        createdAt: Timestamp.fromMillis(entry.timestamp),
      });
    } catch (err) {
      /* audit failures should never break the app, but must surface in server logs */
      console.error('[AuditService] Failed to write audit log:', err);
    }
  },

  async getAll(options?: {
    limit?: number;
    action?: string;
    actorRole?: string;
    dateFrom?: number;
    dateTo?: number;
  }): Promise<(AuditEntry & { id: string })[]> {
    let query: FirebaseFirestore.Query = getAdminDb()
      .collection(COLLECTIONS.AUDIT_LOGS)
      .orderBy('timestamp', 'desc');

    if (options?.action) {
      query = query.where('action', '==', options.action);
    }
    if (options?.actorRole) {
      query = query.where('actorRole', '==', options.actorRole);
    }
    if (options?.dateFrom) {
      query = query.where('timestamp', '>=', options.dateFrom);
    }
    if (options?.dateTo) {
      query = query.where('timestamp', '<=', options.dateTo);
    }

    const snap = await query.limit(options?.limit || DEFAULT_PAGE_LIMIT).get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() } as AuditEntry & { id: string }));
  },

  async getRecent(limit = 20): Promise<(AuditEntry & { id: string })[]> {
    const snap = await getAdminDb()
      .collection(COLLECTIONS.AUDIT_LOGS)
      .orderBy('timestamp', 'desc')
      .limit(limit)
      .get();
    return snap.docs.map(d => ({ id: d.id, ...d.data() } as AuditEntry & { id: string }));
  },
};
