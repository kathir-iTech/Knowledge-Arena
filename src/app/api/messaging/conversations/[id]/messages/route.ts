import { NextRequest, NextResponse } from 'next/server';
import { getAdminDb } from '@/lib/firebase-admin';
import { verifyFirebaseTokenWithAnyRole } from '@/lib/verify-auth';
import { assertTrustedOrigin } from '@/lib/origin-guard';
import { enforceRateLimit, Limits } from '@/lib/rate-limiter';
import { auditService } from '@/services/audit.service';
import { notificationService } from '@/services/notification.service';
import { validateAttachments } from '@/lib/file-security';

export const runtime = 'nodejs';

const MAX_MESSAGE_TEXT_LENGTH = 4000;
const SAFE_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

async function verifyParticipant(req: NextRequest, convId: string) {
  if (!convId || !SAFE_DOC_ID_RE.test(convId)) return null;
  const auth = await verifyFirebaseTokenWithAnyRole(req, ['executive', 'commander']);
  if (!auth) return null;

  try {
    const convRef = getAdminDb().collection('conversations').doc(convId);
    const convSnap = await convRef.get();
    if (!convSnap.exists) return null;
    const convData = convSnap.data()!;
    if (!Array.isArray(convData.participants) || !convData.participants.includes(auth.uid)) {
      return null;
    }

    return { auth, role: auth.role, convRef };
  } catch {
    return null;
  }
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id: convId } = await context.params;
    const verified = await verifyParticipant(req, convId);
    if (!verified) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const rateLimitResponse = await enforceRateLimit(
      `messaging:read:${verified.auth.uid}`,
      Limits.READ_PER_USER,
      { actor: verified.auth.uid, actorRole: verified.role, target: convId }
    );
    if (rateLimitResponse) return rateLimitResponse;

    const { searchParams } = new URL(req.url);
    const cursor = searchParams.get('cursor');
    const parsedLimit = parseInt(searchParams.get('limit') || '100', 10);
    const limit = Math.min(Math.max(Number.isFinite(parsedLimit) ? parsedLimit : 100, 1), 200);

    let query = verified.convRef.collection('messages')
      .orderBy('timestamp', 'asc')
      .limit(limit);

    if (cursor && SAFE_DOC_ID_RE.test(cursor)) {
      const cursorDoc = await verified.convRef.collection('messages').doc(cursor).get();
      if (cursorDoc.exists) {
        query = query.startAfter(cursorDoc);
      }
    }

    const snapshot = await query.get();
    const messages = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    return NextResponse.json({
      messages,
      nextCursor: snapshot.docs.length === limit ? snapshot.docs[snapshot.docs.length - 1].id : null,
    });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Messages GET] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const originBlock = assertTrustedOrigin(req);
  if (originBlock) return originBlock;

  try {
    const { id: convId } = await context.params;
    const verified = await verifyParticipant(req, convId);
    if (!verified) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const rateLimitResponse = await enforceRateLimit(
      `messaging:write:${verified.auth.uid}`,
      Limits.MESSAGE_POST_PER_USER,
      { actor: verified.auth.uid, actorRole: verified.role, target: convId }
    );
    if (rateLimitResponse) return rateLimitResponse;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
    }
    const { text, attachments, idempotencyKey } = body as {
      text?: unknown;
      attachments?: unknown;
      idempotencyKey?: unknown;
    };

    const cleanText = typeof text === 'string' ? text.trim() : '';
    const attachList = Array.isArray(attachments) ? attachments : [];
    if (!cleanText && attachList.length === 0) {
      return NextResponse.json({ error: 'Message text or attachment is required' }, { status: 400 });
    }
    if (cleanText.length > MAX_MESSAGE_TEXT_LENGTH) {
      return NextResponse.json({ error: `Message exceeds ${MAX_MESSAGE_TEXT_LENGTH} characters` }, { status: 400 });
    }

    let safeIdempotencyKey: string | null = null;
    if (typeof idempotencyKey === 'string' && idempotencyKey.trim().length > 0) {
      if (!SAFE_DOC_ID_RE.test(idempotencyKey.trim())) {
        return NextResponse.json({ error: 'Invalid idempotencyKey' }, { status: 400 });
      }
      safeIdempotencyKey = idempotencyKey.trim();
    }

    if (attachList.length > 0) {
      const validation = validateAttachments(attachList);
      if (!validation.valid) {
        return NextResponse.json({ error: validation.error }, { status: 400 });
      }
    }

    const now = Date.now();

    const result = await getAdminDb().runTransaction(async (transaction) => {
      const convSnap = await transaction.get(verified.convRef);
      if (!convSnap.exists) {
        throw new Error('Conversation not found');
      }
      const convData = convSnap.data()!;
      const otherParticipant = (convData.participants || []).find((p: string) => p !== verified.auth.uid);

      if (safeIdempotencyKey) {
        const existingMsgRef = verified.convRef.collection('messages').doc(safeIdempotencyKey);
        const existingSnap = await transaction.get(existingMsgRef);
        if (existingSnap.exists) {
          return { id: existingSnap.id, ...existingSnap.data() };
        }
      }

      const msgRef = safeIdempotencyKey
        ? verified.convRef.collection('messages').doc(safeIdempotencyKey)
        : verified.convRef.collection('messages').doc();
      const msgData: Record<string, unknown> = {
        text: cleanText,
        senderId: verified.auth.uid,
        senderRole: verified.role,
        timestamp: now,
      };
      if (attachList.length > 0) {
        msgData.attachments = attachList;
      }
      transaction.set(msgRef, msgData);

      const firstAttachName = (attachList[0] as { name?: string } | undefined)?.name || 'Attachment';
      const displayText =
        cleanText ||
        (attachList.length
          ? `📎 ${firstAttachName}${attachList.length > 1 ? ` +${attachList.length - 1} more` : ''}`
          : '');
      const updateData: Record<string, unknown> = {
        lastMessage: {
          text: displayText,
          senderId: verified.auth.uid,
          senderRole: verified.role,
          timestamp: now,
          hasAttachments: attachList.length > 0,
        },
        lastActivity: now,
      };
      if (otherParticipant) {
        const currentUnread = convData.unreadCount?.[otherParticipant] || 0;
        updateData[`unreadCount.${otherParticipant}`] = currentUnread + 1;
      }

      transaction.update(verified.convRef, updateData);

      return { id: msgRef.id, ...msgData };
    });

    await auditService.record({
      timestamp: Date.now(),
      actor: verified.auth.uid,
      actorRole: verified.role,
      action: 'message_sent',
      target: convId,
      metadata: { textLength: cleanText.length, attachmentsCount: attachList.length },
    });

    const notifDesc = cleanText
      ? `${cleanText.slice(0, 80)}${cleanText.length > 80 ? '...' : ''}`
      : '📎 File attachment';
    const receiverInfo = await getAdminDb().runTransaction(async (tx) => {
      const convSnap = await tx.get(verified.convRef);
      if (!convSnap.exists) return null;
      const convData = convSnap.data()!;
      const participants: string[] = convData.participants || [];
      const receiverId = participants.find((p: string) => p !== verified.auth.uid);
      if (!receiverId) return null;
      const role = (convData.participantRoles as Record<string, string>)?.[receiverId] || 'commander';
      return { receiverId, role };
    });

    if (receiverInfo) {
      const link = receiverInfo.role === 'executive' ? '/executive/messages' : '/commander/messages';
      await notificationService.create({
        type: 'new_message',
        title: 'New Message',
        description: notifDesc,
        createdAt: Date.now(),
        userId: receiverInfo.receiverId,
        link,
        metadata: { conversationId: convId },
      });
    }

    return NextResponse.json({ message: result });
  } catch (err) {
    const e = err as { message?: string; name?: string };
    console.error('[Messages POST] Error:', e?.name, e?.message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
