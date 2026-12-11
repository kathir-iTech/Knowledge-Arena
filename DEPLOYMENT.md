# Quorena — BYOK Institutional Deployment & Pilot Guide

**Applies to:** `main` · Next.js 15 (App Router) · Firebase **Spark or Blaze** (Auth, Firestore, Realtime Database — **zero Cloud Storage required**) · Genkit/Gemini

Quorena (`Knowledge-Arena`) is engineered for **Bring-Your-Own-Key (BYOK)** institutional deployments so universities, departments, and coaching institutes host the platform on their own Firebase project and Gemini API keys with **zero per-seat licensing fees**.

---

## 1. Required Environment Variables

Copy `.env.example` → `.env` (production host) or `.env.local` (local dev/QA). **Never commit `.env*` or service account JSON files.**

| Variable | Scope | Required | Purpose |
|---|---|---|---|
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | client | Yes | Firebase Auth domain (`<project>.firebaseapp.com` or custom auth domain) |
| `NEXT_PUBLIC_FIREBASE_DATABASE_URL` | client | Yes | Firebase Realtime Database URL (`https://<project>-default-rtdb.firebaseio.com` or regional equivalent) for live presence & co-editor tracking |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | client | **Optional (Unused)** | Leave blank on Firebase Spark; Quorena has zero `firebase/storage` runtime dependencies |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | server | One of 3 | Minified Firebase Admin service account JSON |
| `SERVICE_ACCOUNT_PATH` | server | One of 3 | Path to local service account JSON |
| *(none — fallback)* | server | — | `service-account.json` at repo root or Application Default Credentials |
| `GEMINI_API_KEYS` | server | Yes (recommended) | Comma-separated Google AI / Gemini API keys rotated by [`src/ai/key-resolver.ts`](src/ai/key-resolver.ts) with 429 cooldown failover |
| `GOOGLE_GENERATIVE_AI_API_KEY` | server | Yes (fallback) | Single Gemini API key when `GEMINI_API_KEYS` is unset |
| `CRON_SECRET` | server | Yes | Bearer secret authorizing `/api/cron/forge-worker` and `/api/cron/sweep-battles` |
| `SIEM_WEBHOOK_URL` | server | Optional | External SIEM webhook for `security_logs` forwarding |

Update [`src/firebase/config.ts`](src/firebase/config.ts) with your own Firebase web app config (`projectId`, `appId`, `apiKey`, `messagingSenderId`) so client and Admin SDK point to the same BYOK project.

---

## 2. Firebase BYOK Setup (Spark Free Tier Compatible)

Quorena runs cleanly on **Firebase Spark (no-cost tier)**: all PDF parsing happens client-side via `pdfjs-dist` + `fflate`, attachments/drafts stay within Firestore/RTDB limits, and Storage buckets are never required.

### 2.1 One-Time Project Initialization

1. **Create a Firebase project** and update [`src/firebase/config.ts`](src/firebase/config.ts).
2. **Authentication**: Enable **Email/Password** (Executive/Commander accounts) and **Google** (Gladiator cohort self-registration).
3. **Cloud Firestore**: Generate rules from the single source template and deploy rules + indexes:
   ```bash
   npm run rules:generate
   firebase deploy --only firestore:rules,firestore:indexes
   ```
   Wait for all composite indexes (and the `participants` collection-group index) to show **Enabled** in Firebase Console.
4. **Realtime Database (RTDB)**: Enable Realtime Database in Firebase Console (`NEXT_PUBLIC_FIREBASE_DATABASE_URL`) and deploy presence + co-editor validation rules:
   ```bash
   firebase deploy --only database
   ```
   *(Do **not** run `firebase deploy --only storage` on Spark; Cloud Storage requires Blaze billing and is unused.)*
5. **Service Account**: In *Project Settings → Service Accounts*, generate an Admin SDK private key and load it into `FIREBASE_SERVICE_ACCOUNT_KEY` (or `SERVICE_ACCOUNT_PATH`).

### 2.2 Institutional Accounts & Domain Gating

- **Executives (Admins):** Bootstrap the initial admin account once:
  ```bash
  npx tsx scripts/bootstrap-executive.ts
  ```
- **Commanders (Faculty / Instructors):** Provisioned from `/executive` (`/api/admin/users`) so no unauthorized user can self-register as staff. Assign an optional `institution_domain` (e.g., `yourcollege.edu`).
- **Gladiators (Students / Candidates):** Self-register via Google sign-in. Each arena snapshots its Commander's `allowed_gladiator_domain` at creation time and enforces the email domain inside both `/api/battle/join` and `firestore.rules`. Leave `institution_domain` blank for open public cohorts.

---

## 3. Hosting Options (Vercel Recommended for Zero-Ops BYOK)

The app compiles as a Next.js 15 Node runtime with `output: 'standalone'` and cron job definitions in `vercel.json`.

### Option A — Vercel + GitHub
1. Import the repository (no static export — uses App Router API routes and per-request nonce CSP).
2. Add all variables from Section 1 (`NEXT_PUBLIC_*` + `FIREBASE_SERVICE_ACCOUNT_KEY` + `GEMINI_API_KEYS` + `CRON_SECRET`).
3. Confirm Vercel Cron triggers `/api/cron/forge-worker` and `/api/cron/sweep-battles` using `CRON_SECRET`.

### Option B — Google Cloud Run / Docker
1. Build with `npm ci && npm run build`.
2. Deploy `.next/standalone` + `.next/static` + `public` on `node:22-slim` with `PORT=8080`.
3. Schedule authenticated HTTP POST/GET cron calls with `Authorization: Bearer $CRON_SECRET` to `/api/cron/forge-worker` and `/api/cron/sweep-battles`.

> ⚠️ **Never deploy with static Firebase Hosting.** Server-side HMAC submission signing verification (`/api/battle/submit`), AI Forge workers, session cookies, and nonce CSP require a Node runtime.

---

## 4. Campus Cohort Pilot Checklist

Follow this checklist when onboarding a new department or pilot cohort:

- [ ] **BYOK Preflight:** Verify `/api/executive/workspace` reports Firebase Admin Auth/Firestore reachable, RTDB live, and Gemini key pool active (`GEMINI_API_KEYS`).
- [ ] **Domain Gate Smoke Test:** Sign in with an Executive -> create one faculty Commander scoped to `@yourcampus.edu` -> confirm non-campus test accounts receive `403` from `/api/battle/join`.
- [ ] **AI PDF Forge & Co-Edit Check:** Upload a sample course syllabus PDF in `/create-quiz` -> verify leased Forge worker completes, inspect version diff & TeX rendering, and open the arena in two tabs on `/commander/edit-arena/[quizId]` to verify Co-Commander presence and Last-Write-Wins conflict alerts.
- [ ] **Battle Integrity & Feature Verification:**
  - [ ] **Squads:** Toggle Squad mode in Waiting Room, create squads / click Balance, verify `firestore.rules` locks squad switches once the battle goes `live`.
  - [ ] **Live Integrity:** Submit answers as a Gladiator, confirm `/api/battle/submit` writes 1 doc per participant/question (`200 OK`), double-tap returns `alreadySubmitted: true`, and tab-switch / rush behavior logs `behavioral_anomaly` to `/executive/security`.
  - [ ] **Post-Battle Suite:** Verify podium, derived Squad Standings, Mind Map (`POST /api/quiz/mindmap`), Battle Replay slider, CSV export, and Gladiator `/gladiator/profile` achievements badge shelf.
- [ ] **Adaptive CAT Calibration Milestone (`IRT_MIN_N = 30`):** Collect **30+ submissions per item** across your pilot cohort so 2PL discrimination & difficulty parameters calibrate cleanly, unlocking full Fisher-information adaptive question selection in independent mode (`cat-engine.ts`).

---

## 5. Security, Monitoring & Rollback Checklist

- **HMAC One-Shot Integrity:** Keep `submissions` locked to `allow create, update: if false;` in `firestore.rules`; all client answers flow exclusively through `/api/battle/submit` with 5s replay freshness and per-session HMAC-SHA256 verification.
- **Rate Limits:** Fixed-window Firestore limits (`rate_limits/{key}` with TTL cleanup) enforce quotas per UID/IP (`src/lib/rate-limiter.ts`).
- **Backups:** Schedule Firestore daily exports (`gcloud firestore export` or console PITR when on Blaze); review `/executive/backup` for JSON portability.
- **Zero-Downtime Rollback:** Roll back Vercel deployments or Cloud Run revisions to the previous immutable build first; deploy `firestore.rules` / `database.rules.json` independently via `npm run rules:generate && firebase deploy --only firestore:rules,database`.
