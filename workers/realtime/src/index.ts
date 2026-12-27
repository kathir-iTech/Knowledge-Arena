import { verifyFirebaseIdToken } from './auth';
import { BattleRoom } from './battle-room';
import type { RoomInitPayload, WorkerEnv } from './types';

export { BattleRoom };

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

function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length === 0 || ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0;
}

function extractUpgradeToken(request: Request, url: URL): string | null {
  const authHeader = request.headers.get('Authorization') ?? '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const proto = request.headers.get('Sec-WebSocket-Protocol') ?? '';
  const bearerProto = proto
    .split(',')
    .map((s) => s.trim())
    .find((s) => s.startsWith('quorena-auth.'));
  if (bearerProto) {
    const token = bearerProto.slice('quorena-auth.'.length).trim();
    if (token) return token;
  }
  // Browser WebSocket fallback (never log url.search!).
  const queryToken = url.searchParams.get('token')?.trim();
  return queryToken || null;
}

const worker = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({ ok: true, service: 'quorena-realtime' });
    }

    const initMatch = /^\/api\/room\/([A-Za-z0-9_-]{4,64})\/init$/.exec(url.pathname);
    if (initMatch && request.method === 'POST') {
      const secret = env.INTERNAL_SYNC_SECRET ?? '';
      const provided = (request.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
      if (!secret || !timingSafeEqualStr(provided, secret)) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      const battleId = initMatch[1];
      const payload = (await request.json().catch(() => null)) as RoomInitPayload | null;
      if (!payload || !Array.isArray(payload.questions) || !payload.creatorUid) {
        return Response.json({ error: 'Invalid room payload' }, { status: 400 });
      }
      const id = env.BATTLE_ROOM.idFromName(battleId);
      const stub = env.BATTLE_ROOM.get(id);
      return stub.fetch('https://internal/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, battleId }),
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
      const token = extractUpgradeToken(request, url);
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
      forwardHeaders.set('x-quorena-uid', claims.uid);
      forwardHeaders.set('x-quorena-name', claims.name);
      forwardHeaders.set('x-quorena-role', claims.role);
      forwardHeaders.set('x-quorena-nonce', nonce);

      return stub.fetch(`https://internal/ws/${battleId}`, {
        method: 'GET',
        headers: forwardHeaders,
      });
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  },
};

export default worker;
