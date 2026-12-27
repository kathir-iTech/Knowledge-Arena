import { verifyFirebaseIdToken } from './auth';
import { BattleRoom } from './battle-room';
import type { RoomInitPayload, WorkerEnv } from './types';

export { BattleRoom };

export const WS_APP_SUBPROTOCOL = 'quorena-v1';
export const WS_AUTH_SUBPROTOCOL_PREFIX = 'quorena-auth.';
const SYNC_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
const SAFE_SUBPROTOCOL_TOKEN_RE = /^[A-Za-z0-9\-_.]+$/;

function isOriginAllowed(origin: string | null, env: WorkerEnv): boolean {
  if (!origin) return false;
  const allowed = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.includes(origin)) return true;
  if (env.DEV_ALLOW_LOCALHOST === 'true') {
    return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  }
  return false;
}

function sanitizeHeaderValue(value: string, maxLen: number): string {
  return value.replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const ab = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function extractBearerToken(header: string | null): string {
  if (!header) return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

async function verifyInternalRequestAuth(
  request: Request,
  rawBody: string,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  if (!secret) return false;
  const provided = extractBearerToken(request.headers.get('Authorization'));
  if (!(await timingSafeEqualStr(provided, secret))) {
    return false;
  }

  const sigHeader = request.headers.get('x-quorena-sync-signature');
  const tsHeader = request.headers.get('x-quorena-sync-timestamp');
  if (sigHeader !== null || tsHeader !== null) {
    if (!sigHeader || !tsHeader) return false;
    const ts = Number(tsHeader);
    if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > SYNC_TIMESTAMP_TOLERANCE_MS) {
      return false;
    }
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      enc.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`${tsHeader.trim()}.${rawBody}`));
    const expectedHex = bytesToHex(new Uint8Array(mac));
    return timingSafeEqualStr(sigHeader.trim().toLowerCase(), expectedHex);
  }

  return true;
}

export function extractUpgradeAuth(request: Request): {
  token: string | null;
  selectedProtocol: string | null;
} {
  const protoHeader = request.headers.get('Sec-WebSocket-Protocol') ?? '';
  const protocols = protoHeader
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const hasAppProto = protocols.includes(WS_APP_SUBPROTOCOL);
  const bearerProto = protocols.find((s) => s.startsWith(WS_AUTH_SUBPROTOCOL_PREFIX));

  const authHeaderToken = extractBearerToken(request.headers.get('Authorization'));
  if (authHeaderToken) {
    return {
      token: authHeaderToken,
      selectedProtocol: hasAppProto ? WS_APP_SUBPROTOCOL : null,
    };
  }

  if (bearerProto) {
    const token = bearerProto.slice(WS_AUTH_SUBPROTOCOL_PREFIX.length).trim();
    if (token && SAFE_SUBPROTOCOL_TOKEN_RE.test(token)) {
      return {
        token,
        // Prefer echoing the non-secret app subprotocol when offered so JWT is not echoed back in 101 headers.
        selectedProtocol: hasAppProto ? WS_APP_SUBPROTOCOL : bearerProto,
      };
    }
  }

  return { token: null, selectedProtocol: null };
}

const worker = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'quorena-realtime' });
    }

    const roomActionMatch =
      /^\/api\/room\/([A-Za-z0-9_-]{4,64})\/(init|advance|pause|resume|end|block)$/.exec(url.pathname);
    if (roomActionMatch && request.method === 'POST') {
      const secret = env.INTERNAL_SYNC_SECRET ?? '';
      const rawBody = await request.text();
      if (!(await verifyInternalRequestAuth(request, rawBody, secret))) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }

      const battleId = roomActionMatch[1];
      const action = roomActionMatch[2];
      let parsedBody: Record<string, unknown> = {};
      if (rawBody.trim().length > 0) {
        let json: unknown;
        try {
          json = JSON.parse(rawBody);
        } catch {
          return Response.json({ error: 'Invalid JSON payload' }, { status: 400 });
        }
        if (!json || typeof json !== 'object' || Array.isArray(json)) {
          return Response.json({ error: 'Invalid room payload' }, { status: 400 });
        }
        parsedBody = json as Record<string, unknown>;
      }

      if (action === 'init') {
        const payload = parsedBody as unknown as RoomInitPayload;
        if (!Array.isArray(payload.questions) || typeof payload.creatorUid !== 'string' || !payload.creatorUid.trim()) {
          return Response.json({ error: 'Invalid room payload' }, { status: 400 });
        }
        parsedBody = { ...parsedBody, battleId };
      }

      const id = env.BATTLE_ROOM.idFromName(battleId);
      const stub = env.BATTLE_ROOM.get(id);
      return stub.fetch(`https://internal/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsedBody),
      });
    }

    const wsMatch = /^\/ws\/([A-Za-z0-9_-]{4,64})$/.exec(url.pathname);
    if (wsMatch) {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const origin = request.headers.get('Origin');
      if (!isOriginAllowed(origin, env)) {
        return new Response('Forbidden origin', { status: 403 });
      }
      if (url.searchParams.has('token')) {
        return new Response('Token in query string is not accepted', { status: 401 });
      }

      const { token, selectedProtocol } = extractUpgradeAuth(request);
      if (!token) {
        return new Response('Unauthorized', { status: 401 });
      }
      let claims;
      try {
        claims = await verifyFirebaseIdToken(token, env.FIREBASE_PROJECT_ID);
      } catch {
        return new Response('Invalid token', { status: 401 });
      }

      const battleId = wsMatch[1];
      const nonce = (url.searchParams.get('nonce') ?? '').trim().slice(0, 128) || crypto.randomUUID();
      const id = env.BATTLE_ROOM.idFromName(battleId);
      const stub = env.BATTLE_ROOM.get(id);
      const forwardHeaders = new Headers();
      forwardHeaders.set('Upgrade', 'websocket');
      forwardHeaders.set('x-quorena-uid', sanitizeHeaderValue(claims.uid, 128));
      forwardHeaders.set('x-quorena-name', sanitizeHeaderValue(claims.name, 80));
      forwardHeaders.set('x-quorena-role', claims.role);
      forwardHeaders.set('x-quorena-email', sanitizeHeaderValue(claims.email ?? '', 254));
      forwardHeaders.set('x-quorena-nonce', sanitizeHeaderValue(nonce, 128));
      if (selectedProtocol) {
        forwardHeaders.set('x-quorena-ws-protocol', selectedProtocol);
      }

      return stub.fetch(`https://internal/ws/${battleId}`, {
        method: 'GET',
        headers: forwardHeaders,
      });
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  },
};

export default worker;
