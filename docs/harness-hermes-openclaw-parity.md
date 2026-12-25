# RankHub Harness — Business-Grade Hermes & OpenClaw Parity

Branch: `gemini/harness-hermes-openclaw-2026-12-19`

RankHub's Harness now operates end-to-end as the governed, multi-tenant business version of **Hermes Agent** and **OpenClaw**: every session boots from a deterministic business constitution and live project state (`harness_brief`), actions pass through a 4-tier policy gateway with per-role monthly budgets and hash-chained work logs, owners can step into live delegated runs and hand control back under an action-by-action approval gate, standing routines land in a triageable inbox with deterministic preflight checks and 1-click CRM task conversion, and external Hermes/OpenClaw/Claude Code/Codex clients can connect over MCP or import/export portable agent bundles safely.

---

## 1. Primitive Mapping: Hermes & OpenClaw → RankHub Harness

| Hermes / OpenClaw Primitive | RankHub Business Equivalent | Governance Upgrade |
|---|---|---|
| `SOUL.md` + `IDENTITY.md` | `projects.settings.harness_constitution` + Agent Package (`va_agent_packages`) | Token-capped, versioned with restore history; AI/imports file Tier-3 owner approvals and never overwrite live rules directly. |
| `USER.md` | Seat Profiles (`harness_seat_profiles`, Wave 8c) | Per-member narrow-only tool posture (`key ∩ seat`), SOP/Brain collection visibility by absence, internal theme, and `landing.lead` tab ordering. |
| `MEMORY.md` | Snapshot-first Working Memory (`harness_memory_notes` + `harness_memory_revisions`) | Enforces the memory charter: refuses secrets, canonical record mutations, and unapproved durable procedures; every edit snapshots prior state first. |
| `skills/*/SKILL.md` & self-improving skills | SOP Binder (`brain_documents` in `procedures`) + `harness/shift-review` | Progressive disclosure (`sop-list` metadata → `sop-get` body + counted usage → curator stale/archive flags); AI drafts and shift-review distillations always queue as Tier-3 approvals. |
| `HEARTBEAT.md` & cron jobs | Routines Inbox (`va_routine_findings`, migration `896`) + `flows_routine_scan` | Read-only scheduled daily/weekly scans, deterministic preflight checks, unread/ack/done triage, and 1-click reply-to-CRM-task (`crm_tasks`) without unsupervised customer sends. |
| Unsupervised subagents | Bounded Delegation (`harness_delegated_runs`) + Owner Take Over / Hand Back (`897`) | Wave-3 budget envelope, checklist with definitions of done, read-only evaluator gate, live owner takeover (`423 human_takeover_active`), human step provenance, and `approve_each_action` hand-back escalation. |
| `~/.hermes/config.yaml` / `openclaw.json` | Portable Agent Bridge (`src/harness/agent-bridge.js`) + `/mcp` + `bin/rankhub-mcp.js` | Secret/shell-exfil scanner before import or export, copy-paste BYO-AI MCP client snippets, and live session readiness certification. |
| ClawHub / Companies.sh | Company Templates (`890`, `AGENT_TEMPLATES`) + Agent Market (`891`, `AGENT_MARKET`) | Structure-only export/install with three-layer credential scrubbing, curator-gated listings, and 95/5 integer-cent split ledger (`pending_collection` until Stripe Connect is wired). |

---

## 2. Migrations Included on This Branch

- `migrations/890_agent_company_templates.sql` — Workspace-saved company template catalog (`va_company_templates`, merged from `origin/claude/w7-agent-market-2026-12-18`).
- `migrations/891_agent_market.sql` — Curated agent & template marketplace listings and integer-cent sales split ledger (`va_market_listings`, `va_market_sales`, merged from `origin/claude/w7-agent-market-2026-12-18`).
- `migrations/896_harness_routines_inbox.sql` — Additive triage & CRM task conversion columns (`acked_at`, `acked_by_user_id`, `task_id`, `reply_note`) on `va_routine_findings`.
- `migrations/897_harness_takeover.sql` — Additive owner takeover & post-handback gate columns (`takeover_state`, `takeover_by_user_id`, `takeover_at`, `takeover_note`, `handback_gate`) on `harness_delegated_runs`.

---

## 3. Surfaces Added or Completed (Classic + ROS + API/MCP Parity)

1. **MCP Stdio & HTTP Parity (`bin/rankhub-mcp.js`, `src/api/mcp-tools.js`, `src/api/mcp-catalog.js`)**:
   - Full named `harness_*` tool parity across remote Streamable HTTP (`POST /mcp`) and local stdio (`bin/rankhub-mcp.js`), strictly gated by each wave's feature flag (`stdioFlagOn` / `HARNESS_TOOL_FLAG`), including `harness_shift_review`, `harness_routines`, and `harness_agent_bridge`.
2. **Classic ↔ ROS Shell Parity**:
   - Classic `GET/POST /harness/constitution` paired with ROS `/ros/settings/harness`.
   - Classic `POST /harness/ai-permissions` policy editor paired with ROS `/ros/settings/ai-permissions`.
   - Classic & ROS SOP curation thresholds (`stale_days`, `archive_days`) and on-demand Shift Review distillation trigger.
   - Classic `/harness/seat` wrapped in `harnessPage` chrome with `?user=<id>` preserved across POST/redirect in both shells.
   - Wave 8c `landing.lead` seat section hoisting on `/harness` and `/ros/harness`.
   - ROS request-scope policies added for `/ros/agents`, `/ros/agents/:id`, `/ros/harness/routines`, `/ros/harness/takeover`, and `/ros/settings/agent-bridge`.
3. **Routines Inbox, Preflight & Scheduled Scan Worker (`src/harness/routines-inbox.js`, `src/worker.js`)**:
   - `harness/routines` (`harness_routines`), `flows_routine_scan` daily/weekly scheduler jobs, and Routines Inbox UI on `/harness` and `/ros/harness`.
4. **Named Run Take Over & Hand Back (`src/harness/takeover.js`, `src/harness/policy.js`, `src/harness/delegation.js`)**:
   - Direct human owner takeover pauses AI progress (`423 human_takeover_active`) and refuses envelope mutations (`403 human_takeover_active`), records verified owner step completions (`source: 'owner_takeover'`), and defaults hand-back to `approve_each_action` (escalating subsequent envelope mutations to Tier-3 owner approvals).
5. **Portable Agent Bridge & BYO-AI Connection Kit (`src/harness/agent-bridge.js`, `src/ros/harness-bridge-plugin.js`)**:
   - Classic `/harness/bridge`, ROS `/ros/settings/agent-bridge`, Harness Tab card, and `harness/agent-bridge` (`harness_agent_bridge`).
6. **Deepened Per-Agent Detail Dossier (`src/agents/org.js`, `src/agents/detail-view.js`, `src/routes/agent-library-plugin.js`)**:
   - `GET /api/agents/packages/:id/detail`, Classic `GET /agents/:id`, and ROS `GET /ros/agents/:id`, linked from `/agents`, `/ros/agents`, and the Harness Tab Agent Org section.

---

## 4. Known Honest Limits
- **Agent Market (`AGENT_MARKET`, migration 891)**: Paid marketplace purchases record the 95%/5% integer-cent split with `payment_status = 'pending_collection'`; Stripe Connect payout movement is not wired yet and remains the go-live gate before enabling `AGENT_MARKET=1` for paid third-party listings (free listings record `'free'` and install as drafts immediately).
- **All Harness & Agent flags remain dark by default (`0`)** unless explicitly enabled in environment configuration; flag-off behavior is verified by dedicated `*-flag-off.test.js` suites.

---

## 5. Verification Summary
- **Migrations**: 596 applied cleanly on MariaDB (`890`, `891`, `896`, `897` additive & idempotent; next free migration `898`).
- **Serial Test Sweep**: **70/70 test files passed (482 passing tests, 0 failures)** run strictly one file at a time against `rankhub_test_harness` (`test/agent-*.test.js`, `test/harness*.test.js`, `test/flows-routines.test.js`, `test/api.v1.test.js`, `test/netlife.flag-off.test.js`).
- **Static Gates & Map**: `npm run map` clean (`1,941` files scanned) and `npm run gates -- --human` passed (`gates: ok`, 0 new violations).
- **Localization**: 0 missing Spanish keys across all 7 touched `.ejs` templates (`src/i18n-es.js`).

