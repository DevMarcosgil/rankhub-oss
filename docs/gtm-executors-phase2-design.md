# GTM Executors Phase 2 — Foundation Probes + Measurement Verdicts (design freeze)

Dec 23, 2026 · Spec: Idea to Launch app, Launch → Tools, "Phase 2 —
Foundation Probes + Measurement Verdicts" (linked to the GTM Harness
Executors idea). Phase 1 (runner registry, waterfall, DNC-as-code) is
live on production df93b13ff / migrations 625, GTM_RUNNERS dark.

## Decisions

- **D1 — Two new runner families on the Phase 1 registry, nothing new
  beside it.** `foundation-probes` and `measurement-verdicts` are DEFS
  in `src/gtm/runners.js`; attach/mode/run/history ride the existing
  registry, mode gate (`canExecute`, exact Phase 1 refusal wording) and
  `gtm_runner_runs` evidence trail. Modes: assisted by default in the
  shells; manual never runs; no family ships an auto-executing effect.
- **D2 — Probes are pure and fixture-fed in v1.** `src/gtm/probes.js`
  never touches the network: DNS TXT records, campaign links and the
  verified-domain list arrive in the runner's stored config. A later
  lane may fetch live values behind the same shapes. Evidence follows
  the Site Harness canary style: every check is
  `{name, expected, found, ok}` and the summary names the failures.
- **D3 — On-demand only.** Scheduled/recurring probes are out of v1:
  the registry has no scheduler, and inventing one for probes alone
  would fork the execution model. Probes run when the owner taps (or a
  future Phase wires a scheduler for ALL runner families at once).
- **D4 — A verdict is a proposal object, never an action.** The
  measurement runner writes exactly one thing: a run record whose
  `detail` carries counts, rates, target, samples and
  `proposal: {verdict, evidence}`. It has no code path to campaign
  status, sends, or gates. Thresholds (measure.js): below
  `minReplies` (default 20) → `insufficient-data`; rate ≥ target →
  `graduate`; rate ≥ 0.75 × target → `hold`; below → `kill`.
- **D5 — The north-star target lives on the campaign.**
  `gtm_campaigns.reply_rate_target` (migration 923, DECIMAL(6,4), a
  fraction) is the owner's number; runner config `target` is only a
  fallback. No target set → the proposal is `insufficient-data` on the
  target axis (proposeVerdict requires a target to judge against) —
  surfaced in the evidence, never silently defaulted.
- **D6 — Reply source is config-fed in v1 (schema gap, named).**
  `gtm_campaigns` has no reply table; `crm_messages.campaign_id`
  points at `crm_campaigns`, and GTM replies today are derived by
  conversation-matching in the CRM. Until a campaign→reply link
  exists, the measurement runner classifies the replies array on its
  config (`config.replies`), which is also exactly how the golden
  dataset exercises it. The classifier (`src/gtm/reply-classifier.js`)
  is deterministic rules-first; an LLM assist may sit behind the same
  `classifyReply(text) → {label, reason}` interface later.
- **D7 — Stop is the compliance-critical label.** Classifier priority
  puts stop/unsubscribe detection first; the golden-dataset suite
  hard-fails on ANY stop case classified positive, independent of the
  ≥90% overall bar.
- **D8 — Storage: one column, no new tables.** Proposals and probe
  evidence ride `gtm_runner_runs.detail` (migration 922). Migration
  923 adds only `reply_rate_target`. MAP's next free number after this
  phase: 924.
