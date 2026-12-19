# Quorena — Features Complete (Single Entry Point: Rounds 1 + 2 + V1.1.5 Hardening & AI Activation)

**Date:** 2026-12-18 (updated from 2026-09-06 Round-2 baseline)
**Status:** Round 1 (1-20) + Round 2 LOCK scope + V1.1 Hardening + `#1` (Spaced Repetition & Quiz Translate UI) + `#2` (Re-enabled Cached AI Summary Engines) + Dedicated Credentials & IP Hardening **SHIPPED** (`0` parked `410` routes remain).
**How to use:** Read §1 → §2 lock table → §3 implementation record → §4 post-Round-2 updates (`#1`, `#2`, Dedicated Credentials, IP Hardening) → §5 preservation/roadmap → §6 contradictions → Appendix for governance.

> Framing: Institutional assessment arena under `$0` (Vercel Hobby + Firebase Spark + free `GEMINI_API_KEYS` csv), single owner + AI agents, no breaking migration without explicit flag. Immutable Perimeter preserved throughout.

---

## 1. Round 1 — 20 features (completed, verified)

| # | Feature | Files | Condition → verdict |
|---|---|---|---|
| 1 | AI Forge pipeline (both roles) | `src/lib/prepare-documents.ts`, `src/ai/flows/generate-quiz-pdf-flow.ts`, `src/services/forge-job.service.ts`, `src/components/quiz/PDFQuizGenerator.tsx` | Working → Shipped (with `?tab=bank` & readiness probe) |
| 2 | Question Bank sets + bulk | `src/app/api/executive/question-bank/sets/*`, `src/lib/quiz-sets.ts` | Shipped |
| 3 | Set Detail curation | `src/app/executive/question-bank/sets/[setId]/*` | Shipped |
| 4 | Analytics + Dashboard | `src/services/analytics.service.ts`, `src/app/api/executive/analytics-data/route.ts` | Shipped (plus `<AiInsightsSummaryPanel />`) |
| 5 | Battle History/Detail | `src/app/api/executive/battles/*` | Shipped |
| 6 | Workspace Mission Control | `src/app/api/executive/workspace/route.ts` | Shipped |
| 7 | Command Center / spectator | `src/components/executive/command-center/*`, `src/lib/command-center.ts` | Shipped |
| 8 | AI Logs + Insights | `src/app/api/executive/insights/route.ts`, `src/ai/key-resolver.ts` | Shipped |
| 9 | Unified search (exec+commander) | `src/app/api/executive/search/route.ts`, `src/app/api/commander/search/route.ts`, `src/lib/search.ts` | Shipped |
| 10 | Architect manual + Copilot | `src/components/quiz/QuizCreatorForm.tsx`, `AICopilot.tsx`, `src/ai/flows/copilot-flow.ts`, `src/services/arena-creation.service.ts` | Shipped (with origin guard & readiness check) |
| 11 | Review Panel → publish | `src/components/quiz/QuestionReviewPanel.tsx`, `src/app/create-quiz/page.tsx` | Shipped (with `<MathText>` & `<QuestionTranslator />`) |
| 12 | Commander history/analysis/edit | `src/app/commander/history/*`, `analysis/[quizId]/*`, `edit-arena/[quizId]/*`, `src/services/quiz.service.ts` | Shipped |
| 13 | Join flow (domain/late-join/session) | `src/services/participant.service.ts`, `firestore.rules`, `BattleRoomLoader.tsx` | Shipped |
| 14 | Personalization | `src/ai/engines/prediction-engine.ts`, `gladiator/personalization|recommendations` | Shipped |
| 15 | Gladiator history | `src/app/gladiator/history/*`, `getStudentHistory` | Shipped |
| 16 | Live room | `src/components/quiz/LiveQuiz.tsx`, `src/lib/battle-machine.ts`, `src/lib/client-clock.ts`, `src/services/presence.service.ts` | Shipped (with `<MathText>`) |
| 17 | Lifecycle / zombie sweep | `src/lib/battle-server.ts`, `src/app/api/cron/sweep-battles/*`, `BattleRoomLoader` | Shipped |
| 18 | Scoring + governance | `quizzes/{id}/config/settings`, `src/lib/battle-machine.ts`, `AdvancedGovernanceSection` | Shipped |
| 19 | Mindmap + explanations | `src/ai/flows/mindmap-flow.ts`, `explanation-flow.ts` | Shipped |
| 20 | Waiting room + countdown | `src/components/quiz/WaitingRoom.tsx`, `BattleRoomLoader` | Shipped |

Gladiator search (`collectionGroup`) remains scoped to the participant's own arenas. Session cookies (`__session`, `/api/auth/session`, `/api/auth/logout`, middleware portal protection) shipped in V1.1; org tenancy, analytics warehouse, and full offline PWA queue remain parked.

---

## 2. Round 2 — Lock table 21-40 (updated for `#1`, `#2`, Dedicated Credentials & IP Hardening)

| # | Feature | Verdict | Trigger / note |
|---|---|---|---|
| 21 | Multi-tenant `orgId` | PARK | 2nd institution (total blast radius) |
| 22 | CAT/IRT next-item `I_i=a²P(1-P)` | SHIPPED | Pure `cat-engine.ts`, `N≥30` gate, wired in `battle-server.ts` |
| 23 | WebRTC P2P | PARK (hard) | Needs TURN (paid); RTDB authoritative |
| 24 | Anomaly telemetry `S_cheat` | SHIPPED (telemetry-only) | Never blocks submit; `warn_only`, `/api/battle/anomaly` |
| 25 | Dual-agent critique `D(Q)` | SHIPPED (flagged) | `platform_settings.ai.critiqueEnabled`, quota-gated |
| 26 | Tournaments (Swiss/elim, 16 cap) | CONDITIONAL | Confirmed event |
| 27 | Offline PWA queue + HMAC | CONDITIONAL | PWA shell + Wi-Fi evidence; `submittedAt==request.time` frozen |
| 28 | KaTeX render-only | SHIPPED | `MathFormula.tsx` / `MathText` across review, preview & live play; stores byte-identical |
| 29 | Gamification XP `(Score·0.1)(1+0.05·Streak)` | CONDITIONAL-LOCK | Achievements shelf shipped; incentive list defined |
| 30 | Vision bbox `Conf>0.85` | CONDITIONAL | Diagram pilot set; within 24-budget |
| 31 | Acoustic TTS | PARK (hard) | Classroom chaos; labels already cover a11y |
| 32 | SSO SAML/OIDC | PARK (blocked) | IdP metadata + test accounts |
| 33 | RBAC masks `(Mask&Cap)==Cap` | SHIPPED | Additive `hasPermission`, server-side only |
| 34 | BigQuery CDC | PARK | No BI reader; Blaze-gated functions |
| 35 | i18n + quiz translate | **SHIPPED (content + UI)** / PARK (chrome) | `POST /api/quiz/translate` (`ai_translations/{hash}`) + `<QuestionTranslator />` in `QuestionPreviewModal` & `QuestionReviewPanel`; app chrome i18n parked |
| 36 | Spaced repetition `R=e^{-t/s}` | **SHIPPED (budget-capped)** | `GET /api/cron/spaced-repetition` (`MAX_PER_NIGHT = 2`, zero-AI bank assembly) + `ai.spacedRepetitionEnabled` toggle + Gladiator daily practice cards |
| 37 | Co-commanders LWW+presence | SHIPPED | `canEditQuiz` widening audited + RTDB co-edit presence + `isNewerWrite` LWW |
| 38 | Session revocation `¬Exists(revoked)` | SHIPPED | `/api/auth/session` + `/api/auth/logout` issuer + `revoked_tokens/{uid}` checker in `verify-auth.ts` |
| 39 | SIEM CEF exporter | SHIPPED | Fire-and-forget, warn-only failures (`src/lib/siem.ts`) |
| 40 | Squads `ΣS(u)(1+0.1·active)` | SHIPPED | Post-commit derived aggregation (`src/lib/squads.ts`) + pre-start squad rules |
| R2-20 | Idempotency suite | SHIPPED | `tests/battle-idempotency.spec.ts` + `tests/unit/battle-server-idempotency.test.ts` |
| R2-16 | Participant caps | SHIPPED | Nullable `max_participants` + counter, fail-open |
| R2-1 | `search_df` table | SHIPPED | `/api/cron/search-df` + `resolveDf` in `src/lib/search.ts` |

---

## 3. Round 2 core implementation record (21-40)

Additive only; `battle-server` tx blocks, `verify-auth` parsers, `firestore.rules` gates (except one audited widening), `presence` disposers, `rate-limiter` counters, `key-resolver` sync block, `prepare-documents` budgets, scoring math — all preserved.

**Pure libs & UI helpers:**
- `src/lib/cat-engine.ts` — `twoPL`, `fisherInformation`, `estimateAbility`, `isCalibrated` (`IRT_MIN_N 30`), `selectNextQuestion`.
- `src/lib/permissions.ts` — `CAPABILITIES` bit positions, `ROLE_MASKS`, `maskForRole`, `hasPermission`.
- `src/lib/siem.ts` — `toCEF` + `dispatchSIEM` fire-and-forget.
- `src/lib/anomaly.ts` — `variance`, `scoreAnomaly`, finite-clamped (wired to `/api/battle/anomaly`).
- `src/lib/co-edit.ts` — `isNewerWrite`, `coEditorsOnQuestion` (presence-aware LWW helpers).
- `src/lib/squads.ts` — `squadScore` / `computeSquadStandings` derived sum + activity bonus.
- `src/components/quiz/MathFormula.tsx` — `MathText` / KaTeX render-only helper (wired across `QuestionReviewPanel`, `QuizReview`, `LiveQuiz`, `QuestionPreviewModal`, `QuestionTranslator`).

**Additive rules & cron routes:**
- `src/lib/constants.ts` — `COLLECTIONS.SEARCH_DF`, `SQUADS`, `AI_TRANSLATIONS`.
- `src/lib/verify-auth.ts` — `hasPermission` re-export + `isRevoked` (`revoked_tokens/{uid}` + `verifySessionCookie`).
- `src/lib/security-log.ts` — bounded timeout (`4000ms`), concise transient `console.warn`, `dispatchSIEM` forwarding.
- `src/ai/flows/generate-quiz-pdf-flow.ts` — `isCritiqueEnabled` + heuristic `critiqueQuestions`.
- `src/services/participant.service.ts` + `src/app/api/battle/can-join/route.ts` — `max_participants` + `participantCount` check.
- `src/app/api/cron/search-df/route.ts` — `Bearer CRON_SECRET`, paginated `question_bank` DF sync.
- `src/app/api/cron/spaced-repetition/route.ts` — `Bearer CRON_SECRET`, `spacedRepetitionEnabled !== false`, `getKeyHealth` gate, `MAX_PER_NIGHT 2`, O(day) `practice_date` query, idempotent per UTC day + UID.
- `src/app/api/quiz/translate/route.ts` — `commander|executive`, `assertTrustedOrigin`, `ai_translations/{hash}` cache + Gemini translation (`runWithAiModelAndKeyRotation`), never mutates source questions.

---

## 4. Post-Round-2 Updates (`#1`, `#2`, Dedicated Credentials & IP Hardening)

### `#2` — Re-enabled Shelved AI Summary Engines (`$0` Cached)
- **`src/ai/engines/decision-support-engine.ts`, `knowledge-engine.ts`, `prediction-engine.ts` (`getPredictionSummary`):** Upgraded from legacy `ai.definePrompt` / shelved `410` stubs to `runWithAiModelAndKeyRotation` + Zod schema + `repairJson` + `getAiPlatformConfig()` + real Firestore telemetry (`quizzes`, `question_bank`, `participants`) + **15-minute `ai_summaries/{cacheKey}` Firestore cache** + deterministic fallback helpers (`buildFallback*Summary`). (`getQuizRecommendations` in `prediction-engine.ts` remains untouched.)
- **`src/app/api/decision-support/summary/route.ts`, `knowledge/summary/route.ts`, `predictions/summary/route.ts`:** Re-enabled `GET` handlers guarded by `assertTrustedOrigin`, `verifyFirebaseTokenWithAnyRole(['commander', 'executive'])`, `enforceRateLimit`, `?refresh=true`, `aiLogService.record`, and `mapAiRouteError` (`503`, `403`, `429`, `504`). Zero `410` routes remain in `src/app/api/`.
- **`src/components/ai/AiInsightsSummaryPanel.tsx`:** Mounted in `CommanderDashboard.tsx` and `AnalyticsDashboard.tsx`, rendering cached/refreshed Decision Support, Knowledge Coverage, and Engagement Prediction cards with readiness and error handling.

### `#1` — Quiz Translation UI & Spaced-Repetition Full Wiring
- **`src/components/quiz/QuestionTranslator.tsx`:** Client UI calling `POST /api/quiz/translate` with quick language buttons (`ta`, `hi`, `es`, `fr`, `de`, `ja`, `ar` + custom tag), `<MathText>` rendering, `Cached`/`Gemini` badges, and `503`/`403`/`429` handling; embedded in `QuestionPreviewModal.tsx` and `QuestionReviewPanel.tsx`.
- **`src/app/api/executive/settings/route.ts` & `src/app/executive/settings/page.tsx`:** Added `ai.spacedRepetitionEnabled` (`default: true`), synced top-level `spacedRepetitionEnabled` on `PUT`/`PATCH` for the cron worker, and added the Nightly Spaced-Repetition Practice Bot toggle under Settings → AI.
- **`src/app/api/gladiator/dashboard/route.ts` & `src/components/dashboard/GladiatorDashboard.tsx`:** Returns up to 3 `QUIZ_WAITING` `practiceArenas` (`source === 'spaced_repetition'`, `target_uid === auth.uid`) and displays Daily Spaced-Repetition Practice cards with one-click `/battle/[quizId]` launch.

### Dedicated-Credentials Access & Provisioning
- **`firestore.rules.template` → `firestore.rules`:** `match /users/{userId}` `allow create: if false;` (server-only user creation).
- **`src/contexts/AuthContext.tsx`:** Removed client self-provisioning (`transaction.set`); unprovisioned logins immediately sign out and reject with `'Account not recognized — contact your Executive or Commander'`.
- **`src/components/auth/LoginForm.tsx`, `src/app/login/page.tsx`, `src/lib/demo-accounts.ts`:** Removed `Continue with Google` public self-signup; unified around Dedicated Credentials Sign-In; `?demo=` prefill strictly gated to `NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'`.
- **`src/app/api/admin/users/route.ts` & `src/components/auth/ProvisionAccountDialog.tsx`:** `POST /api/admin/users` supports Executive (`commander` or `gladiator`), Commander (`gladiator` strictly locked to their own `institution_domain`), single or bulk CSV/paste provisioning (up to 100), auto-generated strong temp passwords, and `mustChangePassword`; wired into `/executive/students` and `CommanderDashboard`; `auth.allowGladiatorRegistration` defaults `false`.
- **`scripts/purge-test-users.mjs`:** Dry-run-first test/spam account cleanup script protecting `@rplcompass.test`, `--preserve-domain`, `--keep-emails`, `--keep-uids`, and executive accounts.

### IP & Anti-Clone Hardening (`$0`)
- **`LICENSE`:** Explicit **Proprietary — All Rights Reserved** license (`Copyright (c) 2026 Kathir / Quorena`).
- **`package.json`:** `"private": true` and `"license": "UNLICENSED"`.
- **`next.config.ts`:** `productionBrowserSourceMaps: false`, `poweredByHeader: false`, strict security headers, `experimental.ppr: false`.
- **`src/lib/origin-guard.ts`:** `isTrustedAppOrigin` & `assertTrustedOrigin` blocking foreign `Origin` / `Referer` / `sec-fetch-site: cross-site` calls (`403`) across `/api/copilot`, `/api/quiz/translate`, `/api/decision-support/summary`, `/api/knowledge/summary`, and `/api/predictions/summary`, while allowing `knowledge-arena.vercel.app`, Vercel/site URLs, `ALLOWED_APP_ORIGINS`, `CRON_SECRET`, and `localhost`/`127.0.0.1` in non-production/emulator environments.

---

## 5. Preservation matrix + roadmap (binding on future edits)

| Subsystem | File & lines | Directive |
|---|---|---|
| Atomic battle tx | `src/lib/battle-server.ts:256-930` | Zero refactoring; squad/CAT/adaptive post-commit only |
| Token claims & triad | `src/lib/verify-auth.ts:1-227` | Parsers untouched; new readers additive |
| Rule matrix | `firestore.rules` via `firestore.rules.template` + `scripts/generate-firestore-rules.js` | Compile-only (`npm run rules:generate`); `users/{uid}` `create` locked `false` |
| RTDB presence | `src/services/presence.service.ts`, `database.rules.json` | `onDisconnect` immutable; 23 parked, 27 conditional |
| Rate limiter | `src/lib/rate-limiter.ts` | Frozen; new routes apply `enforceRateLimit` |
| Key rotation | `src/ai/key-resolver.ts` | Sync block immutable; flows reuse `withGeminiKeyRotation` |
| Ingestion budgets | `src/lib/prepare-documents.ts` | `24/40k/6`, `200k`, `TICK_QA 5` frozen |
| Scoring math | `src/lib/battle-machine.ts` | Frozen per out-of-scope; readers only |

---

## 6. Contradictions vs prior docs (historical discipline)

- Supplied WebRTC-as-upgrade contradicts Phase-64 ghost-free RTDB + `$0` (TURN paid) — parked (§23).
- Supplied MathLive-input contradicts bundle/team — narrowed to KaTeX render (§28), stores byte-identical.
- Supplied CRDT contradicts single-owner cost — narrowed to LWW+presence (§37); CRDT to V2.0+paying client.
- SSO without IdP XML is blocked, not just parked (§32).
- Raising vision budgets breaks `contentHash` hit rate (miss storm) — frozen (§30).
- Gladiator search stays out of `search_df` work — same boundary as Round-1 Feature 9.
- All 4 previously shelved `410` AI routes (`/api/quiz/translate`, `/api/decision-support/summary`, `/api/knowledge/summary`, `/api/predictions/summary`) are now re-enabled, origin-guarded, cached, and wired to UI (`#1` and `#2`).

---

## Appendix — doc map + enterprise governance (research-handling, zero code impact)

Retained originals (history): `FEATURE_INVENTORY.md`, `features_audit_1.md`, `FEATURE_GOLDEN_RULES.md`, `FEATURE_GOLDEN_RULES_ROUND2.md`. This file is the single entry point going forward.

Enterprise governance (supplied Part 2) adopted as artifact-handling policy only: `share.gemini.google`/`g.co/gemini/share` links live while source activity persists; per-link/global `Delete all links` decommissions (redirect `gemini.google.com`, title *Gemini - direct access to Google AI*); tenant disable blocks new links (existing until user-deleted); `Continue this chat` forks for 18+ (fork survives source delete); subscription-gated continuation; custom-Gems view-only; Drive-based sharing default (inherits Drive ACLs, all tiers from 2026-06-03), link-sharing OFF by default for corporate; OU/group segmentation; audit `Shared chats`/`Gems`. Expired-link inaccessibility is expected platform behavior, not data loss — re-share from Drive source. No Quorena route/rule/cron derives from it.
