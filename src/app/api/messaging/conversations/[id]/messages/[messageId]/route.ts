import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { getAdminDb } from '@/lib/firebase-admin';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';

export const runtime = 'nodejs';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string; messageId: string }> }) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const isExecutive = auth.role === 'executive';
    const rateLimitResponse = await enforceRateLimit(`msg:${auth.uid}`, Limits.MESSAGE_POST_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const { id, messageId } = await params;
    const db = getAdminDb();

    const convRef = db.collection('conversations').doc(id);
    const conv = await convRef.get();
    if (!conv.exists) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const convData = conv.data()!;
    if (!isExecutive && !convData.participants?.includes(auth.uid)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const msgRef = convRef.collection('messages').doc(messageId);
    const msg = await msgRef.get();
    if (!msg.exists) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    const msgData = msg.data()!;
    if (!isExecutive && msgData.senderId !== auth.uid) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const body = await req.json();
    const { text } = body;
    if (!text || typeof text !== 'string' || text.trim().length === 0) {
      return NextResponse.json({ error: 'Message text is required' }, { status: 400 });
    }

    await msgRef.update({
      text: text.trim(),
      editedAt: Date.now(),
      editedBy: auth.uid,
    });

    return NextResponse.json({ success: true });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Message PATCH] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string; messageId: string }> }) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
    if (!auth) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const isExecutive = auth.role === 'executive';
    const rateLimitResponse = await enforceRateLimit(`msg:${auth.uid}`, Limits.MESSAGE_POST_PER_USER);
    if (rateLimitResponse) return rateLimitResponse;

    const { id, messageId } = await params;
    const db = getAdminDb();

    const convRef = db.collection('conversations').doc(id);
    const conv = await convRef.get();
    if (!conv.exists) {
      return NextResponse.json({ error: 'Conversation not found' }, { status: 404 });
    }

    const convData = conv.data()!;
    if (!isExecutive && !convData.participants?.includes(auth.uid)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const msgRef = convRef.collection('messages').doc(messageId);
    const msg = await msgRef.get();
    if (!msg.exists) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 });
    }

    const msgData = msg.data()!;
    if (!isExecutive && msgData.senderId !== auth.uid) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    await msgRef.delete();

    return NextResponse.json({ success: true });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Message DELETE] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
