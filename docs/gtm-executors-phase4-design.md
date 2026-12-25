# GTM Executors Phase 4 — design (Non-Blocking Stage Engine)

Spec: Idea to Launch app, spec "Phase 4 — Non-Blocking Stage Engine
(approvals park items, never the pipeline)" (id 5, linked to the GTM
Harness Executors idea). Branch
`claude/gtm-executors-phase4-nonblocking-2026-12-23`. Migration **925**
(923 = Phase 2, 924 = Phase 3; do not touch them). Everything ships
behind GTM_RUNNERS, dark. No merge, no deploy, no sends, no spend
beyond what an owner-tapped runner run already spends today.

Marcos's directive (Dec 23, 2026, 22:28 ET): "if something gets hung
up or waits on an approval the AI can continue to build on other
phases so it keeps moving forward rather than waiting on one approval
decision."

## What Phases 1–3 already give us (do not rebuild)

- Campaigns/layers/items: `gtm_campaigns`, `gtm_layers`, `gtm_items`
  via `src/gtm/store.js`; layer states are computed by
  `layerStates()` in `src/gtm/engine.js`; completing an item in a
  locked layer fails 409 in `toggleItem` — the hard gate.
- Runners: registry `gtm_runners` + runs `gtm_runner_runs`
  (`src/gtm/runner-store.js`); modes + `canExecute` +
  `modeAllowedFor` in `src/gtm/runners.js`. Five runner families:
  enrichment-waterfall, foundation-probes, measurement-verdicts,
  activation-drafter (assisted-only, drafts land as Tier-2 approvals),
  signal-watcher (runs on owner-supplied recorded batches).
- Approvals: `harness_approvals` via `queueApproval` in
  `src/harness/policy.js`. A run records the approvals it created in
  `gtm_runner_runs.detail.approvals` (the drafter does this) — that is
  the item → approval linkage the stage engine reads.
- Exactly-once: the claim ledger (waterfall) and the approval
  entity_ref (drafter) already make every runner re-run safe.

## The stage engine

### (a) Explicit dependency graph — migration 925

`gtm_item_deps (item_id, depends_on_item_id)` — an item knows what it
depends on. Edges are same-campaign only, no self-edge, and the graph
must stay acyclic: `setDependencies` validates the full edge set with
the pure cycle check before writing, and refuses a cycle with the
cycle path named. No implicit blocking: layer order stays the layer
gate's business (below), never a hidden dependency.

`gtm_stage_events` — the append-only stage record (parked / resumed /
completed / gate-held) with actor + detail. Run history remains the
execution evidence; stage events are the parking evidence.

### (b) States — derived, never stored

`src/gtm/stage-engine.js` (pure) derives one state per item from real
rows, in this priority order:

1. `done` — the item is checked off.
2. `blocked-on-dependency` — a declared dependency is not done.
3. `waiting-on-approval` — PARKED: approvals created by the item's
   runs are still pending. Parked is a state, not a stop.
4. `building` — a run for the item is in flight (`status='running'`).
5. `ready` — none of the above; the scheduler may work it.

Derivation beats storage: the state can never disagree with the
approvals queue or the checklist, because it is computed from them on
every read.

### (c) The scheduler — `workNext`

`stage-store.workNext(s, executor)` picks the next READY, workable
item across ALL campaigns in the (workspace, project) scope — order:
campaign id, layer no, item sort, item id (deterministic; the
acceptance reads run-history order back). It executes exactly one
item per call and returns what it did; when nothing is ready it
returns `{ worked: false, counts }` — a report, never an error. A
parked item is never picked (it is not ready), so independent work
proceeds around it by construction.

Workable = the item carries a runner the scheduler may execute:
mode `manual` is a human's step (never executed), and
`signal-watcher` needs an owner-supplied recorded batch (never
invented). The `work-next` shell action is the owner's tap, so
`assisted` runners execute with that tap as their confirm — the same
contract as pressing the runner's own Run button today.

Executor contract: `executor(s, { item })` →
`{ runId, approvalIds, outcome }`. The shells share one production
executor (`executeItemRun` in `stage-store.js`) that dispatches the
item's primary workable runner (priority: enrichment-waterfall,
foundation-probes, measurement-verdicts, activation-drafter) through
the same run functions the Phase 1–3 boxes call. Tests inject a fake
executor against real rows.

### (d) One owner queue

`stage-store.ownerQueue(s)` — every parked item in scope, oldest
first, each with its age (now − earliest pending approval), its
pending-approval count and its campaign/layer context; plus the
counts line in the spec's own shape: "N items building, M parked on
you". Both shells render it beside the campaign detail (flag-on
only); the ROS JSON carries it in the detail payload.

### (e) Hard-gate reconciliation — unchanged law

Parking defers completion; it never waives it. When a run's work is
finished and no approvals are pending, the scheduler completes the
item through the same gate-checked path a human toggle takes
(`store.toggleItem`): a locked layer refuses 409, the item stays
un-done, and a `gate-held` stage event records why. A gate-held item
whose layer is still locked is not workable — the scheduler does not
spin re-running finished work; the moment the layer opens, the item
is workable again and completes (its re-run rides the same
exactly-once machinery as a resume). Layer graduation
still needs every item done or a logged owner override — the stage
engine adds no path around `overrideGate`.

### (f) Exactly-once resume

A parked item becomes ready again only when its approvals leave
`pending` (decided or expired — the engine reads pending-ness, the
decide path stays policy.js's own surface). The next `workNext` that
picks it logs `resumed` (once — the event is written only when the
item's last stage event is `parked`) and re-executes its runner,
whose own exactly-once machinery (claim ledger / approval
entity_ref) makes the re-run create only what is missing: no
duplicate drafts, no re-spend. Parked → resumed → completed is
readable in `gtm_stage_events` in order.

## Shells

Both shells, flag-on only (GTM_RUNNERS), clean absence flag-off:

- Actions: `set-item-deps` (item + comma-separated dependency ids),
  `work-next` (one scheduler step with the production executor).
- Campaign detail gains `stageBoard` (per-item stage, unmet deps,
  pending counts) for the current campaign and `ownerQueue`
  (scope-wide) — Classic `extra` / ROS detail payload.
- Views: a stage chip + dependency line + deps form per item, and
  the Owner Queue panel with the counts line, the parked rows with
  ages, and the Work-next button. ROS strings go through `tr()` with
  ES pairs added to `src/i18n-es.js`.

## Out of scope (spec)

Auto-approving anything; weakening any gate; cross-workspace
scheduling; any send path (drafting stays Tier-2 approvals; the DNC
scrub in `eligibility()` is untouched).

## Acceptance (test/gtm-stage.db.test.js)

A sandbox campaign: item A parks (its fake-executor run queues real
Tier-2 approvals), items B and C are independent, item D depends on
A. Repeated `workNext` calls complete B and C while A stays parked —
proven by run-history order and the stage board at each step; the
owner queue shows A with a growing age throughout. Deciding A's
approvals makes A ready; the next `workNext` resumes A exactly once
(resume event once, no duplicate approvals) and completes it; only
then does D become ready and complete.
