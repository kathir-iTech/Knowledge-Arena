import { NextRequest, NextResponse } from 'next/server';
import type { WriteResult } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithRole, markUidRevokedInCache } from '@/lib/verify-auth';
import { getAdminAuth, getAdminDb } from '@/lib/firebase-admin';
import { rateLimiter, getClientIp, buildRateLimitHeaders, Limits, enforceRateLimit } from '@/lib/rate-limiter';
import { auditService } from '@/services/audit.service';
import { notificationService } from '@/services/notification.service';
import { validatePasswordStrength } from '@/lib/password-policy';
import { revokeUserTokens } from '@/lib/session-cookie';

export const runtime = 'nodejs';

async function authenticateExecutive(req: NextRequest) {
  try {
    return await verifyFirebaseTokenWithRole(req, 'executive');
  } catch {
    return null;
  }
}

export async function POST(req: NextRequest) {
  try {
    const ip = getClientIp(req);
    const rl = await rateLimiter.check(`admin:${ip}`, Limits.ADMIN_WRITE_PER_IP);
    if (!rl.allowed) {
      return NextResponse.json({ error: Limits.ADMIN_WRITE_PER_IP.message }, { status: 429, headers: buildRateLimitHeaders(rl) });
    }

    const auth = await authenticateExecutive(req);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { email, password, displayName, institution_domain, institutionDomain } = await req.json();
    // institution_domain: per-Commander allowed gladiator email domain (e.g. psgitech.ac.in).
    // Blank/null = open (no restriction) — fail-open is safer than failing closed. Default new commanders to psgitech.ac.in.
    let rawInstDomain = (institution_domain ?? institutionDomain ?? 'psgitech.ac.in') as string | null;
    if (typeof rawInstDomain === 'string') rawInstDomain = rawInstDomain.trim().toLowerCase();
    else rawInstDomain = null;
    // Normalize blank to null (open) but keep explicit empty as open; validate if non-empty.
    if (rawInstDomain === '') rawInstDomain = null;
    if (rawInstDomain && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(rawInstDomain)) {
      return NextResponse.json({ error: 'Invalid institution_domain. Use a domain like psgitech.ac.in or leave blank for open.' }, { status: 400 });
    }
    const institutionDomainToStore = rawInstDomain || null; // null = open

    if (!email || !password) {
      return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }

    if (!email.includes('@') || !email.includes('.')) {
      return NextResponse.json({ error: 'Invalid email format. Use a valid email address or a username (will be converted to email format).' }, { status: 400 });
    }

    const passwordCheck = validatePasswordStrength(password);
    if (!passwordCheck.valid) {
      return NextResponse.json({ error: passwordCheck.errors.join(' ') }, { status: 400 });
    }

    const userRecord = await getAdminAuth().createUser({
      email,
      password,
      displayName: displayName || email.split('@')[0],
    });
    await getAdminAuth().setCustomUserClaims(userRecord.uid, { role: 'commander' });

    try {
      await getAdminDb().collection('users').doc(userRecord.uid).set({
        email,
        displayName: displayName || email.split('@')[0],
        role: 'commander',
        institution_domain: institutionDomainToStore, // per-Commander domain (Part 5A)
        createdAt: Date.now(),
        createdBy: auth.uid,
        disabled: false,
      });

      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: 'commander_created',
        target: userRecord.uid,
        metadata: { email, displayName: displayName || email.split('@')[0] },
      });
      await notificationService.create({
        type: 'commander_request',
        title: 'Commander Created',
        description: `${displayName || email.split('@')[0]} has been added as a commander.`,
        createdAt: Date.now(),
        userId: auth.uid,
        link: '/executive/commanders',
        metadata: { commanderId: userRecord.uid },
      });
    } catch (firestoreErr) {
      console.error('[AdminUsers][POST] Firestore write failed, cleaning up Auth user', firestoreErr);
      await getAdminAuth().deleteUser(userRecord.uid).catch(() => {});
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }

    return NextResponse.json({
      uid: userRecord.uid,
      email: userRecord.email,
      displayName: userRecord.displayName,
    });
  } catch (err) {
    const e = err as { message?: string; name?: string; code?: string };
    const message = e?.message || 'Failed to create user';
    console.error('[AdminUsers][POST] Error:', e?.name, e?.code);
    if (message.includes('EMAIL_EXISTS')) {
      return NextResponse.json({ error: 'A user with this email already exists' }, { status: 409 });
    }
    if (message.includes('WEAK_PASSWORD') || message.includes('password')) {
      return NextResponse.json({ error: 'Password is too weak. Use at least 6 characters.' }, { status: 400 });
    }
    if (message.includes('INVALID_EMAIL') || message.includes('invalid email')) {
      return NextResponse.json({ error: 'Invalid email format. Use a valid email address.' }, { status: 400 });
    }
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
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
      institution_domain: string | null; // Part 5A
      disabled: boolean;
      createdAt: number | null;
      // Enrichment added below for commander / gladiator views.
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
        institution_domain: data.institution_domain ?? null, // Part 5A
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
      await getAdminDb().collection('users').doc(uid).set({ displayName: trimmed }, { merge: true });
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
      const raw = (institution_domain ?? institutionDomain) as string | null;
      let normalized: string | null = null;
      if (raw === null || raw === '') normalized = null; // open
      else if (typeof raw === 'string') {
        const t = raw.trim().toLowerCase();
        if (t === '') normalized = null;
        else {
          if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(t)) {
            return NextResponse.json({ error: 'Invalid institution_domain. Use like psgitech.ac.in or blank for open.' }, { status: 400 });
          }
          normalized = t;
        }
      }
      await getAdminDb().collection('users').doc(uid).set({ institution_domain: normalized }, { merge: true });
      await auditService.record({
        timestamp: Date.now(),
        actor: auth.uid,
        actorRole: 'executive',
        action: 'commander_domain_updated',
        target: uid,
        metadata: { institution_domain: normalized },
      });
      return NextResponse.json({ success: true, uid, institution_domain: normalized });
    }

    return NextResponse.json({ error: 'No valid operation specified' }, { status: 400 });
    } catch (err) {
      const e = err as { name?: string; code?: string };
      console.error('[AdminUsers][PATCH] Error:', e?.name, e?.code);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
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

    // Delete Firebase Auth user
    await getAdminAuth().deleteUser(uid).catch(() => {});

    // For commanders: rename profile to preserve historical data
    if (targetRole === 'commander') {
      await getAdminDb().collection('users').doc(uid).set({
        displayName: 'Deleted Commander',
        email: `deleted_${uid.slice(0, 8)}@knowledgearena.app`,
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
      // For gladiators: hard delete profile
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

    // Cascade cleanup
    const db = getAdminDb();

    // 1. Find and clean up conversations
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

    // 2. Delete notifications owned by the deleted user
    const notifSnap = await db.collection('notifications')
      .where('userId', '==', uid)
      .get();
    if (!notifSnap.empty) {
      const batch = db.batch();
      notifSnap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    // 3. Delete executive_requests where commanderId === uid
    const reqSnap = await db.collection('executive_requests')
      .where('commanderId', '==', uid)
      .get();
    if (!reqSnap.empty) {
      const batch = db.batch();
      reqSnap.docs.forEach(d => batch.delete(d.ref));
      await batch.commit();
    }

    // 4. For gladiators: clean up participant records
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
