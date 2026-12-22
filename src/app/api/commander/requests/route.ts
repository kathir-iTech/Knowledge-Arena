import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithRole } from '@/lib/verify-auth';
import { getAdminDb } from '@/lib/firebase-admin';
import { auditService } from '@/services/audit.service';
import { notificationService } from '@/services/notification.service';
import { validateAttachments } from '@/lib/file-security';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { assertTrustedOrigin } from '@/lib/origin-guard';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'commander');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rateLimitResponse = await enforceRateLimit(`write:${auth.uid}`, Limits.WRITE_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;
    const body = await req.json();
    const { title, type, description, attachments } = body;

    if (!title || !type) {
      return NextResponse.json({ error: 'Title and type are required' }, { status: 400 });
    }

    const validTypes = ['question_bank', 'student_report', 'arena_approval', 'other'];
    if (!validTypes.includes(type)) {
      return NextResponse.json({ error: 'Invalid request type' }, { status: 400 });
    }

    if (attachments) {
      const validation = validateAttachments(attachments);
      if (!validation.valid) {
        return NextResponse.json({ error: validation.error }, { status: 400 });
      }
    }

    const docRef = await getAdminDb().collection('executive_requests').add({
      title,
      type,
      description: description || '',
      status: 'pending',
      commanderId: auth.uid,
      commanderEmail: auth.email,
      createdAt: Date.now(),
      handledAt: null,
      handledBy: null,
      executiveComment: null,
      attachments: attachments || [],
      replyAttachments: [],
    });

    await auditService.record({
      timestamp: Date.now(),
      actor: auth.uid,
      actorRole: 'commander',
      action: 'request_created',
      target: docRef.id,
      metadata: { title, type },
    });
    await notificationService.create({
      type: 'commander_request',
      title: 'New Commander Request',
      description: `${title} (${type})`,
      createdAt: Date.now(),
      userId: auth.uid,
      link: '/executive/requests',
      metadata: { requestId: docRef.id, type },
    });

    return NextResponse.json({ id: docRef.id, success: true });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[CommanderRequests POST] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyFirebaseTokenWithRole(req, 'commander');
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rl = await enforceRateLimit(`commander:requests:read:${auth.uid}`, Limits.READ_PER_USER);
    if (rl) return rl;
    const snapshot = await getAdminDb()
      .collection('executive_requests')
      .where('commanderId', '==', auth.uid)
      .orderBy('createdAt', 'desc')
      .get();

    const requests = snapshot.docs.map(doc => ({
      id: doc.id,
      ...doc.data(),
    }));

    return NextResponse.json({ requests });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[CommanderRequests GET] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
