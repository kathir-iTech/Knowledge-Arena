import { randomInt } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { COLLECTIONS } from '@/lib/constants';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { auditService } from '@/services/audit.service';

export const runtime = 'nodejs';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DOMAIN_REGEX = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return fallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

function isAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  return (
    e.code === 6 ||
    e.code === 'ALREADY_EXISTS' ||
    e.code === 'already-exists' ||
    (typeof e.message === 'string' && /ALREADY_EXISTS|already exists/i.test(e.message))
  );
}

function generateInviteCode(length = 8): string {
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ALPHABET[randomInt(ALPHABET.length)];
  }
  return out;
}

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`invites:read:${auth.uid}`, Limits.READ_PER_USER);
    if (rl) return rl;

    const db = getAdminDb();
    const baseQuery = auth.role === 'executive'
      ? db.collection(COLLECTIONS.INVITE_CODES).orderBy('createdAt', 'desc').limit(100)
      : db.collection(COLLECTIONS.INVITE_CODES).where('createdBy', '==', auth.uid).limit(100);

    const snap = await baseQuery.get().catch(() =>
      auth.role === 'executive'
        ? db.collection(COLLECTIONS.INVITE_CODES).limit(100).get()
        : db.collection(COLLECTIONS.INVITE_CODES).where('createdBy', '==', auth.uid).limit(100).get()
    );

    const invites = snap.docs
      .map((d) => {
        const data = d.data() ?? {};
        return {
          code: d.id,
          label: String(data.label ?? 'Class Invite'),
          institutionDomain: typeof data.institutionDomain === 'string' ? data.institutionDomain : null,
          maxUses: Number(data.maxUses ?? 50),
          usedCount: Number(data.usedCount ?? 0),
          expiresAt: Number(data.expiresAt ?? 0),
          revoked: data.revoked === true,
          createdBy: String(data.createdBy ?? ''),
          createdByRole: String(data.createdByRole ?? 'commander'),
          createdAt: Number(data.createdAt ?? 0),
        };
      })
      .sort((a, b) => b.createdAt - a.createdAt);

    return NextResponse.json({ invites });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    console.error('[CommanderInvites GET] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`invites:create:${auth.uid}`, Limits.WRITE_PER_USER, {
      actor: auth.uid,
      actorRole: auth.role,
      target: 'invite_codes',
    });
    if (rl) return rl;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }

    const label = typeof body.label === 'string' && body.label.trim()
      ? body.label.trim().slice(0, 80)
      : 'Class Invite';
    const maxUses = parseBoundedInt(body.maxUses, 50, 1, 500);
    const expiresInHours = parseBoundedInt(body.expiresInHours, 168, 1, 720);

    const db = getAdminDb();
    let institutionDomain: string | null = null;
    if (auth.role === 'commander') {
      const userSnap = await db.collection(COLLECTIONS.USERS).doc(auth.uid).get();
      const rawDom = userSnap.data()?.institution_domain;
      institutionDomain = typeof rawDom === 'string' && rawDom.trim() ? rawDom.trim().toLowerCase() : null;
    } else {
      const rawDom = body.institutionDomain;
      if (typeof rawDom === 'string' && rawDom.trim()) {
        const normalized = rawDom.trim().toLowerCase();
        if (!DOMAIN_REGEX.test(normalized)) {
          return NextResponse.json({ error: 'Invalid email domain (example: psgitech.ac.in).' }, { status: 400 });
        }
        institutionDomain = normalized;
      }
    }

    const now = Date.now();
    let invite: {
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
    } | null = null;

    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = generateInviteCode(8);
      const docData = {
        code: candidate,
        label,
        institutionDomain,
        maxUses,
        usedCount: 0,
        expiresAt: now + expiresInHours * 60 * 60 * 1000,
        revoked: false,
        createdBy: auth.uid,
        createdByRole: auth.role,
        createdAt: now,
      };
      try {
        await db.collection(COLLECTIONS.INVITE_CODES).doc(candidate).create(docData);
        invite = docData;
        break;
      } catch (err) {
        if (!isAlreadyExistsError(err)) throw err;
      }
    }
    if (!invite) {
      return NextResponse.json({ error: 'Could not allocate unique invite code. Please retry.' }, { status: 500 });
    }

    await auditService.record({
      timestamp: now,
      actor: auth.uid,
      actorRole: auth.role,
      action: 'invite_code_created',
      target: invite.code,
      metadata: { label, maxUses, expiresInHours, institutionDomain },
    }).catch(() => {});

    return NextResponse.json({ invite }, { status: 201 });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    console.error('[CommanderInvites POST] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`invites:delete:${auth.uid}`, Limits.WRITE_PER_USER, {
      actor: auth.uid,
      actorRole: auth.role,
      target: 'invite_codes',
    });
    if (rl) return rl;

    const rawCode = req.nextUrl.searchParams.get('code') || '';
    const code = rawCode.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    if (!code || code.length < 4 || code.length > 16) {
      return NextResponse.json({ error: 'Invalid invite code.' }, { status: 400 });
    }

    const db = getAdminDb();
    const ref = db.collection(COLLECTIONS.INVITE_CODES).doc(code);
    const snap = await ref.get();
    if (!snap.exists) {
      return NextResponse.json({ error: 'Invite code not found.' }, { status: 404 });
    }
    if (auth.role !== 'executive' && snap.data()?.createdBy !== auth.uid) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    await ref.update({ revoked: true, revokedAt: Date.now(), revokedBy: auth.uid });
    await auditService.record({
      timestamp: Date.now(),
      actor: auth.uid,
      actorRole: auth.role,
      action: 'invite_code_revoked',
      target: code,
    }).catch(() => {});

    return NextResponse.json({ success: true, code });
  } catch (err) {
    const e = err as { name?: string; message?: string };
    console.error('[CommanderInvites DELETE] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
