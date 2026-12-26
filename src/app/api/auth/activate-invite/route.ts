import { NextRequest, NextResponse } from 'next/server';
import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS } from '@/lib/constants';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { enforceRateLimit, getClientIp, Limits } from '@/lib/rate-limiter';
import { validatePasswordStrength } from '@/lib/password-policy';
import { logSecurityEventThrottled } from '@/lib/security-log';
import { auditService } from '@/services/audit.service';
import { notificationService } from '@/services/notification.service';

export const runtime = 'nodejs';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function releaseInviteSlot(inviteRef: FirebaseFirestore.DocumentReference, db: FirebaseFirestore.Firestore) {
  await db
    .runTransaction(async (tx) => {
      const snap = await tx.get(inviteRef);
      if (!snap.exists) return;
      const used = Number(snap.data()?.usedCount ?? 0);
      if (Number.isFinite(used) && used > 0) {
        tx.update(inviteRef, { usedCount: used - 1 });
      }
    })
    .catch(() => {});
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const ip = getClientIp(req);
    const rl = await enforceRateLimit(`invite:activate:${ip}`, Limits.SIGNUP_PER_IP, {
      actor: ip,
      target: 'invite:activate',
    });
    if (rl) return rl;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body.' }, { status: 400 });
    }

    const rawCode = typeof body.code === 'string' ? body.code : '';
    const code = rawCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (code.length < 4 || code.length > 16) {
      return NextResponse.json({ error: 'Enter a valid invite code.' }, { status: 400 });
    }
    if (name.length < 2) {
      return NextResponse.json({ error: 'Enter your full name.' }, { status: 400 });
    }
    const emailParts = email.split('@');
    if (!EMAIL_REGEX.test(email) || emailParts.length !== 2) {
      return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 });
    }
    const emailDomain = emailParts[1];

    const pwCheck = validatePasswordStrength(password);
    if (!pwCheck.valid) {
      return NextResponse.json({ error: pwCheck.errors?.[0] || 'Choose a stronger password.' }, { status: 400 });
    }

    const db = getAdminDb();
    const inviteRef = db.collection(COLLECTIONS.INVITE_CODES).doc(code);
    const now = Date.now();

    let reserved: { institutionDomain: string | null; createdBy: string; label: string };
    try {
      reserved = await db.runTransaction(async (tx) => {
        const snap = await tx.get(inviteRef);
        if (!snap.exists) {
          throw new Error('INVITE_NOT_FOUND');
        }
        const data = snap.data() ?? {};
        if (data.revoked === true) {
          throw new Error('INVITE_REVOKED');
        }
        // Fail closed if expiresAt is missing, non-numeric, or elapsed.
        if (typeof data.expiresAt !== 'number' || !Number.isFinite(data.expiresAt) || data.expiresAt <= now) {
          throw new Error('INVITE_EXPIRED');
        }
        const maxUses = Number(data.maxUses ?? 0);
        const usedCount = Number(data.usedCount ?? 0);
        if (!Number.isFinite(maxUses) || maxUses <= 0 || !Number.isFinite(usedCount) || usedCount >= maxUses) {
          throw new Error('INVITE_EXHAUSTED');
        }
        const institutionDomain =
          typeof data.institutionDomain === 'string' && data.institutionDomain.trim()
            ? data.institutionDomain.trim().toLowerCase()
            : null;
        if (institutionDomain && emailDomain !== institutionDomain) {
          throw new Error(`INVITE_DOMAIN:${institutionDomain}`);
        }
        tx.update(inviteRef, {
          usedCount: usedCount + 1,
          lastUsedAt: now,
        });
        return {
          institutionDomain,
          createdBy: String(data.createdBy ?? ''),
          label: String(data.label ?? 'Class Invite'),
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg === 'INVITE_NOT_FOUND') {
        logSecurityEventThrottled(`invite_invalid:${ip}`, {
          event: 'security_violation',
          actor: ip,
          target: 'invite_codes',
          detail: 'invite_code_not_found',
          metadata: { emailDomain },
        });
        return NextResponse.json({ error: 'Invite code not found.' }, { status: 404 });
      }
      if (msg === 'INVITE_REVOKED') {
        logSecurityEventThrottled(`invite_revoked:${ip}:${code}`, {
          event: 'security_violation',
          actor: ip,
          target: code,
          detail: 'invite_code_revoked',
        });
        return NextResponse.json({ error: 'This invite code has been revoked.' }, { status: 403 });
      }
      if (msg === 'INVITE_EXPIRED') return NextResponse.json({ error: 'This invite code has expired.' }, { status: 403 });
      if (msg === 'INVITE_EXHAUSTED') return NextResponse.json({ error: 'This invite code has reached its usage limit.' }, { status: 403 });
      if (msg.startsWith('INVITE_DOMAIN:')) {
        const dom = msg.slice('INVITE_DOMAIN:'.length);
        logSecurityEventThrottled(`invite_domain:${ip}:${code}`, {
          event: 'security_violation',
          actor: ip,
          target: code,
          detail: `invite_domain_mismatch:${emailDomain}`,
        });
        return NextResponse.json({ error: `Use your @${dom} email address for this invite code.` }, { status: 403 });
      }
      return NextResponse.json({ error: 'Unable to verify invite code.' }, { status: 500 });
    }

    let uid: string;
    try {
      const record = await getAdminAuth().createUser({
        email,
        password,
        displayName: name,
      });
      uid = record.uid;
    } catch (err) {
      await releaseInviteSlot(inviteRef, db);
      const codeErr = (err as { code?: string; message?: string })?.code || '';
      const messageErr = (err as { message?: string })?.message || '';
      if (codeErr === 'auth/email-already-exists' || messageErr.includes('EMAIL_EXISTS')) {
        return NextResponse.json({ error: 'An account with this email already exists. Sign in instead.' }, { status: 409 });
      }
      return NextResponse.json({ error: 'Unable to create account.' }, { status: 500 });
    }

    try {
      await getAdminAuth().setCustomUserClaims(uid, { role: 'gladiator' });
      await db.collection(COLLECTIONS.USERS).doc(uid).set({
        email,
        name,
        role: 'gladiator',
        avatar: '⚔️',
        disabled: false,
        mustChangePassword: false,
        onboarding_complete: true,
        institution_domain: reserved.institutionDomain,
        invitedBy: reserved.createdBy || null,
        inviteCode: code,
        createdAt: now,
      });
    } catch {
      await getAdminAuth().deleteUser(uid).catch(() => {});
      await releaseInviteSlot(inviteRef, db);
      return NextResponse.json({ error: 'Unable to complete account setup.' }, { status: 500 });
    }

    await auditService.record({
      timestamp: now,
      actor: uid,
      actorRole: 'gladiator',
      action: 'invite_code_redeemed',
      target: code,
      metadata: { email, label: reserved.label, institutionDomain: reserved.institutionDomain },
    }).catch(() => {});

    if (reserved.createdBy) {
      await notificationService.create({
        type: 'gladiator_registration',
        title: 'Student Joined via Invite',
        description: `${name} (${email}) activated code ${code} (${reserved.label}).`,
        createdAt: now,
        userId: reserved.createdBy,
        link: '/commander/dashboard',
        metadata: { studentUid: uid, inviteCode: code },
      }).catch(() => {});
    }

    return NextResponse.json({ success: true, email, name }, { status: 201 });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    console.error('[ActivateInvite POST] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Unable to activate invite code.' }, { status: 500 });
  }
}
