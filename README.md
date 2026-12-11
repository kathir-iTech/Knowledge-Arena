# Quorena ⚔️

> **Institutional Exam & Live Assessment Arena — BYOK Firebase + Gemini, zero per-seat tax.**

Quorena (`Knowledge-Arena`) is an institutional-grade real-time assessment platform built with Next.js 15, Firebase, and Google Gemini AI. Universities, coaching institutes, and departments self-host on their own Firebase project and Gemini keys with domain-gated rooms, cryptographic submission integrity, adaptive item testing, squad competitions, and full exam telemetry.
-----

## Features ✨

- **Leased AI PDF Forge & LaTeX Math** — Browser-side PDF/DOCX extraction feeds leased background Gemini jobs (`forge-worker`) with version snapshots, diffs, and native TeX `<MathFormula>` rendering.
- **Synchronized, Independent & Adaptive CAT Battles** — Run synchronous class battles, shuffled independent pacing, or opt-in Computerized Adaptive Testing (`cat-engine.ts` EAP ability + 2PL Fisher information above `IRT_MIN_N = 30`).
- **Derived Squad Competitions** — Optional waiting-room squads with derived post-commit scoring (`squadScore`, `+10%` per active member) and Firestore rule locks blocking mid-battle reassignment.
- **Cryptographic Answer Integrity & Anomaly Telemetry** — Submissions use timing-safe `HMAC-SHA256` signatures (`POST /api/battle/submit`), transactional idempotency, nonce CSP, focus/fullscreen locks, and non-blocking behavioral anomaly telemetry (`scoreAnomaly` -> `security_logs`).
- **Co-Commander Authoring Presence & LWW Guard** — Live RTDB presence badges on shared question editors plus `updatedAt` Last-Write-Wins conflict resolution (`co-edit.ts`), while `config/settings` stays locked.
- **Three-Tier Role-Based Access** — **Executive** (command center, backup, SIEM/security/audit logs, 2PL analytics), **Commander** (arena authoring, proctoring, CSV/replay post-battle analysis), and **Gladiator** (battles, mind maps, real-time notifications, achievements shelf).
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
| Backend / Auth | [Firebase](https://firebase.google.com/) (Auth, Firestore, Realtime Database — Spark-tier BYOK compatible; Storage optional & unused at runtime) |
| Testing | [Node Test Runner](https://nodejs.org/api/test.html) (`npm run test:unit`) + [Playwright](https://playwright.dev/) (E2E) |
| Admin SDK | [firebase-admin](https://firebase.google.com/docs/admin/setup) (server-side) |
| AI / Genkit | [Genkit](https://firebase.google.com/docs/genkit) + Gemini via `@genkit-ai/googleai` (model catalog in `src/config/gemini-models.ts`, default `gemini-2.5-flash-lite`; Forge generation chain `gemini-3.6-flash` → `gemini-3.5-flash`, overridable via platform settings) |
| PDF Parsing | [pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist) (browser-side text extraction in `src/lib/prepare-documents.ts`, with server-side fallback in `generate-quiz-pdf-flow.ts`) |
| Testing | [Playwright](https://playwright.dev/) (E2E) |
| Deployment | [Vercel](https://vercel.com/) (standalone output) |

---

## Architecture Overview 🏗

Quorena follows a **hybrid architecture** combining server-rendered pages, client-side Firebase SDK for real-time data, and server-side API routes for admin operations.

The Next.js 15 App Router serves as the backbone, with React Server Components for static content and Client Components for interactive real-time features. Authentication is handled client-side via Firebase Auth, with ID tokens verified server-side in API routes using the Firebase Admin SDK. Authorization is enforced at three layers: **client-side route guards** (redirects by role), **API route verification** (role-checked middleware), and **Firestore Security Rules**.

All quiz-scoped data is organized under `quizzes/{quizId}` subcollections (questions, answer keys, participants, submissions), providing fast queries and natural data isolation. The AI PDF Forge pipeline uses Genkit to call Google Gemini with a multi-model fallback chain, retry logic, and JSON repair utilities. Real-time features like battle progression, messaging, and leaderboard updates leverage Firestore's `onSnapshot` listeners for instant state synchronization across clients.

---

## Quick Start 🚀

### Prerequisites

- **Node.js** v20+ (LTS recommended)
- **npm** v10+
- **Firebase project** with Auth (Email/Password + Google), Firestore, and Realtime Database enabled (works on **Firebase Spark** free tier — Firebase Storage is optional and unused at runtime)
- **Google AI API key** from [Google AI Studio](https://aistudio.google.com/app/apikey)

### Installation

```bash
# Clone the repository
git clone https://github.com/kathir-iTech/Knowledge-Arena.git
cd Knowledge-Arena

# Install dependencies
npm install

# Copy environment variables
cp .env.example .env.local

# Edit .env.local with your Firebase config and API keys
```

### Run Development

```bash
# Start the Next.js dev server
npm run dev

# (Optional) Start Genkit flow dev server
npm run genkit:dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

### Key Commands

| Command | Description |
|---|---|
| `npm run dev` | Start Next.js dev server (Turbopack) |
| `npm run build` | Production build |
| `npm run start` | Start production server |
| `npm run lint` | Run ESLint |
| `npm run typecheck` | Run TypeScript type checking |
| `npm run genkit:dev` | Start Genkit flow development UI |
| `npm run test:unit` | Run fast TypeScript unit test suite |
| `npm test` | Run Playwright E2E tests |

---

## Project Structure 📁

```
knowledge-arena/
├── src/
│   ├── app/                    # Next.js App Router
│   │   ├── api/                # API route handlers
│   │   │   ├── admin/          # User management
│   │   │   ├── audit/          # Audit logging
│   │   │   ├── battle/         # Battle engine (start, activate, advance, end, ...)
│   │   │   ├── commander/      # Commander dashboard & requests
│   │   │   │   ├── decision-support/ # Shelved (410) — kept for future wiring
│   │   │   ├── executive/      # Executive workspace, analytics, export, backup
│   │   │   ├── gladiator/      # Gladiator dashboard
│   │   │   ├── knowledge/      # Shelved (410) — kept for future wiring
│   │   │   ├── messaging/      # Conversations, announcements
│   │   │   ├── predictions/    # Shelved (410) — kept for future wiring
│   │   │   └── rate-limit/     # Rate limit checking
│   │   ├── battle/             # Battle room page
│   │   ├── commander/          # Commander portal
│   │   ├── create-quiz/        # Quiz creation page
│   │   ├── executive/          # Executive portal
│   │   ├── gladiator/          # Gladiator portal
│   │   ├── layout.tsx          # Root layout
│   │   ├── page.tsx            # Landing page
│   │   └── globals.css         # Global styles
│   ├── ai/                     # Genkit AI integration
│   │   ├── engines/            # AI engine implementations
│   │   ├── flows/              # Genkit flow definitions
│   │   └── genkit.ts           # Genkit instance
│   ├── components/             # React components
│   │   ├── analytics/          # Analytics charts & tables
│   │   ├── auth/               # Login form
│   │   ├── dashboard/          # Role-specific dashboards
│   │   ├── profile/            # Profile components
│   │   ├── quiz/               # Quiz-related components
│   │   └── ui/                 # Primitive UI components
│   ├── config/                 # App configuration
│   ├── contexts/               # React contexts (AuthContext)
│   ├── firebase/               # Firebase client SDK setup
│   ├── hooks/                  # Custom React hooks
│   ├── lib/                    # Shared utilities & types
│   ├── services/               # Business logic services
│   ├── types/                  # TypeScript type declarations
│   └── middleware.ts           # Next.js middleware
├── tests/                      # Playwright E2E tests
├── docs/                       # Architecture documentation
├── scripts/                    # CLI utility scripts
├── public/                     # Static assets
├── .env.example                # Environment variable template
├── next.config.ts              # Next.js configuration
├── tailwind.config.ts          # Tailwind CSS configuration
├── tsconfig.json               # TypeScript configuration
├── firebase.json               # Firebase configuration
├── firestore.rules             # Firestore security rules
├── firestore.indexes.json      # Firestore composite indexes
├── storage.rules               # Firebase Storage rules
└── Dockerfile                  # Docker container definition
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
| `SIEM_WEBHOOK_URL` | ❌ | Optional SIEM webhook for security telemetry export |
| `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN` | ❌ | Custom auth domain for OAuth |
| `NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET` | ❌ | Firebase Storage bucket URL |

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
| [ARCHITECTURE.md](./ARCHITECTURE.md) | System architecture, data model, auth flow, design decisions |
| [API.md](./API.md) | Complete API endpoint reference |
| [ENVIRONMENT.md](./ENVIRONMENT.md) | Environment variables reference |
| [DEPLOYMENT.md](./DEPLOYMENT.md) | Deployment guide for Vercel |

---

## License

MIT

---

<sub>Maintained by [kathir-iTech](https://github.com/kathir-iTech) · Last verified: October 2026</sub>

