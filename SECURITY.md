# Quorena — Security

**Last updated:** 2026-12-18 (IP Hardening, Dedicated-Credentials Provisioning, Anti-Clone Origin Guard, Source Map Lockdown, and Cached AI Engines)

This document is the single source of truth for how Quorena's security
boundaries work today and what they guarantee. It supersedes any older prose in
`ARCHITECTURE.md` / `API.md` describing direct client Firestore writes or open
client self-registration.

---

## 1. Threat model (what we defend against)

| Attack | Vector | Defense |
|---|---|---|
| Cheat: answer-key exfiltration before an answer | Reading `answerKeys/{qid}` while `live` | Rules: keys readable by gladiators only after `finished`; `matched` authors never read them during live play |
| Cheat: forged / self-scored submission | Client write to `quizzes/{id}/questions/{q}/submissions/{uid}` | **Client creation locked (`allow create: if false`)**; submissions written ONLY by the server via `POST /api/battle/submit` (Admin SDK) |
| Cheat: double answer / overwrite between double-taps | Two in-flight `set()` calls to the same submission doc | **Atomic one-shot idempotency** — subject + write in one Admin-SDK transaction; the loser of a race gets `alreadySubmitted: true` and never overwrites |
| Cheat: answering the wrong/closed question | Client-supplied `questionId` | **Server-verified current-question binding inside the transaction** (per-participant shuffled order or `sort_index` vs current index) |
| Replay / tamper of a captured request | Re-posting a captured `POST /api/battle/submit` body | **HMAC-SHA256 signature** bound to payload + per-battle session key; timing-safe compare; fresh-`clientTime` window; per-nonce |
| Impersonation | Forging `user_id` in a submission | Server uses the verified `auth.uid`, never the client-supplied id, for the submission doc path and key derivation |
| Open self-signup / spam & bot accounts | Unprovisioned Google OAuth or client writes to `users/{uid}` | **Dedicated-credentials access model**: `firestore.rules` locks `match /users/{userId}` `allow create: if false;`; `AuthContext` rejects unprovisioned accounts and signs out immediately; `/login` removes open Google self-signup; `auth.allowGladiatorRegistration` defaults `false` |
| Unauthorized account provisioning / cross-domain escalation | Commander provisioning non-campus accounts or `commander` accounts | `POST /api/admin/users` allows Executives (`commander` or `gladiator`), restricts Commanders to `gladiator` locked strictly to their own `institution_domain`, and rejects Gladiators (`401`) |
| Rogue content authored by participants | Gladiator writing `questions`/`answerKeys`/`config` | Rules `created_by` fallback now **role-gated to commander/executive** |
| Mid-battle scoring tampering by a host | Exec/creator editing `config/settings.scoring_config` while live | Rules: `config` is immutable from clients once status ∈ {live, paused, finished, archived, abandoned} |
| Turnkey API / Gemini quota hijacking by third-party clones | Foreign origins or cloned frontends calling production API routes | **Anti-clone origin guard (`src/lib/origin-guard.ts`)**: `assertTrustedOrigin` validates `Origin`/`Referer`/`sec-fetch-site` against `knowledge-arena.vercel.app`, `VERCEL_URL`, `VERCEL_PROJECT_PRODUCTION_URL`, `NEXT_PUBLIC_SITE_URL`, and `ALLOWED_APP_ORIGINS` (blocking foreign callers with `403 { error: 'Forbidden origin' }`) |
| Client-side TypeScript/JSX source reconstruction | Reading `.map` files in browser DevTools on production deploys | **`productionBrowserSourceMaps: false`** explicitly set in `next.config.ts` alongside `poweredByHeader: false` |
| Script injection / data exfiltration | Any stored XSS on a page | **Strict nonce-based CSP** injected by middleware with per-request nonces; locked `connect-src`; `frame-ancestors 'none'` |
| Unauthorized commercial/SaaS cloning | Repackaging public source-available repository | Explicit **Proprietary — All Rights Reserved** [`LICENSE`](./LICENSE) (`Copyright (c) 2026 Kathir / Quorena`) + `"private": true` & `"license": "UNLICENSED"` in [`package.json`](./package.json) |

## 2. Submission pipeline (the new reality)

```
Gladiator tap
   │
   ▼
submissionService.submitAnswer(client)            src/services/game.service.ts:264
   │  sign: HMAC-SHA256(sessionKey, canonical payload)  src/lib/submit-answer.ts
   ▼
POST /api/battle/submit { quizId, questionId, selectedOption, nonce, clientTime, signature }
   │
   ▼
 1. verifyFirebaseTokenWithAnyRole(gladiator|commander)
 2. rate limit  battle:submit:<uid>  (30/60s, BATTLE_ACTION_PER_USER)
 3. payload shape + freshness (SUBMIT_CLOCK_SKEW_TOLERANCE_MS=5000)
 4. sweepStaleLiveArena (zombie live arenas → abandoned)
 5. participant session_token → recompute HMAC → timingSafeEqual verify
 6. ONE Admin-SDK transaction:
      • quiz status still 'live'
      • participant exists, not blocked/finished
      • no prior submission (→ ok, alreadySubmitted)
      • current-question binding re-verified
      • t.set(submission) with server Timestamp
   │
   ▼
{ ok: true } | { ok: true, alreadySubmitted: true } | 4xx error
```

**Client Firestore writes to submissions are dead.** The rules deny
`create`/`update` on the submissions path entirely; `read` (owner/creator
/executive) and creator `delete` (waiting-arena cleanup) remain.

## 3. Cryptographic payload signing (`src/lib/submit-answer.ts`)

- **Canonical message** (order-stable): `quizId | questionId | selectedOption | nonce | floor(clientTime)`.
- **Key** bound to session + participant + arena:
  `quorena:submit:<quizId>:<userId>:<sessionToken>` where `sessionToken` lives
  on `participants/{uid}.session_token` (minted at join, mirrored to
  `sessionStorage` via `getSessionToken`).
- **Algorithm:** Web Crypto HMAC-SHA256 (browser sign / Node 20+ verify, same
  import path — no Node-only crypto in shared lib).
- **Verify:** constant-time compare (`timingSafeEqual`) of hex buffers.
- **Freshness:** payload dies once `|Date.now() − clientTime| > 5000ms` (cheap
  replay window).
- **Nonce:** 8–128 chars, randomized; binds the signature to exactly one payload.

**Honest boundary (documented in code):** the key material is the
client-visible session token, so a gladiator can always sign their OWN
requests — this layer is **payload-integrity + replay/impersonation defense,
not zero-knowledge or anti-self-cheat.** The hard anti-cheat boundary is the
server-only write path: live-only acceptance, current-question binding, and
one-shot idempotency are enforced server-side regardless of the signature.

## 4. One-shot idempotency (`src/app/api/battle/submit/route.ts`)

The existence check and the write happen inside a single `db.runTransaction`.
When two requests race on the same submission doc, Firestore retries the
losing transaction, which then observes the winner's committed write and
returns `{ ok: true, alreadySubmitted: true }` — a graceful no-op, never a
hard error and never a silent overwrite of a prior answer. The client treats
this as success, so double-taps and post-timeout retries recover cleanly.

## 5. Dedicated-Credentials Access Model & Anti-Clone Hardening

### Access & Provisioning Boundary
- **No open public self-registration:** `firestore.rules` sets `allow create: if false;` on `users/{userId}` (`firestore.rules.template`). Clients cannot mint their own profiles.
- **Unprovisioned login rejection (`src/contexts/AuthContext.tsx`):** Signing in without an existing, non-disabled Firestore profile immediately triggers `signOut` and rejects with `'Account not recognized — contact your Executive or Commander'`.
- **Dedicated Credentials `/login` (`src/components/auth/LoginForm.tsx`, `src/app/login/page.tsx`, `src/lib/demo-accounts.ts`):** Open Google self-signup has been removed from `/login`. All roles (Executives, Commanders, Gladiators) sign in using provisioned Email or Staff ID + password. `?demo=` prefill is restricted strictly to local emulator runs (`process.env.NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'`).
- **Role-scoped server provisioning (`POST /api/admin/users` & `src/components/auth/ProvisionAccountDialog.tsx`):**
  - **Executives** can provision `commander` or `gladiator` accounts (single or bulk CSV/paste up to 100 gladiators).
  - **Commanders** can provision `gladiator` accounts **locked strictly to their own `institution_domain`** (for both single and bulk creation).
  - Password strength (`src/lib/password-policy.ts`) is enforced server-side; omitted gladiator passwords generate cryptographically random temporary passwords returned only once in the creation HTTP response with `mustChangePassword: true`.
  - **Platform default (`src/app/api/executive/settings/route.ts`):** `auth.allowGladiatorRegistration` defaults to `false`.
- **Safe test/spam cleanup (`scripts/purge-test-users.mjs`):** Dry-run by default (`--confirm` required to mutate); preserves `@rplcompass.test`, `--preserve-domain`, `--keep-emails`, `--keep-uids`, and executive accounts while removing unwanted test/spam users and dangling test battles.

### Anti-Clone Origin Guard (`src/lib/origin-guard.ts`)
- `isTrustedAppOrigin(req)` and `assertTrustedOrigin(req)` protect AI & summary API routes (`/api/copilot` `POST`, `/api/quiz/translate` `POST`, `/api/decision-support/summary` `GET`, `/api/knowledge/summary` `GET`, `/api/predictions/summary` `GET`).
- Allowed hostnames: `knowledge-arena.vercel.app`, runtime `req.nextUrl.hostname`, `VERCEL_URL`, `VERCEL_PROJECT_PRODUCTION_URL`, `NEXT_PUBLIC_SITE_URL`, and comma-separated `ALLOWED_APP_ORIGINS` (plus `localhost`/`127.0.0.1` only when `NODE_ENV !== 'production' || NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'`).
- Requests carrying a valid `Authorization: Bearer ${CRON_SECRET}` or non-browser/same-origin calls without cross-site `Origin`/`Referer` are permitted; foreign `Origin`, `Referer`, or `sec-fetch-site: cross-site` requests receive `403 { error: 'Forbidden origin' }`.

### Legal & Build IP Protection
- **`LICENSE`:** Explicit **Proprietary — All Rights Reserved** (`Copyright (c) 2026 Kathir / Quorena`) prohibiting copying, modification, redistribution, reverse-branding, or hosted SaaS/commercial cloning from this public source-available repository without prior written permission.
- **`package.json`:** `"private": true` and `"license": "UNLICENSED"`.
- **`next.config.ts`:** `productionBrowserSourceMaps: false` prevents production browser DevTools from reconstructing original TypeScript/JSX source maps.

## 6. Transport & content security

### HTTP headers (`next.config.ts` `headers()`)
`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
`Referrer-Policy: strict-origin-when-cross-origin`,
`Strict-Transport-Security` (1y, includeSubDomains, preload),
`Permissions-Policy` (camera/microphone/geolocation/interest-cohort denied),
`poweredByHeader: false`, `productionBrowserSourceMaps: false`.

### CSP (`src/middleware.ts` → nonce → `src/app/layout.tsx`)
- A per-request nonce is generated in middleware, injected as a request header
  (`x-nonce`) and response header, and the strict policy is emitted both ways.
- `script-src 'self' 'nonce-<n>' 'strict-dynamic'` (plus `'unsafe-eval'` in dev
  only); `style-src 'self' 'unsafe-inline'`; locked `connect-src` (Firebase
  surface, `ws://*.firebaseio.com`, emulator origins in dev);
  `img-src` allowlist; `object-src 'none'`; `frame-ancestors 'none'`;
  `base-uri 'self'`; `form-action 'self'`; `upgrade-insecure-requests` in prod.
- `await connection()` in the root layout forces per-request rendering so
  Next's inline hydration/bootstrap scripts carry the nonce the header demands.
- **PPR guard:** `experimental.ppr` is pinned `false` with a comment. A PPR
  static shell would bake framework scripts WITHOUT a nonce, which this policy
  would block — do not re-enable it without reworking the nonce flow.

## 7. Firestore rules lockdown (`firestore.rules` ← `firestore.rules.template`)

Regenerate with `npm run rules:generate`. Highlights:

| Path | Rule |
|---|---|
| `users/{userId}` | `create` locked (`if false`); `read` owner or executive; `update` owner whitelist (`name`, `avatar`, `onboarding_complete` only) |
| `questions/{qid}`, `answerKeys/{qid}`, `config/{doc}` create (created_by fallback) | also requires `request.auth.token.role in ['commander','executive']` (token claim — no extra `get()`) |
| `config/{doc}` update | creator/executive only, only while arena NOT started |
| `submissions/{uid}` | `create`/`update` locked; `read` self/creator/exec; `delete` creator |
| `ai_summaries/{id}`, `ai_translations/{hash}`, `search_df/{id}`, `ai_logs`, `security_logs`, `auditLogs` | server-only (`write: if false`; admin caches `read: if false`) |

## 8. $0 Google Cloud / Firebase Console Lock Checklist (Production)

Because Firebase client config (`apiKey`, `projectId`, `appId`) is necessarily present in browser bundles, complete these **$0** console locks so third-party clones cannot reuse your Firebase project or API key:

1. **Google Cloud Console — Browser Web API Key HTTP Referrer Restriction (`$0`):**
   - Open *Google Cloud Console → APIs & Services → Credentials* for project `studio-4092189688-c74a7` and edit the Firebase Web API key (`NEXT_PUBLIC_FIREBASE_API_KEY`).
   - Under **Application restrictions**, choose **Websites** and add **only**:
     - `https://knowledge-arena.vercel.app/*`
     - (Optional custom production domain, e.g. `https://yourdomain.edu/*`)
     - Remove wildcard origins (`*`) and avoid adding `localhost` in production unless temporarily debugging non-emulator auth.
   - Under **API restrictions**, select **Restrict key** and allow only the required client Firebase APIs (*Identity Toolkit API*, *Token Service API*, *Cloud Firestore API*, *Firebase Realtime Database API*, *Firebase Installations API*, and *Firebase App Check API* if enabled).
2. **Firebase Console — Authorized Domains Lock (`$0`):**
   - Open *Firebase Console → Authentication → Settings → Authorized domains*.
   - Retain **only** `knowledge-arena.vercel.app` and `studio-4092189688-c74a7.firebaseapp.com` (plus your owned custom domain if configured). Remove unused preview, staging, or temporary domains.
   - Under *Authentication → Sign-in method*, keep **Email/Password** enabled for provisioned credentials and disable open self-sign-up providers if not required by legacy cohorts.
3. **Optional `$0` Firebase App Check (Cloudflare Turnstile or reCAPTCHA):**
   - Open *Firebase Console → App Check → Apps*, register the Web app with **Cloudflare Turnstile** (`$0` free tier) or **reCAPTCHA v3 / Enterprise** (`$0` monthly free quota).
   - Enable App Check enforcement on **Cloud Firestore** and **Realtime Database** (and Auth once verified) so unauthorized clones or scripted clients without valid attestation tokens are rejected at the Firebase edge.
4. **Vercel Environment Hygiene (`$0`):**
   - Set `ALLOWED_APP_ORIGINS` (comma-separated) only if additional trusted domains are used beyond `knowledge-arena.vercel.app` / `VERCEL_URL` / `VERCEL_PROJECT_PRODUCTION_URL` / `NEXT_PUBLIC_SITE_URL`.
   - Keep `CRON_SECRET` configured in Vercel Production so `/api/cron/*` endpoints fail closed (`401`).
   - Ensure `NEXT_PUBLIC_FIREBASE_EMULATOR` is unset (`false`) in Production and Preview so `?demo=` credential prefill stays disabled.

## 9. Known limitations

1. HMAC key = client-visible session token (payload-integrity, not secrecy) — see §3.
2. `config` edit guard costs one extra `get()` in rules (still inside the
   batch get budget because ownership is carried by the `created_by` fallback).
3. Gladiator reveal of `questionStats.correctOptionIndex` occurs only after the
   server has evaluated the question — intentional and unchanged.
4. The rules still contain the legacy `isCurrentQuestion` / `isNotBlocked`
   rule functions (now unused by any `allow`); they are dead-but-valid helpers.

## 10. Verification

- `npm run rules:generate` — clean (`firestore.rules` synced from `firestore.rules.template`).
- `npm run typecheck` — clean.
- `npm run lint` (`eslint src` via `eslint.config.mjs`) — clean (`0` errors).
- `npm run test:unit` — fast Node unit suite (`tests/unit/*.test.ts`).
- `npm run build` — clean; all dynamic pages render `ƒ (Dynamic)` (nonce boundary) with `productionBrowserSourceMaps: false`.

## 11. Related files

- `LICENSE`, `package.json`, `next.config.ts` — proprietary license, private package guard, `productionBrowserSourceMaps: false`, HTTP security headers.
- `src/lib/origin-guard.ts` — `isTrustedAppOrigin` / `assertTrustedOrigin` anti-clone origin guard.
- `src/lib/submit-answer.ts`, `src/app/api/battle/submit/route.ts` — HMAC signing & sole submission write path.
- `src/services/game.service.ts` (`submissionService.submitAnswer:264`), `src/services/battle.service.ts:24` — client signer & session-token minting.
- `src/contexts/AuthContext.tsx`, `src/components/auth/LoginForm.tsx`, `src/components/auth/ProvisionAccountDialog.tsx`, `src/app/api/admin/users/route.ts`, `src/app/api/executive/settings/route.ts` — dedicated-credentials login & provisioning boundary.
- `scripts/purge-test-users.mjs` — safe dry-run-first test/spam account cleanup utility.
- `src/middleware.ts`, `src/app/layout.tsx` — CSP nonce & portal route gate.
- `firestore.rules.template` (+ generated `firestore.rules`) — rules lockdown.
- `SECURITY_NOTES.md` — dependency posture + crypto workflow notes.
