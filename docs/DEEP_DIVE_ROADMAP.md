# Quorena Deep-Dive Product, Architecture & Real-World Scaling Roadmap

Audited read-only against `main` (`src/app/**`, `src/components/**`, `src/services/**`, `src/lib/**`, `src/ai/**`, `vercel.json`, `next.config.ts`, `firestore.indexes.json`). Every finding below cites verified code behavior and pairs concrete backend/data changes with real user-facing UI.

---

## Executive Snapshot & Hard `$0` Ceiling Math

Quorena already ships a strong core: 49 App Router pages, 90+ API routes, signed HMAC answer submissions, RTDB presence, multi-key Gemini REST rotation, async tick-based PDF Forge (474-page PDF -> 10 grounded MCQs in 2 ticks), role-scoped error boundaries, and inline LaTeX + `` `code` `` rendering.

**Where it breaks first under real school/college load on Firebase Spark + Vercel Hobby (`$0`):**

| Resource | `$0` Limit | Actual Code Cost (Measured from Queries) | Real Ceiling Today |
|---|---|---|---|
| **Firestore Reads** | 50,000 / day | 1 synchronized class battle (`N=50`, `Q=10`): `battle/join` reads full `participants` inside tx (~1,225 R) + `submit` + `rate_limits` (~4,000 R) + `participants` `onSnapshot` fan-out (~25,000 R) = **~31,000 R** | **~1 battle of 50 students/day** or **~3–4 battles of 25/day** |
| **Firestore Writes** | 20,000 / day | Per battle (`N=50`, `Q=10`): `rate_limits` (~1,000 W) + `submissions` (500 W) + `participants` score/status + `quizRef.participantCount` hot doc (1 W/sec sustained cap!) = **~2,200 W** | Join storms >25 students contend on `quizRef` |
| **RTDB Concurrent Connections** | 100 simultaneous | `presenceService.setPresence` opens 1 socket per active user in waiting/live rooms | **Hard cap: ~95 students + 1–5 staff simultaneously** |
| **Executive Mission Control** | 50,000 reads/day | `GET /api/executive/workspace` loads up to 5k `question_bank` + 2k `quizzes` + all `users` + **every** finished quiz's `participants` subcollection | **1,000–10,000+ reads per single page refresh** at school scale |
| **Gladiator Dashboard** | 50,000 reads/day | `GET /api/gladiator/dashboard` reads last 10 finished quizzes' full `participants`, `answerKeys`, and up to 100 `submissions` per load | **~150–500 reads per student load** (100 students = 30–100% of daily quota) |
| **Vercel Hobby Crons** | 1× / day per cron | `vercel.json` pins 4 daily crons (`sweep-battles`, `forge-worker`, `search-df`, `spaced-repetition`) | Non-commercial license only; upgrade to Pro required before charging `.com` customers |

---

## 1. Arena Battleground (Live Experience & Anti-Cheat)

### Verified Gaps in Code
1. **O(N²) Firestore `join` transaction + hot-document contention** — `src/app/api/battle/join/route.ts:68,179,198` runs `tx.get(quizRef.collection('participants'))` inside a transaction on every joining student and updates `quizRef.participantCount` each time. Fifty students scanning a QR code simultaneously trigger 1,225 tx reads plus Firestore contention aborts.
2. **O(N²) live leaderboard fan-out** — `src/services/participant.service.ts:97` subscribes every Gladiator in a room to the full `participants` collection. Moving leaderboard projections to a single RTDB node (`leaderboards/{quizId}`) or one server-written summary doc drops a 50-student battle from ~25,000 reads to ~500 reads.
3. **Hard-capped live submission counter** — `src/components/quiz/LiveQuiz.tsx:954` uses `.limit(100)` on `submissions` `onSnapshot`, silently undercounting classes larger than 100 students.
4. **Split anti-cheat authority** — `src/components/quiz/LiveQuiz.tsx:965-975` computes `newCount = (participant.violations_count || 0) + 1` client-side, while `src/app/api/battle/anomaly/route.ts:49-133` was telemetry-only (only `auto_flag`, never increments `violations_count`, never blocks, returns HTTP `200` on error). *(Note: `@backend-audit` and `@ui-auditor` are hardening this in parallel.)*
5. **No Firestore-backed offline answer queue / mid-question resume banner** — `LiveQuiz.tsx:933` syncs confirmed answers via `onSnapshot` on the submission doc, but if mobile Wi-Fi drops right as a student taps an option before `POST /api/battle/submit` finishes, there is no pending-retry queue tied to the HMAC signature/nonce + `clientTime` window (`SUBMIT_CLOCK_SKEW_TOLERANCE_MS = 5000ms` in `src/lib/constants.ts:73` is tight on mobile clock drift!).
6. **Stale client-vs-server `battle_mode` handling & Commander auto-advance read cost** — `src/app/api/battle/auto-advance/route.ts:73` reads the entire `questions` subcollection on every retry while waiting for the Commander presence grace window.
7. **2PL Adaptive CAT is effectively dormant** — `src/lib/cat-engine.ts:13,45-51` gates 2PL Fisher-information selection on `submittedCount >= 30` and finite `a` (`irtDiscrimination`) and `b` (`irtDifficulty`). `src/lib/battle-server.ts:79-106` (`toCatBank`) reads those fields from `questionStats`, **but `writeQuestionStats` (`src/lib/battle-server.ts:273-288`) never writes `userCorrect`, `irtDifficulty`, or `irtDiscrimination`.** Likewise `src/services/analytics.service.ts:557-570` expects `userCorrect`/`perUserCorrect`/`userCorrectMap` — always `undefined` — so item discrimination is always `null` and CAT always falls back to raw `pValue` variance.

---

## 2. AI Pipeline & Content Quality

### Verified Gaps in Code
1. **Single-question regenerate bypasses the async job pipeline** — `src/app/create-quiz/page.tsx:184-192` calls synchronous Server Actions (`generateQuizFromExtracted` / `generateQuizFromPDF`) with a `120000ms` client timeout, risking Vercel's 60s `FUNCTION_INVOCATION_TIMEOUT` on large PDFs.
2. **Draft `localStorage` overflow risk** — `src/app/create-quiz/page.tsx:105` persists `forgeParams.current` (including full `documents`, up to 450,000 chars of extracted PDF text!) into `localStorage` under `ka_draft_${user.id}`, silently failing past the browser's ~5 MB storage limit and dropping review drafts.
3. **400+ page PDF compaction loses section structure and code blocks** — `src/lib/prepare-documents.ts:239-255` slices each page to a flat `perPageBudget` (~947 chars on a 474-page book like `OOPS.pdf`) mid-sentence and strips newlines via `cleanExtractedPageText` (`[ \t]{2,}` is fine, though PDF text items are joined with single spaces at line 349, flattening Java/Python indentation and multi-line code listings into prose).
4. **Scanned/image OCR ceiling** — `src/lib/prepare-documents.ts:78` caps scanned pages at `MAX_SCANNED_PAGE_IMAGES = 6` per PDF. A 20-page handwritten or slide-scan PDF silently ignores pages 7–20 except for a small warning banner.
5. **No Bloom's taxonomy or topic-distribution blueprint** — `src/ai/flows/generate-quiz-pdf-flow.ts` controls only `easy | moderate | hard` across chunks. Real faculty need "30% Recall, 40% Application, 30% Analysis" and explicit unit/chapter balance (shown as a unit breakdown bar on `Question Review`).
6. **Weak cross-job semantic dedupe** — `dedupeForgeQuestions` (`src/ai/flows/generate-quiz-pdf-flow.ts:1279`) uses `> 0.90` exact-token Jaccard overlap. Paraphrased duplicates (e.g., two questions testing Red-Black tree rotation counts with different wording) slip through and waste slots.
7. **Bundle bloat from global `outputFileTracingIncludes`** — `next.config.ts:16-24` traces `./node_modules/pdfjs-dist/**/*`, `./node_modules/@napi-rs/**/*`, `cmaps`, `standard_fonts`, and `wasm` into `/*` (every serverless route in the app), inflating cold starts and deploy sizes for routes that never touch PDFs.
8. **AI cache & cost observability** — `ai_logs` records model/success/duration, but not `promptTokens`, `outputTokens`, `thoughtsTokenCount`, or cache hit ratio (`forge_cache`, `ai_translations`, `ai_summaries`), so Executives cannot see true free-tier RPM/TPM headroom before hitting 429s.

---

## 3. Multi-Tenant Real Schools & Colleges Readiness

### Verified Gaps in Code
1. **No first-class `organization` / `orgId` tenant entity** — Isolation relies on nullable `institution_domain` strings copied onto `users`, `quizzes.allowed_gladiator_domain`, and `invite_codes.institutionDomain`. There are no org-level settings, seat quotas, retention policies, or department/section hierarchies (`CSE-A`, `Sem 3`).
2. **Invite code trust & spoofing gaps** — `src/app/api/commander/invites/route.ts:118-121` silently sets `institutionDomain = null` if a Commander lacks `institution_domain`, making that code open to arbitrary email addresses. `src/app/api/auth/activate-invite/route.ts:107-136` creates accounts with `emailVerified: false` — anyone with a domain-locked code can register `realstudent@college.edu` first and squat the student's institutional identity unless email verification or a Commander approval queue is required. Also no `cohort`/`section` tag or `requiresApproval` toggle.
3. **Cross-tenant leak in Question Bank, Spaced Repetition & Predictions**:
   - `src/app/api/executive/question-bank/route.ts`: single global collection, **Executive-only**. Commanders cannot store/reuse their own department bank without asking an Executive.
   - `src/app/api/cron/spaced-repetition/route.ts:248,361`: reads global `question_bank.limit(200)` with **zero org/domain filter**, creates quizzes with `allowed_gladiator_domain: null`, and is hard-capped at `MAX_PER_NIGHT = 2` (unusable past 2 students/day).
   - `src/ai/engines/prediction-engine.ts:119`: reads global `question_bank.limit(200)` even when scoped to a single Commander.
4. **Squads are half-wired** — `src/lib/squads.ts` computes derived squad standings and `WaitingRoom.tsx` reads `squad_id`, `src/services/participant.service.ts:74` writes it, yet there is no Commander team-balancing flow (random/snake draft by past average score), no pre-battle CSV squad import, and no squad vs squad trophy history on Gladiator profiles.
5. **Co-edit presence without edit locking** — `src/lib/co-edit.ts` + `QuizEditor.tsx:112` show co-editor avatars on RTDB, but there is no server-enforced optimistic version check (`updatedAt` precondition) on `PUT` saves, so two teachers editing one question overwrite each other silently.
6. **Student privacy & FERPA/DPDP hygiene** — `src/app/api/executive/export/route.ts:36-60` dumps raw `users` documents (no field allowlist, no anonymization toggle, no `institution_domain` filter). There is no self-service/admin student data purge workflow (delete submissions + anonymize leaderboard history + audit receipt) required by schools and India DPDP / US FERPA / GDPR.

---

## 4. Reliability, Observability & `$0` Scaling Hygiene

1. **Pre-aggregated counters (`stats/global`, `orgs/{orgId}/stats`)** — Replace full-collection scans in `src/app/api/executive/workspace/route.ts:105-197` with incremental atomic counters updated on quiz finish, user create, and question import (reconciled once daily by cron). Cuts Mission Control from **1,000–10,000+ reads/load to ~5 reads/load**.
2. **Firestore `rate_limits` transaction tax** — `src/lib/rate-limiter.ts:48-84` burns `1 tx read + 1 tx write` on *every* rate-limited endpoint (`battle:submit`, `gladiator:dashboard`, `executive:workspace`). High-frequency read endpoints on Spark can use bounded in-memory sliding windows per instance (for non-auth/non-billing abuse throttling) while keeping Firestore-backed limits strictly for auth, invites, and AI endpoints.
3. **Gladiator dashboard read amplification** — `src/app/api/gladiator/dashboard/route.ts:124-199` recomputes `wins` and `accuracy` from raw `participants` + `answerKeys` + `submissions` on every page load. Writing `totalAnswered`, `totalCorrect`, `wins`, and `lastScore` onto a denormalized `users/{uid}/summary/stats` doc inside `awardBattleAchievements` (`src/lib/battle-server.ts:294`) cuts dashboard loads from **~150–500 reads to 2–4 reads**.
4. **Scoped `outputFileTracingIncludes` in `next.config.ts:16-24`** — Restrict `pdfjs-dist` / `@napi-rs/canvas` tracing strictly to `/api/forge/**` and server-action legacy PDF routes instead of `/*` to shrink serverless bundles and cold starts.
5. **Missing TTL cleanup cron & composite index audit** — `rate_limits` docs carry `expiresAt` (`rate-limiter.ts:57`), `ai_translations` and `forge_cache` carry `expiresAt`, yet Firestore TTL policies require manual console activation (no automated batch sweep in `cron/sweep-battles` for `rate_limits`). Confirm `practice_date` index exists for `spaced-repetition/route.ts:265` and `target_uid` index exists for `gladiator/dashboard/route.ts:41` (neither is declared in `firestore.indexes.json`!).

---

## 5. Flagship Differentiators (Grounded in Existing Foundations)

- **True Adaptive 2PL Quizzes (`cat-engine.ts` + `writeQuestionStats`)**: Actually persist `userCorrect` / `pValue` / `irtDifficulty` / `irtDiscrimination` after each battle so item difficulty and discrimination auto-calibrate once `N >= 30`, unlocking real adaptive placement exams and flagging bad/ambiguous distractors (`discrimination < 0.15`) inside `PostBattleAnalysis` and `QuestionBank`.
- **Commander Gradebook & Printable Exam Paper Export**: `executive/export` only serves raw admin CSV/JSON. Add Commander-scoped exports directly inside `PostBattleAnalysis` and `Question Bank Sets`: student gradebook CSV (scores, accuracy, violations, timestamps, option letters), Moodle XML / Aiken / QTI export, and clean print-to-PDF formatted exam paper + separate answer key using existing `MathText`.
- **Shareable Read-Only Replay Links (`BattleReplay.tsx`)**: Token-gated `/replay/[shareToken]` view (anonymized student names option, expiring link) so teachers can share post-battle reviews in WhatsApp/Classroom/LMS without issuing accounts.
- **Per-Student Mastery & Distractor Remediation**: Aggregate missed-question tags from `submissions` into a real topic mastery heatmap on `/gladiator/profile` and `/commander/analysis/[quizId]`, paired with 1-click "Launch 5-Q Remediation Practice" using the student's actual wrong questions (zero AI quota!).
- **Live Question Confidence / "Why Wrong" Micro-Review**: Post-battle review card combining existing `POST /api/quiz/explanation` (cached) + `POST /api/quiz/translate` (cached) so students immediately see step-by-step misconceptions in their preferred language without extra LLM spend after the first view.

---

## Prioritized Execution Roadmap

### Now — High Impact, `$0` Cost (1–3 days each)

| Priority | Item | Backend / Data | Real UI Surface | Files | Effort |
|---|---|---|---|---|---|
| **P0** | **Stop O(N²) `battle/join` & live leaderboard fan-out** | Replace full `participants` tx read with atomic counter shard/check + mirror compact leaderboard snapshot `{ uid, name, score, rank, status }` to RTDB `leaderboards/{quizId}` | Live leaderboard updates instantaneously on `LiveQuiz` & `SpectatorDrawer` with zero Spark quota blowout | `src/app/api/battle/join/route.ts`, `src/lib/battle-server.ts`, `src/services/participant.service.ts`, `src/components/quiz/LiveQuiz.tsx` | 2d |
| **P0** | **Move `create-quiz` single-question regen & draft storage off risky limits** | Route single-question regen through `/api/forge/jobs` (1-tick job) and strip raw `documents` text from `ka_draft_${uid}` (store metadata/hash or IndexedDB) | Users never hit 60s timeout on Regenerate or silent `localStorage` QuotaExceeded drops | `src/app/create-quiz/page.tsx`, `src/app/api/forge/jobs/route.ts` | 1d |
| **P0** | **Pre-aggregate Gladiator & Executive stats** | Maintain `users/{uid}/stats/summary` on battle finish (`awardBattleAchievements`) and `platform_stats/global` counters (reconciled by cron); replace full scans | Instant Mission Control & Gladiator Dashboard loads with 95%+ fewer Firestore reads | `src/lib/battle-server.ts`, `src/app/api/gladiator/dashboard/route.ts`, `src/app/api/executive/workspace/route.ts` | 2d |
| **P1** | **Wire real `userCorrect` + IRT calibration into `writeQuestionStats`** | Persist per-question `userCorrect` count/map (bounded) + compute/update `pValue`, `discrimination`, `irtDifficulty`, `irtDiscrimination` at `N >= 30` | `PostBattleAnalysis` displays real distractor warnings + `Adaptive CAT` activates real 2PL selection | `src/lib/battle-server.ts`, `src/services/analytics.service.ts`, `src/components/commander/PostBattleAnalysis.tsx` | 1.5d |
| **P1** | **Fix missing `firestore.indexes.json` entries & scope `next.config.ts` tracing** | Add composite indexes for `quizzes (target_uid, source, status)` & `(practice_date)`; scope `outputFileTracingIncludes` away from `/*` | Prevents silent `catch(() => null)` index failures on `spaced-repetition`/`dashboard` and cuts cold starts | `firestore.indexes.json`, `next.config.ts` | 0.5d |
| **P1** | **Preserve PDF code indentation & lower jaccard near-dup threshold** | Preserve line breaks in `extractPdfFile` when `item.hasEOL` is true; lower `dedupeForgeQuestions` similarity threshold or compare normalized stems/answer pairs | Cleaner Java/Python code snippets from textbooks (rendering straight into `<MathText>`) and fewer paraphrased duplicates | `src/lib/prepare-documents.ts`, `src/ai/flows/generate-quiz-pdf-flow.ts` | 1d |
| **P1** | **Remove 100-submission cap & add Commander CSV Gradebook export** | Use server-maintained `question.submittedCount` or RTDB counter instead of `limit(100)`; add `GET /api/battle/[quizId]/export?format=csv` | Accurate class count for 100+ lecture halls + 1-click gradebook download in `PostBattleAnalysis` | `src/components/quiz/LiveQuiz.tsx`, `src/app/api/battle/[quizId]/analysis/route.ts`, `src/components/commander/PostBattleAnalysis.tsx` | 1d |
| **P2** | **Offline-resilient answer queue & generous clock-skew sync** | Store pending signed submission in `sessionStorage` with automatic retry using `/api/clock` offset (`src/lib/client-clock.ts`) | Mobile students on flaky campus Wi-Fi see `"Saving…"` -> `"Locked In"` instead of losing an answer | `src/components/quiz/LiveQuiz.tsx`, `src/lib/submit-answer.ts` | 1d |

### Next — School / College Pilot Readiness (1–2 weeks)

| Priority | Item | Backend / Data | Real UI Surface | Files | Effort |
|---|---|---|---|---|---|
| **N1** | **First-class `orgId` tenant isolation + department Question Bank** | Add `organizations/{orgId}` + `orgId` on `users`, `quizzes`, `question_bank`, `invite_codes`; scope `spaced-repetition`, `prediction-engine`, and Commander banks strictly by `orgId` | Commanders manage private/department question banks; zero cross-school bleed in practice quizzes | `src/app/api/executive/question-bank/**`, `src/app/api/cron/spaced-repetition/route.ts`, `src/ai/engines/prediction-engine.ts` | 4–5d |
| **N2** | **Invite code governance & identity proofing** | Require `institutionDomain` or explicit `allowOpenSignup: true` toggle, add `cohort`/`section` tags, optional `requiresApproval` queue, and email verification prompt before institutional-domain enrollment | Invite Manager shows Cohort, Approval Queue (Approve/Reject), seat usage bar, and clear Open vs Domain-Locked badge | `src/app/api/commander/invites/route.ts`, `src/app/api/auth/activate-invite/route.ts`, `src/components/auth/InviteCodeManagerDialog.tsx` | 2–3d |
| **N3** | **FERPA/DPDP student privacy & PII-safe exports** | Field allowlist + anonymize toggle on `executive/export`, plus `DELETE /api/executive/users/[uid]/purge` (removes submissions/messages, anonymizes historical scores, writes audit receipt) | Settings -> Privacy & Retention controls + Anonymize Export toggle + Delete Student Data confirmation flow | `src/app/api/executive/export/route.ts`, `src/app/api/executive/users/[uid]/route.ts`, `src/app/executive/settings/page.tsx` | 2d |
| **N4** | **Bloom's taxonomy blueprint & chapter-coverage matrix in Forge** | Add optional unit/Bloom tag output in `QUIZ_RESPONSE_SCHEMA` + chunk-to-chapter header detection | `PDFQuizGenerator` offers Recall / Application / Analysis sliders; `QuestionReviewPanel` shows unit/Bloom distribution chart | `src/ai/flows/generate-quiz-pdf-flow.ts`, `src/components/quiz/PDFQuizGenerator.tsx`, `src/components/quiz/QuestionReviewPanel.tsx` | 2–3d |
| **N5** | **Optimistic locking on Question Co-Editing** | Require `expectedUpdatedAt` on `PUT` edits; return `409` with server version on conflict | `QuizEditor` surfaces non-destructive diff/reload prompt instead of silently overwriting a colleague's edit | `src/lib/co-edit.ts`, `src/components/quiz/QuizEditor.tsx`, `src/app/api/executive/question-bank/[id]/route.ts` | 1.5d |
| **N6** | **Self-serve Mastery Heatmap & 1-click Remediation Quiz** | Track per-category correct/total on `users/{uid}/stats/topics` + raise `spaced-repetition` cap per org (zero AI cost) | Gladiator profile shows weak-topic heatmap + `"Practice 5 missed items"` launcher | `src/app/api/cron/spaced-repetition/route.ts`, `src/app/api/gladiator/dashboard/route.ts`, `src/components/dashboard/GladiatorDashboard.tsx` | 2d |
| **N7** | **Printable Exam Paper + LMS Exports (Moodle XML / Aiken / QTI)** | Pure generators transforming question sets + `MathText` print layout (zero external paid APIs) | Export dropdown inside Question Bank Set detail & `PostBattleAnalysis` (PDF Print, Answer Key, Moodle XML, Aiken, CSV) | `src/app/api/executive/question-bank/sets/[setId]/export/route.ts`, `src/components/quiz/*` | 2d |

### Scale — Post-`.com` / Paid Tier Infrastructure

| Priority | Item | Why & Trigger |
|---|---|---|
| **S1** | **Firebase Blaze (Pay-as-you-go) + RTDB Sharding** | Required past **~95 simultaneous students** (RTDB Spark hard cap: 100 concurrent sockets) and **>50k Firestore reads/day**. Enable native Firestore TTL policies on `rate_limits`, `ai_jobs`, `forge_cache`, `ai_translations`. |
| **S2** | **Vercel Pro ($20/mo) + Upstash Redis Rate Limiting** | Hobby prohibits commercial SaaS monetization and limits native crons to 1×/day. Move high-frequency rate limits off Firestore to Redis (sub-5ms, zero Firestore tx writes) and run `forge-worker` every 1 min instead of hourly GitHub Actions. |
| **S3** | **AI Token Accounting, Paid Gemini Tier & Embeddings Dedupe** | Capture `usageMetadata.{prompt,candidates,thoughts}TokenCount` in `ai_logs` for per-org billing budgets; add embedding cosine similarity (`> 0.88`) to eliminate paraphrased MCQs; support >6 scanned PDF pages via server-queued OCR workers. |
| **S4** | **Shareable Replay Links + LMS / SSO Integrations** | Token-gated read-only `/replay/[shareToken]`, Google Classroom / Canvas / LTI 1.3 roster sync (eliminating manual student provisioning and invite-squatting risk), SAML/OIDC SSO for universities. |
| **S5** | **Observability, Load Testing & Automated Backups** | Structured error/latency telemetry (Sentry/OTel), automated nightly off-Firebase GCS/S3 encrypted backup snapshots (replacing manual browser-triggered `backup/export`), and k6/Artillery load test verifying 500 concurrent joins/submits. |

---

## Quick Wins Worth Skipping (Anti-Goals)

- **Do NOT chase micro-animations or new landing pages** before fixing `battle/join` O(N²), `workspace` full scans, and `orgId` tenant isolation — those are real failure modes in front of a paying college.
- **Do NOT run extra LLM passes for "AI critique" on free keys** while `questionStats` calibration (`pValue`, `discrimination`) and Bloom tagging can run deterministically or inside the single existing generation call.
- **Do NOT enable `experimental.ppr` in `next.config.ts`** — breaks per-request CSP nonces enforced by `src/middleware.ts`.
