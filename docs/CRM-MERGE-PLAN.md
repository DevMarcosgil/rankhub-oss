# CRM merge plan (2026-10-02)

Goal from Marcos: one site, one login, one codebase. RankHub (ops.example.com) gains a native **CRM**
section built from the independent GoHighLevel-alternative starter at `B:\Claude\Work\ghl-clone`
(snapshot commit `d96632a` on its local branch `codex/ghl-discovery-2026-10-02`, no remote).

This branch (`crm-merge-2026-10-02`) is based on `saas-integration-2026-10-02` (draft PR #10), because
the CRM needs real accounts, roles, CSRF and the durable worker that branch adds.

## Stacks side by side

| | RankHub (SaaS branch) | CRM starter |
|---|---|---|
| Runtime | Node 24, Fastify 5, ESM | Node 24, Fastify 5, ESM |
| UI | Server-rendered EJS + HTMX, one shell layout, nav generated from `src/ia.js` | Static SPA (`public/app.js` + modules) calling a JSON API |
| Storage | MySQL 8 (`mysql2`), numbered `migrations/*.sql`, checksum-guarded runner | **SQLite via `node:sqlite`** (`DatabaseSync`), WAL, file under ignored `data/`, 10 migrations |
| Auth | scrypt passwords, HMAC-signed `rh_session` cookie with session_version revocation, one workspace per user, roles owner/admin/member/viewer, hashed scoped API keys | scrypt passwords, hashed opaque sessions in a `sessions` table, many-to-many memberships, roles owner/staff/viewer, `X-Workspace-Id` header |
| CSRF | `rh_csrf` signed cookie + `_csrf` field / `x-csrf-token`, injected into every server-rendered form, Origin check | per-session token in `X-CSRF-Token`, Origin must equal `APP_ORIGIN` |
| Jobs | MySQL `jobs` table, leased at-least-once worker (`src/worker.js`), dedupe keys, `registerJob` | Own SQLite workflow engine + worker (workflows module); core CRM had **no** background work |
| Registry | `registerTool('<toolkit>/<slug>')` page handlers; the API/MCP branch (PR #3) exposes every `ia.js` tool at `/api/v1/tools/...` and over MCP | Capability array `{ id, method, path, access, schema, handler }` mounted as REST under `/api/v1` |
| Tests | `node:test` against MySQL (`TEST_DATABASE_URL`) | `node:test`, in-memory SQLite; **81 tests at snapshot (79 pass, 2 fail)** |

Note: the CRM docs still say "10 tests". The code grew during the day: accounts, calendar, workflows,
sites/funnels, commerce, messaging, marketing and portal modules now exist with 81 tests. The two
failures at snapshot time are `browser-state` (stale notes after business switch) and `crm-extended`
(configurable pipelines + custom form answers, a 400 on the public form read).

## What maps onto existing RankHub pieces

| CRM piece | RankHub piece it uses | Decision |
|---|---|---|
| Business / workspace | `workspaces` | CRM rows carry `workspace_id`; every query filters on it. |
| Separate businesses per owner | `projects` (one per brand/domain, e.g. MGR and CRR) | CRM rows also carry `project_id`; Contacts, Pipelines, Forms are per project, chosen with the existing project switcher. |
| Users, memberships, roles owner/staff/viewer | `users.role` owner/admin/member/viewer + `security.can()` | staff → member. Viewer reads only; owner/admin manage pipelines and stages. No second role table. |
| Sessions, login, logout, invitations, password reset | `src/auth.js`, `src/accounts.js`, `routes/accounts.js` | Reused as is. The CRM's own session/invitation/API-token code is **not** ported. |
| CSRF + Origin | `installSecurity()` | Reused. CRM pages are server-rendered forms, so the token is injected automatically. |
| Capability registry + REST | `registerTool` + `ia.js` toolkit `crm` | Four tools `crm/contacts`, `crm/pipelines`, `crm/follow-ups`, `crm/lead-forms`. `?format=json` returns the view model; once PR #3 lands they appear in `/api/v1/tools` and MCP automatically because that runner walks `ia.js`. Writes use `action=` so `permissionFor()` classifies them as `write`. |
| Layout / nav | `views/layout.ejs` toolkits loop | New top-level **CRM** entry with sections Contacts, Pipelines, Follow-ups, Lead Forms. |
| SQLite schema (001-core, 005-crm) | MySQL migration `051_crm.sql` (renamed from 046 after main took `046_api_v1` and `050_backlink_engine`) | InnoDB tables `crm_*`, BIGINT ids, `(workspace_id, project_id)` on every row. |
| Synchronous capture transaction | `getPool().getConnection()` + `beginTransaction` | Same contract: receipt, contact match/create, deal, follow-up, activity in one transaction; replay by `(form, request_key)`; changed payload → 409. |
| Public form rate limit (in-memory) | `consumeRateLimit()` (MySQL buckets) | Survives restarts and multiple processes. |
| Follow-up reminders (none in core CRM) | `jobs` + `registerJob` + worker | Creating a dated follow-up enqueues `crm_followup_due` with a dedupe key; the worker marks it due and logs activity. No message is sent. |
| GoHighLevel read adapter `src/integrations/ghl-crm.js` | stays as is | It reads the live GHL account for Reports. The native CRM does not depend on it. A GHL → native import is a later, separate, consent-gated step. |
| Contact CSV import preview/apply | MySQL `crm_import_batches` | Ported (preview changes nothing, apply once, replay returns the same result). |

## What is new in RankHub

- Tables: contacts, tags, notes, pipelines, stages, opportunities, tasks, forms, submissions, import batches, activity.
- A public lead-form page at `/f/<token>` (token is 64 hex; the business is resolved server-side, never from the request).
- Job type `crm_followup_due`.
- Config flags `CRM_TWILIO_ENABLED`, `CRM_SVIX_ENABLED` (both default off). Nothing in this branch sends SMS, email or webhooks.

## Not ported (left in the starter, per its rollout plan)

| Module in the starter | Why it waits |
|---|---|
| Calendar / public booking | Stage 3; needs time-zone/booking-race port and owner decision on pilot business. |
| Messaging (inbox, Twilio SMS, Resend email, consent, campaigns) | Stage 3; provider accounts and budgets not chosen. Twilio/Svix stay out of `package.json`. |
| Workflows (durable versioned automation) | Stage 4; would be re-built on RankHub's `jobs` lease model, not a second engine. |
| Sites/funnels, media | Stage 4. |
| Commerce (invoices, Stripe checkout, plans) | Stage 5; RankHub billing (041) already owns subscription billing. |
| Marketing (reviews, social, AI drafts) | Overlaps RankHub Local/Social/AI toolkits; reconcile instead of copying. |
| Companies, custom fields, saved segments | Next CRM batch; contacts keep a plain `company` text column for now. |
| The SPA in `public/` and its 2 browser-state tests | Replaced by server-rendered EJS pages; those races do not exist without the SPA. |

## Order of work

1. This plan.
2. Migration + Contacts (create, search, edit with revision, tags, archive, notes, import/export).
3. Pipelines (per project, stages, deals, stale-write-safe moves).
4. Follow-ups (tasks + worker reminder job).
5. Lead Forms (builder, public page, atomic idempotent capture).
6. Tests ported to MySQL; full `npm test` + `npm run test:saas` on an isolated MySQL.

## Decisions for Marcos

1. Should CRM records be per project (brand) as built here, or one shared contact book per workspace?
2. Which starter modules come next (calendar, messaging, workflows) and which providers/budgets.
3. Whether GoHighLevel stays the system of record during a transition, and when an import runs.
