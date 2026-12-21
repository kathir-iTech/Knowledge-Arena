'use client';

import { useEffect, useState, useCallback, useRef } from 'react';
import {
  collection,
  query,
  where,
  orderBy,
  limit,
  onSnapshot,
  type DocumentData,
} from 'firebase/firestore';
import { useAuth } from '@/hooks/useAuth';
import { useFirebase } from '@/firebase';
import { useToast } from '@/hooks/use-toast';
import { COLLECTIONS } from '@/lib/constants';

// Prevents duplicate popup toasts when both Sidebar and NotificationBell subscribe.
const globalToastedNotifIds = new Set<string>();

export interface RealtimeNotificationItem {
  id: string;
  type: string;
  title: string;
  description: string;
  read: boolean;
  createdAt: number;
  link?: string;
}

function toMillis(val: unknown): number {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (val && typeof val === 'object' && 'toMillis' in val && typeof (val as { toMillis: () => number }).toMillis === 'function') {
    return (val as { toMillis: () => number }).toMillis();
  }
  return 0;
}

export function useRealtimeNotifications(options?: { includeMessages?: boolean }) {
  const { user } = useAuth();
  const { auth, firestore } = useFirebase();
  const { toast } = useToast();
  const [notifications, setNotifications] = useState<RealtimeNotificationItem[]>([]);
  const [notifCount, setNotifCount] = useState(0);
  const [unreadMessageCount, setUnreadMessageCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const hydratedRef = useRef(false);
  const seenIdsRef = useRef<Set<string>>(new Set());

  const includeMessages = options?.includeMessages !== false;
  const uid = user?.id;

  useEffect(() => {
    if (!uid || !firestore) {
      setNotifications([]);
      setNotifCount(0);
      setLoading(false);
      return;
    }

    const q = query(
      collection(firestore, COLLECTIONS.NOTIFICATIONS),
      where('userId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(25)
    );

    hydratedRef.current = false;
    seenIdsRef.current = new Set();

    const unsub = onSnapshot(
      q,
      (snap) => {
        const items: RealtimeNotificationItem[] = snap.docs.map((d) => {
          const data = d.data() as DocumentData;
          return {
            id: d.id,
            type: String(data.type || 'info'),
            title: String(data.title || 'Notification'),
            description: String(data.description || ''),
            read: data.read === true,
            createdAt: toMillis(data.createdAt),
            link: typeof data.link === 'string' ? data.link : undefined,
          };
        });
        if (!hydratedRef.current) {
          hydratedRef.current = true;
          for (const item of items) {
            seenIdsRef.current.add(item.id);
          }
        } else {
          for (const item of items) {
            if (!seenIdsRef.current.has(item.id)) {
              seenIdsRef.current.add(item.id);
              if (!item.read && !globalToastedNotifIds.has(item.id)) {
                globalToastedNotifIds.add(item.id);
                if (globalToastedNotifIds.size > 200) {
                  const first = globalToastedNotifIds.values().next().value;
                  if (first) globalToastedNotifIds.delete(first);
                }
                toast({
                  title: item.title,
                  description: item.description || undefined,
                });
              }
            }
          }
        }
        setNotifications(items);
        setNotifCount(items.filter((item) => !item.read).length);
        setLoading(false);
      },
      () => {
        setLoading(false);
      }
    );

    return () => unsub();
  }, [uid, firestore, toast]);

  useEffect(() => {
    if (!uid || !firestore || !includeMessages) {
      setUnreadMessageCount(0);
      return;
    }

    const convQ = query(
      collection(firestore, COLLECTIONS.CONVERSATIONS),
      where('participants', 'array-contains', uid),
      limit(50)
    );

    const unsub = onSnapshot(
      convQ,
      (snap) => {
        const total = snap.docs.reduce((sum, d) => {
          const unreadMap = (d.data() as { unreadCount?: Record<string, number> }).unreadCount;
          const count = unreadMap?.[uid] || 0;
          return sum + (Number.isFinite(count) ? count : 0);
        }, 0);
        setUnreadMessageCount(total);
      },
      () => {
        // Ignore transient permission/offline errors
      }
    );

    return () => unsub();
  }, [uid, firestore, includeMessages]);

  const markRead = useCallback(
    async (ids: string[]) => {
      if (!auth?.currentUser || ids.length === 0) return;
      try {
        const token = await auth.currentUser.getIdToken();
        const endpoint = user?.role === 'executive' ? '/api/executive/notifications' : '/api/notifications';
        await fetch(endpoint, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ ids }),
        });
      } catch {}
    },
    [auth, user?.role]
  );

  const markAllRead = useCallback(async () => {
    if (!auth?.currentUser) return;
    try {
      const token = await auth.currentUser.getIdToken();
      const endpoint = user?.role === 'executive' ? '/api/executive/notifications' : '/api/notifications';
      await fetch(endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ markAllRead: true }),
      });
    } catch {}
  }, [auth, user?.role]);

  return {
    notifications,
    notifCount,
    unreadMessageCount,
    loading,
    markRead,
    markAllRead,
  };
}
