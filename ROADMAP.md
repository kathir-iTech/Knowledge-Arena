# Quorena — Long-Term Architecture Roadmap

**Basis:** current architecture (Next.js App Router + Firebase Auth/Firestore/RTDB + Genkit/Gemini). Every item below fits the existing structures (collections, route patterns, services, flows) — nothing requires a platform rewrite. This roadmap is forward-looking; historical audit notes live in [`docs/archive/AUDIT.md`](./docs/archive/AUDIT.md), and the current security model lives in [`SECURITY.md`](./SECURITY.md).

---

## Version 1.1 — Hardening & Integrity

Small, low-risk improvements that close the gaps found in the final audit. All 10 items have shipped.

| Item | Why | Fit | Status |
|---|---|---|---|
| Server-side battle sweep (scheduler/CRON) | Independent-mode battles never auto-end when a participant disconnects (`endBattleIfAllFinished` requires all finished); dangling `live` arenas accumulate | Adds a periodic job over `quizzes` (created_at/status) — no schema change | **Shipped** — `/api/cron/sweep-battles` |
| Distributed rate limiter | In-memory limiter is per-instance; limits multiply with serverless scale | Swap `SlidingWindowLimiter` store for a Firestore (or Redis) backend behind the same interface; all call sites unchanged | **Shipped** — `FirestoreRateLimiter` (`src/lib/rate-limiter.ts`) |
| Server-side join validation + participant caps | `joinQuiz` is a client-side transaction; no server cap per arena | New route or rules upgrade using existing `participants` subcollection + quiz caps field | **Shipped** — `/api/battle/can-join` + `max_participants` enforcement |
| Enforce presence (`PRESENCE_WINDOW_MS` / `COMMANDER_PRESENCE_WINDOW_MS`) | Constants exist but are unused — staleness never enforced; zombies stay in `waiting`/`ready` rooms | Sweeper uses the existing lastSeen field | **Shipped** — `isOnline()` uses `PRESENCE_WINDOW_MS` (command-center.ts, LiveQuiz/WaitingRoom) |
| Session-cookie auth + token revocation on logout | ID tokens accepted until expiry after sign-out; no server-side logout | `verify-auth.ts` gains a cookie path alongside the Bearer path; AuthContext signOut revokes refresh tokens | **Shipped** — `/api/auth/session` & `/api/auth/logout` (`__session` cookie, `revokeRefreshTokens` + `revoked_tokens/{uid}`), `src/lib/verify-auth.ts`, `src/middleware.ts`, and `AuthContext` |
| Logging completeness | `login_success/login_failed/logout`, `unauthorized_access`, `rate_limited` are declared but never written; insights pages count impossible events | Add server-side login-event capture (client posts to a new `security` log endpoint, or the existing audit route pattern); align insights queries | **Shipped** — `login_success`, `login_failed`, `logout`, `unauthorized_access`, and `rate_limited` write to `security_logs` (`src/lib/security-log.ts`, `/api/auth/session`, `/api/auth/logout`, `/api/rate-limit/check`, `verify-auth.ts`, `rate-limiter.ts`) and feed executive insights |
| Strict state-machine enforcement | `battle-machine.ts` helpers are dead code; routes check status inline; commander `end` can force `finished` from any state | Wire `assertQuizTransition` into the 11 battle routes (drop-in, behavior-identical for legal flows) | **Shipped** — `assertQuizTransition` / lifecycle helpers enforced across battle routes (`start`, `activate`, `pause`, `resume`, `skip`, `archive`, `join`, `can-join`, `submit`, `reconnect`, `transfer-ownership`) and `src/lib/battle-server.ts` (`finishBattle`, `abandonBattle`, `advanceQuestion`, `endBattleIfAllFinished`), tested in `tests/unit/battle-machine.test.ts` |
| Structured logging | 3 bare `console.log` calls in the messages route | Small refactor — logs stay in platform logs, structured payloads | **Shipped** — 0 `console.log` calls remain in `src/app/api/` (including `src/app/api/messaging/conversations/[id]/messages/route.ts`, which uses `auditService.record` and structured `console.error`) |
| Idempotency regression tests | Scoring guards added at the final audit need coverage | Playwright/unit tests around `evaluateQuestionForUser`/`evaluateQuestionForAll` | **Shipped** — pure-helper scoring determinism is covered in `tests/battle-idempotency.spec.ts` and direct transactional double-scoring/race guards in `evaluateQuestionForUser`/`evaluateQuestionForAll` are covered in `tests/unit/battle-server-idempotency.test.ts` |
| String-literal cleanup | `'ready'`/`'finished'` literals in a few places vs `QUIZ_*`/`PS_*` constants | Mechanical refactor | **Shipped** — `QUIZ_*` and `PS_*` constants from `src/lib/constants.ts` are used across battle routes, `src/lib/battle-server.ts`, and dashboard/workspace/gladiator API routes (`commander/dashboard`, `executive/workspace`, `executive/battles`, `gladiator/dashboard`, `gladiator/personalization`) |

---

## Version 1.1.5 — Dedicated Credentials, IP Hardening, & AI Feature Activation

Recent milestone shipping `#1` (Spaced Repetition + Quiz Translation UI), `#2` (Re-enabled Cached AI Summary Engines), Dedicated Credentials Provisioning, and Anti-Clone / IP Protection at `$0`.

| Item | Why | Implementation | Status |
|---|---|---|---|
| Dedicated-credentials access & provisioning | Eliminate open Google self-signup, spam accounts, and exposed production demo creds | `firestore.rules` `users/{uid}` `allow create: if false`; `AuthContext` rejects unprovisioned sign-ins; `/login` unified on Email/Staff ID + Password (`?demo=` gated to `NEXT_PUBLIC_FIREBASE_EMULATOR === 'true'`); `POST /api/admin/users` supports Executive (`commander`/`gladiator`) and domain-locked Commander (`gladiator`) single/bulk provisioning + `<ProvisionAccountDialog />` in `/executive/students` & `CommanderDashboard`; `allowGladiatorRegistration` defaults `false`; `scripts/purge-test-users.mjs` | **Shipped** |
| Legal & anti-clone IP hardening | Keep repo public while blocking turnkey cloning, DevTools source reconstruction, and API quota hijacking | Proprietary `LICENSE` (`Copyright (c) 2026 Kathir / Quorena`); `package.json` `"private": true` + `"license": "UNLICENSED"`; `next.config.ts` `productionBrowserSourceMaps: false`; `src/lib/origin-guard.ts` (`isTrustedAppOrigin` / `assertTrustedOrigin` + `ALLOWED_APP_ORIGINS`) enforced on AI & summary routes | **Shipped** |
| Re-enabled cached AI engines (`#2`) | Replace shelved `410` summary endpoints with `$0` 15-minute cached Gemini insights | Upgraded `decision-support-engine.ts`, `knowledge-engine.ts`, and `prediction-engine.ts` (`getPredictionSummary`) to `runWithAiModelAndKeyRotation` + real Firestore metrics + `ai_summaries` 15m cache + deterministic fallbacks; re-enabled `GET` on `/api/decision-support/summary`, `/api/knowledge/summary`, `/api/predictions/summary`; wired `<AiInsightsSummaryPanel />` into `CommanderDashboard` & `AnalyticsDashboard` | **Shipped** |
| Quiz translation UI & nightly spaced repetition (`#1`) | Complete user-facing translation and automated daily practice arenas | `POST /api/quiz/translate` (`ai_translations/{hash}`) + `<QuestionTranslator />` in `QuestionPreviewModal` & `QuestionReviewPanel`; `GET /api/cron/spaced-repetition` (`MAX_PER_NIGHT = 2`, zero-AI bank assembly) + `ai.spacedRepetitionEnabled` setting (`/api/executive/settings`, `/executive/settings`) + `practiceArenas` in `/api/gladiator/dashboard` & `GladiatorDashboard` | **Shipped** |

---

## Version 1.2 — Product & Experience

User-visible features that slot into existing pages, collections, and services.

| Item | Why / notes | Architecture fit | Status |
|---|---|---|---|
| Notifications (realtime) | `notifications` collection + API + `NotificationBell` + `useRealtimeNotifications` Firestore `onSnapshot` live badge & deduplicated popup toasts across all 3 portals | Existing `NOTIFICATION_TYPES` + live toast diffing | **Shipped** |
| AI version history | Review panel already regenerates questions; keep prior generations per quiz (diff view, revert) | `quiz_generations` collection support + UI in existing review panel; `ai_logs` records each run | Planned |
| Multiple AI providers | Genkit supports providers; catalog (`gemini-models.ts`) already models model choice; `platform_settings.ai.defaultModel` exists | Add `@genkit-ai/*` provider plugin + catalog entries; route through `resolveModel` | Planned |
| Replay | `battle_logs` + `BattleReplay.tsx` timeline player mounted on Executive Battle Detail & Commander Post-Battle Analysis (plain-language controls, mobile-responsive transport scrubber) | Read-only replay UI replaying logs on a timeline; no new writes | **Shipped** |
| Spectator mode | Finished arenas are already readable by participants; add a read-only "view battle" for executives/commanders | Existing `canReadArena` + participants read; Command Center live spectator view | Partial (Command Center live spectator shipped) |
| Achievements | Users/profile already central; `achievements` subcollection + earned flags in battle flows | Write paths in `battle-server.ts` + profile shelf (`AchievementsShelf.tsx`) | **Shipped** |
| Offline support | Firestore persistent cache + `offline-detector` exist; enable offline read caching and a submission queue | `initializeFirestore` cache settings + queue service | Planned |
| Internationalization | Quiz question/option translation (`POST /api/quiz/translate` + `<QuestionTranslator />`, `ai_translations/{hash}`) shipped; app chrome strings remain inline English | Wraps existing pages with a locale dictionary (`next-intl` or lightweight dictionary) for chrome | **Partial** (`quiz_content` shipped / app chrome planned) |
| Tournaments | Built on `quizzes` + `battle_logs`; a bracket needs a parent entity | New `tournaments` collection + bracket subcollection; reuses the battle lifecycle | Planned |

---

## Version 2.0 — Scale & Platform

Structural growth; each item still fits the current core (no rewrite), but changes shared contracts.

| Item | Notes |
|---|---|
| Organization / multi-tenant management | Executives manage orgs of commanders/arenas; add `orgId` to users/quizzes, tenant-scoped rules + workspace queries (index additions; rules `getOrgRole` helper) |
| Plugin architecture | AI Forge flows as pluggable engines (PDF, engines, providers) behind stable interfaces; enables third-party question sources |
| AI scheduler | Automated AI arena scheduling / question-bank refresh jobs at scale via Cloud Tasks (nightly zero-AI bank spaced-repetition bot `/api/cron/spaced-repetition` already shipped in V1.1.5) |
| Team battles | Participant group model (team docs, per-team scoring) — the biggest schema change; requires participant/scoring rework in `battle-server.ts` (derived waiting-room `squads` already shipped) |
| Analytics warehouse export | Move heavy analytics (currently in-executive reads) to scheduled BigQuery sync; dashboards read aggregates |
| PWA / mobile app | Next standalone + service worker; push via FCM (sender id already configured) |
| Multi-region Firestore | Enable for global latency; evaluate consistency implications of transactions |

---

## Explicitly out of scope (don't build)

- Replacing Firestore or the Firebase Auth identity layer
- Rewriting the battle state machine or scoring model
- Introducing a second app framework (client or server)
- Open public self-signup (dedicated-credentials provisioning only — security boundary by design)
- Direct client writes to log collections or `users/{uid}` creation (server-only by design)
