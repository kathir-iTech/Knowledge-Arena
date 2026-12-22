'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Copy, Check, KeyRound, Loader2, Plus, Trash2 } from 'lucide-react';
import { useFirebase } from '@/firebase';
import { useToast } from '@/hooks/use-toast';

export interface InviteCodeRecord {
  code: string;
  label: string;
  institutionDomain: string | null;
  maxUses: number;
  usedCount: number;
  expiresAt: number;
  revoked: boolean;
  createdBy: string;
  createdByRole: string;
  createdAt: number;
}

interface InviteCodeManagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultDomain?: string | null;
  allowCustomDomain?: boolean;
}

function formatCodeDisplay(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

export function InviteCodeManagerDialog({
  open,
  onOpenChange,
  defaultDomain = null,
  allowCustomDomain = false,
}: InviteCodeManagerDialogProps) {
  const { auth } = useFirebase();
  const { toast } = useToast();
  const [invites, setInvites] = useState<InviteCodeRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [revokingCode, setRevokingCode] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState<string | null>(null);

  const [label, setLabel] = useState('');
  const [maxUses, setMaxUses] = useState('50');
  const [expiresInHours, setExpiresInHours] = useState('168');
  const [domain, setDomain] = useState(defaultDomain || '');

  const fetchInvites = useCallback(async () => {
    setLoading(true);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) return;
      const res = await fetch('/api/commander/invites', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to load invite codes');
      }
      setInvites(Array.isArray(data?.invites) ? data.invites : []);
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Invite Codes',
        description: err instanceof Error ? err.message : 'Unable to fetch invite codes.',
      });
    } finally {
      setLoading(false);
    }
  }, [auth, toast]);

  useEffect(() => {
    if (open) {
      setDomain(defaultDomain || '');
      void fetchInvites();
    }
  }, [open, defaultDomain, fetchInvites]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error('Not signed in');
      const res = await fetch('/api/commander/invites', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          label: label.trim() || 'Class Invite',
          maxUses: Number(maxUses) || 50,
          expiresInHours: Number(expiresInHours) || 168,
          ...(allowCustomDomain ? { institutionDomain: domain.trim() || null } : {}),
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.invite) {
        throw new Error(data?.error || 'Failed to create invite code');
      }
      setLabel('');
      setInvites((prev) => [data.invite, ...prev]);
      toast({
        title: 'Invite Code Created',
        description: `Share ${formatCodeDisplay(data.invite.code)} with your Gladiators.`,
      });
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Creation Failed',
        description: err instanceof Error ? err.message : 'Unable to create invite code.',
      });
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (code: string) => {
    setRevokingCode(code);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) throw new Error('Not signed in');
      const res = await fetch(`/api/commander/invites?code=${encodeURIComponent(code)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || 'Failed to revoke code');
      }
      setInvites((prev) => prev.map((inv) => (inv.code === code ? { ...inv, revoked: true } : inv)));
      toast({ title: 'Invite Revoked', description: `${formatCodeDisplay(code)} can no longer be used.` });
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Revoke Failed',
        description: err instanceof Error ? err.message : 'Unable to revoke invite code.',
      });
    } finally {
      setRevokingCode(null);
    }
  };

  const handleCopy = async (code: string) => {
    const formatted = formatCodeDisplay(code);
    try {
      await navigator.clipboard.writeText(formatted);
      setCopiedCode(code);
      setTimeout(() => setCopiedCode((prev) => (prev === code ? null : prev)), 2000);
    } catch {
      toast({ variant: 'destructive', title: 'Copy Failed', description: `Code: ${formatted}` });
    }
  };

  const now = Date.now();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <KeyRound className="h-5 w-5 text-primary" />
            Gladiator Invite Codes
          </DialogTitle>
          <DialogDescription>
            Share a time-limited code so students can activate their own password once on the Sign-In page. Public self-signup stays disabled.
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleCreate} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 rounded-lg border border-border/60 bg-muted/30 p-4">
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="invite-label" className="text-xs">Label / Class</Label>
            <Input
              id="invite-label"
              placeholder="CSE Sem 3 - Data Structures"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              maxLength={80}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="invite-max" className="text-xs">Max Uses</Label>
            <Input
              id="invite-max"
              type="number"
              min={1}
              max={500}
              value={maxUses}
              onChange={(e) => setMaxUses(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="invite-hours" className="text-xs">Valid (Hours)</Label>
            <Input
              id="invite-hours"
              type="number"
              min={1}
              max={720}
              value={expiresInHours}
              onChange={(e) => setExpiresInHours(e.target.value)}
            />
          </div>
          {allowCustomDomain && (
            <div className="space-y-1 sm:col-span-2 lg:col-span-3">
              <Label htmlFor="invite-domain" className="text-xs">Allowed Email Domain (optional)</Label>
              <Input
                id="invite-domain"
                placeholder="e.g. psgitech.ac.in (blank = any email)"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
              />
            </div>
          )}
          <div className={allowCustomDomain ? 'flex items-end' : 'sm:col-span-2 lg:col-span-4 flex justify-end'}>
            <Button type="submit" disabled={creating} className="w-full sm:w-auto">
              {creating ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Plus className="mr-2 h-4 w-4" />}
              Generate Code
            </Button>
          </div>
        </form>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold">Issued Codes ({invites.length})</h3>
            {defaultDomain && !allowCustomDomain && (
              <Badge variant="outline" className="text-xs">Locked to @{defaultDomain}</Badge>
            )}
          </div>

          {loading ? (
            <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Loading invite codes...
            </div>
          ) : invites.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border/60 p-6 text-center text-sm text-muted-foreground">
              No invite codes yet. Generate one above to share with your students.
            </div>
          ) : (
            <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
              {invites.map((inv) => {
                const expired = inv.expiresAt <= now;
                const exhausted = inv.usedCount >= inv.maxUses;
                const active = !inv.revoked && !expired && !exhausted;
                return (
                  <div
                    key={inv.code}
                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 rounded-lg border border-border/60 bg-background p-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <code className="rounded bg-muted px-2 py-0.5 font-mono text-sm font-semibold tracking-wider">
                          {formatCodeDisplay(inv.code)}
                        </code>
                        <Badge variant={active ? 'default' : 'secondary'} className="text-[11px]">
                          {inv.revoked ? 'Revoked' : expired ? 'Expired' : exhausted ? 'Full' : 'Active'}
                        </Badge>
                        {inv.institutionDomain && (
                          <Badge variant="outline" className="text-[11px]">@{inv.institutionDomain}</Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground break-words">
                        {inv.label} · {inv.usedCount}/{inv.maxUses} used · Expires {new Date(inv.expiresAt).toLocaleString()}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button type="button" variant="outline" size="sm" onClick={() => handleCopy(inv.code)}>
                        {copiedCode === inv.code ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        <span className="ml-1.5">{copiedCode === inv.code ? 'Copied' : 'Copy'}</span>
                      </Button>
                      {!inv.revoked && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:text-destructive min-w-[36px]"
                          disabled={revokingCode === inv.code}
                          onClick={() => handleRevoke(inv.code)}
                          aria-label={`Revoke invite ${formatCodeDisplay(inv.code)}`}
                          title="Revoke invite code"
                        >
                          {revokingCode === inv.code ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
