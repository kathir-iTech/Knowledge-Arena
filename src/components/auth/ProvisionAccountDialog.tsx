'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Key,
  Loader2,
  Shield,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { useFirebase } from '@/firebase';
import { useToast } from '@/hooks/use-toast';
import { validatePasswordStrength } from '@/lib/password-policy';
import { STAFF_EMAIL_DOMAIN } from '@/lib/staff-login';

export interface ProvisionAccountDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultRole?: 'commander' | 'gladiator';
  allowRoleSwitch?: boolean;
  onProvisioned?: () => void;
}

interface ProvisionedCredentialRow {
  uid: string;
  email: string;
  displayName: string;
  role: 'commander' | 'gladiator';
  institution_domain: string | null;
  mustChangePassword: boolean;
  password: string;
}

interface FailedRow {
  email: string;
  displayName?: string;
  error: string;
}

interface ParsedBulkRow {
  line: number;
  email: string;
  displayName: string;
  password?: string;
  error?: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_REGEX = /^[a-z0-9.-]+\.[a-z]{2,}$/;

function generateClientPassword(length = 12): string {
  const lower = 'abcdefghjkmnpqrstuvwxyz';
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const special = '!@#$%&*';
  const all = lower + upper + digits + special;
  const buf = new Uint32Array(length);
  crypto.getRandomValues(buf);
  const chars = [
    lower[buf[0] % lower.length],
    upper[buf[1] % upper.length],
    digits[buf[2] % digits.length],
    special[buf[3] % special.length],
  ];
  for (let i = 4; i < length; i++) {
    chars.push(all[buf[i] % all.length]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = buf[i] % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

function escCsv(v: string): string {
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
}

function parseCsvFields(line: string): string[] {
  if (line.includes('\t') && !line.includes(',')) {
    return line.split('\t').map(s => s.trim());
  }
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function buildCredentialsCsv(rows: ProvisionedCredentialRow[]): string {
  const header = ['Display Name', 'Email', 'Temporary Password', 'Role', 'Institution Domain', 'Must Change Password'];
  const lines = rows.map(r => [
    r.displayName,
    r.email,
    r.password || '(provided)',
    r.role,
    r.institution_domain || 'open',
    r.mustChangePassword ? 'true' : 'false',
  ]);
  return [header, ...lines].map(cols => cols.map(escCsv).join(',')).join('\n');
}

export function ProvisionAccountDialog({
  open,
  onOpenChange,
  defaultRole = 'gladiator',
  allowRoleSwitch = false,
  onProvisioned,
}: ProvisionAccountDialogProps) {
  const { user } = useAuth();
  const { auth } = useFirebase();
  const { toast } = useToast();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const isExecutive = user?.role === 'executive';
  const isCommander = user?.role === 'commander';
  const lockedCommanderDomain = isCommander ? (user?.institution_domain || null) : null;
  const canSwitchRole = allowRoleSwitch && isExecutive;

  const [role, setRole] = useState<'commander' | 'gladiator'>(
    isCommander ? 'gladiator' : defaultRole
  );
  const [mode, setMode] = useState<'single' | 'bulk'>('single');

  // Single-account state
  const [emailInput, setEmailInput] = useState('');
  const [displayNameInput, setDisplayNameInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [domainInput, setDomainInput] = useState('');
  const [mustChangePassword, setMustChangePassword] = useState(true);

  // Bulk state
  const [bulkText, setBulkText] = useState('');

  // Submission & output state
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [createdRows, setCreatedRows] = useState<ProvisionedCredentialRow[] | null>(null);
  const [failedRows, setFailedRows] = useState<FailedRow[]>([]);
  const [copiedCsv, setCopiedCsv] = useState(false);
  const [copiedSingleKey, setCopiedSingleKey] = useState<string | null>(null);

  const resetFormState = useCallback((nextRole: 'commander' | 'gladiator') => {
    setRole(nextRole);
    setMode('single');
    setEmailInput('');
    setDisplayNameInput('');
    setPasswordInput('');
    setDomainInput(nextRole === 'commander' ? 'psgitech.ac.in' : '');
    setMustChangePassword(true);
    setBulkText('');
    setFormError(null);
    setCreatedRows(null);
    setFailedRows([]);
    setCopiedCsv(false);
    setCopiedSingleKey(null);
  }, []);

  useEffect(() => {
    if (open) {
      const effectiveDefault = isCommander ? 'gladiator' : defaultRole;
      resetFormState(effectiveDefault);
    }
  }, [open, defaultRole, isCommander, resetFormState]);

  const handleRoleChange = (nextRole: 'commander' | 'gladiator') => {
    if (!canSwitchRole) return;
    setRole(nextRole);
    if (nextRole === 'commander') {
      setMode('single');
      if (!domainInput) setDomainInput('psgitech.ac.in');
    } else if (domainInput === 'psgitech.ac.in') {
      setDomainInput('');
    }
    setFormError(null);
  };

  const resolveSingleEmail = (raw: string): string => {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return '';
    if (trimmed.includes('@')) return trimmed;
    const defaultDomain = lockedCommanderDomain || domainInput.trim().toLowerCase() || STAFF_EMAIL_DOMAIN;
    return `${trimmed}@${defaultDomain}`;
  };

  const parsedBulk = useMemo((): ParsedBulkRow[] => {
    const lines = bulkText
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(Boolean);
    if (lines.length === 0) return [];

    const result: ParsedBulkRow[] = [];
    const seen = new Set<string>();

    lines.forEach((line, idx) => {
      const fields = parseCsvFields(line);
      if (idx === 0 && /^(email|e-mail|username)$/i.test(fields[0] || '')) {
        return;
      }
      const rawIdentifier = (fields[0] || '').trim().toLowerCase();
      let email = rawIdentifier;
      if (email && !email.includes('@') && (lockedCommanderDomain || domainInput.trim())) {
        const suffix = (lockedCommanderDomain || domainInput.trim()).toLowerCase();
        email = `${email}@${suffix}`;
      }
      const displayName = (fields[1] || '').trim() || (email.includes('@') ? email.split('@')[0] : rawIdentifier);
      const password = fields[2] !== undefined && fields[2].trim() !== '' ? fields[2] : undefined;

      let error: string | undefined;
      if (!email || !EMAIL_REGEX.test(email)) {
        error = 'Invalid email address';
      } else if (seen.has(email)) {
        error = 'Duplicate email in list';
      } else if (lockedCommanderDomain && email.split('@')[1] !== lockedCommanderDomain) {
        error = `Must use @${lockedCommanderDomain}`;
      } else if (password !== undefined) {
        const pwCheck = validatePasswordStrength(password);
        if (!pwCheck.valid) error = pwCheck.errors[0];
      }

      if (email) seen.add(email);
      result.push({
        line: idx + 1,
        email,
        displayName,
        password,
        error,
      });
    });

    return result;
  }, [bulkText, lockedCommanderDomain, domainInput]);

  const validBulkRows = useMemo(() => parsedBulk.filter(r => !r.error), [parsedBulk]);
  const invalidBulkRows = useMemo(() => parsedBulk.filter(r => !!r.error), [parsedBulk]);

  const getToken = async (): Promise<string> => {
    const token = await auth?.currentUser?.getIdToken();
    if (!token) throw new Error('Session expired. Please sign in again.');
    return token;
  };

  const handleSingleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const email = resolveSingleEmail(emailInput);
    if (!email || !EMAIL_REGEX.test(email)) {
      setFormError('Enter a valid email address or username.');
      return;
    }

    if (lockedCommanderDomain && email.split('@')[1] !== lockedCommanderDomain) {
      setFormError(`Gladiators you provision must use an @${lockedCommanderDomain} email address.`);
      return;
    }

    const trimmedDomain = domainInput.trim().toLowerCase();
    if (isExecutive && trimmedDomain && !DOMAIN_REGEX.test(trimmedDomain)) {
      setFormError('Institution domain must look like psgitech.ac.in, or leave blank for open.');
      return;
    }

    if (role === 'commander' && !passwordInput) {
      setFormError('Password is required when creating a Commander (click Generate for a strong password).');
      return;
    }

    if (passwordInput) {
      const check = validatePasswordStrength(passwordInput);
      if (!check.valid) {
        setFormError(check.errors.join(' '));
        return;
      }
    }

    setSubmitting(true);
    try {
      const token = await getToken();
      const payload: Record<string, unknown> = {
        role,
        email,
        displayName: displayNameInput.trim() || email.split('@')[0],
        mustChangePassword,
      };
      if (passwordInput) {
        payload.password = passwordInput;
      }
      if (isExecutive) {
        payload.institution_domain = trimmedDomain || null;
      }

      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Failed to provision account.');
      }

      const finalPassword = data.password || data.generatedPassword || passwordInput;
      setCreatedRows([
        {
          uid: data.uid,
          email: data.email || email,
          displayName: data.displayName || displayNameInput.trim() || email.split('@')[0],
          role: data.role || role,
          institution_domain: data.institution_domain ?? null,
          mustChangePassword: Boolean(data.mustChangePassword),
          password: finalPassword,
        },
      ]);
      setFailedRows([]);
      toast({
        variant: 'success',
        title: `${role === 'commander' ? 'Commander' : 'Gladiator'} Provisioned`,
        description: `Account ready for ${data.email || email}.`,
      });
      onProvisioned?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to provision account.';
      setFormError(message);
      toast({ variant: 'destructive', title: 'Provisioning Failed', description: message });
    } finally {
      setSubmitting(false);
    }
  };

  const handleBulkSubmit = async () => {
    setFormError(null);
    if (parsedBulk.length === 0) {
      setFormError('Paste at least one gladiator row or upload a CSV file.');
      return;
    }
    if (invalidBulkRows.length > 0) {
      setFormError(`Fix ${invalidBulkRows.length} invalid row(s) before provisioning (first issue on line ${invalidBulkRows[0].line}: ${invalidBulkRows[0].error}).`);
      return;
    }
    if (validBulkRows.length > 100) {
      setFormError('You can provision up to 100 gladiators per batch.');
      return;
    }

    setSubmitting(true);
    try {
      const token = await getToken();
      const trimmedDomain = domainInput.trim().toLowerCase();
      if (isExecutive && trimmedDomain && !DOMAIN_REGEX.test(trimmedDomain)) {
        throw new Error('Institution domain must look like psgitech.ac.in, or leave blank for open.');
      }

      const payloadUsers = validBulkRows.map(r => ({
        email: r.email,
        displayName: r.displayName,
        ...(r.password !== undefined ? { password: r.password } : {}),
      }));

      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          role: 'gladiator',
          mustChangePassword,
          ...(isExecutive ? { institution_domain: trimmedDomain || null } : {}),
          users: payloadUsers,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'Bulk provisioning failed.');
      }

      const submittedPasswordByEmail = new Map<string, string>();
      validBulkRows.forEach(r => {
        if (r.password) submittedPasswordByEmail.set(r.email, r.password);
      });

      const serverCreated = Array.isArray(data.created) ? data.created : [];
      const rows: ProvisionedCredentialRow[] = serverCreated.map((c: Record<string, unknown>) => {
        const em = String(c.email || '').toLowerCase();
        return {
          uid: String(c.uid || ''),
          email: em,
          displayName: String(c.displayName || em.split('@')[0]),
          role: 'gladiator',
          institution_domain: (c.institution_domain as string | null) ?? null,
          mustChangePassword: Boolean(c.mustChangePassword),
          password: typeof c.password === 'string' && c.password
            ? c.password
            : (submittedPasswordByEmail.get(em) || ''),
        };
      });

      const serverFailed: FailedRow[] = Array.isArray(data.failed) ? data.failed : [];
      setCreatedRows(rows);
      setFailedRows(serverFailed);
      toast({
        variant: 'success',
        title: `${rows.length} Gladiator${rows.length === 1 ? '' : 's'} Provisioned`,
        description: serverFailed.length > 0
          ? `${serverFailed.length} skipped or failed. Copy credentials CSV now.`
          : 'Copy or download the credentials CSV below.',
      });
      onProvisioned?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Bulk provisioning failed.';
      setFormError(message);
      toast({ variant: 'destructive', title: 'Bulk Provisioning Failed', description: message });
    } finally {
      setSubmitting(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setBulkText(content);
      setFormError(null);
    } catch {
      toast({ variant: 'destructive', title: 'Read Error', description: 'Could not read CSV file.' });
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const copyCredentialsCsv = async () => {
    if (!createdRows || createdRows.length === 0) return;
    try {
      await navigator.clipboard.writeText(buildCredentialsCsv(createdRows));
      setCopiedCsv(true);
      toast({ title: 'Copied Credentials CSV', description: `${createdRows.length} row(s) copied to clipboard.` });
      setTimeout(() => setCopiedCsv(false), 2000);
    } catch {
      toast({ variant: 'destructive', title: 'Copy Failed', description: 'Please use Download CSV or copy manually.' });
    }
  };

  const downloadCredentialsCsv = () => {
    if (!createdRows || createdRows.length === 0) return;
    const csv = buildCredentialsCsv(createdRows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `quorena-${role}-credentials.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const copyText = async (value: string, key: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedSingleKey(key);
      setTimeout(() => setCopiedSingleKey(null), 1500);
    } catch {
      toast({ variant: 'destructive', title: 'Copy Failed', description: 'Please copy manually.' });
    }
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && submitting) return;
    onOpenChange(nextOpen);
  };

  const roleLabel = role === 'commander' ? 'Commander' : 'Gladiator';

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent className="sm:max-w-xl max-h-[90vh] overflow-y-auto">
        {createdRows ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <CheckCircle2 className="w-5 h-5 text-success" />
                {createdRows.length === 1
                  ? `${roleLabel} Account Provisioned`
                  : `${createdRows.length} Gladiators Provisioned`}
              </DialogTitle>
              <DialogDescription>
                Copy or download these credentials now. Temporary passwords are not saved and cannot be viewed again.
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 py-2">
              <div className="flex flex-wrap gap-2">
                <Button type="button" onClick={copyCredentialsCsv} className="flex-1 sm:flex-none">
                  {copiedCsv ? <Check className="w-4 h-4 mr-2" /> : <Copy className="w-4 h-4 mr-2" />}
                  {copiedCsv ? 'Copied CSV' : 'Copy Credentials CSV'}
                </Button>
                <Button type="button" variant="outline" onClick={downloadCredentialsCsv}>
                  <Download className="w-4 h-4 mr-2" />
                  Download CSV
                </Button>
              </div>

              <div className="max-h-64 overflow-y-auto rounded-xl border border-border divide-y divide-border">
                {createdRows.map((row) => (
                  <div key={row.uid} className="p-3 text-xs space-y-1.5 bg-card">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-sm truncate">{row.displayName}</span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Badge variant="outline">{row.role}</Badge>
                        {row.institution_domain && (
                          <Badge variant="secondary" className="font-mono">@{row.institution_domain}</Badge>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono bg-muted px-2 py-1 rounded truncate">{row.email}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2"
                        onClick={() => copyText(row.email, `email:${row.uid}`)}
                      >
                        {copiedSingleKey === `email:${row.uid}` ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      </Button>
                      {row.password && (
                        <>
                          <span className="font-mono bg-muted px-2 py-1 rounded">{row.password}</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2"
                            onClick={() => copyText(row.password, `pw:${row.uid}`)}
                          >
                            {copiedSingleKey === `pw:${row.uid}` ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {failedRows.length > 0 && (
                <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 space-y-1.5">
                  <p className="text-xs font-semibold text-destructive">
                    Skipped / Failed ({failedRows.length})
                  </p>
                  <div className="max-h-32 overflow-y-auto space-y-1 text-xs text-muted-foreground">
                    {failedRows.map((f, idx) => (
                      <p key={`${f.email}-${idx}`}>
                        <span className="font-mono text-foreground">{f.email || '(blank)'}</span>: {f.error}
                      </p>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <DialogFooter className="gap-2 sm:gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => resetFormState(role)}
              >
                Provision More
              </Button>
              <Button type="button" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                {role === 'commander' ? <Shield className="w-5 h-5 text-primary" /> : <UserPlus className="w-5 h-5 text-primary" />}
                Provision {roleLabel}{mode === 'bulk' ? 's' : ''}
              </DialogTitle>
              <DialogDescription>
                {isCommander
                  ? lockedCommanderDomain
                    ? `Provision gladiator accounts locked to @${lockedCommanderDomain}.`
                    : 'Provision gladiator accounts for your arenas.'
                  : 'Create dedicated credential accounts. Public self-signup is disabled.'}
              </DialogDescription>
            </DialogHeader>

            {canSwitchRole && (
              <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/30 p-2">
                <span className="text-xs font-medium text-muted-foreground px-1">Role:</span>
                <Button
                  type="button"
                  size="sm"
                  variant={role === 'gladiator' ? 'default' : 'ghost'}
                  onClick={() => handleRoleChange('gladiator')}
                  disabled={submitting}
                  className="h-8"
                >
                  <Users className="w-3.5 h-3.5 mr-1.5" />
                  Gladiator
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={role === 'commander' ? 'default' : 'ghost'}
                  onClick={() => handleRoleChange('commander')}
                  disabled={submitting}
                  className="h-8"
                >
                  <Shield className="w-3.5 h-3.5 mr-1.5" />
                  Commander
                </Button>
              </div>
            )}

            {lockedCommanderDomain && (
              <div className="flex items-center justify-between rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs">
                <span className="text-muted-foreground">Domain Lock</span>
                <Badge variant="secondary" className="font-mono">@{lockedCommanderDomain}</Badge>
              </div>
            )}

            <Tabs value={role === 'commander' ? 'single' : mode} onValueChange={(v) => { setMode(v as 'single' | 'bulk'); setFormError(null); }}>
              {role === 'gladiator' && (
                <TabsList className="grid w-full grid-cols-2">
                  <TabsTrigger value="single" disabled={submitting}>Single Account</TabsTrigger>
                  <TabsTrigger value="bulk" disabled={submitting}>Bulk Paste / CSV</TabsTrigger>
                </TabsList>
              )}

              <TabsContent value="single">
                <form onSubmit={handleSingleSubmit} className="space-y-4 pt-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="provision-email">Email or Username *</Label>
                    <Input
                      id="provision-email"
                      value={emailInput}
                      onChange={e => { setEmailInput(e.target.value); setFormError(null); }}
                      placeholder={lockedCommanderDomain ? `student01@${lockedCommanderDomain}` : 'student@institution.edu'}
                      disabled={submitting}
                      autoComplete="off"
                    />
                    {emailInput.trim() && !emailInput.includes('@') && (
                      <p className="text-xs text-muted-foreground">
                        Login email: <span className="font-mono font-medium text-primary">{resolveSingleEmail(emailInput)}</span>
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="provision-name">Display Name</Label>
                    <Input
                      id="provision-name"
                      value={displayNameInput}
                      onChange={e => setDisplayNameInput(e.target.value)}
                      placeholder={role === 'commander' ? 'e.g. Dr. Smith' : 'e.g. Priya Sharma'}
                      disabled={submitting}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="provision-password">
                      {role === 'commander' ? 'Temporary Password *' : 'Temporary Password (leave blank to auto-generate)'}
                    </Label>
                    <div className="flex gap-2">
                      <Input
                        id="provision-password"
                        type="text"
                        value={passwordInput}
                        onChange={e => { setPasswordInput(e.target.value); setFormError(null); }}
                        placeholder={role === 'commander' ? 'Min 8 chars, upper/lower/digit/symbol' : 'Auto-generated if blank'}
                        className="font-mono"
                        disabled={submitting}
                        autoComplete="new-password"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        onClick={() => { setPasswordInput(generateClientPassword()); setFormError(null); }}
                        title="Generate strong password"
                        aria-label="Generate strong password"
                        disabled={submitting}
                      >
                        <Key className="w-4 h-4" />
                      </Button>
                    </div>
                  </div>

                  {isExecutive && (
                    <div className="space-y-1.5">
                      <Label htmlFor="provision-domain">Institution Domain (optional)</Label>
                      <Input
                        id="provision-domain"
                        value={domainInput}
                        onChange={e => { setDomainInput(e.target.value); setFormError(null); }}
                        placeholder={role === 'commander' ? 'psgitech.ac.in (blank = open)' : 'e.g. psgitech.ac.in (blank = open)'}
                        disabled={submitting}
                      />
                    </div>
                  )}

                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id="provision-must-change-single"
                      checked={mustChangePassword}
                      onCheckedChange={checked => setMustChangePassword(checked === true)}
                      disabled={submitting}
                    />
                    <Label htmlFor="provision-must-change-single" className="text-xs font-normal cursor-pointer">
                      Require password change on first sign-in
                    </Label>
                  </div>

                  {formError && (
                    <p className="text-xs text-destructive flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/10 p-2.5" role="alert">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{formError}</span>
                    </p>
                  )}

                  <DialogFooter>
                    <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={submitting}>
                      {submitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                      Create {roleLabel}
                    </Button>
                  </DialogFooter>
                </form>
              </TabsContent>

              {role === 'gladiator' && (
                <TabsContent value="bulk" className="space-y-4 pt-2">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <Label htmlFor="provision-bulk-input">Paste CSV / Lines (max 100)</Label>
                      <div>
                        <input
                          ref={fileInputRef}
                          type="file"
                          accept=".csv,.txt"
                          onChange={handleFileUpload}
                          className="hidden"
                          aria-label="Upload CSV file"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => fileInputRef.current?.click()}
                          disabled={submitting}
                          className="h-7 text-xs"
                        >
                          <Upload className="w-3.5 h-3.5 mr-1.5" />
                          Upload CSV
                        </Button>
                      </div>
                    </div>
                    <Textarea
                      id="provision-bulk-input"
                      rows={6}
                      value={bulkText}
                      onChange={e => { setBulkText(e.target.value); setFormError(null); }}
                      placeholder={
                        lockedCommanderDomain
                          ? `alice@${lockedCommanderDomain}, Alice Kumar\nbob@${lockedCommanderDomain}, Bob Menon, OptionalPass1!`
                          : 'alice@psgitech.ac.in, Alice Kumar\nbob@psgitech.ac.in, Bob Menon, OptionalPass1!'
                      }
                      className="font-mono text-xs"
                      disabled={submitting}
                    />
                    <p className="text-xs text-muted-foreground">
                      Format: <code className="bg-muted px-1 rounded">email, displayName, password?</code> (comma or tab separated). Strong temp passwords are generated automatically when omitted.
                    </p>
                  </div>

                  {isExecutive && (
                    <div className="space-y-1.5">
                      <Label htmlFor="provision-bulk-domain">Default / Assigned Institution Domain (optional)</Label>
                      <Input
                        id="provision-bulk-domain"
                        value={domainInput}
                        onChange={e => { setDomainInput(e.target.value); setFormError(null); }}
                        placeholder="e.g. psgitech.ac.in (blank = open)"
                        disabled={submitting}
                      />
                    </div>
                  )}

                  <div className="flex items-center space-x-2">
                    <Checkbox
                      id="provision-must-change-bulk"
                      checked={mustChangePassword}
                      onCheckedChange={checked => setMustChangePassword(checked === true)}
                      disabled={submitting}
                    />
                    <Label htmlFor="provision-must-change-bulk" className="text-xs font-normal cursor-pointer">
                      Require password change on first sign-in
                    </Label>
                  </div>

                  {parsedBulk.length > 0 && (
                    <div className="rounded-lg border border-border bg-muted/30 p-2.5 text-xs space-y-1.5">
                      <div className="flex items-center gap-2">
                        <Badge variant="default">{validBulkRows.length} valid</Badge>
                        {invalidBulkRows.length > 0 && (
                          <Badge variant="destructive">{invalidBulkRows.length} invalid</Badge>
                        )}
                      </div>
                      {invalidBulkRows.length > 0 && (
                        <div className="max-h-24 overflow-y-auto space-y-0.5 text-destructive">
                          {invalidBulkRows.slice(0, 5).map(r => (
                            <p key={r.line}>Line {r.line} ({r.email || 'blank'}): {r.error}</p>
                          ))}
                          {invalidBulkRows.length > 5 && (
                            <p>...and {invalidBulkRows.length - 5} more issue(s)</p>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {formError && (
                    <p className="text-xs text-destructive flex items-start gap-1.5 rounded-lg border border-destructive/30 bg-destructive/10 p-2.5" role="alert">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>{formError}</span>
                    </p>
                  )}

                  <DialogFooter>
                    <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
                      Cancel
                    </Button>
                    <Button
                      type="button"
                      onClick={handleBulkSubmit}
                      disabled={submitting || validBulkRows.length === 0 || invalidBulkRows.length > 0}
                    >
                      {submitting && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                      Provision {validBulkRows.length || ''} Gladiator{validBulkRows.length === 1 ? '' : 's'}
                    </Button>
                  </DialogFooter>
                </TabsContent>
              )}
            </Tabs>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
