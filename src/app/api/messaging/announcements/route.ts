import { NextRequest, NextResponse } from 'next/server';
import type { DocumentData } from 'firebase-admin/firestore';
import { verifyFirebaseTokenWithAnyRole, verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { getAdminDb } from '@/lib/firebase-admin';
import { auditService } from '@/services/audit.service';
import { notificationService } from '@/services/notification.service';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';

export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
  if (!auth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const role = auth.role;

  try {
    const snapshot = await getAdminDb().collection('announcements')
      .orderBy('createdAt', 'desc')
      .limit(200)
      .get();
    let announcements: Array<{ id: string } & DocumentData> = snapshot.docs
      .map((doc): { id: string } & DocumentData => ({ id: doc.id, ...doc.data() }));

    if (role === 'commander') {
      announcements = announcements.filter((a) =>
        a.targetRole === 'all_commanders' || (a.targetRole === 'specific' && a.targetId === auth.uid)
      );
    }

    return NextResponse.json({ announcements });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Announcements GET] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const executiveAuth = await verifyFirebaseTokenWithRole(req, 'executive');
  if (!executiveAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const rateLimitResponse = await enforceRateLimit(`msg:${executiveAuth.uid}`, Limits.MESSAGE_POST_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const { text, targetCommanderId } = await req.json();
    if (!text?.trim()) {
      return NextResponse.json({ error: 'Announcement text is required' }, { status: 400 });
    }

    const docRef = getAdminDb().collection('announcements').doc();
    await docRef.set({
      senderId: executiveAuth.uid,
      text: text.trim(),
      targetRole: targetCommanderId ? 'specific' : 'all_commanders',
      targetId: targetCommanderId || null,
      readBy: [],
      createdAt: Date.now(),
    });

    await auditService.record({
      timestamp: Date.now(),
      actor: executiveAuth.uid,
      actorRole: 'executive',
      action: 'announcement_sent',
      target: docRef.id,
      metadata: { targetRole: targetCommanderId ? 'specific' : 'all' },
    });

    if (targetCommanderId) {
      await notificationService.create({
        type: 'new_announcement',
        title: 'Announcement Published',
        description: `${text.trim().slice(0, 80)}${text.trim().length > 80 ? '...' : ''}`,
        createdAt: Date.now(),
        userId: targetCommanderId,
        link: '/commander/messages',
        metadata: { announcementId: docRef.id },
      });
    } else {
      try {
        const commanderSnap = await getAdminDb().collection('users')
          .where('role', '==', 'commander')
          .where('deleted', '==', false)
          .get();
        const batch = getAdminDb().batch();
        for (const cDoc of commanderSnap.docs) {
          if (cDoc.id !== executiveAuth.uid) {
            const nRef = getAdminDb().collection('notifications').doc();
            batch.set(nRef, {
              type: 'new_announcement',
              title: 'New Announcement',
              description: `${text.trim().slice(0, 80)}${text.trim().length > 80 ? '...' : ''}`,
              createdAt: Date.now(),
              userId: cDoc.id,
              read: false,
              link: '/commander/messages',
              metadata: { announcementId: docRef.id },
            });
          }
        }
        await batch.commit();
      } catch (e) {
        console.error('[Announcements POST] Failed to notify commanders:', e);
      }
    }

    return NextResponse.json({ success: true, id: docRef.id });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Announcements POST] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const executiveAuth = await verifyFirebaseTokenWithRole(req, 'executive');
  if (!executiveAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const rateLimitResponse = await enforceRateLimit(`msg:${executiveAuth.uid}`, Limits.MESSAGE_POST_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const { id, text } = await req.json();
    if (!id || !text?.trim()) {
      return NextResponse.json({ error: 'id and text are required' }, { status: 400 });
    }

    const ref = getAdminDb().collection('announcements').doc(id);
    const doc = await ref.get();
    if (!doc.exists) {
      return NextResponse.json({ error: 'Announcement not found' }, { status: 404 });
    }

    const existing = doc.data()!;
    if (existing.senderId !== executiveAuth.uid) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    await ref.update({
      text: text.trim(),
      editedAt: Date.now(),
    });

    await auditService.record({
      timestamp: Date.now(),
      actor: executiveAuth.uid,
      actorRole: 'executive',
      action: 'announcement_edited',
      target: id,
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Announcements PUT] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  const executiveAuth = await verifyFirebaseTokenWithRole(req, 'executive');
  if (!executiveAuth) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const rateLimitResponse = await enforceRateLimit(`msg:${executiveAuth.uid}`, Limits.MESSAGE_POST_PER_USER);
  if (rateLimitResponse) return rateLimitResponse;

  try {
    const { searchParams } = new URL(req.url);
    let id = searchParams.get('id');
    if (!id) {
      try {
        const body = await req.json();
        id = body?.id;
      } catch {}
    }

    if (!id) {
      return NextResponse.json({ error: 'id is required' }, { status: 400 });
    }

    const ref = getAdminDb().collection('announcements').doc(id);
    const doc = await ref.get();
    if (!doc.exists) {
      return NextResponse.json({ error: 'Announcement not found' }, { status: 404 });
    }

    const existing = doc.data()!;
    if (existing.senderId !== executiveAuth.uid) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    await ref.delete();

    await auditService.record({
      timestamp: Date.now(),
      actor: executiveAuth.uid,
      actorRole: 'executive',
      action: 'announcement_deleted',
      target: id,
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Announcements DELETE] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
