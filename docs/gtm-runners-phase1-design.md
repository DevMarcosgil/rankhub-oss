# GTM Executors Phase 1 — design (D2 + D11, frozen Dec 23, 2026)

Spec: Idea to Launch → "Phase 1 — Data Layer Runners: Enrichment Waterfall +
DNC-as-Code" (idea "GTM Harness Executors"). This doc freezes the design the
build follows. Branch: `claude/gtm-runners-phase1-2026-12-23`. Migration: **922**.

## Numbered decisions (defaults taken; each is reversible by the owner)

1. **Execution host:** in-process. A run is triggered by a tool action and
   executes synchronously on the app's own stack; run records are the evidence.
   No new worker, no queue. (Phase 2 may revisit with signal watchers.)
2. **Money:** costs are ledgered in **micro-dollars** (the Lead Builder
   precedent, `src/lead-builder/engine.js`), so sub-cent provider charges
   reconcile to the cent in aggregate. The per-contact **cap is integer
   cents**, enforced before each tier call: a tier whose price would push a
   contact over its cap is never called for that contact.
3. **Claim key (exactly-once):** normalized phone (E.164) when present, else
   lowercased email, else `contact:<id>`. A claim row is inserted before any
   paid call; the UNIQUE key on (workspace_id, project_id, claim_key) makes a
   re-run skip completed contacts — proven from the ledger, not from memory.
4. **Waterfall order:** tier 1 DataForSEO (business data, cheapest), tier 2
   Firecrawl (website scrape) only when tier 1 returned no website-verified
   result. Pay only for hits: a tier that returns nothing charges and records
   `miss`; the next tier is tried only on a miss or a missing field the run
   was asked for.
5. **DNC scope:** registry entries are **workspace-wide** (`project_id` NULL —
   a do-not-call number is dead for the whole business); internal suppression
   entries are **project-scoped**. Both live in `crm_dnc_entries` with a
   `kind` discriminator.
6. **Quiet hours:** recipient-local, from `crm_contacts.timezone`. Window
   10:00–20:00 local. Outside the window the verdict is **defer** (the
   message stays blocked-with-reason and can be released later — it is not a
   hard refusal). Unknown timezone → no defer (recipient-local cannot be
   determined); the gap is recorded in the block log detail.
7. **No bypass:** the scrub has no flag, no override parameter, no admin
   exception. `GTM_RUNNERS` gates only the runner registry UI/actions; the
   scrub is always on, like the consent check it extends.

## Data model (migration 922, additive + idempotent)

- `gtm_runners` — one row per (campaign step × runner): item_id, runner_key,
  mode (`manual` | `assisted` | `auto`), config JSON, timestamps.
  UNIQUE (workspace_id, project_id, item_id, runner_key).
- `gtm_runner_runs` — one row per execution: runner_id (nullable for
  ad-hoc runs), campaign_id, item_id, mode, dry_run, status
  (`running` | `done` | `failed`), totals (processed, skipped_done,
  cost_micro), detail JSON, actor, started/finished.
- `gtm_enrich_claims` — the claim ledger AND the per-contact run log:
  run_id, contact_id, claim_key, tier reached, source, status
  (`claimed` | `done` | `miss` | `failed` | `capped`), cost_micro, result
  JSON. UNIQUE (workspace_id, project_id, claim_key).
- `crm_dnc_entries` — phone_e164, kind (`registry` | `suppression`),
  reason, source, created_by. UNIQUE (workspace_id, project_id, phone_e164,
  kind) with project_id NULL for registry rows (a second unique key on
  (workspace_id, phone_e164, kind) guards the NULL case in code).
- `crm_dnc_block_log` — every refusal/deferral: contact_id, phone_e164,
  channel, verdict (`block` | `defer`), reason, context (message/campaign/
  workflow id when known). Append-only.

## The scrub (D11 — Compliance specification)

`scrubSend(db, scope, { contactId, channel, destination, now, context })`
in `src/crm/dnc.js`, called from `eligibility()` in `src/crm/messaging.js`
for the sms/whatsapp channels — the one gate every outbound text passes
(workflow drafts and campaign sends both release through `deliverText`,
which calls `eligibility`; campaign recipient snapshotting calls it too).
Ordered checks, first failure wins, every failure logged:

1. E.164 normalize the destination (invalid → block `invalid_number`).
2. Internal suppression match (project scope) → block `suppressed`.
3. Registry DNC match (workspace scope) → block `dnc_registry`.
4. Consent flag: no granted consent on file for this channel/address →
   block `no_consent` (mirrors the existing eligibility rule; the existing
   check remains as backstop).
5. Recipient-local quiet hours (10:00–20:00) → defer `quiet_hours`.

Email is untouched in Phase 1 (the registry is phone numbers; the existing
email suppression/consent rules already govern it).

## Runner registry surface

Tool `grow/gtm-harness` gains, behind `GTM_RUNNERS`: `attach-runner`
(item_id, runner_key, mode), `set-runner-mode` (runner_id, mode),
`run-waterfall` (item_id or campaign_id, dry_run, cap_cents, confirm) and
the campaign detail payload gains per-item runner + last-run + run history.
Mode enforcement: `manual` refuses execution (a human does the step);
`assisted` executes only with `confirm=1` (the tap); `auto` executes.
Both shells render the same store data — ROS via `campaignDetail`, Classic
via the tool payload; flag-off = the fields are absent and the actions are
unknown, exactly like the feature does not exist.
