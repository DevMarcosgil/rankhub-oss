# GTM Executors Phase 3 — design (Activation Drafting + Signal Watchers)

Spec: Idea to Launch app, spec "Phase 3 — Activation Drafting + Signal Watchers"
(id 3, linked to the GTM Harness Executors idea). Branch
`claude/gtm-executors-phase3-2026-12-23`. Migration **924** (923 belongs to
the parallel Phase 2 lane; do not touch it). Everything ships behind
GTM_RUNNERS, dark. No merge, no deploy, no sends, no spend in this phase.

## What Phase 1 already gives us (do not rebuild)

- Registry: `gtm_runners` + `src/gtm/runner-store.js`; runs recorded in
  `gtm_runner_runs`; modes + `canExecute` in `src/gtm/runners.js`.
- Approvals: `queueApproval(workspaceId, {projectId, tool, action, entityRef,
  payload, requester, tier, reason, facts})` in `src/harness/policy.js`;
  `listApprovals` for reads. A Tier-2 approval draft is a `harness_approvals`
  row, status `pending`. Payloads must survive the redaction check — no
  credentials, ever.
- Campaign: `store.campaignDetail` returns `{campaign (icp {who, pain,
  outcome, timeframe, excluded}, offerLine), layers, signals, gateEvents,
  needsYou}`. Layer 4 is Activation, Layer 3 is Orchestration.
- Contacts + enrichment: the waterfall's `listContacts(s, tag)` convention
  (crm_contact_tags); a contact's enrichment is its latest
  `gtm_enrich_claims` row with status `done` — `result` JSON holds the
  adapter data.
- The DNC scrub is live inside `eligibility()`. Drafting never sends, so
  nothing in this phase imports a send path; any eventual send still passes
  the scrub at send time.

## Runner defs (runners.js — coordinator commit)

- `activation-drafter` — `allowedModes: ['assisted']`. Auto-send does not
  exist, so an `auto` drafter is refused at attach/run time by
  `modeAllowedFor(key, mode)` (pure, exported from runners.js).
- `signal-watcher` — all modes (watching sends nothing).

## Drafting — src/gtm/drafting.js (pure, no I/O)

- `PATTERNS`: the Dobson pattern set as data, rotated deterministically by
  touch: touch 1 `small-ask`, touch 2 `pain-bump`, touch 3 `direct-close`
  (then repeat). Each pattern is a named template over the context below.
- `composeDraft({contact, enrichment, icp, offerLine, touch, touches})` →
  `{subject, body, citations: {icpFields: [...], enrichmentFields: [...],
  pattern}}`.
  - Only fields that are present are used; an absent field omits its clause.
    A draft never contains a placeholder (`undefined`, `null`, `{{…}}`).
  - The offer is the campaign's `offerLine`, verbatim.
  - The composer never introduces a price: no template carries a currency
    amount, and no number is invented about the prospect. Every factual
    claim in the body traces to `contact`, `enrichment`, or `icp` — and is
    listed in `citations`.
- `composeChecklistDraft({campaign, icp, offerLine, items})` →
  `{title, items: [...]}`: the fastlane launch-checklist draft. It names the
  live gates as checklist steps (DNC scrub in the send path, consent,
  quiet hours) — it cites them, it does not reimplement them.

## Draft runner — src/gtm/draft-runner.js (store)

- `runDrafter(s, {campaignId, itemId, confirm = false, actorId = null})`:
  1. Load the runner for (itemId, `activation-drafter`); enforce
     `modeAllowedFor` + `canExecute(mode, {confirm})` — refusals carry the
     reason (mirror how the waterfall surfaces them).
  2. Load campaign detail (foreign/missing → the store's 404).
  3. Contacts from `runner.config.listTag` (waterfall convention); per
     contact, enrichment = latest `done` claim's `result`.
  4. For touches 1..(`config.touches` || 3): compose; `entity_ref` =
     `gtm-draft:<campaignId>:<contactId>:<touch>`. A pending approval with
     tool `gtm-harness`, action `draft-send`, that entity_ref already
     exists → `skipped_done++`. Else `queueApproval(..., tier: 2, payload:
     {kind: 'outreach-draft', campaign_id, contact_id, touch, channel,
     subject, body, citations}, requester: {runner: 'activation-drafter',
     user_id: actorId}, reason, facts)`.
  5. If `config.checklist`: one checklist draft, entity_ref
     `gtm-draft:<campaignId>:checklist`, payload `{kind: 'launch-checklist',
     title, items}`.
  6. Record the run in `gtm_runner_runs` the way waterfall.js does:
     processed = drafts created, skipped_done, cost_micro 0,
     detail `{approvals: [ids], contacts, touches}`.
  Returns `{runId, created, skippedDone, approvalIds}`.
- `listCampaignDrafts(s, campaignId)`: pending `draft-send` approvals in
  scope whose entity_ref starts `gtm-draft:<campaignId>:`, newest first,
  payload parsed.
- This module and drafting.js import nothing from any send path. A test
  greps both files for the tokens `sendText`, `deliverText`, `crm_messages`,
  `eligibility(` — they must not appear (keep them out of comments too).

## Signals — src/gtm/signals.js (pure)

- `TAXONOMY` (type → base score, first move):
  funding 90 · leadership-change 80 · job-post 70 · tech-install 60 ·
  other 40. First moves are one line each, outreach-shaped.
- `scoreSignal(event, now)`: base + recency (observed ≤30d: +0; 31–90d:
  −10; >90d: −25) + (mapped contact ? +10 : 0), clamped 0..100.
- `heatFor(score)`: ≥75 `hot`, ≥45 `warm`, else `cool` (fits heat VARCHAR(8)).
- `signalKeyFor(event)`: `sig:` + first 40 hex of sha256 over
  `type|source|externalId||title|observedDate|contactRef` — stable across
  re-runs, distinct across events.
- `normalizeEvent(raw)`: requires title, source, observed_at; unknown type
  coerces to `other` (original kept in detail); missing required field →
  throw with the reason.

## Watcher — src/gtm/watcher.js (store)

- `runWatcher(s, {campaignId, itemId, events, confirm = false, actorId})`:
  mode gates as the drafter's (all modes allowed). Per event: normalize →
  map contact (explicit `contact_id` scope-checked against crm_contacts,
  else match by email, then phone, in scope; unmatched → null) → score →
  if a row with the signal_key exists in scope, `skipped_done++`, else
  INSERT into gtm_signals (name=title, heat, first_move, sort=next,
  signal_key, contact_id, score, source, observed_at, detail JSON).
  Invalid events are counted in `detail.failed` with reasons, never written.
  Run recorded in gtm_runner_runs. Returns `{runId, created, skippedDone,
  failed}`.

## Migration 924 — gtm_signals watcher columns

Additive ALTERs on gtm_signals: `signal_key VARCHAR(191) NULL`,
`contact_id BIGINT NULL`, `score INT NULL`, `source VARCHAR(120) NULL`,
`observed_at DATETIME(3) NULL`, `detail JSON NULL`; UNIQUE KEY
`gtm_signal_once (workspace_id, project_id, signal_key)` (manual matrix
rows keep NULL keys — MariaDB allows many NULLs in a unique index); KEY
`gtm_signal_contact (workspace_id, project_id, contact_id)`.
Drafts need no table: they ride harness_approvals.

## Tool + shells

- `src/tools/gtm-harness.js` (behind `config.gtmRunners`, mirroring
  `run-waterfall`): actions `run-drafter` (campaign_id, item_id, confirm)
  and `run-watcher` (campaign_id, item_id, confirm, events_json = a JSON
  array string — the recorded batch). Campaign detail assembly gains
  `drafts` (listCampaignDrafts) when the flag is on.
- Classic `views/tools/gtm-harness.ejs`: a runner box for the drafter on
  Layer-4 items (attach form; mode select offers only `assisted` for this
  def; run form with confirm) and for the watcher on Layer-3 items (attach
  + run form with an events_json textarea — internal tool, functional over
  pretty). Campaign-level "Drafts awaiting approval" block (contact, touch,
  subject, pattern, approval id) and the signals table extended with
  score/source/contact where present.
- ROS `src/ros/gtm-harness-routes.js` + `views/ros/page-gtm-harness.ejs`:
  the same two actions and the same blocks, following the existing
  runner-box pattern. Both shells or it is not done.
- Flag-off: none of the new actions dispatch and no new block renders.

## Tests (failing-first, one file at a time, own TEST_DATABASE_URL)

- `gtm-drafting.pure` — composer rules (present-field personalization,
  absent-field omission, no placeholder, no introduced price, offerLine
  verbatim, citations exact, touch rotation, checklist shape) +
  modeAllowedFor (drafter auto refused, assisted ok; watcher auto ok).
- `gtm-drafting.db` — sandbox run: 2 contacts × 3 touches + checklist = 7
  Tier-2 pending approvals with citations; re-run creates 0 (skipped_done
  7); auto-mode and manual-mode runners refused at run; zero sends proven
  (crm_messages untouched + the source-token grep); foreign scope sees
  nothing and its run 404s.
- `gtm-signals.pure` — scoring table, heat bands, key stability/distinctness,
  normalize coercions and required-field throws.
- `gtm-signals.db` — watcher over a 4-event fixture writes 4 scored rows
  (source, observed_at, contact mapped by explicit id, by email, and one
  unmatched); re-run writes 0; an invalid event lands in failed, not the
  table; foreign scope isolation.
- `gtm-executors3.flag.pure` — flag-off: the new tool actions do not
  dispatch (mirror gtm-runners.flag.pure.test.js).
- `gtm-executors3.routes.db` — tool-surface end-to-end (attach → set mode →
  run drafter + watcher → detail shows drafts and signals), ROS parity
  mirroring gtm-runners.routes.db.test.js.

## Draft quality rubric (QA, reported in the gate pack)

Score every draft from the sandbox run (and a 10-draft fixture sample if
the run yields fewer) on four checks, 1 point each: personalization present
(a contact/enrichment field is actually used), offer correct (offerLine
verbatim), no price-upfront (no currency/price token the offerLine does not
itself contain), no fabricated facts (every named fact traces to the
contact/enrichment/ICP inputs). Report per-draft and aggregate scores.
