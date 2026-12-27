# Quorena Realtime Worker (PR 4 — SQLite Durable Objects)

Zero-card Cloudflare Workers Free skeleton running one SQLite-backed `BattleRoom` Durable Object per battle with WebSocket Hibernation, Firebase RS256 JWKS verification, `sessionNonce` single-session lock, 1s Alarm-coalesced leaderboard deltas, and single-batch Firestore archive flushing (≤2 writes per finished battle).

## Deploy (when ready — ₹0 Free Tier, no credit card)

```powershell
cd workers/realtime
npm install
npx wrangler login
npx wrangler secret put INTERNAL_SYNC_SECRET
# Optional (for Firestore REST archive flush on battle end):
npx wrangler secret put FIREBASE_CLIENT_EMAIL
npx wrangler secret put FIREBASE_PRIVATE_KEY
npx wrangler deploy
```

## Enable in Quorena (opt-in feature flag)

1. Leave `NEXT_PUBLIC_REALTIME_WS_URL` **unset** to keep 100% Firestore behavior (default).
2. After verifying `/health` and running a staged 300-socket test against `wss://quorena-realtime.<subdomain>.workers.dev`, set `NEXT_PUBLIC_REALTIME_WS_URL` in Vercel → Production (`src/middleware.ts` automatically adds that exact origin to CSP `connect-src` when set).
3. If a client fails 5 reconnect attempts, `useBattleSocket` sets `fallbackToFirestore: true` automatically.
