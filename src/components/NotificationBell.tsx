'use client';

import React, { useState, useRef, useEffect } from 'react';
import Link from 'next/link';
import { Bell, CheckCheck, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useRealtimeNotifications } from '@/hooks/useRealtimeNotifications';
import { useAuth } from '@/hooks/useAuth';
import { cn } from '@/lib/utils';

function formatRelative(ms: number): string {
  if (!ms) return '';
  const diff = Math.max(0, Date.now() - ms);
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function NotificationBell({ className, align = 'right', compact = false }: { className?: string; align?: 'left' | 'right'; compact?: boolean }) {
  const { user } = useAuth();
  const { notifications, notifCount, markRead, markAllRead } = useRealtimeNotifications({ includeMessages: false });
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClickOutside);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClickOutside);
    };
  }, [open]);

  if (!user) return null;

  const viewAllHref =
    user.role === 'executive'
      ? '/executive/notifications'
      : user.role === 'commander'
        ? '/commander/notifications'
        : '/gladiator/notifications';

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={() => setOpen((v) => !v)}
        className={cn('relative touch-target', compact ? 'h-8 w-8' : 'h-9 w-9')}
        aria-label={notifCount > 0 ? `Notifications (${notifCount} unread)` : 'Notifications'}
        aria-expanded={open}
        aria-haspopup="dialog"
      >
        <Bell className="h-4 w-4" aria-hidden="true" />
        {notifCount > 0 && (
          <span className="absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-bold text-destructive-foreground tabular-nums">
            {notifCount > 9 ? '9+' : notifCount}
          </span>
        )}
      </Button>

      {open && (
        <div
          role="dialog"
          aria-label="Recent notifications"
          className={cn(
            'absolute top-11 z-50 w-80 max-w-[calc(100vw-2rem)] rounded-[14px] border border-border/60 bg-popover text-popover-foreground shadow-elevation-large overflow-hidden animate-in',
            align === 'left' ? 'left-0' : 'right-0'
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3.5 py-2.5">
            <span className="text-sm font-semibold">Notifications</span>
            {notifCount > 0 && (
              <button
                type="button"
                onClick={() => void markAllRead()}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded"
              >
                <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
                Mark all read
              </button>
            )}
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-border/40">
            {notifications.length === 0 ? (
              <div className="py-8 px-4 text-center text-xs text-muted-foreground">
                You&apos;re all caught up. No notifications yet.
              </div>
            ) : (
              notifications.slice(0, 8).map((n) => (
                <div
                  key={n.id}
                  className={cn(
                    'px-3.5 py-2.5 transition-colors hover:bg-muted/40',
                    !n.read && 'bg-primary/5'
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-xs font-semibold leading-snug">{n.title}</p>
                    <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
                      {formatRelative(n.createdAt)}
                    </span>
                  </div>
                  {n.description && (
                    <p className="mt-0.5 text-xs text-muted-foreground line-clamp-2">{n.description}</p>
                  )}
                  <div className="mt-1.5 flex items-center gap-3">
                    {n.link && (
                      <Link
                        href={n.link}
                        onClick={() => {
                          if (!n.read) void markRead([n.id]);
                          setOpen(false);
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-primary hover:underline"
                      >
                        Open <ExternalLink className="h-2.5 w-2.5" aria-hidden="true" />
                      </Link>
                    )}
                    {!n.read && (
                      <button
                        type="button"
                        onClick={() => void markRead([n.id])}
                        className="text-[11px] text-muted-foreground hover:text-foreground"
                      >
                        Mark read
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="border-t border-border/50 bg-muted/20 px-3.5 py-2 text-center">
            <Link
              href={viewAllHref}
              onClick={() => setOpen(false)}
              className="text-xs font-medium text-primary hover:underline"
            >
              View all notifications
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
