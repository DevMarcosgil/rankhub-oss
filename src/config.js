// Central config. Reads process.env, optionally topped up from a local .env
// (parsed line-by-line, never sourced). Nothing here ever logs a value.
import fs from 'node:fs';
import { AI_CAPS_FLAG, PHONE_RUNBOOK_FLAG, CLOSURE_FLAG, APPROVAL_FLAG, ESTIMATE_BRAND_FLAG, CONTRACTOR_FLAGS, WORK_LOG_EVIDENCE_FLAG, RECEPTIONIST_PLAN_FLAG } from './launch/owner-gates.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    let v = m[2];
    if (v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === '"' || v[0] === "'")) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}
loadDotEnv(path.join(ROOT, '.env'));

// Packed settings (D-435). scripts/deploy.py keeps boot keys top-level (NODE_ENV, PORT, DATABASE_URL,
// SESSION_SECRET, APP_COMMIT, APP_DEPLOYED_AT) and sends every other deployed key as one JSON object in
// RANKHUB_SETTINGS (this blob carries secrets: API keys, OWNER_PASSWORD, SMTP_PASS; only key names and counts
// may ever be logged, never the value) (spilling into RANKHUB_SETTINGS_2, _3, ... so each value stays under 4 KB; a value may
// also be 'b64:' + base64 JSON) because Hostinger's env PUT fails past about 50 variables. Each key fills
// process.env only when that variable is unset, so a real env var (or a .env line) always wins and local
// dev and tests are unchanged. Malformed input is ignored with a warning that names the variable, never a
// value. Runs at import, before anything below (or any module importing config) reads process.env.
const SETTINGS_VAR = 'RANKHUB_SETTINGS';
function decodeSettings(raw) {
  let text = String(raw).trim();
  if (text.startsWith('b64:')) text = Buffer.from(text.slice(4), 'base64').toString('utf8');
  const obj = JSON.parse(text);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not a JSON object');
  return obj;
}
export function unpackSettings(e = process.env, warn = (m) => console.warn(JSON.stringify({ level: 'warn', msg: m }))) {
  const applied = [];
  const names = Object.keys(e).filter((k) => k === SETTINGS_VAR || /^RANKHUB_SETTINGS_\d+$/.test(k))
    .sort((a, b) => (Number(a.slice(SETTINGS_VAR.length + 1)) || 1) - (Number(b.slice(SETTINGS_VAR.length + 1)) || 1));
  for (const name of names) {
    if (e[name] === undefined || String(e[name]).trim() === '') continue;
    let obj;
    try { obj = decodeSettings(e[name]); } catch { warn(`${name} is not a valid JSON object; ignored`); continue; }
    for (const [k, v] of Object.entries(obj)) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(k) || k.startsWith(SETTINGS_VAR)) continue;
      if (v === null || typeof v === 'object') continue;
      if (e[k] !== undefined) continue; // env wins
      e[k] = String(v);
      applied.push(k);
    }
  }
  return applied;
}
unpackSettings();

const env = process.env;

// Platform delegated roles (two-console admin layer Phase 5, inventory P20):
// env/CLI-granted only, never in-app (RBAC doc §1/§3 — delegation stops at one
// level). Each grant-list var holds ";" separated entries of the form
// "userId:wsId,wsId" with an optional "@YYYY-MM-DD" expiry (end of that UTC
// day). Malformed entries grant nothing — a typo must fail closed, never open.
export function parseDelegatedGrants(byRole) {
  const out = {};
  for (const [role, raw] of Object.entries(byRole || {})) {
    const map = new Map();
    for (const entry of String(raw || '').split(';')) {
      const m = /^([1-9]\d*):([0-9]+(?:,[0-9]+)*)(?:@(\d{4}-\d{2}-\d{2}))?$/.exec(entry.trim());
      if (!m) continue;
      const userId = Number(m[1]);
      if (!Number.isSafeInteger(userId)) continue;
      const workspaces = new Set(m[2].split(',').map((s) => Number(s)).filter((n) => Number.isSafeInteger(n) && n > 0));
      if (!workspaces.size) continue;
      const expiresAt = m[3] ? new Date(m[3] + 'T23:59:59.999Z') : null;
      if (expiresAt && Number.isNaN(expiresAt.getTime())) continue;
      map.set(userId, { workspaces, expiresAt });
    }
    out[role] = map;
  }
  return out;
}

export const config = {
  root: ROOT,
  appName: env.APP_NAME || 'RankHub',
  appUrl: (env.APP_URL || 'http://localhost:3000').replace(/\/$/, ''),
  port: Number(env.PORT || 3000),
  host: env.HOST || '0.0.0.0',
  trustProxy: env.TRUST_PROXY === '1' ? 1 : 'loopback',
  signupEnabled: env.SIGNUP_ENABLED !== '0',
  // Paid public signup (Dec 19, 2026): public signup ONLY through a paid Stripe subscription
  // (src/signup-billing.js). Default off; SIGNUP_ENABLED stays the free/invite lane's switch.
  paidSignup: env.PAID_SIGNUP === '1',
  // Referral pilot (Dec 26, 2026): Phase B two-sided free-month referral for the
  // hosted tier (src/referrals.js, migration 943). Default OFF and deliberately
  // NOT in deploy.py FEATURES_ON or its env passthrough: with REFERRALS unset the
  // conversion never runs and neither shell renders the referral panel. (Phase A
  // activation-event stamps, src/activation-events.js, are not flag-gated: they
  // are inert first-occurrence facts the launch scoreboard reads.)
  referrals: env.REFERRALS === '1',
  // Founding pre-sell page ($37 launch, Dec 22, 2026, Lane j): staged marketing page at
  // /founding-presale (src/routes/founding-presale.js). Default OFF = the path 404s and is
  // absent from the security PUBLIC set, so it is not publicly reachable or indexed.
  foundingPresale: env.FOUNDING_PRESALE === '1',
  // G-01 Bookable from AI answers (Dec 27, 2026): the machine-readable availability /
  // book / quote-discovery surface AI answer engines consume, keyed by the workspace's
  // existing public booking key (src/api/ai-booking.js). Default OFF and deliberately
  // NOT in deploy.py FEATURES_ON: with AI_BOOKING unset the routes 404 and the paths
  // are not public, exactly as on main. No migration: it reuses crm_booking_keys,
  // crm_calendars, crm_appointments and field_estimators.
  aiBooking: env.AI_BOOKING === '1',
  // G-04 (Dec 27, 2026): agent-directory listings — the packaging + metadata
  // for the ChatGPT Apps, Claude Connectors and Copilot directories, served
  // as machine-readable documents plus a public status page
  // (src/agent-directory.js, src/routes/agent-directory.js). Default OFF and
  // deliberately NOT in deploy.py FEATURES_ON (FEATURES_OPT_IN carry only):
  // with AGENT_DIRECTORY unset the routes 404 and the paths are not public,
  // exactly as on main. No migration: the package is derived from config.
  agentDirectory: env.AGENT_DIRECTORY === '1',
  // G-03 (Dec 28, 2026): A2A agent card + delegation surface — the
  // /.well-known/agent-card.json card, the public /a2a-agent status page
  // and the authenticated POST /a2a JSON-RPC delegation endpoint
  // (src/a2a.js, src/routes/a2a.js, migration 956). Default OFF and
  // deliberately NOT in deploy.py FEATURES_ON (FEATURES_OPT_IN carry
  // only): with A2A unset the routes 404 and the paths are not public,
  // exactly as on main.
  a2a: env.A2A === '1',
  agencySelfServe: env.AGENCY_SELF_SERVE === '1',
  publicTrustCenter: env.PUBLIC_TRUST_CENTER === '1',
  trustDocuments: env.TRUST_DOCUMENTS || '',
  verticalAgentLanding: env.VERTICAL_AGENT_LANDING === '1',
  verticalAgentHome: env.VERTICAL_AGENT_HOME === '1',
  verticalAgentRedirect: env.VERTICAL_AGENT_REDIRECT === '1',
  domainHomeReceipt: env.DOMAIN_HOME_RECEIPT || '',
  nodeEnv: env.NODE_ENV || 'development',
  databaseUrl: env.DATABASE_URL || '',
  sessionSecret: env.SESSION_SECRET || '',
  polymath: { url: env.POLYMATH_URL || '', token: env.POLYMATH_NOTES_TOKEN || '' },
  // App Library defaults off. The optional workspaceId:userId preview covers one signed-in owner.
  ui: { appLibrary: env.UI_APP_LIBRARY === '1', appLibraryPreview: env.UI_APP_LIBRARY_PREVIEW || '' },
  // Field plan takeoff (Bluebeam BB-A13): magic fill in the plan editor — tap inside a region closed by linework on the
  // page raster and it becomes an ordinary Area markup (flood fill on the page bitmap, public/field-plan-fill.js).
  // Default off: with the flag off the Fill tool is not rendered and the editor behaves exactly as before.
  field: { planFill: env.FIELD_PLAN_FILL === '1', sketchWalls: env.FIELD_SKETCH_WALLS === '1', sketchPro: env.SKETCH_PRO === '1',
    // G-18 Offline field mode (OFFLINE_FIELD, default off): extends the BQ-21 offline queue to
    // money/state writes under named conflict rules (money is base-checked against the job
    // revision, never merged; notes append-merge), persists conflicts server-side
    // (migration 955, src/field/offline-field.js) and serves the device snapshot + conflict
    // inbox. With the flag off the replay endpoint keeps the exact legacy BQ-21 action set and
    // the snapshot/conflict routes 404. NOT in deploy.py FEATURES_ON (FEATURES_OPT_IN only).
    offlineField: env.OFFLINE_FIELD === '1' },
  // G-25 Payments Agent (PAYMENTS_AGENT, default off): proposal-only agent over Books
  // (draft invoices for installed-but-unbilled work, chase drafts, bill<->PO match
  // suggestions) into an owner approval queue (migration 953, src/books/payments-agent.js).
  // It never sends and never moves money; approval materializes drafts only. With the flag
  // off the tool module is never loaded: no tool in the catalog, no surface. NOT in
  // deploy.py FEATURES_ON (opt-in carry in FEATURES_OPT_IN only).
  books: { paymentsAgent: env.PAYMENTS_AGENT === '1' },
  // RankHub Flows (PR #788, migration 725): native workflow automation engine. Both flags default off;
  // with RANKHUB_FLOWS unset the plugin is never mounted (0 routes). FLOWS_EXTERNAL_LIVE_ENABLED gates outbound nodes.
  // G-21 (2026-12-28): the gate is now backed by a real production adapter
  // (src/flows/external-http.js, SSRF-guarded, timeout/response bounded,
  // FLOWS_EXTERNAL_ALLOW_HOSTS/TIMEOUT_MS/MAX_RESPONSE_BYTES knobs) wired in
  // the web plugin and the worker dispatcher; live-but-unconfigured nodes
  // report needs_config. In deploy.py FEATURES_OPT_IN only — never ON.
  flows: {
    enabled: env.RANKHUB_FLOWS === '1',
    externalLiveEnabled: env.FLOWS_EXTERNAL_LIVE_ENABLED === '1',
    // Trigger dispatcher (2026-12-14): real domain events + the durable
    // schedule tick fire published Flows. Default off; email/SMS nodes stay
    // draft-only regardless, and externalLiveEnabled stays a separate gate.
    dispatcherEnabled: env.FLOWS_DISPATCHER === '1',
    // Standing Routines (routines board, 2026-12-14): the Routines catalog,
    // install endpoints and panels on the Flows pages. Default off; routine
    // flows still only fire through the dispatcher above, and every
    // customer-facing step stays a 1-tap approval draft regardless.
    routinesEnabled: env.FLOWS_ROUTINES === '1',
  },
  // Agent Library v1 (migration 830): saveable agent packages + hires into projects.
  // Default off; with AGENT_LIBRARY unset the plugin is never mounted (0 routes) and
  // the App Library registry / Classic nav carry no Agent Library entry.
  agentLibrary: env.AGENT_LIBRARY === '1',
  // Live Edit + Annotate (migration 941, Dec 25, 2026): the owner-session
  // visual panel on app-rendered pages — CSS overrides saved to the site
  // (versioned, rollback) plus annotations pinned to elements, filed as
  // work items for agents (harness/live-edit). In deploy.py FEATURES_ON:
  // the owner ordered it live ("Approve and deploy this", Dec 25, 2026).
  liveEdit: env.LIVE_EDIT === '1',
  // W7 Stage 2 — Company Templates (migration 890): export a workspace's agent
  // packages + SOPs + flow definitions as an installable template document and
  // install templates (built-in or saved) into a workspace. Default off; with
  // AGENT_TEMPLATES unset the Agent Library plugin mounts no template routes
  // and neither shell renders the templates section. Rides AGENT_LIBRARY (the
  // plugin and pages it extends only exist while that flag is on).
  agentTemplates: env.AGENT_TEMPLATES === '1',
  // W7 Stage 3 — Agent Market (migration 891): workspaces sell agent packages
  // and company templates to each other at their own price; the platform take
  // is 5% (Marcos, Dec 16 2026), recorded on every sale. Curated: only a
  // platform curator approves a listing live, and the Stage 2 scanner gates
  // create / submit / approve / purchase. Default off; with AGENT_MARKET
  // unset the Agent Library plugin mounts no market routes and neither shell
  // renders the market section. Rides AGENT_LIBRARY + AGENT_TEMPLATES (the
  // plugin, pages and template format it extends only exist while those are
  // on). NOTE: paid-sale money movement is NOT wired (no platform Stripe
  // Connect) — sales record payment_status 'pending_collection'; wiring
  // collection is the go-live gate for this flag.
  agentMarket: env.AGENT_MARKET === '1',
  // Data Router Phase 1 (2026-12-14): four job-shaped tools (competitor_ads, seo_state, aeo_check,
  // local_business_search) plus the Business Diagnosis composer, in their own `datarouter` toolkit.
  // Default off; with DATA_ROUTER unset the toolkit does not exist in ia.js and no handler file loads.
  // Deliberately NOT in deploy.py FEATURES_ON.
  dataRouter: env.DATA_ROUTER === '1',
  // Net Life Stage NL-A (NET_LIFE, default off): the per-seat personal layer —
  // net worth + wheel of life, the debt board, goals, budget/safe-to-spend,
  // habits/to-dos/commitments, health quick-log, subscriptions, documents
  // (metadata) and personal contacts, in BOTH shells (/net-life, /ros/net-life)
  // plus the netlife/* harness tools. Data is keyed workspace_id + user_id
  // (the seat, derived from the credential — never a parameter); there is no
  // workspace-shared view and no admin/owner read of another seat's data.
  // With the flag unset nothing exists: no toolkit in ia.js, no handler module
  // loaded, routes 404, no nav entry. Deliberately NOT in deploy.py
  // FEATURES_ON; the FEATURES_OPT_IN carry is a separate go-live step.
  netlife: {
    enabled: env.NET_LIFE === '1',
  },
  // Website Builder WB-2 (WEBSITE_BUILDER, default off): the Sites layer —
  // template catalog (4 templates), sites CRUD, the Agentic Editor (live
  // preview + chat + Undo/Redo/History over site_versions) and the static
  // publish pipeline, in BOTH shells (/sites, /ros/sites) plus the sites/*
  // harness tools and the public /site/<slug> pages. Data is keyed
  // workspace_id + project_id. With the flag unset nothing exists: no
  // toolkit in ia.js, no handler module loaded, routes 404, no nav entry.
  // Deliberately NOT in deploy.py FEATURES_ON; the FEATURES_OPT_IN carry
  // is a separate go-live step.
  websites: {
    enabled: env.WEBSITE_BUILDER === '1',
    // Study-First stage (STUDY_FIRST, default off; requires WEBSITE_BUILDER):
    // before a draft is generated, the builder studies a stored reference
    // corpus for the site's category (live sites captured with Firecrawl)
    // and applies the distilled pattern brief — section order, proof
    // placement, CTA discipline — to the draft snapshot. Corpora + briefs
    // live in wb_study_corpora (migration 919; workspace rows shadow the
    // system seed). Pattern-level borrowing ONLY: no headline or copy from
    // a studied site ever reaches a draft. Re-study is an explicit action,
    // never part of generation. With the flag unset the builder behaves
    // exactly as WB-2: no study tools, no study routes, no corpus reads.
    // Deliberately NOT in deploy.py FEATURES_ON / FEATURES_OPT_IN.
    studyFirst: env.STUDY_FIRST === '1',
  },
  // Harness Wave 1 — The Brief (HARNESS_BRIEF, default off): the harness/brief + harness/constitution
  // tools, the brief-first MCP instructions, and the owner-only constitution settings page. With the
  // flag unset nothing exists: no toolkit in ia.js, no handler module loaded, legacy MCP instructions
  // byte-identical. Deliberately NOT in deploy.py FEATURES_ON.
  harness: {
    // Codex harness runtime (HARNESS_RUNTIME, default off): strict key
    // readiness, signed Brief receipts, owner controls/goals and the
    // verified custom-tool dispatch path. With the flag off none of it
    // engages and dispatch is the Wave 8c state.
    runtime: env.HARNESS_RUNTIME === '1',
    brief: env.HARNESS_BRIEF === '1',
    // Harness Wave 2 — AI Work Log + Working Memory (HARNESS_WORKLOG, default off): the dispatch writes
    // one append-only harness_work_log row per API/MCP call, results carry harness_meter, the harness
    // toolkit gains activity/search/verify + memory tools, and Today gains the AI activity panel.
    // With the flag off the dispatch writes nothing and no W2 surface mounts. NOT in deploy.py FEATURES_ON.
    worklog: env.HARNESS_WORKLOG === '1',
    // G-09 — One agent pack, one context (HARNESS_SPINE, default off): the event spine
    // (migration 952, src/harness/event-spine.js) — one append-only event log per job
    // stream shared by voice intake, the board, dispatch, the estimator and Books
    // invoices, with a context-assembly read (harness/event-spine tool + Flows nodes
    // rankhub.spine_append / rankhub.spine_context) and ROS + Classic context pages.
    // With the flag off nothing appends, no tool or page mounts, and every wired
    // surface behaves exactly as before. Opt-in only — the owner sets HARNESS_SPINE=1
    // in secrets.env; carried in deploy.py so the flag survives deploys.
    spine: env.HARNESS_SPINE === '1',
    // Harness Wave 3 — Policy Engine + Owner Approval Queue (HARNESS_POLICY, default off): a
    // deterministic gateway in the central dispatch classifies every tool/action Tier 0-3,
    // enforces per-run budget envelopes and per-role monthly budgets (80/100 rule), and queues
    // Tier 3 calls in harness_approvals for the owner instead of executing them. The policy
    // record is versioned JSON on workspaces.settings; email-out reads its channel gates from
    // it (defaults = the existing chain). With the flag off the gateway is inert and dispatch
    // behavior is byte-identical to the Wave 2 state. NOT in deploy.py FEATURES_ON.
    policy: env.HARNESS_POLICY === '1',
    // Approval delegation (HARNESS_DELEGATION, default off): owner-created delegation
    // grants in the policy record let the owner's agent decide queued approvals for
    // named Tier 1–2 action classes inside named envelopes, through the SAME approval
    // record and execution path the owner uses (policy.js decideApprovalUnderGrant).
    // Tier 3 is never delegable, grants are created/revoked only by the owner in the
    // app, and every delegated decision is audited on the record + the work log. With
    // the flag off every grant decision refuses and the owner queue behaves exactly
    // as before. NOT in deploy.py FEATURES_ON.
    delegation: env.HARNESS_DELEGATION === '1',
    // Harness Wave 4 — Key scoping, finished (HARNESS_KEYS, default off): a key may carry a
    // toolkit allowlist in its existing scopes JSON (`toolkit:<key>` / `tool:<toolkit>/<slug>`
    // entries, next to the `profile:<name>` / `role:<id>` / `label:<text>` conventions);
    // dispatch then refuses out-of-toolkit tools with the unknown-tool 404 and logs the
    // refusal (Wave 2). The key screens manage the allowlist, the read-only AI preset, the
    // Wave 1 profile override and the agent label; the key list reads month spend + last
    // activity from the work log. With the flag off none of it applies: keys behave exactly
    // as before even when the entries exist. NOT in deploy.py FEATURES_ON.
    keys: env.HARNESS_KEYS === '1',
    // Harness Wave 5 — SOPs (HARNESS_SOPS, default off): the loadable binder. SOPs are
    // Brain documents in the `procedures` collection (migration 843 plants the Brain
    // substrate); the brief and harness/sop-list disclose name/description only,
    // harness/sop-get loads the body and counts the load, AI drafts file Wave 3 queue
    // proposals instead of going live, and the shift-review routine distils the work
    // log into draft proposals. Owner editing lives in ROS + Classic. With the flag
    // off none of it exists. NOT in deploy.py FEATURES_ON.
    sops: env.HARNESS_SOPS === '1',
    // Harness Wave 5 — Bounded Delegation (HARNESS_DELEGATE, default off):
    // harness_delegate creates a Flows routine run under a Wave 3 budget envelope with
    // an initializer checklist + definition of done, a per-item progress record,
    // dispatcher-held waits, and a read-only evaluator gate for runs crossing the
    // policy's evaluator threshold. With the flag off the delegate tools do not exist.
    // NOT in deploy.py FEATURES_ON.
    delegate: env.HARNESS_DELEGATE === '1',
    // Harness Wave 6 — The Brain (HARNESS_BRAIN, default off): knowledge ingestion &
    // retrieval on the Wave 5 substrate (migration 844: brain_sources, brain_ingest_jobs,
    // brain_collisions). Sources + connectors (Drive read-only, owner-consented;
    // uploads; RankHub records; video), the async ingest pipeline with screening /
    // quarantine, dedupe and collision detection, provenance-carrying brain_search /
    // brain_get, plan quotas, snapshot-by-default with scheduled-sync opt-in, the
    // constitution-seeding proposal flow and /learn. The brief's Brain section reports
    // the connected Brain instead of not_connected. With the flag off none of it
    // exists. NOT in deploy.py FEATURES_ON.
    brain: env.HARNESS_BRAIN === '1',
    // Harness Wave 7 — Agent Org (HARNESS_ORG, default off): the Dec 15 Agent
    // Registry (migration 830's packages/hires, org view behind AGENT_LIBRARY)
    // gains its harness wiring — per-role budget caps stored on packages and
    // hire snapshots (migration 845) feeding the Wave 3 80/100 role budgets,
    // role stamping from the key's role scope / hired package into Wave 2
    // work-log rows, the Tier 3 hire flow's pre-hire permissions preview,
    // review-only packages holding zero acting power at dispatch, the
    // presentation-only heartbeat view over the Flows dispatcher + scheduler,
    // and the per-role rollup on the org view. With the flag off none of it
    // applies: the Agent Library behaves exactly as before, dispatch stamps
    // roles exactly as before, and no org enrichment or heartbeat surface
    // exists. NOT in deploy.py FEATURES_ON.
    org: env.HARNESS_ORG === '1',
    // Harness Wave 8a — Custom Tools, endpoint kind (HARNESS_CUSTOM_TOOLS, default
    // off): workspace-owned tool definitions (custom/<slug>, migration 847) that
    // register into the single dispatch at Tier 3 owner-approved activation, so the
    // gateway tiers them, key allowlists scope them, role budgets count them and
    // the work log attributes them like native tools. V1 is endpoint-only — the
    // customer hosts the code, RankHub calls their https endpoint with a signed
    // envelope; no customer code executes on RankHub infrastructure. With the
    // flag off none of it exists: no management tool, no custom dispatch, the
    // store refuses writes. NOT in deploy.py FEATURES_ON.
    customTools: env.HARNESS_CUSTOM_TOOLS === '1',
    // Harness Wave 8c — Seat profiles (HARNESS_SEATS, default off): one
    // harness-shaped profile per (workspace, user) — a toolkit posture that
    // can only narrow what the seat's keys grant (dispatch intersects the
    // Wave 4 allowlist with the posture), a per-seat brief layer, SOP/Brain
    // collection visibility by absence, an internal-only theme, and
    // seat_user_id stamped on the work-log actor. The key -> seat binding
    // rides the key's scopes JSON (`seat:<user_id>`, the Wave 4 precedent);
    // the profiles live in harness_seat_profiles (migration 849). With the
    // flag off none of it is read anywhere — keys, dispatch and the brief
    // behave exactly as in the Wave 8a state. NOT in deploy.py FEATURES_ON.
    seats: env.HARNESS_SEATS === '1',
    fieldCapture: env.HARNESS_FIELD_CAPTURE === '1', // Stage 6: offline field capture sync
    moneyOut: env.HARNESS_MONEY_OUT === '1', // Stage 7: money-out instructions (no rail in v1)
    detectors: env.HARNESS_DETECTORS === '1', // Stage 7: named detector suite
    // Harness Stage 8 — Market Transactability (HARNESS_MARKET_TXN, default
    // off): Stripe Connect wiring for the agent market (migration 913) —
    // seller payout onboarding, destination-charge checkout at the sale
    // record's recorded 5% split, webhook-driven collection states, and the
    // exclusivity ledger (max 3 businesses per trade per area, Marcos Dec 16
    // 2026). Rides AGENT_MARKET. With the flag off no txn route mounts and
    // Stage 3 behavior is byte-identical. The rail reads MARKET_STRIPE_*
    // keys and refuses (market_stripe_not_configured) while they are absent:
    // code ships dark, keys land with the owner's go-live act.
    marketTxn: env.HARNESS_MARKET_TXN === '1',
    // Harness Stage 9 — Vertical Packs (HARNESS_VERTICAL_PACKS, default off):
    // a trade's starting structure (constitution defaults with money anchors
    // as explicit OWNER BLANKS, governed role pack, draft SOP templates,
    // Brain seed categories only) applied by an owner session to their own
    // workspace or their Stage 4 rehearsal tenant. Own registry in
    // src/agents/vertical-packs.js — the builtin company-template registry
    // is untouched. With the flag off the tool does not exist.
    verticalPacks: env.HARNESS_VERTICAL_PACKS === '1',
    // Harness Stage 9 — Custody Export (HARNESS_CUSTODY_EXPORT, default
    // off): one owner-session-only action (ownerPageScope; API keys
    // refused) exporting the caller's whole workspace as a single
    // downloadable bundle with a manifest — jobs, books summary, Brain
    // documents with provenance, plus the 8d package export. Read-only.
    // In deploy.py FEATURES_OPT_IN so a routine deploy cannot drop an
    // owner-set flag silently. With the flag off the routes 404.
    custodyExport: env.HARNESS_CUSTODY_EXPORT === '1',
    // Harness Tab (HARNESS_TAB, default off): the unified Harness home in both
    // shells — one top-level destination whose sections read the existing wave
    // surfaces (status/chain, approvals, brief, work log, policy + budgets, AI
    // API keys, SOPs, Brain, agent org). The flag gates ONLY the tab's nav
    // presence and pages; every underlying surface keeps working with it off.
    // A section whose own wave flag is off shows its honest not-enabled state.
    // NOT in deploy.py FEATURES_ON.
    tab: env.HARNESS_TAB === '1',
    // Harness Wave 8b — Custom Tools, code kind (HARNESS_CUSTOM_CODE, default
    // off): a second tool kind on the 8a definition model whose approved
    // version carries JavaScript that runs in a pooled sandboxed child
    // process (src/harness/code-sandbox.js — no network, no fs, no env, no
    // require; host-enforced timeout and memory cap). The flag is independent
    // but not sufficient: code tools need BOTH flags — with HARNESS_CUSTOM_CODE
    // off, code-kind definitions cannot be drafted or activated and planted
    // ones resolve to nothing at dispatch, while endpoint tools (8a) keep
    // working. NOT in deploy.py FEATURES_ON.
    customCode: env.HARNESS_CUSTOM_CODE === '1',
  },
  // CompanyCam Pro (Gemini parity branch, migrations 734-735): field photo system. Both flags default off;
  // with COMPANYCAM_PRO unset the plugin is never mounted (0 routes). CCAM_AI_VISION_LIVE gates live vision calls.
  companycamPro: {
    enabled: env.COMPANYCAM_PRO === '1',
    aiVisionLive: env.CCAM_AI_VISION_LIVE === '1',
  },
  // CompanyCam Plus (checklists/evidence/bulk, src/routes/companycam-plus-plugin.js):
  // ship dark — mounted only when FIELD_COMPANYCAM_PLUS=1, otherwise 0 routes.
  companycamPlus: env.FIELD_COMPANYCAM_PLUS === '1',
  // ROS v11 full suite (Drive v11 drop, 125 files; store adapter PR #798):
  // 58 endpoints via registerRosAllRoutes. Default off; with ROS_FULL_SUITE
  // unset the suite is never mounted (0 routes, ship dark).
  aiWorkspaceCaps: env[AI_CAPS_FLAG.key] === '1',
  featureTogglePanel: env.FEATURE_TOGGLE_PANEL !== undefined ? env.FEATURE_TOGGLE_PANEL === '1' : env.ROS_FULL_SUITE === '1',
  receptionistPaidPlan: env[RECEPTIONIST_PLAN_FLAG.env] === '1',
  oneWaveClosure: env[CLOSURE_FLAG.env] === '1',
  rosWorkLogEvidence: env[WORK_LOG_EVIDENCE_FLAG.env] === '1',
  fieldEstimateBrand: env[ESTIMATE_BRAND_FLAG.key] === '1',
  rosFullSuite: {
    enabled: env.ROS_FULL_SUITE === '1',
    guardedShell: env.ROS_GUARDED_SHELL !== undefined ? env.ROS_GUARDED_SHELL === '1' : env.ROS_FULL_SUITE === '1',
    approvalDecisions: env[APPROVAL_FLAG.key] !== undefined ? env[APPROVAL_FLAG.key] === '1' : env.ROS_FULL_SUITE === '1',
    twin: env.AI_TWIN_STUDIO === '1',
  },
  merchEnabled: env.MERCH === '1',
  // Live Campaigns (2026-12-20): /ros/grow/campaigns-live — the real-data
  // campaign dashboard over the Growth Campaigns journal. Opt-in, default off.
  liveCampaigns: env.LIVE_CAMPAIGNS === '1',
  // Rival movement (2026-12-20): /ros/grow/rival-movement — diffs the two most
  // recent competitor_snapshots per project and flags lost #1 positions, ETV /
  // derived-rank surges, new and disappeared rivals. Opt-in, default off.
  rivalMovement: env.RIVAL_MOVEMENT === '1',
  // Strategy Coach (2026-12-20): /ros/grow/strategy-coach — the in-app,
  // read-only rendering of the business_strategy_brief computation.
  // Opt-in, default off.
  strategyCoach: env.STRATEGY_COACH === '1',
  // Marketing experiment tracker (2026-12-20): /ros/grow/experiments —
  // hypotheses with a declared metric + threshold, decided by a real
  // campaign's journal rounds (migration 909). Opt-in, default off.
  experimentTracker: env.EXPERIMENT_TRACKER === '1',
  // Strategy→Tasks bridge (2026-12-20): /ros/grow/strategy-tasks — spawn real
  // Tasks-app tasks from strategy moves and read their live status back.
  // Opt-in, default off.
  strategyTasks: env.STRATEGY_TASKS === '1',
  // Territory geography backfill (Gap #9, 2026-12-20): the owner action on
  // /ros/grow/territories that fills missing strategy_areas centres from job
  // pins, grid centres or the shared geocoder, stamped with provenance
  // (migration 911). Opt-in, default off.
  territoryGeoBackfill: env.TERRITORY_GEO_BACKFILL === '1',
  // ROS Home business center (2026-12-19 redesign): /library renders the
  // business-center home + in-place Edit screens + day-view Today. Opt-in.
  rosHomeCenter: env.ROS_HOME_CENTER === '1',
  // FlexMLS Classic UI (2026-12-20): the /realty/* Classic pages over the same service layer as
  // the realty REST/MCP tools (src/realty/*). Opt-in — the pages exist only while FLEXMLS_UI=1.
  flexmlsUi: env.FLEXMLS_UI === '1',
  // Site Harness (SITE_HARNESS, default off): harness/site-models,
  // harness/site-operations, harness/site-execute read and execute
  // through the local Site Harness gateway. RankHub holds only the
  // gateway's scoped key — never a site credential.
  siteHarness: {
    enabled: env.SITE_HARNESS === '1',
    gatewayUrl: env.SITEHARNESS_GATEWAY_URL || 'http://127.0.0.1:8765',
    apiKey: env.SITEHARNESS_API_KEY || '',
  },
  // Lead Builder (LEAD_BUILDER, default off): grow/lead-builder —
  // plain-English campaign briefs become quoted, capped, segmented lead
  // lists (migration 917, engine in src/lead-builder/). Provider
  // adapters are catalog entries; the fleet's own DataForSEO key is the
  // first business adapter and is never metered by any gateway.
  leadBuilder: env.LEAD_BUILDER === '1',
  // GTM Harness (GTM_HARNESS, default off): apps/gtm-harness (alias grow/gtm-harness) — Dobson's
  // five layers as hard-gated campaign stages: campaigns, layers,
  // playbook checklists, the coverage calculator, ICP builder and the
  // Signal × Role Matrix (migration 921, engine in src/gtm/). Opt-in
  // only — NOT in deploy.py FEATURES_ON (FEATURES_OPT_IN only).
  gtmHarness: env.GTM_HARNESS === '1',
  // GTM Executors Phase 1 (GTM_RUNNERS, default off): the runner
  // registry on GTM campaign steps — modes, run history in both shells,
  // the enrichment waterfall (migration 922, src/gtm/runner-store.js).
  // Opt-in only — NOT in deploy.py FEATURES_ON (FEATURES_OPT_IN only).
  // The DNC scrub (src/crm/dnc.js) is NOT behind this flag: it is part
  // of the send path itself and is always on.
  gtmRunners: env.GTM_RUNNERS === '1',
  // Video Editor (VIDEO_EDITOR, default off): apps/video-editor — the
  // in-app video editor (media bin, timeline, ffmpeg render queue;
  // migration 942, engine in src/video/). In deploy.py FEATURES_ON: the
  // owner ordered it live at deploy (Dec 25, 2026).
  videoEditor: env.VIDEO_EDITOR === '1',
  // Starter Brain Report (STARTER_BRAIN_REPORT, default off): the signup PDF
  // button (launch-asset spec §3, Dec 22, 2026) — a branded "Your Starter
  // Brain Report" rendered by src/engines/doc-pdf.js from the Brain snapshot,
  // on the Day-1 wizard's final step and the Brain surface in both shells.
  // Read-class (Tier 1, rate-limited 10/day/workspace); the emailed copy is a
  // bonus send that never blocks the in-app download. Needs HARNESS_BRAIN.
  // NOT in deploy.py FEATURES_ON (FEATURES_OPT_IN only).
  starterBrainReport: env.STARTER_BRAIN_REPORT === '1',
  // Brain Vault Sync (BRAIN_VAULT_SYNC, default off): the brain-on-device
  // build (phase 1 Dec 22, 2026; phase 2 Dec 23, 2026) — the
  // harness/brain-vault tool materialises a project's Brain as .md files
  // + a hash manifest (src/harness/brain/vault.js) and serves per-project
  // sync to the key's own project: phase 1 pull, phase 2 device storage +
  // offline read, delta pull and conflict-checked push (vault-sync.js).
  // Read-class (Tier 1, rate-limited 10/day/workspace, the Starter Brain
  // Report precedent); push is a Tier 2 bounded mutation. Needs
  // HARNESS_BRAIN. NOT in deploy.py FEATURES_ON (FEATURES_OPT_IN only).
  brainVaultSync: env.BRAIN_VAULT_SYNC === '1',
  // Brain File Conversion (BRAIN_FILE_CONVERSION, default off): the MarkItDown
  // conversion stage in the Brain ingest pipeline (src/harness/brain/convert.js,
  // Dec 26, 2026 bake-off: MarkItDown 15/15 ground-truth values vs the legacy
  // binary-as-UTF-8 path's 0/15). PDF/DOCX/XLSX/PPTX buffers handed to ingest by
  // the connectors are converted to Markdown BEFORE chunk/index/meter. Audio and
  // images are never converted (MarkItDown audio sends to Google Web Speech;
  // local Whisper owns audio). The converter is an external `markitdown` CLI
  // (BRAIN_MARKITDOWN_CMD, default 'markitdown' on PATH) — production runs on
  // Hostinger shared hosting, which has no Python runtime, so the stage stays
  // off there until a host with the converter runs ingest; with the flag off,
  // ingest behavior is byte-identical to before. Needs HARNESS_BRAIN.
  // NOT in deploy.py FEATURES_ON.
  brainFileConversion: env.BRAIN_FILE_CONVERSION === '1',
  brainMarkitdownCmd: env.BRAIN_MARKITDOWN_CMD || 'markitdown',
  brainMarkitdownTimeoutMs: Number(env.BRAIN_MARKITDOWN_TIMEOUT_MS || 120000),
  // Brand Kit (Dec 20, 2026): one approved kit per project (migration 903). Opt-in only -
  // the owner sets BRAND_KIT=1 in secrets.env. The resolver fallback chain keeps every
  // existing surface unchanged while the flag is off or no kit is approved.
  brandKit: env.BRAND_KIT === '1',
  // Classic Home business center (2026-12-20 redesign): /overview renders the
  // business center (same src/ros/home-center.js data as ROS Home) in the
  // Classic chrome. Opt-in; off = the shipped overview, byte-identical.
  classicHomeCenter: env.CLASSIC_HOME_CENTER === '1',
  // Look flags up by key, not position: CONTRACTOR_FLAGS gained billing entries ahead of these on main.
  contractorOnboarding: env[CONTRACTOR_FLAGS.find((f) => f.key === 'contractor_onboarding')?.env] === '1',
  contractorGoogleProfile: env[CONTRACTOR_FLAGS.find((f) => f.key === 'contractor_google_profile')?.env] === '1',
  // W1.6 D-A1-132: the logins an owner may give time-limited support access to. Empty (the default) = the feature is off.
  telephonyRunbook: env[PHONE_RUNBOOK_FLAG.key] === '1',
  supportAccessEmails: String(env.SUPPORT_ACCESS_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
  // This allowlist is separate from support grants. A verified internal admin must also pass MFA.
  // Only this internal workspace can publish reviewed wording on the canonical host.
  trustPlatformWorkspaceId: /^[1-9]\d*$/.test(env.TRUST_PLATFORM_WORKSPACE_ID || '') ? Number(env.TRUST_PLATFORM_WORKSPACE_ID) : null,
  // Platform IT Dashboard (migration 898): cross-workspace operator sessions. Dark unless
  // PLATFORM_ADMIN=1 AND the allowlist below names at least one operator.
  platformAdmin: env.PLATFORM_ADMIN === '1',
  // CEO operating dashboard (Dec 20, 2026): one owner screen assembling Books, CRM pipeline,
  // Field jobs, the weekly scorecard, owner approvals and the board register. Dark unless CEO_DASHBOARD=1.
  ceoDashboard: env.CEO_DASHBOARD === '1',
  // Exit / sale-readiness view (Dec 20, 2026): one owner screen assembling the boardroom
  // earnings bridge inputs, the board register and journey/transition state. Inputs and
  // gaps only — no price is computed. Dark unless EXIT_READINESS=1.
  exitReadiness: env.EXIT_READINESS === '1',
  platformAdminUserIds: String(env.PLATFORM_ADMIN_USER_IDS || '').split(',').map(s => s.trim())
    .filter(s => /^[1-9]\d*$/.test(s)).map(Number).filter(Number.isSafeInteger),
  // Delegated platform roles (Phase 5 / P20): Platform User Admin, Platform
  // Help Desk, Platform Auditor — each scoped to an assigned workspace set.
  // Marcos assigns these in the environment only; there is no in-app grant
  // screen by design. PLATFORM_USER_ADMIN_GRANTS / PLATFORM_HELP_DESK_GRANTS /
  // PLATFORM_AUDITOR_GRANTS, format per parseDelegatedGrants above.
  platformDelegatedGrants: parseDelegatedGrants({
    'user-admin': env.PLATFORM_USER_ADMIN_GRANTS,
    'help-desk': env.PLATFORM_HELP_DESK_GRANTS,
    'auditor': env.PLATFORM_AUDITOR_GRANTS,
  }),
  jobsKey: env.JOBS_KEY || '',
  owner: { email: env.OWNER_EMAIL || '', password: env.OWNER_PASSWORD || '' },
  dataforseo: { login: env.DATAFORSEO_LOGIN || '', password: env.DATAFORSEO_PASSWORD || '', sandbox: env.DATAFORSEO_SANDBOX === '1' },
  anthropicKey: env.ANTHROPIC_API_KEY || '',
  anthropicModel: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
  // Photo AI (captions, summaries, logs, recaps, translations): the same model as everything else unless
  // PHOTO_AI_MODEL names another one (r9 pr104: the hard claude-fable-5-1 pin is gone; Sonnet is 5x cheaper and enough).
  photoAiModel: env.PHOTO_AI_MODEL || env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
  ghl: { pit: env.GHL_PIT || '', locationId: env.GHL_LOCATION_ID || '', webhookSecret: env.GHL_WEBHOOK_SECRET || '', locationIdRealty: env.GHL_LOCATION_ID_REALTY || '', pitRealty: env.GHL_PIT_REALTY || '', pitWsg: env.GHL_PIT_WSG || '', locationIdWsg: env.GHL_LOCATION_ID_WSG || '', userId: env.GHL_USER_ID || '' },
  google: { clientId: env.GOOGLE_CLIENT_ID || '', clientSecret: env.GOOGLE_CLIENT_SECRET || '' },
  // W1.7 (D-A1-125, D-A1-126): sign-in with an identity provider. Both are off unless their flag is 1. Google also needs GOOGLE_CLIENT_ID /
  // GOOGLE_CLIENT_SECRET and `<APP_URL>/sso/callback` among the OAuth client's authorized redirect URIs; OIDC needs a provider saved under
  // Settings > Single sign-on. googleIssuer exists for tests (a stand-in provider) and is ignored in production.
  sso: { allowLocal: false /* tests only: the origin of a stand-in provider on 127.0.0.1; ignored in production */, googleEnabled: env.SSO_GOOGLE_ENABLED === '1', oidcEnabled: env.SSO_OIDC_ENABLED === '1', googleIssuer: env.NODE_ENV === 'production' ? 'https://accounts.google.com' : (env.SSO_GOOGLE_ISSUER || 'https://accounts.google.com') },
  meta: { pageToken: env.META_PAGE_TOKEN || '' },
  // Listing photos (2026-11-01): the lux-photo API on the VPS does the editing; RankHub is only its screen. Both empty =
  // "Photos is not connected yet". The token is sent as a Bearer header to that host only and is never logged or rendered.
  // LUX_ADMIN_TOKEN is the name already in secrets.env. LUX_API_KEY is the same bearer token when deploy
  // packed that name instead. Either one connects Listing photos; the value is never logged or rendered.
  lux: { apiUrl: (env.LUX_API_URL || '').trim().replace(/\/+$/, ''), adminToken: (env.LUX_ADMIN_TOKEN || env.LUX_API_KEY || '').trim() },
  // Wave 2 lane 18: video meetings and external calendars. Nothing is called until the keys exist.
  zoom: { accountId: env.ZOOM_ACCOUNT_ID || '', clientId: env.ZOOM_CLIENT_ID || '', clientSecret: env.ZOOM_CLIENT_SECRET || '' },
  microsoft: { clientId: env.MS_CLIENT_ID || '', clientSecret: env.MS_CLIENT_SECRET || '', tenant: env.MS_TENANT || 'common' },
  // W2.5 S-371/S-372: buying and transferring domains through Namecheap. Off unless CRM_REGISTRAR=namecheap AND all four Namecheap values AND a price ceiling are set.
  // Nothing is bought without an owner confirming the exact price; REGISTRAR_MAX_PRICE_CENTS is the most one purchase may cost (no default: unset refuses every purchase).
  registrar: { provider: (env.CRM_REGISTRAR || '').trim().toLowerCase(), apiUser: env.NAMECHEAP_API_USER || '', apiKey: env.NAMECHEAP_API_KEY || '', userName: env.NAMECHEAP_USERNAME || '', clientIp: env.NAMECHEAP_CLIENT_IP || '', sandbox: env.NAMECHEAP_SANDBOX === '1', maxPriceCents: Number.parseInt(env.REGISTRAR_MAX_PRICE_CENTS || '', 10) || 0 },
  // CRM outbound delivery stays off unless explicitly enabled; no sender is ported yet.
  // Every CRM channel that reaches a person is off unless its flag is set AND a provider adapter exists (none ships yet).
  // W7.4 (D-A5-009 hashtag groups, D-A5-029 post templates): the Social Planner's Library tab and its writes. Default off.
  social: { libraryEnabled: env.SOCIAL_LIBRARY_ENABLED === '1' },
  // SEO lane (open-seo gap audit 2026-11-12, items 2 and 7): both read-only, free (Search Console + GA4 through the existing Google connection), default off.
  // SEO indexing (open-seo port, lane seo-indexnow-inspect). Its flags default off; flag off = as main.
  seo: { businessLaunch: env.ROS_FULL_SUITE === '1', indexnow: env.SEO_INDEXNOW === '1' /* IndexNow submit with a key file check; off by default */, urlInspection: env.SEO_URL_INSPECTION === '1' /* Search Console URL Inspection, read only; off by default */, urlInspectionDaily: Math.min(2000, Number(env.SEO_URL_INSPECTION_DAILY) || 400) /* per project per UTC day; Google's limit is 2,000 per site per day */, opportunities: env.SEO_OPPORTUNITIES === '1' /* Search Opportunities score per page: GSC + GA4 */, contentEngine: env.CONTENT_ENGINE === '1' /* G-06 (2026-12-27): research-query content engine (content/research-engine) — Brain SOP + keyword topic mining, draft pages into an owner review queue, internal-pricing scrub, approval files an UNPUBLISHED site page only; the engine has no publish path; default off */, ga4Health: env.SEO_GA4_HEALTH === '1' /* GA4 measurement health checks */, auditExtras: env.SEO_AUDIT_EXTRAS === "1" /* open-seo port: blocked and 429 page checks, crawl stop checks, and 429 pacing in the Site Audit crawl; default off */, projectContext: env.SEO_PROJECT_CONTEXT === "1" /* read-only project context: REST /api/v1/projects/:id/context and the MCP tool project_context; default off */, fixPack: env.SEO_FIX_PACK === '1' /* SEO Parity Fix-Pack (migrations 588/589, src/engines/seo-parity/, src/routes/seo-fix-pack.js): connected-data report runner, its /api/seo/fix-pack routes and the seo_* MCP tools; default off */, fixit: env.SEO_FIXIT === '1' /* SEO Fix-it (migration 581, src/seo/fixit.js): the Optimizer queue becomes executable — one tap approves and applies a fix through the project's WordPress connection, marked done only on a verified read-back from the live site; default off */, fixEngine: env.SEO_FIX_ENGINE === '1' /* SEO Fix Engine (migration 715, src/seo/fix-engine.js, src/routes/seo-fix-engine-plugin.js): plan-layer fix plans (generate/execute/verify) over the audit lanes; adapters ship dark (SEO_WP_PUSH_ENABLED hard-off in v1), dry-run default, approval token hashed; default off */, field2029: env.SEO_FIELD_2029 === '1' /* Field-to-Search & Agentic Hub (migration 949, src/seo/field-seo-2029.js): k-anonymous locked-estimate price bands, city work proof packs, opt-in /pros/:domain/{llms.txt,agent.json,proof.json,evidence.jsonld}, readiness scorer, WP draft push, and closed-loop Books attribution; in deploy.py FEATURES_ON + selfhost defaults (owner flip order Dec 27, 2026); default off when env unset */ },
  crm: { callRecordingPlayer: env.CRM_CALL_RECORDING_PLAYER === '1', /* lane C GHL-046: play and download a call recording or voicemail on the Calls tab and in the call thread (the browser loads it from Twilio only on play); default off */ voicemailBoxes: env.CRM_VOICEMAIL_BOXES === '1', /* lane C GHL-758: voicemail boxes per user (voicemails on the numbers assigned to that user) on the Calls tab; default off */ callVisitKeyword: env.CRM_CALL_VISIT_KEYWORD === '1', /* lane C GHL-751: match an inbound call to the website visit that was shown its pool number, and report the visitor keyword; default off */ dialerOutcomes: env.CRM_DIALER_OUTCOMES === '1', /* lane C GHL-769: power dialer outcome per call, an up-next card (nothing dials by itself), workflow call tasks into the queue; default off */ simCallLog: env.CRM_SIM_CALL_LOG === '1', /* lane C D-A2-067: call from my own phone (tel: link) and a prompt to log the call afterwards; default off */ smsQuality: env.CRM_SMS_QUALITY === '1', /* lane C D-A2-011 / D-A2-054: texting failure and STOP rates against owner-set warn and pause levels, warnings logged; default off */ smsRamp: env.CRM_SMS_RAMP === '1', /* lane C D-A2-053: daily text progress card, owner-typed ramp for a new sender, ask-to-raise requests; default off */ smsFromNumber: env.CRM_SMS_FROM_NUMBER === '1', /* lane C D-A2-015: choose the sending number per text, a number per user, keep the conversation's number; default off */ smsAnalyticsV2: env.CRM_SMS_ANALYTICS_V2 === '1', /* lane C D-A2-055: failed texts by error code and by sending number, and a by-day bar view; default off */ spamSafeList: env.CRM_SPAM_SAFE_LIST === '1', /* lane C D-A2-018: safe list and an owner-set repeat-caller rule for spam callers (needs CRM_SPAM_CALLERS); fails open; default off */ phoneNanpSplit: env.CRM_PHONE_NANP_SPLIT === '1', /* lane C D-A2-068: Caribbean and Bermuda +1 area codes count as their own country in allowed calling countries; default off */ phoneMcpRead: env.CRM_PHONE_MCP_READ === '1', /* lane C D-A2-016 / D-A2-054 / D-A2-055: MCP read tools phone_messaging and phone_call_hours; default off */ ringUserPhone: env.CRM_RING_USER_PHONE === '1', /* lane C GHL-753: pick a RankHub user and forward a number to the phone on their profile; default off */ labelsEverywhere: env.CRM_LABELS_EVERYWHERE === '1', /* lane I (D-A1-036): the renamed Contacts/Companies/Opportunities words show in the CRM sidebar, page titles and tabs; default off */ threadCardPeek: env.CRM_THREAD_CARD_PEEK === '1', /* lane I (GHL-044): invoice and appointment cards in a thread open their details in place; default off */ mediaPlus: env.CRM_MEDIA_PLUS === '1', mediaContactFiles: env.CRM_MEDIA_CONTACT_FILES === '1', mediaPrivacy: env.CRM_MEDIA_PRIVACY === '1', qrPlus: env.CRM_QR_PLUS === '1', qrCardPage: env.CRM_QR_CARD_PAGE === '1', /* lane L (2026-11-13): media library extras and QR extras, all default off */ redirectServe: env.CRM_REDIRECT_SERVE === '1', /* GHL-725 (W5.5): the public site answers a saved URL redirect (crm_redirects) with its 301/302; default off */ qrBooking: env.CRM_QR_BOOKING === '1', /* GHL parity W5.5 (D-A4-087): one counted QR code per booking page; default off */ mediaLibrary: env.CRM_MEDIA_LIBRARY === '1' /* GHL parity W5.6 (GHL-744, GHL-238, D-A1-056): the media library, its upload API and share links with a client upload inbox; default off */, waveReceivers: env.GHL_WAVE_RECEIVERS === '1' /* two-wave 2026-12-06: GHL parity wave receivers (src/engines/ghl-parity/ghl-wave-receivers.js) — pure helpers only, no route mounts a receiver and no send path reads this flag; GHL sending stays off; default off */, callLogTool: env.CRM_CALL_LOG_TOOL === '1' /* GHL-256 (W10.5): the MCP tool crm_call_log. Default off */, siteLiveEdit: env.SITE_LIVE_EDIT === '1' /* SITE_LIVE_EDIT (2026-12-20): MCP + REST live-edit of a native site's draft theme tokens, live CSS layer and feature toggles (src/sites/live-edit.js); writes are draft-only, publish stays confirm-gated; default off */, spamCallers: env.CRM_SPAM_CALLERS === '1' /* D-A6-110 (W10.5): mark a caller as spam; a marked number's inbound call is rejected. Default off */, phonePoolLog: env.CRM_PHONE_POOL_LOG === '1', /* W9.2 D-A2-066: log pool changes and show the pool change list; default off */ phoneRouteTwoFactor: env.CRM_PHONE_ROUTE_2FA === '1', /* W9.2 D-A2-019: a changed route or forward number needs an authenticator code; default off */ phoneCountryGuard: env.CRM_PHONE_COUNTRY_GUARD === '1', /* W9.2 D-A2-068: calls placed or transferred by staff only go to the allowed countries; default off */ callReportV2: env.CRM_CALL_REPORT_V2 === '1', /* W9.2 GHL-751: keyword per tracking number and deals per call source; default off */ gbpCallTracking: env.CRM_GBP_CALL_TRACKING === '1', /* W9.2 GHL-752: Google Business Profile tracking number preset and report; default off */ callTracking: env.CALL_TRACKING === '1', /* Call tracking + lead-source attribution (migration 812, src/crm/phone/call-tracking.js): a channel per tracking number, full DNI attribution (utm/gclid/referrer) copied onto the call it produced, a call-to-job link, carrier call prices, and the lead-source report (calls -> contacts -> jobs -> invoice value per channel); default off */ workflowEmailSend: env.CRM_WORKFLOW_EMAIL_SEND === '1' /* W4.2 GHL-531: the Send Email workflow step really sends (through the consent check and the workspace's Outbound email switch); default off, the step drafts */, postmasterEnabled: env.CRM_POSTMASTER === '1' /* W2.3 D-A2-045: Google Postmaster Tools, off by default */, numberLookup: env.CRM_NUMBER_LOOKUP === '1' /* W2.5 D-A1-103/109: billed carrier lookups (line type, caller name, risk), off by default */, a2pFiling: env.CRM_A2P_FILING === '1' /* W2.5 GHL-131: file the A2P brand and campaign with Twilio, off by default */, waAdvanced: env.CRM_WA_ADVANCED === '1' /* W2.4 D-A2-122..128: template submit, media, interactive, flows, usernames; default off */, waMmLite: env.CRM_WA_MM_LITE === '1' /* W2.4 D-A2-127: Meta's marketing messages endpoint; default off */, socialDm: env.CRM_SOCIAL_DM === '1' /* W2.4 GHL-028: Messenger and Instagram DMs; default off */, dnsAutosetup: env.CRM_DNS_AUTOSETUP === '1' /* W2.4 GHL-132: create sending-domain DNS records at the DNS host; default off */, mailgunEnabled: env.CRM_MAILGUN === '1' /* W2.2 GHL-784: a workspace's own Mailgun key as a sending provider, off by default */, chatWidgetVoice: env.CRM_CHAT_VOICE !== '0' /* W2.2 D-A2-078: on unless switched off */, personalInbox: env.CRM_PERSONAL_INBOX === '1' /* W2.1 D-A2-020: a person's own IMAP mailbox in the inbox, off by default */, voiceBridge: env.CRM_TWILIO_VOICE_AI === '1', twilioEnabled: env.CRM_TWILIO_ENABLED === '1', whatsappEnabled: env.CRM_WHATSAPP_ENABLED === '1', svixEnabled: env.CRM_SVIX_ENABLED === '1', sendEnabled: env.CRM_SEND_ENABLED === '1', slackEnabled: env.CRM_SLACK_ENABLED === '1', shopifyEnabled: env.CRM_SHOPIFY_ENABLED === '1' /* W4.1 GHL-496: the Shopify order webhook receiver, off by default */, payPixelEvents: env.CRM_PAY_PIXEL === '1' /* W6.1 D-A6-010: queue InitiateCheckout / AddPaymentInfo for the project's Meta pixel, off by default; needs ADS_META_PIXEL or a saved Meta connection */, stripeEnabled: env.CRM_STRIPE_ENABLED === '1' /* wave 2 lane 17: online card payments, still needs saved keys and the project switch */, reviewReminderRotation: env.CRM_REVIEW_REMINDER_ROTATION === '1' /* W7.3 D-A5-060: reminder drafts rotate through extra email templates; default off */, reputationOverviewW73: env.CRM_REPUTATION_OVERVIEW === '1' /* W7.3 GHL-355: Overview date range, sentiment split, latest requests and reviews; default off */, reviewWizard: env.CRM_REVIEW_WIZARD === '1' /* W7.3 GHL-342: Setup tab (guided review setup, read from this project's rows); default off */, rentalUnits: env.CRM_RENTAL_UNITS === '1' /* GHL-parity W3.3 D-A2-094: several identical units per rental listing; default off */, rentalGrid: env.CRM_RENTAL_GRID === '1' /* GHL-parity W3.3 D-A2-097: the rental grid tab (read only); default off */,launchpadChannels: env.CRM_LAUNCHPAD_CHANNELS === '1' /* GHL-007..009 (W7.3): Launchpad steps for Stripe, Facebook/Instagram and the sending domain and phone number; default off */, phoneBilling: env.CRM_PHONE_BILLING === '1', /* W9.3 GHL-748 / D-A2-074: the phone usage and cost view (admin only; rates typed by the owner, empty by default); default off */ phoneDni: env.CRM_PHONE_DNI === '1', /* W9.3 GHL-750: pool numbers on a website snippet, one number per visitor, public endpoint; default off */ membershipOfferDrafts: env.CRM_MEMBERSHIP_OFFER_DRAFTS === '1', /* GHL parity W8.1 S-244: offers can be saved as drafts and listed by status; default off */ membershipAccessWindow: env.CRM_MEMBERSHIP_ACCESS_WINDOW === '1', /* GHL parity W8.1 D-A4-117: offer access that starts on a date and lasts a number of days; default off (a window already set keeps applying) */ membershipAssignmentCertificate: env.CRM_MEMBERSHIP_ASSIGNMENT_CERT === '1', /* GHL parity W8.1 GHL-209: a teacher-marked assignment that passes issues a certificate; default off */ membershipCourseTags: env.CRM_MEMBERSHIP_COURSE_TAGS === '1', /* GHL parity W8.1 D-A4-106: course tags and the learner's tag filter; default off */ membershipLessonPages: env.CRM_MEMBERSHIP_LESSON_PAGES === '1', /* GHL parity W8.1 GHL-214 (Batch P): a lesson that shows one of the project's site pages in a sandboxed frame; default off */ membershipCourseImport: env.CRM_MEMBERSHIP_COURSE_IMPORT === '1', /* GHL parity W8.1 GHL-216 (Batch P): the crm_course_import MCP tool (admin only, confirm=true writes); default off */ membershipCertStarters: env.CRM_MEMBERSHIP_CERT_STARTERS === '1', /* GHL parity W8.1 S-204 (Batch P): four certificate design starters on the Certificates tab; default off */ membershipLessonCaptions: env.CRM_MEMBERSHIP_LESSON_CAPTIONS === '1', /* GHL parity W8.1 D-A4-102 (Batch P): caption tracks (WebVTT) on video lessons; default off */ membershipLessonAudio: env.CRM_MEMBERSHIP_LESSON_AUDIO === '1', /* GHL parity W8.1 D-A4-107 (Batch P): audio lessons and a thumbnail per lesson; default off */ membershipCourseFlow: env.CRM_MEMBERSHIP_COURSE_FLOW === '1', /* GHL parity W8.1 D-A4-108 (Batch P): per-course auto-next and lessons-in-order; default off */ membershipBadges: env.CRM_MEMBERSHIP_BADGES === '1', /* GHL parity W8.1 D-A4-111 (Batch P): the Issue Badge workflow step and the badges-issued trigger; default off */ membershipCertLayout: env.CRM_MEMBERSHIP_CERT_LAYOUT === '1', /* GHL parity W8.1 D-A4-112 + D-A2-108 (Batch P): positioned certificate layouts, frame and signature image on a design; default off */ membershipIssueEmail: env.CRM_MEMBERSHIP_ISSUE_EMAIL === '1', /* GHL parity W8.1 D-A2-108 (Batch P): staff issue a certificate by email address (find-or-add member, link queued through the guarded path); default off */ membershipReportsRevenue: env.CRM_MEMBERSHIP_REPORTS_REVENUE === '1', /* GHL parity W8.1 S-234 + D-A4-119 (Batch P): offer and course revenue on the membership Reports tab; default off */ membersPortalLogin: env.CRM_MEMBERS_PORTAL_LOGIN === '1', /* GHL parity W8.4 GHL-226 + S-088 + S-091 (Batch P): the member sign-in page (email me a link; no password), its image and the sign-in method switch; default off */ membersPortalDomain: env.CRM_MEMBERS_PORTAL_DOMAIN === '1', /* GHL parity W8.4 S-086 (Batch P): a verified domain assigned to the member portal; portal links are built on it; default off */ membersPortalStrings: env.CRM_MEMBERS_PORTAL_STRINGS === '1', /* GHL parity W8.4 S-093 (Batch P): member-page wording from data/member-strings.json in the portal language; default off */ memberLoginToken: env.CRM_MEMBER_LOGIN_TOKEN === '1', /* GHL parity W8.4 D-A4-118 (Batch P): the {{member.login_link}} merge token in workflow messages; default off */ membersPortalChat: env.CRM_MEMBERS_PORTAL_CHAT === '1', /* GHL parity W8.4 D-A4-142 (Batch P): one chosen chat widget on the member pages, with the member's name and email; default off */ membersPortalFiles: env.CRM_MEMBERS_PORTAL_FILES === '1', /* GHL parity W8.4 D-A4-143 (Batch P): files shared with the member in the portal, and member uploads back; default off */ membersPortalBilling: env.CRM_MEMBERS_PORTAL_BILLING === '1', /* GHL parity W8.4 D-A4-144 (Batch P): the portal Billing page (documents and subscriptions, request-cancel notifies staff); default off */ membersPortalAccount: env.CRM_MEMBERS_PORTAL_ACCOUNT === '1', /* GHL parity W8.4 GHL-728 (Batch P): the portal Account page (display name, email on file, notice preferences with D-A4-146); default off */ membersGroupLive: env.CRM_MEMBERS_GROUP_LIVE === '1', /* GHL parity W8.4 GHL-225 (Batch P): live video sessions in community groups (Zoom through the existing integration, or a pasted meeting link); default off */ membersPush: env.CRM_MEMBERS_PUSH === '1', /* GHL parity W8.4 GHL-230 (Batch P): web push for member portal notices (member devices only; VAPID keys are the install's own); default off */ membersNotifyPrefs: env.CRM_MEMBERS_NOTIFY_PREFS === '1', /* GHL parity W8.5 D-A4-146 (Batch P): per-member notice preferences; notify() also queues an email for the types a member switched on, through the guarded path; default off */ membersNotifyAction: env.CRM_MEMBERS_NOTIFY_ACTION === '1', /* GHL parity W8.5 D-A4-147 (Batch P): the Notify Member workflow step (a portal notice; skipped for non-members); default off */ membersInvite: env.CRM_MEMBERS_INVITE === '1', /* GHL parity W8.5 S-082 (Batch P): Send invite on the Members tab (the welcome email for any member) and the invited/joined counts; default off */ affiliateProductRates: env.CRM_AFFILIATE_PRODUCT_RATES === '1', /* GHL parity W8.5 D-A5-070 (Batch P): per-product commission rates on a campaign, computed from the invoice lines; needs CRM_AFFILIATE_W85_ENABLED; default off */ affiliateTiers: env.CRM_AFFILIATE_TIERS === '1', /* GHL parity W8.5 D-A5-071 (Batch P): parent affiliates and a second-tier rate; needs CRM_AFFILIATE_W85_ENABLED; default off */ affiliateOutsideSite: env.CRM_AFFILIATE_OUTSIDE_SITE === '1', /* GHL parity W8.5 D-A5-077 (Batch P): the outside-website script and lead endpoint per campaign; needs CRM_AFFILIATE_W85_ENABLED; default off */ affiliateTaxForms: env.CRM_AFFILIATE_TAX_FORMS === '1', /* GHL parity W8.5 D-A5-078 (Batch P): affiliate tax-form upload (PDF only, staff-only download) and the require-before-payout setting; default off (the files hold tax ID numbers) */ affiliateBookingUtm: env.CRM_AFFILIATE_BOOKING_UTM === '1', /* GHL parity W8.5 D-A5-079 (Batch P): a public booking carries the visitor's utm values into the affiliate referral; default off */ affiliateMedia: env.CRM_AFFILIATE_MEDIA === '1', /* GHL parity W8.5 D-A5-083 (Batch P): a media library per campaign, listed in the affiliate portal; needs CRM_AFFILIATE_W85_ENABLED; default off */ affiliateMoveOptions: env.CRM_AFFILIATE_MOVE_OPTIONS === '1', /* GHL parity W8.5 D-A5-080 (Batch P): on a campaign move, optionally email the affiliate the new terms (guarded path) and move their customers; needs CRM_AFFILIATE_W85_ENABLED; default off */ affiliateReferralAdmin: env.CRM_AFFILIATE_REFERRAL_ADMIN === '1', /* GHL parity W8.5 GHL-315 (Batch P): stop or remove one referred customer, and move all of an affiliate's customers in one step; needs CRM_AFFILIATE_W85_ENABLED; default off */ socialTemplateEdit: env.CRM_SOCIAL_TEMPLATE_EDIT === '1', /* GHL parity W7.4 D-A5-029: edit a saved post template on the Library tab; needs SOCIAL_LIBRARY_ENABLED=1; default off */ socialHashtagEdit: env.CRM_SOCIAL_HASHTAG_EDIT === '1', /* GHL parity W7.4 D-A5-009: rename or retag a hashtag group on the Library tab; needs SOCIAL_LIBRARY_ENABLED=1; default off */ socialSavedViews: env.CRM_SOCIAL_SAVED_VIEWS === '1', /* GHL parity W7.4 D-A5-018: named saved post searches on the Calendar tab; needs SOCIAL_LIBRARY_ENABLED=1; default off */ socialFailedCopy: env.CRM_SOCIAL_FAILED_COPY === '1', /* GHL parity W7.4 D-A5-026: copy a failed post into a new draft (never scheduled, never retried); default off */ socialRetry: env.CRM_SOCIAL_RETRY === '1', /* GHL parity W7.4 D-A5-026 (Batch S): retry a failed post by putting it back to scheduled for now (same publish job, caps and approval rules; a few tries at most); default off */ socialBulkPartial: env.CRM_SOCIAL_BULK_PARTIAL === '1', /* GHL parity W7.4 GHL-277 (Batch S): bulk CSV fix-and-continue (good rows import, bad rows come back with per-row errors); default off keeps all-or-nothing */ socialBestTime: env.CRM_SOCIAL_BEST_TIME === '1', /* GHL parity W7.4 D-A5-003 (Batch S): suggested posting time from this project's own published posts; default off */ socialGroups: env.CRM_SOCIAL_GROUPS === '1', /* GHL parity W7.5 D-A5-007 (Batch S): named social account groups picked on Compose; default off */ socialApprovalLinks: env.CRM_SOCIAL_APPROVAL_LINKS === '1', /* GHL parity W7.4 D-A5-005 (Batch S): outside-reviewer approval links for planner posts; default off */ socialNotices: env.CRM_SOCIAL_NOTICES === '1', /* GHL parity W7.5 D-A5-010 (Batch S): planner email notices (post failed, approval needed, account expiring/expired) through the guarded email path; default off */ socialLogin: env.CRM_SOCIAL_LOGIN === '1', /* GHL parity W7.5 GHL-264/265/267 (Batch S): the shared social OAuth login flow (Facebook Pages, Instagram, LinkedIn); default off — tokens are pasted in Connections until it is on */ socialDisconnects: env.CRM_SOCIAL_DISCONNECTS === '1', /* GHL parity W7.5 GHL-288 (Batch S): classify auth failures, mark the account disconnected and show the planner banner; default off */ socialCommunity: env.CRM_SOCIAL_COMMUNITY === '1', /* GHL parity W7.4 GHL-274 (Batch S): a 'community' planner channel that posts into a RankHub community group instead of an outside network; default off */ socialPlannerApi: env.CRM_SOCIAL_PLANNER_API === '1', /* GHL parity W7.4 GHL-289 (Batch S): REST + MCP tools over the social planner; default off */ socialResize: env.CRM_SOCIAL_RESIZE === '1', /* GHL parity W7.4 D-A5-012 (Batch S): per-network image copies cropped at schedule time; default off */ socialWatermark: env.CRM_SOCIAL_WATERMARK === '1', /* GHL parity W7.4 D-A5-021 (Batch S): project watermark on social images at schedule time (needs CRM_SOCIAL_RESIZE); default off */ socialFbBackground: env.CRM_SOCIAL_FB_BACKGROUND === '1', /* GHL parity W7.5 D-A5-008 (Batch S): Facebook text posts rendered on a background colour; default off */ socialDriveMedia: env.CRM_SOCIAL_DRIVE_MEDIA === '1', /* GHL parity W7.5 D-A5-090 (Batch S): pick media-library files from the connected Google Drive; default off */ launchpadNudges: env.CRM_LAUNCHPAD_NUDGES === '1', /* GHL parity W7.3 GHL-006 (Batch S): a dismissible banner on a CRM page that is an unfinished Launchpad step's page; default off */ launchpadPlaybooks: env.CRM_LAUNCHPAD_PLAYBOOKS === '1', /* GHL parity W7.3 D-A1-152 (Batch S): per-trade setup order on the Launchpad; default off */ reviewWidgets: env.CRM_REVIEW_WIDGETS === '1', /* GHL parity W7.3 GHL-345 (Batch S): several review widgets per project (crm_review_widgets); default off keeps the single settings widget */ reviewVelocity: env.CRM_REVIEW_VELOCITY === '1', /* G-07 (2026-12-27): review velocity engine — auto-planned job-personalized review asks (draft-routed only, never sent by the engine) + rating threshold alerts on Reputation Overview; default off */ reviewWhatsapp: env.CRM_REVIEW_WHATSAPP === '1', /* GHL parity W7.3 D-A5-059 (Batch S): WhatsApp as a review request channel, drafted through the WhatsApp gate; default off */ testimonials: env.CRM_TESTIMONIALS === '1', /* GHL parity W7.3 D-A5-063/064 (Batch S): video testimonial collectors; default off */ reviewDisputes: env.CRM_REVIEW_DISPUTES === '1', /* GHL parity W7.4 D-A5-061 (Batch S): report a Google review and track the dispute; default off */ socialLibraryApi: env.CRM_SOCIAL_LIBRARY_API === '1', /* GHL parity W7.4 D-A5-009/018/029: MCP and REST tools for hashtag groups, templates, post search and failed-post copy; default off */ smsErrorText: env.CRM_SMS_ERROR_TEXT === '1', /* W9.1 D-A2-056: plain-language text for carrier send errors; default off */ smsAnalytics: env.CRM_SMS_ANALYTICS === '1', /* W9.1 D-A2-055: texts analytics tab and API (read only); default off */ smsRestrictionLog: env.CRM_SMS_RESTRICTION_LOG === '1', /* W9.1 D-A2-054: restriction history for texts (read only); default off */ callHours: env.CRM_CALL_HOURS === '1', /* W9.1 D-A2-016: route inbound calls by working hours and holidays; fails open; default off */ calendarScheduleApi: env.CRM_CALENDAR_SCHEDULE_API === '1', /* lane B GHL-072: REST /api/v1/calendars (calendars, availability schedules, open times) and read-only MCP tools; schedule writes need an owner or admin session; default off */ calendarAccessAll: env.CRM_CALENDAR_ACCESS_ALL === '1', /* lane B D-A2-032: per-calendar view and own-appointments-only rights also apply on the contact record, the appointment report and the workflow booking step; default off */ fieldRequests: env.CRM_FIELD_REQUESTS === '1', /* lane B D-A2-135: Jobs > Requests, a queue of customer job requests that become jobs or are archived with a reason; default off */ fieldRequestPage: env.CRM_FIELD_REQUEST_PAGE === '1', /* lane B D-A2-048: the public request page /jr/<token> and its editor (needs CRM_FIELD_REQUESTS); default off */ fieldVisits: env.CRM_FIELD_VISITS === '1', /* lane B D-A2-136: arrival window and visit statuses on job appointments; default off */ rentalForms: env.CRM_RENTAL_FORMS === '1', /* lane B D-A2-029: a CRM form attached to a rental listing is answered on /r/<token>; default off */ rentalIcsImport: env.CRM_RENTAL_ICS_IMPORT === '1', /* lane B D-A2-098: import another platform's .ics export as blocked nights (pasted or uploaded text, nothing fetched); default off */ rentalGridDrag: env.CRM_RENTAL_GRID_DRAG === '1', /* lane B D-A2-097: drag across free nights on the rental grid to start a staff booking (needs CRM_RENTAL_GRID); default off */ leadTracking: env.CRM_LEAD_TRACKING === '1', /* Lead Tracking + Attribution (migration 530, src/leads): the estimator, booking pages and AI Receptionist record each captured lead (source, town, channel) in lead_events and CRM > Lead Tracking counts them; default off, and capture is best-effort so a lead row never costs a submission */ membershipOfferPurchase: env.CRM_MEMBERSHIP_OFFER_PURCHASE === '1', /* GHL parity W8.2 GHL-204 (Batch C): an order marked paid grants the offers whose price was bought (member found or made from the buyer contact, once per offer and order); default off */ membershipResultEmails: env.CRM_MEMBERSHIP_RESULT_EMAILS === '1', /* GHL parity W8.2 GHL-208 (Batch C): quiz and assignment result emails go through the guarded queue (queueMoneyMessage) to the learner and an optional admin address, instead of the draft-only path; a blocked draft while sending is off; default off */ membershipOfferCheckout: env.CRM_MEMBERSHIP_OFFER_CHECKOUT === '1', /* GHL parity W8.2 D-A4-104 + GHL-217 + D-A4-105 (Batch C): one shareable checkout link per priced offer (placeOrder with coupon and tax, the offer granted on payment), a Buy button for locked priced offers in the member portal, and an optional price on the course form that keeps a hidden single-course offer; default off */ membershipOneClickUpsell: env.CRM_MEMBERSHIP_ONE_CLICK_UPSELL === '1', /* GHL parity W8.2 GHL-218 (Batch C): after a successful offer purchase, one confirm page charges the buyer's saved card for the course's upsell offer; default off */ membershipUnlockKinds: env.CRM_MEMBERSHIP_UNLOCK_KINDS === '1', /* GHL parity W8.2 GHL-224 (Batch C): group unlock rules of kind all / days-after-joining / buy, beside the level kind; default off */ membershipCertExpiry: env.CRM_MEMBERSHIP_CERT_EXPIRY === '1', /* GHL parity W8.2 D-A4-109 (Batch C): a certificate design can say how many days it stays valid; credentials carry an expiry, the check page and lists say Expired, and a daily sweep queues one reminder per credential; default off */ membershipLessonComments: env.CRM_MEMBERSHIP_LESSON_COMMENTS === '1', /* GHL parity W8.2 D-A4-113 (Batch C): comments under a lesson, with a per-lesson mode (off / on / locked) and staff moderation; default off */ membershipPlayerThemes: env.CRM_MEMBERSHIP_PLAYER_THEMES === '1', /* GHL parity W8.2 D-A4-115 (Batch C): course player themes and the progress bar / outline / instructor switches in the portal settings; default off */ communityGroupStyle: env.CRM_COMMUNITY_GROUP_STYLE === '1', /* GHL parity W8.2 D-A4-124 (Batch C): per-group theme, renamed and reordered tab labels, a pinned flag, and custom CSS from a sanitised allow-list scoped to the group page (custom JS is not offered); default off */ communityTags: env.CRM_COMMUNITY_TAGS === '1', /* GHL parity W8.2 D-A4-129 (Batch C): @member, #channel and #course tags in posts and comments, rendered as links, with a portal notice to each tagged member; default off */ communityLinkPreviews: env.CRM_COMMUNITY_LINK_PREVIEWS === '1', /* GHL parity W8.2 D-A4-130 (Batch C): rich link previews on posts and comments (YouTube and Vimeo cards from the address itself; other addresses fetched guarded, in the background); default off */ communityGroupOwner: env.CRM_COMMUNITY_GROUP_OWNER === '1', /* GHL parity W8.2 D-A4-136 (Batch C): a group owner member with moderator rights (staff-set, transferable) and a per-group profile-required switch; default off */ communityEvents: env.CRM_COMMUNITY_EVENTS === '1', /* GHL parity W8.2 D-A4-137 (Batch C): the community_post_created and community_comment_created workflow triggers (the join triggers of D-A4-103 ride CRM_COMMUNITY_JOIN_REQUESTS); default off */ hubspotLive: env.CRM_HUBSPOT_LIVE === '1', /* GHL parity W1.4 D-A1-159 (Batch R2): pull contacts and deals from a live HubSpot connection (sealed private-app token) through the file-import pipeline; default off */ mailboxOauth: env.CRM_MAILBOX_OAUTH === '1', /* GHL parity W2.1 D-A2-020 (Batch R2): one-click Google / Microsoft sign-in for a personal mailbox (needs GOOGLE_* / MS_* app keys); default off */ threadCardActions: env.CRM_THREAD_CARD_ACTIONS === '1', /* GHL parity W2.1 GHL-044 (Batch R2): actions on a thread's appointment and invoice cards (reschedule, cancel, mark paid, send again); default off */ waButtonWait: env.CRM_WA_BUTTON_WAIT === '1', /* GHL parity W2.4 D-A2-124 (Batch R2): a WhatsApp step can wait for the button tap inside the same workflow and branch on it; default off */ rentalWhatsapp: env.CRM_RENTAL_WHATSAPP === '1', /* GHL parity W3.1 D-A2-041 (Batch R2): WhatsApp as a rental stay-message channel (approved-template send through the WhatsApp gate); default off */ rentalVariants: env.CRM_RENTAL_VARIANTS === '1', /* GHL parity W3.3 D-A2-094 (Batch R2): named variants per rental listing, each with its own unit count and price change; default off */ rentalIcsSync: env.CRM_RENTAL_ICS_SYNC === '1', /* GHL parity W3.3 D-A2-098 (Batch R2): fetch a listing's stored .ics address on a schedule through the network guard; default off */ rentalRateUnits: env.CRM_RENTAL_RATE_UNITS === '1', /* GHL parity W3.3 D-A2-099 + W3.2 D-A2-093 (Batch R2): hour / week / month rate units on rental listings and hour-of-day price rules; default off */ bookingPayLater: env.CRM_BOOKING_PAY_LATER === '1', /* GHL parity W3.3 D-A2-025 (Batch R2): a calendar can offer Klarna / Affirm at booking above the providers' minimums; default off */ bookingCardFile: env.CRM_BOOKING_CARD_FILE === '1', /* GHL parity W3.3 D-A2-026 (Batch R2): a calendar can keep a card on file at booking and charge a no-show fee to it; default off */ paypalEnabled: env.CRM_PAYPAL === '1', /* GHL parity W3.3 GHL-071 (Batch R2): PayPal as an online payment processor (still needs the project's saved PayPal keys and switch); default off */ meetProviders: env.CRM_MEET_PROVIDERS === '1', /* GHL parity W3.3 S-347 (Batch R2): Google Meet and Teams links made by the meeting job from the host's connected calendar; default off */ googleCalendar: env.CRM_GOOGLE_CALENDAR === '1', /* GHL parity W3.4 GHL-059 (Batch R2): Google as a CRM calendar connection (busy time and write-back through the person's existing Google consent); default off */ calendlySync: env.CRM_CALENDLY_SYNC === '1', /* GHL parity W3.4 D-A2-037 (Batch R2): Calendly as a conflict-check calendar connection (personal access token, busy time only); default off */ bookingPageCode: env.CRM_BOOKING_PAGE_CODE === '1', /* GHL parity W3.4 D-A2-048 (Batch R2): the owner's tracking scripts and custom code on their own public booking page; default off */ visitCustomerTell: env.CRM_VISIT_CUSTOMER_TELL === '1', /* GHL parity W3.4 D-A2-136 (Batch R2): a visit status marked 'tell' messages the job's customer (through the usual consent and send gates); default off */ leadBooking: env.CRM_LEAD_BOOKING === '1', /* GHL parity W3.3 D-A2-105 (Batch R2): a Facebook lead form can hand its leads a calendar's booking link (drafted, never auto-sent); default off */ customValueLangs: env.CRM_CUSTOM_VALUE_LANGS === '1', /* GHL parity W1.7 D-A1-101 (Batch R2): a custom value's text in the contact's language in outbound messages; default off */ i18nPageBodies: env.CRM_I18N_PAGE_BODIES === '1' /* GHL parity W1.7 D-A1-101 (Batch R2): the extended Spanish dictionary for the daily-work page bodies; default off */,
    workflowMultiTriggers: env.CRM_WORKFLOW_MULTI_TRIGGERS === '1', /* GHL parity Batch R1 D-A3-001/002: several triggers on one workflow, each with its own filters and its own start step (the primary trigger behaves as before); default off */
    workflowParallelBranches: env.CRM_WORKFLOW_PARALLEL_BRANCHES === '1', /* GHL parity Batch R1 D-A3-003/004: a step marked as a parallel branch starts a child run of the same workflow for the same contact; a test run follows the branch's default path instead; default off */
    workflowFreeCanvas: env.CRM_WORKFLOW_FREE_CANVAS === '1', /* GHL parity Batch R1 D-A3-009/006: the builder canvas keeps each step's and sticky note's x/y, offers Tidy up (auto-layout) and reports positions to the page; default off */
    appConnectors: env.CRM_APP_CONNECTORS === '1', /* GHL parity Batch R4 D-A3-072..089: the App connector workflow step and the /hooks/apps/<token> trigger hook for 18 outside apps (src/crm/app-connectors-r4.js); default off */
    subChangePrice: env.CRM_SUB_CHANGE_PRICE === '1', /* GHL parity Batch R4 D-A3-108: move a subscription to another recurring price at the processor (prorated); default off */
    workflowSmartListConditions: env.CRM_WORKFLOW_SMARTLIST_CONDITIONS === '1', /* GHL parity Batch R1 D-A3-035 + GHL-407: 'in smart list / not in smart list' in If/Else, Router and the condition wait, and the same test as a trigger filter beside a contact-field filter group; default off */
    workflowEmailAttachments: env.CRM_WORKFLOW_EMAIL_ATTACHMENTS === '1', /* GHL parity Batch R1 D-A3-061: files on the workflow Send Email step (https links checked like text media, or media-library files) and a 'Send test to me' that renders the step for a sample contact and sends it to the signed-in user through the normal gate; default off */
    workflowSmsMediaFiles: env.CRM_WORKFLOW_SMS_MEDIA_FILES === '1', /* GHL parity Batch R1 D-A3-062: the workflow Send SMS media field may name media-library files (media:<id>), resolved to a share link when the text is sent; default off */
    workflowWebhookRetry: env.CRM_WORKFLOW_WEBHOOK_RETRY === '1', /* GHL parity Batch R1 GHL-548: the Custom Webhook step may retry a failed request up to 3 times with backoff (each try logged) and may use a saved credential (bearer, basic or API key, sealed at rest, masked in the builder); default off */
    workflowSocialSteps: env.CRM_WORKFLOW_SOCIAL_STEPS === '1', /* GHL parity Batch R1 GHL-536/537/543/544/545: the Messenger, Instagram DM, interactive Messenger/Instagram and Reply in Comments steps get real executors; every send still passes the DM and Meta gates, so with those closed the step records a blocked draft and sends nothing; default off */
    workflowCallOptions: env.CRM_WORKFLOW_CALL_OPTIONS === '1', /* GHL parity Batch R1 D-A3-060: the workflow Call step gains a voicemail-detection switch and a routing choice (the assigned user, a named user, or the number's own route); default off */
    workflowVerifyEmail: env.CRM_WORKFLOW_VERIFY_EMAIL === '1', /* GHL parity Batch R1 D-A3-052: a Verify Email step that branches on the address checks (syntax, domain, disposable) and saves the verdict on the contact; a paid-vendor hook stays stubbed and off; default off */
    workflowAuditReport: env.CRM_WORKFLOW_AUDIT_REPORT === '1', /* GHL parity Batch R1 D-A3-055: a Generate Marketing Audit Report step that queues the site audit for the contact's website and writes the report link and score into custom values when the job lands; default off */
    workflowSheetsOps: env.CRM_WORKFLOW_SHEETS_OPS === '1', /* GHL parity Batch R1 D-A3-065: the Google Sheets step gains append many, update many, look up many and delete row, on the same connected account and switch; default off */
    workflowPerWorkflowSettings: env.CRM_WORKFLOW_PER_WORKFLOW_SETTINGS === '1', /* GHL parity Batch R1 GHL-403: per-workflow time zone (the time window and waits read it instead of the workspace zone), sender name/address/number for its message steps, and mark-the-conversation-read after a workflow message; default off */
    workflowMessageStats: env.CRM_WORKFLOW_MESSAGE_STATS === '1', /* GHL parity Batch R1 GHL-401: per-workflow sent / delivered / opened / clicked / replied counts for the last 30 days from the messages its runs sent, on the list page and the stats API; default off */
    workflowRouterMerge: env.CRM_WORKFLOW_ROUTER_MERGE === '1', /* GHL parity Batch R1 D-A3-051: router rule values may use merge fields and custom values, and a rule may carry a third check; default off (a stored third check is kept, not matched, while off) */
    // Wave 2 lane 9: provider steps stay off until an operator switches them on AND the credentials exist (src/crm/marketing-outbox.js).
    sheetsEnabled: env.CRM_SHEETS_ENABLED === '1', analyticsEnabled: env.CRM_ANALYTICS_ENABLED === '1', googleAdsEnabled: env.CRM_GOOGLE_ADS_ENABLED === '1', metaEnabled: env.CRM_META_ENABLED === '1',
    codeEnabled: env.CRM_WORKFLOW_CODE_ENABLED === '1', // W4.3 flags below, all default off
    affiliateOneTimePerCustomer: env.CRM_AFFILIATE_ONE_TIME_PER_CUSTOMER === '1', // W8.5 fix: a one-time affiliate campaign pays each customer, not one per affiliate (skipped customers start paying); default off, separate from CRM_AFFILIATE_W85_ENABLED
    affiliateW85: env.CRM_AFFILIATE_W85_ENABLED === '1', // W8.5 affiliates: rates per affiliate, payment and step limits, level-up, manual sale, move, payout settings; default off
    customWebhook: env.CRM_CUSTOM_WEBHOOK === '1', // W4.3 GHL-548: a workflow webhook step may POST to its own https URL (owner/admin save only)
    workflowRemoveMany: env.CRM_WORKFLOW_REMOVE_MANY === '1', // W4.3 GHL-557: remove from several, all, or all-but-this workflows
    workflowRecurringWait: env.CRM_WORKFLOW_RECURRING_WAIT === '1', // W4.3 D-A3-034: wait for the next weekday, month day or yearly date
    workflowConditionWait: env.CRM_WORKFLOW_CONDITION_WAIT === '1', // W4.3 D-A3-035: wait until a condition holds, with a timeout
    workflowEventStart: env.CRM_WORKFLOW_EVENT_START === '1', // W4.3 D-A3-054: Set Event Start step that a later wait can use
    workflowEmailOptions: env.CRM_WORKFLOW_EMAIL_OPTIONS === '1', // W4.3 D-A3-061: Cc and Bcc on the workflow Send Email step
    workflowSmsMedia: env.CRM_WORKFLOW_SMS_MEDIA === '1', // W4.3 D-A3-062: attachment URLs on the workflow SMS step, checked before sending
    workflowOrderProducts: env.CRM_WORKFLOW_ORDER_PRODUCTS === '1', // W4.3 D-A3-066: {{trigger.products}} on a Shopify order run
    communityAnalytics: env.CRM_COMMUNITY_ANALYTICS === '1', // W8.3 D-A4-122: community analytics on the Communities tab, default off
    communityImport: env.CRM_COMMUNITY_IMPORT === '1', // W8.3 D-A4-121: Skool CSV import into a community, default off
    communityChannelTools: env.CRM_COMMUNITY_CHANNEL_TOOLS === '1', // W8.2 D-A4-128/132/133: channel emoji, announcement channels, move a post; default off
    communitySearch: env.CRM_COMMUNITY_SEARCH === '1', // W8.2 D-A4-135: search posts and comments in the member portal's groups; default off
    communityGroupFilter: env.CRM_COMMUNITY_GROUP_FILTER === '1', // W8.2 D-A4-139: smart-list filter by community group membership; default off
    communityJoinRequests: env.CRM_COMMUNITY_JOIN_REQUESTS === '1', // W8.2 D-A4-103: join questions and approval for request-to-join groups; default off
    membersPortalW84: env.CRM_MEMBERS_PORTAL_W84 === '1', // W8.4: member portal per-app switches, favicon, language, appointments, contact-record access; default off
    membersApptCancel: env.CRM_MEMBERS_APPT_CANCEL === '1', // W8.4 GHL-730: a member cancels their own upcoming confirmed appointment from the portal; default off
    adsCustomValues: env.CRM_ADS_CUSTOM_VALUES === '1', // W9.4 D-A5-034 (Batch T): project custom values resolve in ad copy at preview and submit; an unknown token blocks the submit; default off
    adsClone: env.CRM_ADS_CLONE === '1', // W9.4 D-A5-035 (Batch T): clone an ad campaign into a new draft (no external ids); default off
    adsTemplates: env.CRM_ADS_TEMPLATES === '1', // W9.4 GHL-327 (Batch T): named ad campaign templates; default off
    adsAudiences: env.CRM_ADS_AUDIENCES === '1', // W9.4 D-A5-032/033 (Batch T): the Audiences tab (smart-list and lookalike audiences) and the extended targeting fields; default off
    adsEditLive: env.CRM_ADS_EDIT_LIVE === '1', // W9.4 D-A5-037 (Batch T): edit a submitted campaign's budget, schedule and text at Meta (pause only; turning an ad on stays a human step in Ads Manager); default off
    adsApi: env.CRM_ADS_API === '1', // W9.4 D-A5-039 (Batch T): REST + MCP tools over the Ad Manager; submit needs confirm=true and an owner/admin key; default off
    adsPreviewLinks: env.CRM_ADS_PREVIEW_LINKS === '1', // W9.4 D-A5-043 (Batch T): revocable share links for the local ad preview; default off
    adsLeadSync: env.CRM_ADS_LEAD_SYNC === '1', // W9.4 D-A5-050 (Batch T): lead-form field mapping, the received-leads log and Sync now for FB/IG lead ads; default off
    adsPixel: env.CRM_ADS_PIXEL === '1', // W9.4 D-A5-048/112 (Batch T): Meta pixels recorded in the Ad Manager and the pixel base code on published site and funnel pages; default off
    adsRunAsAd: env.CRM_ADS_RUN_AS_AD === '1', // W9.4 D-A5-040 (Batch T): run a planner post (or a WhatsApp thread's text) as a new ad draft; default off
    a2pBrandProfile: env.CRM_A2P_BRAND_PROFILE === '1', // W9.3 GHL-761 (Batch T): the A2P brand registration profile and its readiness check on the A2P tab; default off
    portLoaPdf: env.CRM_PORT_LOA_PDF === '1', // W9.3 GHL-773 (Batch T): download a letter of authorization PDF for a saved port-in; default off
    phoneBundles: env.CRM_PHONE_BUNDLES === '1', // W9.3 GHL-775 (Batch T): regulatory bundles and address records for buying numbers in regulated countries; default off
    agencyOps: env.CRM_AGENCY_OPS === '1', // W10.1 D-A6-042/047/051/057/066: agency checklist, sub-account filters, agency audit log, bulk transfer, agency-owned accounts; default off
    workflowNotes: env.CRM_WORKFLOW_NOTES === '1', // W4.4 D-A3-007: team-only notes on a workflow and on each step (never sent or run); default off
    workflowResolveErrors: env.CRM_WORKFLOW_RESOLVE_ERRORS === '1', // W4.4 D-A3-012: Resolve errors panel with a jump to each unfinished step; default off
    workflowIssueCertificate: env.CRM_WORKFLOW_ISSUE_CERTIFICATE === '1', // W4.4 D-A3-056: Issue Certificate step (memberships certificate, in-app only); default off
    workflowShortcuts: env.CRM_WORKFLOW_SHORTCUTS === '1', // W4.4 D-A3-008: shortcut overlay, copy / cut / paste of a plain step, arrow keys; default off
    workflowSwitcher: env.CRM_WORKFLOW_SWITCHER === '1', // W4.4 D-A3-010: jump to another workflow from the builder; default off
    workflowPanelResize: env.CRM_WORKFLOW_PANEL_RESIZE === '1', // W4.4 D-A3-011: resize and full-screen the builder's side panel; default off
    workflowRouter: env.CRM_WORKFLOW_ROUTER === '1', workflowTeamReplyWait: env.CRM_WORKFLOW_TEAM_REPLY_WAIT === '1', workflowRouterGroups: env.CRM_WORKFLOW_ROUTER_GROUPS === '1', workflowLoop: env.CRM_WORKFLOW_LOOP === '1', webhookLog: env.CRM_WEBHOOK_LOG === '1', // W4.4 D-A3-051: Router step (up to five rules, first match wins, then a default path); default off
    workflowStickyNotes: env.CRM_WORKFLOW_STICKY_NOTES === '1', // W4.4 D-A3-006: team sticky notes on the canvas (never sent or run); default off
    webhookLogFilter: env.CRM_WEBHOOK_LOG_FILTER === '1', // W10.9 GHL-246: filter the delivery log on Connections by result, endpoint and event name (read only; no resend); default off
    countdownTemplates: env.CRM_COUNTDOWN_TEMPLATES === '1', // W10.9 D-A6-085: ready-made countdown timer presets that fill the New timer form (nothing saved until you press Save); default off
    projectLists: env.CRM_PROJECT_LISTS === '1', // W10.9 D-A1-063: Project Lists, a board of work items with fixed statuses and a kanban view (team only; sends nothing); default off
    workflowMultiFormPicker: env.CRM_WORKFLOW_MULTI_FORM_PICKER === '1', // GHL R3 D-A3-044 classic trigger form choices
    workflowCachedPhoneValidation: env.CRM_WORKFLOW_CACHED_PHONE_VALIDATION === '1', // GHL-448: existing carrier cache only, default off
    companyNoteSources: env.CRM_COMPANY_NOTE_SOURCES === '1', // D-A3-099: company Notes source filter, default off
    waAdReferrals: env.CRM_WA_AD_REFERRALS === '1', // GHL-455: WhatsApp ad referral workflow trigger, default off
    workflowRunErrors: env.CRM_WORKFLOW_RUN_ERRORS === '1', workflowStats: env.CRM_WORKFLOW_STATS === '1', workflowErrorAlerts: env.CRM_WORKFLOW_ERROR_ALERTS === '1', workflowRetryRun: env.CRM_WORKFLOW_RETRY_RUN === '1', workflowCopySteps: env.CRM_WORKFLOW_COPY_STEPS === '1', /* Lane K (2026-11-13) phone screens, default off */ mobileHome: env.CRM_MOBILE_HOME === '1', mobileInvoices: env.CRM_MOBILE_INVOICES === '1', mobileAppointment: env.CRM_MOBILE_APPOINTMENT === '1', mobileContactFiles: env.CRM_MOBILE_CONTACT_FILES === '1', mobileNotifyCheck: env.CRM_MOBILE_NOTIFY_CHECK === '1', bulkJobs: env.CRM_BULK_JOBS === '1', workflowMap: env.CRM_WORKFLOW_MAP === '1', workflowApi: env.CRM_WORKFLOW_API === '1', noteLabels: env.CRM_NOTE_LABELS === '1', // lane G (W4.5/W4.6): stats and trigger narration; error alert emails to the team; retry a failed run or test one step; copy steps between workflows // W4.7/W4.8 lane H: bulk jobs (D-A3-093/095/096), workflow map (D-A3-023), workflow API (GHL-418/419), note colour labels (D-A3-099) // W4.4 D-A3-012 (run time): steps that failed in recent runs are marked on the canvas; default off
    // GHL parity W8.6 (default off): D-A5-110 webinar Live/On-demand/Recurring tabs; D-A5-082 affiliate API
    webinarTabs: env.CRM_WEBINAR_TABS === '1', affiliateApi: env.CRM_AFFILIATE_API === '1',
    // GHL parity W8.6 (default off): D-A5-103/105/106/107 events, event trigger and embed; the /ev/ public pages
    // GHL parity W4.6 (all default off): sub-folders (GHL-388); asset usage list (D-A3-024); contact workflow history (D-A3-025);
    // pause on set dates (D-A3-017); comment recipes (D-A3-048)
    workflowNestedFolders: env.CRM_WORKFLOW_NESTED_FOLDERS === '1', workflowAssetUsage: env.CRM_WORKFLOW_ASSET_USAGE === '1',
    workflowContactHistory: env.CRM_WORKFLOW_CONTACT_HISTORY !== '0', workflowDatePauses: env.CRM_WORKFLOW_DATE_PAUSES === '1', // KW Wave 2 F7c: the contact enrollments panel is on by default (CRM_WORKFLOW_CONTACT_HISTORY=0 turns it back off)
    workflowCommentRecipes: env.CRM_WORKFLOW_COMMENT_RECIPES === '1',
    // GHL parity W4.5 (default off): enrollment history date and status filters (GHL-399); Stop on response (GHL-406); run links on messages (D-A3-016).
    // The flags only show the controls. A stored setting keeps working when its flag is turned off (see workflow-w45.js).
    workflowHistoryFilters: env.CRM_WORKFLOW_HISTORY_FILTERS === '1', workflowStopOnReply: env.CRM_WORKFLOW_STOP_ON_REPLY === '1',
    workflowRunLinks: env.CRM_WORKFLOW_RUN_LINKS === '1', // GHL parity W4.5 D-A3-016: a sent message links to the workflow run and step log that sent it; default off
    events: env.CRM_EVENTS === '1',
    // GHL parity W6.4 (all default off): D-A4-039 product length, width, height (mm); D-A4-043 printable packing slip (staff only);
    // D-A1-136 contract list shows declined and why; D-A1-149 duplicate a contract template (owner/admin)
    storeProductDims: env.CRM_STORE_PRODUCT_DIMS === '1', storePackingSlip: env.CRM_STORE_PACKING_SLIP === '1',
    siteShippingZipZones: env.CRM_SITE_SHIPPING_ZIP_ZONES === '1', // D-A3-112: exact US ZIPs on native site checkout zones
    docDeclinedList: env.CRM_DOC_DECLINED_LIST === '1', docTemplateClone: env.CRM_DOC_TEMPLATE_CLONE === '1',
    // GHL parity lane A (2026-11-13, all default off): D-A1-144 several signers with roles and order; D-A1-146 contract activity timeline;
    // D-A1-147 redirect after paying an invoice; D-A1-148 optional items on estimates; D-A1-149 share a template with another project;
    // GHL-170 service fee on invoices and estimates; GHL-195 pay the contract's invoice right after signing
    docMultiSigner: env.CRM_DOC_MULTI_SIGNER === '1', docTimeline: env.CRM_DOC_TIMELINE === '1', payRedirect: env.CRM_PAY_REDIRECT === '1',
    estimateOptionalItems: env.CRM_ESTIMATE_OPTIONAL_ITEMS === '1', docTemplateShare: env.CRM_DOC_TEMPLATE_SHARE === '1',
    invoiceServiceFee: env.CRM_INVOICE_SERVICE_FEE === '1', contractPayNow: env.CRM_CONTRACT_PAY_NOW === '1',
    // GHL parity W10.3 (default off): D-A6-054 snapshot version history; GHL-803 share link types (anyone, email, agency, sub-account)
    agencySnapshotHistory: env.CRM_AGENCY_SNAPSHOT_HISTORY === '1', agencyLinkTypes: env.CRM_AGENCY_LINK_TYPES === '1',
    // GHL parity W8.7 (default off): D-A5-104 manual check-in of event registrations (also needs CRM_EVENTS=1)
    eventCheckin: env.CRM_EVENT_CHECKIN === '1',
    // GHL parity W6.5 (default off): D-A4-048 spreadsheet bulk edit of store products; D-A4-050 store pickup; D-A4-040 product reviews on native stores
    // GHL parity W7.2 (all default off): GHL-333 carrier results on Bulk SMS; GHL-334 messaging analytics page; D-A1-088 invoices and payments widget; D-A5-069 sub-account list as JSON
    bulkSmsResults: env.CRM_BULK_SMS_RESULTS === '1', messagingAnalytics: env.CRM_MESSAGING_ANALYTICS === '1', dashboardPayments: env.CRM_DASHBOARD_PAYMENTS === '1', agencySubJson: env.CRM_AGENCY_SUB_JSON === '1',
    storeBulkEdit: env.CRM_STORE_BULK_EDIT === '1', storePickup: env.CRM_STORE_PICKUP === '1', storeReviews: env.CRM_STORE_REVIEWS === '1',
    // GHL parity lane D, dashboards and reporting (all default off): GHL-013 point-and-click widget filter rows, line and column
    // charts; D-A1-078 trend badge on open-now and custom metric widgets from recorded daily values (migration 453); D-A1-080 custom
    // themes (migration 454); D-A1-082 formula metrics, per-metric filters and a comparison value; D-A1-088 refunds and coupons
    // widgets; D-A1-096 corner resize handle; D-A1-098 clone a dashboard, copy it to another project, dashboards in snapshots;
    // GHL-375 stage-move log and stage-to-stage conversion (migration 455); GHL-382 review and ad totals on the agency report;
    // D-A5-056 visitors by state with a state map and a city drilldown.
    dashFilterBuilder: env.CRM_DASH_FILTER_BUILDER === '1', dashKpiHistory: env.CRM_DASH_KPI_HISTORY === '1', dashCustomThemes: env.CRM_DASH_CUSTOM_THEMES === '1',
    dashFormulaMetrics: env.CRM_DASH_FORMULA_METRICS === '1', dashRefundsCoupons: env.CRM_DASH_REFUNDS_COUPONS === '1', dashResize: env.CRM_DASH_RESIZE === '1',
    dashCopy: env.CRM_DASH_COPY === '1', stageMoveLog: env.CRM_STAGE_MOVE_LOG === '1', agencyRollupTotals: env.CRM_AGENCY_ROLLUP_TOTALS === '1', siteGeoDrill: env.CRM_SITE_GEO_DRILL === '1',
    // GHL parity W4.7 (all default off): D-A3-100 a task linked to a company (migration 436); D-A3-097 contact CSV with a field
    // picker and the ticked rows; D-A3-093 bulk run history filters and the error log download.
    taskCompany: env.CRM_TASK_COMPANY === '1', contactExportPick: env.CRM_CONTACT_EXPORT_PICK === '1', bulkRunLog: env.CRM_BULK_RUN_LOG === '1',
    // Lane E 2026-11-13 (all default off, src/crm/workflow-e13.js): company/record tasks with no contact (migration 457), email inbox filter, calendar group filter, Client Portal File Uploaded trigger, import raises Prospect Generated, Associate records step (migration 458).
    workflowCompanyTasks: env.CRM_WORKFLOW_COMPANY_TASKS === '1', workflowInboxFilter: env.CRM_WORKFLOW_INBOX_FILTER === '1', workflowCalendarGroupFilter: env.CRM_WORKFLOW_CALENDAR_GROUP_FILTER === '1', workflowPortalUpload: env.CRM_WORKFLOW_PORTAL_UPLOAD === '1', workflowProspectImport: env.CRM_WORKFLOW_PROSPECT_IMPORT === '1', workflowRecordLinks: env.CRM_WORKFLOW_RECORD_LINKS === '1' }, // W10.1 D-A6-042/047/051/057/066: agency checklist, sub-account filters, agency audit log, bulk transfer, agency-owned accounts; default off
  smtp: { host: env.SMTP_HOST || '', port: Number(env.SMTP_PORT || 587), user: env.SMTP_USER || '', pass: env.SMTP_PASS || '', from: env.SMTP_FROM || '' },
  // Email-in (jn107, src/integrations/imap.js): one mailbox polled by the crm_email_in job. Unset = the job no-ops.
  imap: { host: env.IMAP_HOST || '', port: Number(env.IMAP_PORT || 993), user: env.IMAP_USER || '', pass: env.IMAP_PASS || '' },
  // Connect Email wizard (EMAIL_WIZARD, default off): the guided sender setup in ROS settings. The OAuth app
  // credentials are the operator's own app registrations; unset = that wizard card honestly says "not configured
  // yet" instead of offering a dead button. NOT in deploy.py FEATURES_ON.
  emailWizardEnabled: env.EMAIL_WIZARD === '1',
  // Harness packaging (HARNESS_PACKAGING, default off): the subscription-tier display layer from Appendix C
  // of the harness spec — new plan labels (Tools / Harness / Harness + Brain), the plan→harness-feature
  // entitlement map (src/harness/entitlements.js) and the transparency meter surfaces. Display and
  // resolution only: no tool changes behavior on this flag. NOT in deploy.py FEATURES_ON.
  harnessPackagingEnabled: env.HARNESS_PACKAGING === '1',
  // Spanish app-wide (I18N_ES, default off): the "English / Español" switcher in both shells and the ES_APP
  // catalog for the core surfaces (ROS + Classic + customer documents). The language preference plumbing
  // (users.language / workspaces.language, migration 353) is always on; this flag only gates the switcher
  // and the extended catalog so a deploy cannot expose a half-translated UI. NOT in deploy.py FEATURES_ON.
  i18nEs: env.I18N_ES === '1',
  emailOAuth: {
    google: { clientId: env.EMAIL_OAUTH_GOOGLE_CLIENT_ID || '', clientSecret: env.EMAIL_OAUTH_GOOGLE_CLIENT_SECRET || '' },
    microsoft: { clientId: env.EMAIL_OAUTH_MICROSOFT_CLIENT_ID || '', clientSecret: env.EMAIL_OAUTH_MICROSOFT_CLIENT_SECRET || '' },
  },
  // ---- documents lane (2026-10-04, src/field/files.js) ----
  // FILE_STORAGE_DIR: where uploaded bytes live. Resolved to an absolute path when set; keep it OUTSIDE the app
  // directory on Hostinger (each deploy publishes a new version directory, so ./storage would not survive one).
  // The default ./storage is for local and test only. FILE_MAX_MB caps one upload (default 25). FILE_DRIVE_PARENT_ID
  // is the optional Drive folder that holds the <JobID>/Documents mirrors (default: My Drive root).
  files: { dir: env.FILE_STORAGE_DIR ? path.resolve(env.FILE_STORAGE_DIR) : path.join(ROOT, 'storage'), maxMb: Math.max(1, Number(env.FILE_MAX_MB) || 25), driveParentId: env.FILE_DRIVE_PARENT_ID || '' },
  // ---- end documents lane ----
  // Field measure lane (contracts §2 "Files"): the same FILE_STORAGE_DIR resolution as files.dir above. PDFs under
  // <ws>/<job_code>/, imagery cache under imagery/<z>/<x>/<y>.jpg capped at IMAGERY_CACHE_MB.
  fileStorageDir: env.FILE_STORAGE_DIR ? path.resolve(env.FILE_STORAGE_DIR) : path.join(ROOT, 'storage'),
  imageryCacheMb: Math.max(10, Number(env.IMAGERY_CACHE_MB) || 500),
  isProd() { return this.nodeEnv === 'production'; },
};

// ---- AI model prices (r9 pr104, 2026-10-05) ----
// USD per million tokens, standard list prices from https://claude.com/pricing (read 2026-10-05; for Fable the page's
// batch-discount wording is ambiguous, so the standard rate is used: it can only over-meter, never under-meter). The AI budget gate
// (src/integrations/claude.js meteredAnthropicCall), Field chat and Photo AI price every call with aiPrices(<the model
// the call actually uses>). AI_INPUT_USD_PER_MILLION / AI_OUTPUT_USD_PER_MILLION still override (each one on its own)
// for every model. A model with no default and no env price returns null: its calls stay off ('pricing_required')
// rather than being metered at another model's price. scripts/deploy.py no longer pushes the two env vars (the
// Hostinger env replace rejects a growing var count), so production runs on these defaults.
export const AI_DEFAULT_PRICES = Object.freeze({
  'claude-sonnet-5-5': Object.freeze({ input: 2, output: 10 }),
  'claude-sonnet-5': Object.freeze({ input: 2, output: 10 }),
  'claude-fable-5-1': Object.freeze({ input: 10, output: 50 }),
});
const positive = v => (Number.isFinite(v) && v > 0 ? v : null);
export function aiPrices(model = config.anthropicModel, e = process.env) {
  const d = Object.hasOwn(AI_DEFAULT_PRICES, String(model || '')) ? AI_DEFAULT_PRICES[String(model)] : null;
  const input = positive(Number(e.AI_INPUT_USD_PER_MILLION)) ?? d?.input ?? null;
  const output = positive(Number(e.AI_OUTPUT_USD_PER_MILLION)) ?? d?.output ?? null;
  return input && output ? { input, output } : null;
}

// ---- Prompt cache rates (2026-11-26) ----
// Multipliers on the base input price, from https://platform.claude.com/docs/en/build-with-claude/prompt-caching
// (read 2026-11-26): a 5-minute cache write costs 1.25x, a 1-hour write 2x, a cache read the per-model fraction below.
// minTokens is the shortest prefix the model will cache. A model not listed here gets the dearest read rate and the
// 1,024 floor, so an unknown model can only be over-metered, never under-metered.
export const AI_CACHE_RATES = Object.freeze({
  'claude-sonnet-5-5': Object.freeze({ read: 0.05, minTokens: 512 }),
  'claude-sonnet-5': Object.freeze({ read: 0.1, minTokens: 1024 }),
  'claude-fable-5-1': Object.freeze({ read: 0.025, minTokens: 512 }),
});
export function aiCacheRates(model = config.anthropicModel) {
  const d = Object.hasOwn(AI_CACHE_RATES, String(model || '')) ? AI_CACHE_RATES[String(model)] : { read: 0.1, minTokens: 1024 };
  return { read: d.read, write: 1.25, write1h: 2, minTokens: d.minTokens };
}

// Deploy stamp set by scripts/deploy.py (APP_COMMIT = full git sha, APP_DEPLOYED_AT = ISO UTC). Read at call
// time so /healthz always reflects the process env. Unset or malformed -> null. Non-secret by design.
// 2026-12-19: deploy.py also bakes .build-commit.json into every archive. Code-only deploys never update env, so
// for the real process env that file wins (fresh /static/ ?v= URLs and an honest /healthz commit per deploy).
// An explicit env object (tests) never reads the file.
let fileStamp;
function readFileStamp() {
  if (fileStamp !== undefined) return fileStamp;
  try { fileStamp = JSON.parse(fs.readFileSync(path.join(ROOT, '.build-commit.json'), 'utf8')) || null; } catch { fileStamp = null; }
  return fileStamp;
}
export function buildInfo(e = process.env) {
  const f = e === process.env ? readFileStamp() : null;
  const sha = String((f && f.commit) || e.APP_COMMIT || '').trim().toLowerCase();
  const at = String((f && f.deployedAt) || e.APP_DEPLOYED_AT || '').trim();
  return {
    commit: /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 7) : null,
    deployedAt: at && !Number.isNaN(Date.parse(at)) ? at : null,
  };
}

// Presence-only view for the Connectors page. Never expose values.
export function connectorStatus() {
  return {
    dataforseo: !!(config.dataforseo.login && config.dataforseo.password),
    claude: !!config.anthropicKey,
    ghl: !!(config.ghl.pit && config.ghl.locationId),
    google: !!(config.google.clientId && config.google.clientSecret),
    meta: !!config.meta.pageToken,
    zoom: !!(config.zoom.accountId && config.zoom.clientId && config.zoom.clientSecret),
    microsoft: !!(config.microsoft.clientId && config.microsoft.clientSecret),
    smtp: !!(config.smtp.host && config.smtp.user),
    flexmls: !!env.FLEXMLS_MCP_TOKEN, // realty-flexmls (internal workspace only)
    spark: !!env.SPARK_ACCESS_TOKEN, // realty-flexmls (internal workspace only)
  };
}

export function assertProdConfig() {
  const missing = [];
  if (!config.databaseUrl) missing.push('DATABASE_URL');
  if (!config.sessionSecret) missing.push('SESSION_SECRET');
  if (config.isProd() && config.sessionSecret.length < 32) missing.push('SESSION_SECRET (at least 32 characters)');
  if (config.isProd() && !/^https:\/\//.test(config.appUrl)) missing.push('APP_URL (HTTPS required)');
  if (config.isProd() && Buffer.from(env.CONNECTOR_ENCRYPTION_KEY || '', 'base64').length !== 32) missing.push('CONNECTOR_ENCRYPTION_KEY (32 bytes, base64)');
  if (!config.jobsKey) missing.push('JOBS_KEY');
  return missing;
}
