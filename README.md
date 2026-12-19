# Quorena ⚔️

> **Institutional Exam & Live Assessment Arena — BYOK Firebase + Gemini, zero per-seat tax.**

Quorena (`Knowledge-Arena`) is an institutional-grade real-time assessment platform built with Next.js 15, Firebase, and Google Gemini AI. Universities, coaching institutes, and departments deploy on their own Firebase project and Gemini keys with dedicated-credentials provisioning, domain-gated rooms, cryptographic submission integrity, adaptive item testing, squad competitions, and full exam telemetry.

---

## Features ✨

- **Leased AI PDF Forge & LaTeX Math** — Browser-side PDF/DOCX extraction feeds leased background Gemini jobs (`forge-worker`) with version snapshots, diffs, and native TeX `<MathFormula>` rendering across live battles and previews.
- **Synchronized, Independent & Adaptive CAT Battles** — Run synchronous class battles, shuffled independent pacing, or opt-in Computerized Adaptive Testing (`cat-engine.ts` EAP ability + 2PL Fisher information above `IRT_MIN_N = 30`).
- **Derived Squad Competitions** — Optional waiting-room squads with derived post-commit scoring (`squadScore`, `+10%` per active member) and Firestore rule locks blocking mid-battle reassignment.
- **Dedicated-Credentials Provisioning & Domain Locks** — Open public self-registration and production demo prefill are disabled (`users/{uid}` `allow create: if false`). Executives provision Commanders or Gladiators, and Commanders provision Gladiators locked strictly to their `institution_domain` (single or bulk CSV paste via `<ProvisionAccountDialog />`).
- **Anti-Clone & IP Hardening** — Protected by explicit proprietary licensing (`LICENSE`), `productionBrowserSourceMaps: false`, strict CSP nonces, HTTP security headers, and `src/lib/origin-guard.ts` (`ALLOWED_APP_ORIGINS`) blocking foreign-origin API calls (`403`).
- **Cached AI Insights, Quiz Translation & Nightly Spaced Repetition** — Re-enabled `$0` 15-minute cached Gemini engines (`/api/decision-support/summary`, `/api/knowledge/summary`, `/api/predictions/summary` via `<AiInsightsSummaryPanel />`), non-mutating cached question translation (`/api/quiz/translate` + `<QuestionTranslator />`), and zero-AI-quota nightly spaced-repetition practice arenas (`/api/cron/spaced-repetition` + Gladiator practice cards).
- **Cryptographic Answer Integrity & Anomaly Telemetry** — Submissions use timing-safe `HMAC-SHA256` signatures (`POST /api/battle/submit`), transactional idempotency, focus/fullscreen locks, and non-blocking behavioral anomaly telemetry (`scoreAnomaly` -> `security_logs`).
- **Co-Commander Authoring Presence & LWW Guard** — Live RTDB presence badges on shared question editors plus `updatedAt` Last-Write-Wins conflict resolution (`co-edit.ts`), while `config/settings` stays locked.
- **Spark-Tier BYOK Compatible** — Zero runtime dependencies on Firebase Storage (`firebase/storage` is unused in `src/`); deploys cleanly on Firebase Spark (Auth + Firestore + RTDB) without requiring Blaze Cloud Storage.

---

## Tech Stack 🛠

| Layer | Technology |
|---|---|
| Framework | [Next.js 15](https://nextjs.org/) (App Router, Turbopack) |
| Language | [TypeScript](https://www.typescriptlang.org/) (strict mode) |
| Styling | [Tailwind CSS](https://tailwindcss.com/) v3 + `tailwind-merge` + `class-variance-authority` |
| UI Components | [Radix UI](https://www.radix-ui.com/) primitives + [Lucide React](https://lucide.dev/) icons + [Recharts](https://recharts.org/) |
| Forms | [React Hook Form](https://react-hook-form.com/) + [Zod](https://zod.dev/) validation |
| Backend / Auth | [Firebase](https://firebase.google.com/) (Email/Password Auth, Firestore, Realtime Database — Spark-tier BYOK compatible; Storage optional & unused at runtime) |
| Admin SDK | [firebase-admin](https://firebase.google.com/docs/admin/setup) (server-side) |
| AI / Genkit | [Genkit](https://firebase.google.com/docs/genkit) + Gemini via `@genkit-ai/googleai` (model catalog in `src/config/gemini-models.ts`, multi-key rotation in `src/ai/key-resolver.ts`) |
| PDF Parsing | [pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist) (browser-side text extraction in `src/lib/prepare-documents.ts`, with server-side fallback in `generate-quiz-pdf-flow.ts`) |
| Testing | [Node Test Runner](https://nodejs.org/api/test.html) (`npm run test:unit`) + [Playwright](https://playwright.dev/) (E2E) |
| Deployment | [Vercel](https://vercel.com/) (standalone output) |

---

## Architecture Overview 🏗

Quorena follows a **hybrid architecture** combining server-rendered pages, client-side Firebase SDK for real-time data, and server-side API routes for admin, battle, and AI operations.

Authentication uses **Dedicated Credentials** (Email/Staff ID + Password) verified via Firebase Auth and HTTP-only `__session` cookies (`/api/auth/session`). Client-side self-creation of `users/{uid}` is locked in `firestore.rules` (`allow create: if false;`), and unprovisioned accounts are rejected immediately in `AuthContext`. Authorization is enforced across **middleware portal routing**, **API token/role + origin checks**, and **Firestore Security Rules**.

All quiz-scoped data lives under `quizzes/{quizId}` subcollections (questions, answer keys, participants, submissions, config), providing fast queries and natural data isolation. AI engines (`src/ai/engines/*`, `src/ai/flows/*`) route through `runWithAiModelAndKeyRotation` and cache outputs in Firestore (`ai_summaries`, `ai_translations`, `ai_mindmaps`, `ai_explanations`) to minimize Gemini free-tier usage.

---

## Quick Start 🚀

### Prerequisites

- **Node.js** v22.13+ (or v20+ LTS)
- **npm** v10+
- **Firebase project** with Auth (Email/Password), Firestore, and Realtime Database enabled (works on **Firebase Spark** free tier — Firebase Storage is optional and unused at runtime)
- **Google AI API key(s)** from [Google AI Studio](https://aistudio.google.com/app/apikey)

### Local Setup

```bash
# 1. Install dependencies
npm install

# 2. Copy environment variables and fill in Firebase + Gemini keys
cp .env.example .env.local

# 3. Generate Firestore rules from template
npm run rules:generate

# 4. Bootstrap the first Executive account (one-time)
npx tsx scripts/bootstrap-executive.ts --email=exec@yourinstitution.edu --password=<StrongPassword!>

# 5. Start Next.js dev server (or `npm run demo` for local Firebase Emulators)
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

### Key Commands

| Command | Description |
|---|---|
| `npm run dev` | Start Next.js dev server (Turbopack) |
| `npm run build` | Production build (`productionBrowserSourceMaps: false`) |
| `npm run start` | Start production server |
| `npm run lint` | Run ESLint (`eslint src` via `eslint.config.mjs`) |
| `npm run typecheck` | Run TypeScript type checking |
| `npm run rules:generate` | Regenerate `firestore.rules` from `firestore.rules.template` |
| `npm run genkit:dev` | Start Genkit flow development UI |
| `npm run test:unit` | Run Node unit test suite (`tests/unit/*.test.ts`) |
| `npm test` | Run Playwright E2E tests |

---

## Project Structure 📁

```
knowledge-arena/
├── src/
│   ├── app/                    # Next.js App Router
│   │   ├── api/                # API route handlers
│   │   │   ├── admin/          # Dedicated credential provisioning & user lifecycle
│   │   │   ├── auth/           # Session cookie minting & logout revocation
│   │   │   ├── audit/          # Audit logging
│   │   │   ├── battle/         # Battle engine (start, activate, submit, advance, end, ...)
│   │   │   ├── commander/      # Commander dashboard & requests
│   │   │   ├── copilot/        # Origin-guarded Gemini Question Copilot
│   │   │   ├── cron/           # CRON_SECRET jobs (sweep-battles, forge-worker, search-df, spaced-repetition)
│   │   │   ├── decision-support/ # Cached Gemini decision-support summary (origin-guarded)
│   │   │   ├── executive/      # Workspace, settings, analytics, export, backup
│   │   │   ├── gladiator/      # Gladiator dashboard (incl. spaced-repetition practiceArenas)
│   │   │   ├── knowledge/      # Cached Gemini knowledge summary (origin-guarded)
│   │   │   ├── messaging/      # Conversations, announcements
│   │   │   ├── predictions/    # Cached Gemini prediction summary (origin-guarded)
│   │   │   ├── quiz/           # Mindmap, explanation, and translation endpoints
│   │   │   └── rate-limit/     # Rate limit checking
│   │   ├── battle/             # Battle room page
│   │   ├── commander/          # Commander portal
│   │   ├── create-quiz/        # Quiz creation page (manual, PDF Forge, bank import)
│   │   ├── executive/          # Executive portal
│   │   ├── gladiator/          # Gladiator portal
│   │   ├── login/              # Dedicated Credentials Sign-In
│   │   ├── layout.tsx          # Root layout (nonce boundary)
│   │   └── page.tsx            # Landing page
│   ├── ai/                     # Genkit AI integration & key rotation
│   │   ├── engines/            # Cached Decision Support, Knowledge & Prediction engines
│   │   ├── flows/              # PDF Forge, Copilot, Mindmap & Explanation flows
│   │   ├── runtime.ts          # Model chain + platform_settings.ai gate
│   │   └── genkit.ts           # Genkit instance factory
│   ├── components/             # React components
│   │   ├── ai/                 # AiInsightsSummaryPanel
│   │   ├── analytics/          # Analytics charts & tables
│   │   ├── auth/               # LoginForm & ProvisionAccountDialog
│   │   ├── dashboard/          # Role-specific dashboards
│   │   ├── profile/            # Profile & achievements
│   │   ├── quiz/               # Quiz editor, live battle, MathFormula & QuestionTranslator
│   │   └── ui/                 # Primitive UI components
│   ├── config/                 # Gemini model catalog & app configuration
│   ├── contexts/               # React contexts (AuthContext)
│   ├── firebase/               # Firebase client SDK setup
│   ├── hooks/                  # Custom React hooks
│   ├── lib/                    # Origin guard, rate limiter, battle engine, security log, schemas
│   ├── services/               # Business logic services
│   └── middleware.ts           # Nonce CSP & portal auth middleware
├── tests/                      # Unit tests (tests/unit/*.test.ts) & Playwright E2E specs
├── scripts/                    # Bootstrap, rules generator, purge-test-users, E2E runners
├── public/                     # Static assets & icons
├── LICENSE                     # Proprietary — All Rights Reserved (Copyright (c) 2026 Kathir / Quorena)
├── next.config.ts              # Next.js config (headers, productionBrowserSourceMaps: false)
├── eslint.config.mjs           # ESLint 9 flat config
├── firebase.json               # Firebase configuration
├── firestore.rules.template    # Firestore rules single source of truth
├── firestore.rules             # Generated Firestore security rules
├── firestore.indexes.json      # Firestore composite indexes
└── vercel.json                 # Vercel functions & cron schedules
```

---

## Environment Variables

See [ENVIRONMENT.md](./ENVIRONMENT.md) for the complete reference.

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEYS` | ✅ (recommended) | Comma-separated Gemini API keys (one per Google account) — multi-key rotation |
| `GOOGLE_GENERATIVE_AI_API_KEY` | ✅ (fallback) | Single Gemini API key (used when `GEMINI_API_KEYS` is unset) |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | ✅ (prod) | Firebase Admin SDK private key (minified JSON) |
| `CRON_SECRET` | ✅ (prod) | Bearer secret guarding `/api/cron/*` endpoints |
| `ALLOWED_APP_ORIGINS` | ❌ | Comma-separated allowed origins/hostnames for `src/lib/origin-guard.ts` |
| `NEXT_PUBLIC_SITE_URL` | ❌ | Canonical site origin added to trusted app hosts |
| `SIEM_WEBHOOK_URL` | ❌ | Optional SIEM webhook for security telemetry export |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | ❌ | Custom auth domain for Firebase Auth |
| `NEXT_PUBLIC_FIREBASE_DATABASE_URL` | ❌ | Firebase Realtime Database URL for live presence |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | ❌ | Optional (unused at runtime on Firebase Spark) |

---

## Security, Access Model & `$0` Deployment Lock Checklist

Quorena keeps its repository source-available while blocking turnkey cloning, open account abuse, and API quota hijacking:

- **Dedicated-Credentials Access Model:** Client user self-creation is locked (`users/{uid}` `allow create: if false;`), open Google self-signup is removed from `/login`, `AuthContext` rejects unprovisioned accounts, `auth.allowGladiatorRegistration` defaults to `false`, and `?demo=` prefill is active only when `NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'`. Accounts are provisioned server-side via `POST /api/admin/users`.
- **Anti-Clone Origin Guard (`src/lib/origin-guard.ts`):** AI and summary routes reject foreign `Origin` / `Referer` / `sec-fetch-site: cross-site` callers with `403`, allowing only `knowledge-arena.vercel.app`, Vercel/site URLs, `ALLOWED_APP_ORIGINS`, `CRON_SECRET` jobs, and `localhost`/`127.0.0.1` in non-production/emulator environments.
- **No Production Source Maps & Strict Headers (`next.config.ts`):** `productionBrowserSourceMaps: false` prevents readable TypeScript/JSX source reconstruction in production browser DevTools, alongside `poweredByHeader: false`, `nosniff`, `DENY`, HSTS, and per-request nonce CSP (`src/middleware.ts`).

### `$0` Google Cloud / Firebase Console Lock Checklist

Before deploying publicly, complete these zero-cost locks in your Google Cloud & Firebase consoles:

1. **Restrict the Browser Web API Key by HTTP Referrer (`$0`):**
   - *Google Cloud Console → APIs & Services → Credentials* → select your Firebase Web API key.
   - Set **Application restrictions → Websites** to `https://knowledge-arena.vercel.app/*` (and your custom domain if applicable).
   - Set **API restrictions → Restrict key** to only the Firebase client APIs used (*Identity Toolkit*, *Token Service*, *Cloud Firestore*, *Firebase Realtime Database*, *Firebase Installations*, and *App Check* if enabled).
2. **Lock Firebase Authorized Domains (`$0`):**
   - *Firebase Console → Authentication → Settings → Authorized domains* → keep only `knowledge-arena.vercel.app` and `<project>.firebaseapp.com` (plus your owned custom domain). Remove unneeded preview or localhost entries in production.
3. **Optional `$0` Firebase App Check:**
   - *Firebase Console → App Check* → register the web app with **Cloudflare Turnstile** (`$0`) or **reCAPTCHA v3 / Enterprise** free tier and enforce on **Cloud Firestore** and **Realtime Database** (plus Auth once verified).
4. **Verify Vercel Production Env (`$0`):**
   - Ensure `CRON_SECRET` is set, `NEXT_PUBLIC_FIREBASE_EMULATOR` is unset in Production/Preview, and any custom domain is included in `ALLOWED_APP_ORIGINS` / `NEXT_PUBLIC_SITE_URL`.

See [SECURITY.md](./SECURITY.md) for the full threat model and console lockdown steps.

---

## Deployment

See [DEPLOYMENT.md](./DEPLOYMENT.md) for the complete deployment guide.

1. Set environment variables in Vercel project settings
2. Deploy with `vercel --prod` or via GitHub integration
3. The app uses `next.config.ts` with `output: 'standalone'` — compatible with Vercel, Docker, or Node.js hosting

---

## Documentation

| Document | Description |
|---|---|
| [SECURITY.md](./SECURITY.md) | Security architecture, dedicated-credentials access, origin guard & `$0` console checklist |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | System architecture, data model, auth flow, design decisions |
| [API.md](./API.md) | Complete API endpoint reference |
| [ENVIRONMENT.md](./ENVIRONMENT.md) | Environment variables reference |
| [DEPLOYMENT.md](./DEPLOYMENT.md) | Deployment guide for Vercel & Firebase BYOK |
| [ROADMAP.md](./ROADMAP.md) | Shipped milestones & future architecture roadmap |

---

## License

**Proprietary — All Rights Reserved.** Copyright (c) 2026 Kathir / Quorena.

This repository is publicly viewable strictly for portfolio, security audit, and authorized evaluation purposes (`package.json` sets `"private": true` and `"license": "UNLICENSED"`). Copying, modification, redistribution, reverse-branding, or hosted SaaS / commercial cloning without prior written permission is strictly prohibited. See [LICENSE](./LICENSE).

---

<sub>Maintained by [kathir-iTech](https://github.com/kathir-iTech) · Last verified: December 2026</sub>
