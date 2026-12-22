import { randomInt } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import type { WriteResult } from 'firebase-admin/firestore';
import {
  verifyFirebaseTokenWithAnyRole,
  verifyFirebaseTokenWithRole,
  markUidRevokedInCache,
} from '@/lib/verify-auth';
import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import { rateLimiter, getClientIp, buildRateLimitHeaders, Limits, enforceRateLimit } from '@/lib/rate-limiter';
import { auditService } from '@/services/audit.service';
import { notificationService } from '@/services/notification.service';
import { validatePasswordStrength } from '@/lib/password-policy';
import { revokeUserTokens } from '@/lib/session-cookie';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

type ProvisionableRole = 'commander' | 'gladiator';

const MAX_BULK_PROVISION = 100;
const DOMAIN_REGEX = /^[a-z0-9.-]+\.[a-z]{2,}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const TEMP_LOWER = 'abcdefghjkmnpqrstuvwxyz';
const TEMP_UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const TEMP_DIGIT = '23456789';
const TEMP_SPECIAL = '!@#$%&*';
const TEMP_ALL = TEMP_LOWER + TEMP_UPPER + TEMP_DIGIT + TEMP_SPECIAL;

function generateStrongTempPassword(length = 12): string {
  const chars = [
    TEMP_LOWER[randomInt(TEMP_LOWER.length)],
    TEMP_UPPER[randomInt(TEMP_UPPER.length)],
    TEMP_DIGIT[randomInt(TEMP_DIGIT.length)],
    TEMP_SPECIAL[randomInt(TEMP_SPECIAL.length)],
  ];
  for (let i = chars.length; i < length; i++) {
    chars.push(TEMP_ALL[randomInt(TEMP_ALL.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join('');
}

function normalizeInstitutionDomain(raw: unknown): { valid: boolean; value: string | null; error?: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { valid: true, value: null };
  }
  if (typeof raw !== 'string') {
    return {
      valid: false,
      value: null,
      error: 'Invalid institution_domain. Use a domain like psgitech.ac.in or leave blank for open.',
    };
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return { valid: true, value: null };
  }
  if (!DOMAIN_REGEX.test(trimmed)) {
    return {
      valid: false,
      value: null,
      error: 'Invalid institution_domain. Use a domain like psgitech.ac.in or leave blank for open.',
    };
  }
  return { valid: true, value: trimmed };
}

function mapFirebaseCreateError(err: unknown): { status: number; message: string } {
  const e = err as { message?: string; code?: string };
  const code = e?.code || '';
  const message = e?.message || '';
  if (code === 'auth/email-already-exists' || message.includes('EMAIL_EXISTS')) {
    return { status: 409, message: 'A user with this email already exists' };
  }
  if (code === 'auth/invalid-password' || message.includes('WEAK_PASSWORD') || message.includes('password')) {
    return { status: 400, message: 'Password does not meet security requirements.' };
  }
  if (code === 'auth/invalid-email' || message.includes('INVALID_EMAIL') || message.includes('invalid email')) {
    return { status: 400, message: 'Invalid email format. Use a valid email address.' };
  }
  return { status: 500, message: 'Internal server error' };
}

async function authenticateExecutive(req: NextRequest) {
  try {
    return await verifyFirebaseTokenWithRole(req, 'executive');
  } catch {
    return null;
  }
}

async function authenticateProvisioner(req: NextRequest) {
  try {
    return await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
  } catch {
    return null;
  }
}

interface ProvisionedUserResult {
  uid: string;
  email: string;
  displayName: string;
  role: ProvisionableRole;
  institution_domain: string | null;
  mustChangePassword: boolean;
  password?: string;
}

interface ProvisionUserInput {
  actorUid: string;
  actorRole: 'executive' | 'commander';
  targetRole: ProvisionableRole;
  email: string;
  displayName: string;
  password: string;
  passwordGenerated: boolean;
  mustChangePassword: boolean;
  institutionDomain: string | null;
  recordSideEffects: boolean;
}

async function provisionUserAccount(input: ProvisionUserInput): Promise<ProvisionedUserResult> {
  const authApi = getAdminAuth();
  const db = getAdminDb();

  const userRecord = await authApi.createUser({
    email: input.email,
    password: input.password,
    displayName: input.displayName,
  });

  try {
    await authApi.setCustomUserClaims(userRecord.uid, { role: input.targetRole });
    await db.collection('users').doc(userRecord.uid).set({
      email: input.email,
      name: input.displayName,
      displayName: input.displayName,
      avatar: input.targetRole === 'commander' ? '🎖️' : '⚔️',
      role: input.targetRole,
      institution_domain: input.institutionDomain,
      mustChangePassword: input.mustChangePassword,
      createdAt: Date.now(),
      createdBy: input.actorUid,
      disabled: false,
    });

    if (input.recordSideEffects) {
      await auditService.record({
        timestamp: Date.now(),
        actor: input.actorUid,
        actorRole: input.actorRole,
        action: input.targetRole === 'commander' ? 'commander_created' : 'gladiator_created',
        target: userRecord.uid,
        metadata: {
          email: input.email,
          displayName: input.displayName,
          role: input.targetRole,
          institution_domain: input.institutionDomain,
        },
      });
      if (input.targetRole === 'commander') {
        await notificationService.create({
          type: 'commander_request',
          title: 'Commander Created',
          description: `${input.displayName} has been added as a commander.`,
          createdAt: Date.now(),
          userId: input.actorUid,
          link: '/executive/commanders',
          metadata: { commanderId: userRecord.uid },
        });
      }
    }
  } catch (err) {
    console.error('[AdminUsers][POST] Firestore/claims setup failed, cleaning up Auth user', err);
    await authApi.deleteUser(userRecord.uid).catch(() => {});
    throw err;
  }

  return {
    uid: userRecord.uid,
    email: userRecord.email || input.email,
    displayName: userRecord.displayName || input.displayName,
    role: input.targetRole,
    institution_domain: input.institutionDomain,
    mustChangePassword: input.mustChangePassword,
    ...(input.passwordGenerated ? { password: input.password } : {}),
  };
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const ip = getClientIp(req);
    const rl = await rateLimiter.check(`admin:${ip}`, Limits.ADMIN_WRITE_PER_IP);
    if (!rl.allowed) {
      return NextResponse.json({ error: Limits.ADMIN_WRITE_PER_IP.message }, { status: 429, headers: buildRateLimitHeaders(rl) });
    }

    const auth = await authenticateProvisioner(req);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const rawBody = body as Record<string, unknown>;
    const actorRole = auth.role as 'executive' | 'commander';
    const isCommanderActor = actorRole === 'commander';

    // Default role remains 'commander' for backwards compatibility with existing callers.
    const rawRole = rawBody.role === undefined ? 'commander' : rawBody.role;
    if (isCommanderActor && rawRole !== 'gladiator') {
      return NextResponse.json({ error: 'Commanders can only provision gladiator accounts.' }, { status: 403 });
    }
    if (rawRole !== 'commander' && rawRole !== 'gladiator') {
      return NextResponse.json({ error: 'Invalid role. Must be commander or gladiator.' }, { status: 400 });
    }
    const targetRole: ProvisionableRole = rawRole;

    // Resolve authoritative institution_domain:
    // - Commanders are strictly locked to their own profile's institution_domain.
    // - Executives default commanders to 'psgitech.ac.in' (legacy compat) and gladiators to null unless specified.
    let institutionDomainToStore: string | null = null;
    if (isCommanderActor) {
      const cmdSnap = await getAdminDb().collection('users').doc(auth.uid).get();
      if (!cmdSnap.exists) {
        return NextResponse.json({ error: 'Commander profile not found.' }, { status: 403 });
      }
      const parsedCmdDomain = normalizeInstitutionDomain(cmdSnap.data()?.institution_domain);
      institutionDomainToStore = parsedCmdDomain.valid ? parsedCmdDomain.value : null;
    } else {
      const hasExplicitDomain =
        rawBody.institution_domain !== undefined || rawBody.institutionDomain !== undefined;
      const candidateDomain = hasExplicitDomain
        ? (rawBody.institution_domain ?? rawBody.institutionDomain)
        : (targetRole === 'commander' ? 'psgitech.ac.in' : null);
      const parsedDomain = normalizeInstitutionDomain(candidateDomain);
      if (!parsedDomain.valid) {
        return NextResponse.json({ error: parsedDomain.error }, { status: 400 });
      }
      institutionDomainToStore = parsedDomain.value;
    }

    const explicitMustChange = typeof rawBody.mustChangePassword === 'boolean' ? rawBody.mustChangePassword : undefined;

    // ── Bulk Gladiator Provisioning ──────────────────────────────────────────
    if (rawBody.users !== undefined) {
      if (targetRole !== 'gladiator') {
        return NextResponse.json({ error: 'Bulk provisioning is only supported for gladiator accounts.' }, { status: 400 });
      }
      if (!Array.isArray(rawBody.users) || rawBody.users.length === 0) {
        return NextResponse.json({ error: 'At least one user is required for bulk provisioning.' }, { status: 400 });
      }
      if (rawBody.users.length > MAX_BULK_PROVISION) {
        return NextResponse.json(
          { error: `Bulk provisioning supports up to ${MAX_BULK_PROVISION} users per request.` },
          { status: 400 }
        );
      }

      const created: ProvisionedUserResult[] = [];
      const failed: Array<{ email: string; displayName?: string; error: string; status?: number }> = [];
      const seenEmails = new Set<string>();

      for (const item of rawBody.users) {
        if (!item || typeof item !== 'object') {
          failed.push({ email: '', error: 'Invalid user entry', status: 400 });
          continue;
        }
        const entry = item as Record<string, unknown>;
        const email = typeof entry.email === 'string' ? entry.email.trim().toLowerCase() : '';
        const rawName = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
        const displayName = rawName || (email.includes('@') ? email.split('@')[0] : 'Gladiator');

        if (!email || !EMAIL_REGEX.test(email)) {
          failed.push({ email, displayName, error: 'Invalid email format.', status: 400 });
          continue;
        }
        if (seenEmails.has(email)) {
          failed.push({ email, displayName, error: 'Duplicate email in batch.', status: 400 });
          continue;
        }
        seenEmails.add(email);

        if (isCommanderActor && institutionDomainToStore) {
          const emailDomain = email.split('@')[1] || '';
          if (emailDomain !== institutionDomainToStore) {
            failed.push({
              email,
              displayName,
              error: `Commanders for @${institutionDomainToStore} can only provision @${institutionDomainToStore} gladiator accounts.`,
              status: 403,
            });
            continue;
          }
        }

        const hasProvidedPassword = entry.password !== undefined;
        let effectivePassword: string;
        let passwordGenerated = false;
        if (hasProvidedPassword) {
          if (typeof entry.password !== 'string') {
            failed.push({ email, displayName, error: 'Password must be a string.', status: 400 });
            continue;
          }
          const check = validatePasswordStrength(entry.password);
          if (!check.valid) {
            failed.push({ email, displayName, error: check.errors.join(' '), status: 400 });
            continue;
          }
          effectivePassword = entry.password;
        } else {
          effectivePassword = generateStrongTempPassword();
          passwordGenerated = true;
        }

        const mustChangePassword = explicitMustChange ?? passwordGenerated;
        try {
          const provisioned = await provisionUserAccount({
            actorUid: auth.uid,
            actorRole,
            targetRole: 'gladiator',
            email,
            displayName,
            password: effectivePassword,
            passwordGenerated,
            mustChangePassword,
            institutionDomain: institutionDomainToStore,
            recordSideEffects: false,
          });
          created.push(provisioned);
        } catch (err) {
          const mapped = mapFirebaseCreateError(err);
          failed.push({ email, displayName, error: mapped.message, status: mapped.status });
        }
      }

      if (created.length > 0) {
        await auditService.record({
          timestamp: Date.now(),
          actor: auth.uid,
          actorRole,
          action: 'gladiators_bulk_created',
          target: 'bulk',
          metadata: {
            createdCount: created.length,
            failedCount: failed.length,
            institution_domain: institutionDomainToStore,
          },
        });
      }

      const strippedFailed = failed.map(({ email, displayName, error }) => ({
        email,
        ...(displayName ? { displayName } : {}),
        error,
      }));

      if (created.length === 0 && failed.length > 0) {
        const firstStatus = failed[0]?.status ?? 400;
        const status = failed.some(f => f.status === 403)
          ? 403
          : failed.every(f => f.status === 409)
            ? 409
            : firstStatus;
        return NextResponse.json(
          {
            error: failed[0].error,
            created: [],
            failed: strippedFailed,
            summary: { requested: rawBody.users.length, created: 0, failed: strippedFailed.length },
          },
          { status }
        );
      }

      return NextResponse.json({
        created,
        failed: strippedFailed,
        summary: {
          requested: rawBody.users.length,
          created: created.length,
          failed: strippedFailed.length,
        },
      });
    }

    // ── Single User Provisioning ─────────────────────────────────────────────
    const email = typeof rawBody.email === 'string' ? rawBody.email.trim().toLowerCase() : '';
    const rawDisplayName = typeof rawBody.displayName === 'string' ? rawBody.displayName.trim() : '';
    const hasPasswordField = rawBody.password !== undefined;

    if (!email || (targetRole === 'commander' && !rawBody.password)) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }
    if (!EMAIL_REGEX.test(email)) {
      return NextResponse.json(
        { error: 'Invalid email format. Use a valid email address or a username (will be converted to email format).' },
        { status: 400 }
      );
    }

    if (isCommanderActor && institutionDomainToStore) {
      const emailDomain = email.split('@')[1] || '';
      if (emailDomain !== institutionDomainToStore) {
        return NextResponse.json(
          { error: `Commanders for @${institutionDomainToStore} can only provision @${institutionDomainToStore} gladiator accounts.` },
          { status: 403 }
        );
      }
    }

    let effectivePassword: string;
    let passwordGenerated = false;
    if (targetRole === 'gladiator' && !hasPasswordField) {
      effectivePassword = generateStrongTempPassword();
      passwordGenerated = true;
    } else {
      if (typeof rawBody.password !== 'string') {
        return NextResponse.json({ error: 'Password must be a string.' }, { status: 400 });
      }
      const passwordCheck = validatePasswordStrength(rawBody.password);
      if (!passwordCheck.valid) {
        return NextResponse.json({ error: passwordCheck.errors.join(' ') }, { status: 400 });
      }
      effectivePassword = rawBody.password;
    }

    const displayName = rawDisplayName || email.split('@')[0];
    const mustChangePassword = explicitMustChange ?? passwordGenerated;

    const provisioned = await provisionUserAccount({
      actorUid: auth.uid,
      actorRole,
      targetRole,
      email,
      displayName,
      password: effectivePassword,
      passwordGenerated,
      mustChangePassword,
      institutionDomain: institutionDomainToStore,
      recordSideEffects: true,
    });

    return NextResponse.json(provisioned);
  } catch (err) {
    const e = err as { message?: string; name?: string; code?: string };
    console.error('[AdminUsers][POST] Error:', e?.name, e?.code);
    const mapped = mapFirebaseCreateError(err);
    return NextResponse.json({ error: mapped.message }, { status: mapped.status });
  }
}

export async function GET(req: NextRequest) {
  try {
    const auth = await authenticateExecutive(req);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`admin:read:${auth.uid}`, Limits.READ_PER_USER, {
      actor: auth.uid,
      actorRole: 'executive',
      target: 'admin/users',
    });
    if (rl) return rl;

    const { searchParams } = new URL(req.url);
    const role = searchParams.get('role') || 'commander';

    if (!['commander', 'gladiator', 'executive'].includes(role)) {
      return NextResponse.json({ error: 'Invalid role filter' }, { status: 400 });
    }

    let snapshot;
    try {
      snapshot = await getAdminDb()
        .collection('users')
        .where('role', '==', role)
        .get();
    } catch (queryErr) {
      const e = queryErr as { name?: string; code?: string };
      console.error('[AdminUsers][GET] Firestore query failed:', e?.name, e?.code);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }

    type AdminUserRow = {
      uid: string;
      email: string | null;
      displayName: string | null;
      role: string;
      institution_domain: string | null;
      disabled: boolean;
      createdAt: number | null;
      arenaCount?: number;
      lastActive?: number | null;
      totalBattles?: number;
      avgScore?: number;
    };
    const users: AdminUserRow[] = snapshot.docs
      .filter(doc => !doc.data().deleted)
      .map(doc => {
        const data = doc.data();
        return {
          uid: doc.id,
          email: data.email || null,
          displayName: data.displayName || data.name || null,
          role: data.role || role,
          institution_domain: data.institution_domain ?? null,
          disabled: typeof data.disabled === 'boolean' ? data.disabled : false,
          createdAt: data.createdAt || null,
        };
      });

    users.sort((a, b) => {
      if (!a.createdAt || !b.createdAt) return a.createdAt ? -1 : b.createdAt ? 1 : 0;
      return b.createdAt - a.createdAt;
    });

    const enriched = users.map(u => ({ ...u }));

    if (role === 'commander' && users.length > 0) {
      try {
        const uids = users.map(u => u.uid);

        const arenaCounts: Record<string, number> = {};
        const lastActiveMap: Record<string, number | null> = {};

        for (let i = 0; i < uids.length; i += 10) {
          const chunk = uids.slice(i, i + 10);
          try {
            const quizzesSnap = await getAdminDb()
              .collection('quizzes')
              .where('created_by', 'in', chunk)
              .get();
            for (const qDoc of quizzesSnap.docs) {
              const qData = qDoc.data();
              const creator = qData.created_by;
              if (creator) {
                arenaCounts[creator] = (arenaCounts[creator] || 0) + 1;
                if (qData.created_at && (!lastActiveMap[creator] || qData.created_at > lastActiveMap[creator]!)) {
                  lastActiveMap[creator] = qData.created_at;
                }
              }
            }
          } catch {
            // chunk failed — skip silently
          }
        }

        for (const u of enriched) {
          u.arenaCount = arenaCounts[u.uid] || 0;
          u.lastActive = lastActiveMap[u.uid] || null;
        }
      } catch (enrichErr) {
        const e = enrichErr as { name?: string; code?: string };
        console.error('[AdminUsers][GET] Commander enrichment failed:', e?.name, e?.code);
      }
    }

    if (role === 'gladiator' && users.length > 0) {
      try {
        const uids = users.map(u => u.uid);

        const battleCounts: Record<string, number> = {};
        const scoreSums: Record<string, number> = {};

        for (let i = 0; i < uids.length; i += 10) {
          const chunk = uids.slice(i, i + 10);
          try {
            const partSnapshot = await getAdminDb()
              .collectionGroup('participants')
              .where('user_id', 'in', chunk)
              .get();
            for (const pDoc of partSnapshot.docs) {
              const pData = pDoc.data();
              const userId = pData.user_id;
              if (userId) {
                battleCounts[userId] = (battleCounts[userId] || 0) + 1;
                scoreSums[userId] = (scoreSums[userId] || 0) + (pData.score || 0);
              }
            }
          } catch {
            // chunk failed — skip silently
          }
        }

        for (const u of enriched) {
          u.totalBattles = battleCounts[u.uid] || 0;
          const totalScore = scoreSums[u.uid] || 0;
          const totalCount = battleCounts[u.uid] || 0;
          u.avgScore = totalCount > 0 ? Math.round(totalScore / totalCount) : 0;
          u.lastActive = null;
        }
      } catch (enrichErr) {
        const e = enrichErr as { name?: string; code?: string };
        console.error('[AdminUsers][GET] Gladiator enrichment failed:', e?.name, e?.code);
      }
    }

    return NextResponse.json({ users: enriched });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[AdminUsers][GET] Unhandled error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await authenticateExecutive(req);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`admin:patch:${auth.uid}`, Limits.ADMIN_WRITE_PER_IP, {
      actor: auth.uid,
      actorRole: 'executive',
      target: 'admin/users',
    });
    if (rl) return rl;

    const { uid, disabled, password, resetPassword, displayName, role, institution_domain, institutionDomain } = await req.json();

    if (!uid) {
      return NextResponse.json({ error: 'uid is required' }, { status: 400 });
    }

    if (uid === auth.uid) {
      return NextResponse.json({ error: 'Cannot modify your own executive account' }, { status: 403 });
    }

    const targetDoc = await getAdminDb().collection('users').doc(uid).get();
    if (!targetDoc.exists) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }
    if (targetDoc.data()?.role === 'executive') {
      return NextResponse.json({ error: 'Cannot modify executive accounts' }, { status: 403 });
    }

    if (typeof disabled === 'boolean') {
      await getAdminDb().collection('users').doc(uid).set({ disabled }, { merge: true });
      await getAdminAuth().updateUser(uid, { disabled });
      await revokeUserTokens(uid);
      markUidRevokedInCache(uid);
      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: disabled ? 'commander_disabled' : 'commander_enabled',
        target: uid,
        metadata: { disabled },
      });
      await notificationService.create({
        type: disabled ? 'system_warning' : 'gladiator_registration',
        title: disabled ? 'Commander Disabled' : 'Commander Enabled',
        description: `Commander account ${disabled ? 'disabled' : 'enabled'}.`,
        createdAt: Date.now(),
        userId: auth.uid,
        link: '/executive/commanders',
        metadata: { commanderId: uid, disabled },
      });
      return NextResponse.json({ success: true, uid, disabled });
    }

    if (resetPassword) {
      if (password) {
        const passwordCheck = validatePasswordStrength(password);
        if (!passwordCheck.valid) {
          return NextResponse.json({ error: passwordCheck.errors.join(' ') }, { status: 400 });
        }
        await getAdminAuth().updateUser(uid, { password });
        await getAdminDb().collection('users').doc(uid).set(
          { mustChangePassword: true },
          { merge: true }
        );
        await revokeUserTokens(uid);
        markUidRevokedInCache(uid);
        await auditService.record({
          timestamp: Date.now(),
          actor: auth.uid,
          actorRole: 'executive',
          action: 'password_reset',
          target: uid,
        });
        await notificationService.create({
          type: 'operation_failed',
          title: 'Password Reset',
          description: `Password reset for commander account.`,
          createdAt: Date.now(),
          userId: auth.uid,
          link: '/executive/commanders',
          metadata: { commanderId: uid },
        });
        return NextResponse.json({ success: true, uid, passwordReset: true });
      }
      return NextResponse.json({ error: 'Password is required' }, { status: 400 });
    }

    if (displayName && typeof displayName === 'string') {
      const trimmed = displayName.trim();
      if (trimmed.length < 2) {
        return NextResponse.json({ error: 'Display name must be at least 2 characters' }, { status: 400 });
      }
      await getAdminAuth().updateUser(uid, { displayName: trimmed });
      await getAdminDb().collection('users').doc(uid).set({ displayName: trimmed, name: trimmed }, { merge: true });
      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: 'commander_renamed',
        target: uid,
        metadata: { displayName: trimmed },
      });
      await notificationService.create({
        type: 'system_warning',
        title: 'Commander Renamed',
        description: `Commander renamed to ${trimmed}.`,
        createdAt: Date.now(),
        userId: auth.uid,
        link: '/executive/commanders',
        metadata: { commanderId: uid, displayName: trimmed },
      });
      return NextResponse.json({ success: true, uid, displayName: trimmed });
    }

    if (typeof role === 'string' && ['executive', 'commander', 'gladiator'].includes(role)) {
      const targetRole = targetDoc.data()?.role;
      if (targetRole === 'executive') {
        return NextResponse.json({ error: 'Cannot change executive accounts' }, { status: 403 });
      }
      await getAdminAuth().setCustomUserClaims(uid, { role });
      await getAdminDb().collection('users').doc(uid).set({ role }, { merge: true });
      await revokeUserTokens(uid);
      markUidRevokedInCache(uid);
      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: 'role_changed',
        target: uid,
        metadata: { newRole: role },
      });
      return NextResponse.json({ success: true, uid, role });
    }

    if (typeof institution_domain !== 'undefined' || typeof institutionDomain !== 'undefined') {
      const parsed = normalizeInstitutionDomain(institution_domain ?? institutionDomain);
      if (!parsed.valid) {
        return NextResponse.json({ error: parsed.error }, { status: 400 });
      }
      await getAdminDb().collection('users').doc(uid).set({ institution_domain: parsed.value }, { merge: true });
      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: 'commander_domain_updated',
        target: uid,
        metadata: { institution_domain: parsed.value },
      });
      return NextResponse.json({ success: true, uid, institution_domain: parsed.value });
    }

    return NextResponse.json({ error: 'No valid operation specified' }, { status: 400 });
  } catch (err) {
    const e = err as { name?: string; code?: string };
    console.error('[AdminUsers][PATCH] Error:', e?.name, e?.code);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await authenticateExecutive(req);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`admin:delete:${auth.uid}`, Limits.ADMIN_WRITE_PER_IP, {
      actor: auth.uid,
      actorRole: 'executive',
      target: 'admin/users',
    });
    if (rl) return rl;

    const { searchParams } = new URL(req.url);
    let uid = searchParams.get('uid');
    if (!uid) {
      try {
        const body = await req.json();
        uid = body?.uid;
      } catch {}
    }

    if (!uid) {
      return NextResponse.json({ error: 'uid is required' }, { status: 400 });
    }

    if (uid === auth.uid) {
      return NextResponse.json({ error: 'Cannot delete your own executive account' }, { status: 403 });
    }

    const targetDoc = await getAdminDb().collection('users').doc(uid).get();
    if (!targetDoc.exists) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }
    const targetRole = targetDoc.data()?.role;
    if (targetRole === 'executive') {
      return NextResponse.json({ error: 'Cannot delete executive accounts' }, { status: 403 });
    }

    const targetData = targetDoc.data();
    const displayName = targetData?.displayName || targetData?.email || 'Unknown';

    await getAdminAuth().deleteUser(uid).catch(() => {});

    if (targetRole === 'commander') {
      await getAdminDb().collection('users').doc(uid).set({
        displayName: 'Deleted Commander',
        email: `deleted_${uid.slice(0, 8)}@quorena.app`,
        role: 'commander',
        disabled: true,
        deleted: true,
        deletedAt: Date.now(),
        deletedBy: auth.uid,
        originalDisplayName: displayName,
      }, { merge: true });
      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: 'commander_deleted',
        target: uid,
        metadata: { displayName },
      });
      await notificationService.create({
        type: 'system_warning',
        title: 'Commander Deleted',
        description: `${displayName} has been permanently deleted.`,
        createdAt: Date.now(),
        userId: auth.uid,
        link: '/executive/commanders',
        metadata: { commanderId: uid, displayName },
      });
    } else {
      await getAdminDb().collection('users').doc(uid).delete().catch(() => {});
      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: 'gladiator_deleted',
        target: uid,
        metadata: { displayName },
      });
    }

    const db = getAdminDb();

    const convSnap = await db.collection('conversations')
      .where('participants', 'array-contains', uid)
      .get();
    if (!convSnap.empty) {
      for (const convDoc of convSnap.docs) {
        const messagesSnap = await convDoc.ref.collection('messages')
          .select()
          .get();
        if (!messagesSnap.empty) {
          const batches: Array<Promise<WriteResult[]>> = [];
          let batch = db.batch();
          let opCount = 0;
          for (const msgDoc of messagesSnap.docs) {
            batch.delete(msgDoc.ref);
            opCount++;
            if (opCount >= 500) {
              batches.push(batch.commit());
              batch = db.batch();
              opCount = 0;
            }
          }
          if (opCount > 0) batches.push(batch.commit());
          await Promise.all(batches);
        }
        await convDoc.ref.delete();
      }
    }

    const notifSnap = await db.collection('notifications')
      .where('userId', '==', uid)
      .get();
    if (!notifSnap.empty) {
      const batch = db.batch();
      notifSnap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    const reqSnap = await db.collection('executive_requests')
      .where('commanderId', '==', uid)
      .get();
    if (!reqSnap.empty) {
      const batch = db.batch();
      reqSnap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    if (targetRole === 'gladiator') {
      try {
        const partSnap = await db.collectionGroup('participants')
          .where('user_id', '==', uid)
          .get();
        if (!partSnap.empty) {
          const partBatch = db.batch();
          partSnap.docs.forEach(d => partBatch.delete(d.ref));
          await partBatch.commit();
        }
      } catch (e) {
        const qe = e as { name?: string; code?: string };
        console.error('[AdminUsers][DELETE] participant cleanup failed:', qe?.name, qe?.code);
      }

      try {
        const subSnap = await db.collectionGroup('submissions')
          .where('user_id', '==', uid)
          .get();
        if (!subSnap.empty) {
          const subBatch = db.batch();
          subSnap.docs.forEach(d => subBatch.delete(d.ref));
          await subBatch.commit();
        }
      } catch (subErr) {
        const e = subErr as { name?: string; code?: string };
        console.error('[AdminUsers][DELETE] submission cleanup failed:', e?.name, e?.code);
      }
    }

    return NextResponse.json({ success: true, uid });
  } catch (err) {
    const e = err as { name?: string; code?: string };
    console.error('[AdminUsers][DELETE] Error:', e?.name, e?.code);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
