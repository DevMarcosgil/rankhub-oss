// Harness Wave 3 — the Policy Engine (spec §3.3): guardrails as policy, evaluated by a
// deterministic gateway inside the central dispatch (src/api/tools.js runTool) before a
// handler runs, and again at the send boundary (src/crm/email-out.js is the gateway's first
// channel consumer). The brief may disclose policy; it never enforces it. Prompts are not a
// permission system, and "the AI said confirm: true" is not a gate: classification is assigned
// by this module's code (plus owner configuration in the policy record), NEVER by fields the
// calling model supplies.
//
// The policy record is one versioned JSON record per workspace on workspaces.settings
// (settings.harness_policy = { version, record, updated_at, updated_by }) — no migration for
// the record itself. The two tables are migration 842: harness_approvals (the owner approval
// queue) and harness_run_envelopes (per-run budget envelopes).
//
// Tiers: 0 read (auto) · 1 reversible internal work (auto, logged) · 2 bounded mutation
// (auto only when key scope, policy thresholds and the run envelope all allow) · 3 owner
// approval (queued in harness_approvals; executes only on the owner's decision, exactly
// once, through the same dispatch). Unclassified writes default to Tier 3.
//
// Per-role monthly budgets ride the Wave 2 work log's role+cost columns (the 80/100 rule,
// Paperclip amendment): 80% warns in result metadata, 100% auto-pauses the role — its
// Tier 1/2 calls refuse role_budget_exhausted until an owner raises the cap or the month
// rolls. Role identity is the string the work log records (role_id): it comes from the API
// key's `role:<id>` scopes entry (the same convention as the brief's `profile:<name>`), or
// the package slug of an Agent Library hire — the registry's roles and the log's role_id
// are one namespace by design (see roleBudgetStates for the join).
import crypto from 'node:crypto';
import { humanOwner, actionDigest, trustedRole, validateReview, emailDigest } from './approval-identity.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { canonical, redact, roleRollup, writeEntry as writeWorkLogEntry, worklogEnabled } from './worklog.js';
import { getOwnerProfile } from './constitution.js';
import { validateQueuedPayload } from './payload-validation.js';
import { monthStartUtc } from '../plans.js';
import { canonicalKey } from '../ia.js';

export const policyEnabled = () => !!config.harness?.policy;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const money = (x) => Math.round(Number(x || 0) * 10000) / 10000;

// ---------------------------------------------------------------- the policy record
export const SENDS_RULES = ['confirm', 'draft_only', 'owner_queue'];
export const DEFAULT_POLICY = {
  // The channel rule for sends. 'confirm' is the default because it IS the existing chain:
  // a send the caller confirmed executes through the workspace's own gates (the outbound
  // switch, consent, quiet hours, daily cap in email-out); 'draft_only' and 'owner_queue'
  // hold every send for the owner instead.
  sends: 'confirm',
  approve_above_usd: 500, // "anything over $500 waits for my tap" (spec §3.3 owner payoff)
  quiet_hours: null, // { start: 'HH:MM', end: 'HH:MM', tz } — an AI-policy window across channels
  daily_send_cap: null, // across channels, on top of each channel's own cap
  approval_ttl_minutes: 24 * 60,
  evaluator_threshold_usd: null, // Wave 5 delegation consumes this; stored from day one
  envelope_defaults: { max_calls: 500, max_wall_ms: 60 * 60 * 1000, max_tokens: null, max_cost_usd: null },
  tier_overrides: {}, // owner configuration: { 'toolkit/slug': 0..3 }
  role_budgets: {}, // { role_id: { cap_usd_month: number|null, paused: bool } }
  delegation_grants: [], // owner delegation grants (HARNESS_DELEGATION): [{ id, label, classes: [{tool, actions[]}], project_ids: []|null, max_amount_usd, instruction_ref, created_by, created_at, expires_at, revoked_at, revoked_by }]
};

function mergeRecord(base, patch = {}) {
  const out = { ...base, ...(patch || {}) };
  out.envelope_defaults = { ...(base.envelope_defaults || {}), ...(patch.envelope_defaults || {}) };
  out.tier_overrides = { ...(base.tier_overrides || {}), ...(patch.tier_overrides || {}) };
  out.delegation_grants = Array.isArray(patch.delegation_grants) ? patch.delegation_grants : (Array.isArray(base.delegation_grants) ? base.delegation_grants : []);
  out.role_budgets = { ...(base.role_budgets || {}) };
  for (const [role, v] of Object.entries(patch.role_budgets || {})) {
    out.role_budgets[role] = { ...(out.role_budgets[role] || {}), ...(v || {}) };
  }
  if (!SENDS_RULES.includes(out.sends)) out.sends = 'confirm';
  return out;
}

export function policyHash(record, version) {
  return sha(canonical({ version: Number(version) || 1, record }));
}

async function workspaceSettings(workspaceId) {
  const ws = await one('SELECT settings FROM workspaces WHERE id = ?', [Number(workspaceId)]);
  if (!ws) throw Object.assign(new Error('workspace not found'), { code: 'not_found' });
  return parseJson(ws.settings) || {};
}

export async function getPolicy(workspaceId) {
  const settings = await workspaceSettings(workspaceId);
  const stored = settings.harness_policy || null;
  const record = mergeRecord(DEFAULT_POLICY, stored?.record || {});
  const version = Number(stored?.version) || 1;
  return { record, version, hash: policyHash(record, version), updated_at: stored?.updated_at || null, updated_by: stored?.updated_by ?? null };
}

// Owner-only write path (the ROS/Classic settings screens call this with a session user;
// API keys reach it only as a queued Tier 3 approval that the owner executes).
export async function savePolicy(workspaceId, patch = {}, { userId = null } = {}) {
  const settings = await workspaceSettings(workspaceId);
  const current = await getPolicy(workspaceId);
  const record = mergeRecord(current.record, patch);
  const version = current.version + 1; // the defaults are v1; the first owner save is v2
  settings.harness_policy = { version, record, updated_at: new Date().toISOString(), updated_by: userId };
  await q('UPDATE workspaces SET settings = ? WHERE id = ?', [JSON.stringify(settings), Number(workspaceId)]);
  return { record, version, hash: policyHash(record, version), updated_at: settings.harness_policy.updated_at, updated_by: userId };
}

// Approver routing reads the Wave 1 owner-profile record (Appendix B #13): who approves and
// how decisions should be presented, instead of a hardcoded workspace owner.
export async function approverRouting(workspaceId) {
  const p = await getOwnerProfile(workspaceId).catch(() => null);
  return {
    approver_name: p?.approver_name || null,
    approver_email: p?.approver_email || null,
    decision_style: p?.decision_style || '',
    profile_filled: !!p?.filled,
  };
}

// ---------------------------------------------------------------- classification
// Assigned by code, never by the calling model: classifyCall reads the tool key and the
// action ONLY — args.tier / args.risk_tier / args.confirm are never consulted here (the one
// place confirm matters is the sends:'confirm' policy rule in evaluateCall, which is a
// policy outcome, not a classification change: the call stays Tier 3).
const SEND_ACTIONS = new Set(['send', 'send-now', 'publish', 'post', 'share', 'email', 'sms', 'text', 'broadcast', 'cadence', 'deliver']);
const MONEY_ACTIONS = new Set(['pay', 'charge', 'refund', 'record-payment', 'mark-paid', 'mark_paid', 'payout', 'deposit', 'withdraw', 'transfer', 'collect']);
const ERASE_ACTIONS = new Set(['delete', 'remove', 'destroy', 'purge', 'erase', 'wipe']);
const ACCESS_ACTIONS = new Set(['invite', 'grant', 'revoke', 'activate', 'deactivate', 'hire', 'fire', 'connect', 'disconnect', 'approve', 'reject', 'sign', 'reset-password', 'impersonate', 'export']);
const T1_ACTIONS = new Set(['draft', 'save-draft', 'annotate', 'note', 'add-note', 'tag', 'untag', 'star', 'unstar', 'mark-read']);
const T2_ACTIONS = new Set(['create', 'add', 'update', 'edit', 'save', 'move', 'schedule', 'assign', 'unassign', 'start', 'stop', 'pause', 'resume', 'record', 'import', 'generate', 'check', 'fetch', 'analyze', 'analyse', 'refresh', 'sync', 'build', 'attach', 'upload', 'run', 'scale', 'open', 'close', 'complete', 'submit-draft']);

// Estimate / bid drafting family (drive-test friction batch, 2026-12-19). Creating or
// editing a DRAFT bid option, estimate or proposal never sends, publishes or charges:
// the customer sees numbers only through a send/sign action, and those stay Tier 3
// (the SEND/MONEY/ERASE/ACCESS checks run before this rule, and the actions listed
// here are exact — a send, a payment record, a share or a delete on the same tools
// is NOT in these sets and keeps its current tier). These names were falling through
// to the unclassified default and halting ordinary drafting for owner approval.
const DRAFT_BID_ACTIONS = new Set(['add-bid', 'pick-bid']); // field/job: add an option; record the picked one (sets the internal job price — reversible, nothing leaves the building)
const DRAFT_PROPOSAL_ACTIONS = new Set(['create-proposal', 'copy-proposal', 'update-proposal']); // field/proposals + field/proposal draft lifecycle
const DRAFT_ESTIMATE_ACTIONS = new Set([ // field/estimate draft editing surface (perform map, src/tools/field-estimating.js)
  'annotations-save', 'area-photos', 'area-quantities-from', 'area-save', 'assembly-drop',
  'audit-correct', 'audit-preview', 'audit-save', 'batch-drop', 'catalog-favourite',
  'estimate-mode-apply', 'estimate-mode-edit', 'estimate-mode-wall-height', 'exterior-from-plans',
  'facet-drop', 'gla-save', 'item-from-catalog', 'item-replace-with', 'item-save', 'layout',
  'lines-bulk', 'lines-import', 'lines-replace', 'plan-add', 'plan-rename', 'rename',
  'revision-create', 'roof-corner', 'roof-dormer', 'roof-from-measure', 'roof-hole',
  'roof-properties', 'roof-transform', 'roof-unequal', 'roof-waste', 'scan-draft-save',
  'shape-save', 'sketch-save', 'stair-save', 'subcoverage', 'totals-edit',
]);

// Tools whose write is a write by construction (no action argument): the harness working
// memory is the AI's own notebook — reversible (every edit snapshots first), internal.
const T1_TOOLS = new Set(['harness/memory-update', 'harness/memory-restore']);
const T3_TOOLS = new Set(['harness/chain-anchor']);

export function amountUsdOf(args = {}) {
  const bags = [args, args.params || {}];
  for (const bag of bags) {
    if (!bag || typeof bag !== 'object') continue;
    for (const k of ['amount_usd', 'amount', 'total_usd', 'total', 'price_usd', 'cost_usd', 'value_usd']) {
      const v = Number(bag[k]); if (Number.isFinite(v) && v > 0) return v;
    }
    for (const k of ['amount_cents', 'total_cents', 'price_cents']) {
      const v = Number(bag[k]); if (Number.isFinite(v) && v > 0) return v / 100;
    }
  }
  return null;
}

const base = (tier, extra = {}) => ({ tier, reversible: tier <= 2, external_audience: false, moves_money: false, amount_usd: null, ...extra });

export function classifyCall({ tool, action = null, run = false, args = {}, policy = null } = {}) {
  // Factory × GTM merge (Dec 24, 2026): classification follows the
  // CANONICAL tool key (src/ia.js SLUG_ALIASES), so a tool that moved
  // homes — grow/gtm-harness is now apps/gtm-harness — classifies
  // identically under its old and new names, and approvals/grants
  // recorded under either name meet at the same table.
  const key = canonicalKey(String(tool || ''));
  const slug = key.split('/').pop() || '';
  const act = action ? String(action).toLowerCase() : null;
  if (!run) return base(0, { reason: 'read: tenant-scoped lookup', classified_by: 'read' });
  // Resolve the namespace before generic slug rules, even for names like brain-get.
  if (key.startsWith('custom/')) return base(3, { reversible:false, reason:'Unknown custom capability requires review', classified_by:'custom-tools' });
  if (key === 'harness/custom-tools') {
    if (act === 'activate') return base(3, { reversible:false, reason:'Install this exact endpoint, schema and capability', classified_by:'custom-tools' });
    if (['pause','resume','kill','kill-all','rollback','set-secret'].includes(act)) return base(1, { reason:'Owner maintenance', classified_by:'custom-tools' });
    // Phase 6.2: a draft test-run executes INERT draft bytes inside the
    // call's own project — no activation, no spend reservation, no usage or
    // health mutation; the result records on the version. Bounded and
    // reversible like every draft write: Tier 2. (Named explicitly so the
    // classification is a decision, not the fall-through below.)
    if (act === 'test-run') return base(2, { reason:'draft test-run: sandbox-confined execution of an inert draft, recorded on the version, never an activation', classified_by:'custom-tools' });
    // Phase 6.3: the gate bundle and the outcome filing are evidence work
    // on the workspace's own records — assembling validate output, the
    // recorded fixtures and a diff, attaching the bundle, and filing the
    // post-activation smoke outcome read from the work log. Bounded and
    // reversible, never a decision and never an activation: Tier 2.
    if (act === 'bundle' || act === 'bundle-attach' || act === 'file-outcome') return base(2, { reason:'gate bundle / activation-loop evidence write (Phase 6.3): never a decision, never an activation', classified_by:'custom-tools' });
    return base(2, {reason:'Inactive custom tool draft', classified_by:'custom-tools'});
  }
  // Brain (§3.9), classified in this wave so the gateway is ready before the tools exist.
  if (/(^|\/)brain-(search|get)$/.test(key) || key === 'brain/search' || key === 'brain/get') return base(0, { reason: 'Brain read', classified_by: 'brain' });
  if (/(^|\/)brain-(purge|connect|sync)/.test(key) || key.startsWith('brain/purge') || key.startsWith('brain/connect')) {
    return base(3, { reversible: false, reason: 'Brain source connect / sync change / purge is a signing-authority act', classified_by: 'brain' });
  }
  if (/(^|\/)brain-ingest$/.test(key) || key === 'brain/ingest') {
    return base(2, { reason: 'scoped Brain ingest inside a run envelope', classified_by: 'brain', needs_envelope: true });
  }
  // Wave 6 wires the real tools to the classifications above; two more of its tools
  // carry their own: /learn files a durable procedure proposal, and the constitution
  // tool changes (or proposes changing) the constitution — both signing-authority acts.
  if (key === 'harness/brain-learn') return base(3, { reversible: false, reason: '/learn files a durable procedure proposal: it goes live only on owner approval', classified_by: 'brain' });
  if (key === 'harness/brain-constitution') return base(3, { reversible: false, reason: 'a constitution change is a signing-authority act', classified_by: 'brain' });
  if (key === 'harness/profile-update') {
    if (act === 'read') return base(0, { reason: 'business profile read', classified_by: 'harness' });
    return base(3, { reversible: false, reason: 'a business profile (constitution) change is a signing-authority act: it queues as a proposal and goes live only on owner approval', classified_by: 'harness' });
  }
  if (key === 'harness/brain' && act && ['connect', 'disconnect', 'revoke', 'purge', 'sync', 'delete'].includes(act)) {
    return base(3, { reversible: false, reason: `Brain source action '${act}' is a signing-authority act`, classified_by: 'brain' });
  }
  // The harness's own tools.
  if (key === 'harness/policy') {
    if (act === 'update') return base(3, { reversible: false, reason: 'a policy change is a signing-authority act', classified_by: 'harness' });
    return base(0, { reason: 'policy read', classified_by: 'harness' });
  }
  // Stage 7 money-out: creating a payout instruction is money authority
  // (Tier 3 — it queues for the owner); canceling one is reversible owner
  // maintenance (Tier 1); reads and the calendar are Tier 0. Execution is
  // refused inside the module in v1 — no rail is connected.
  if (key === 'harness/payouts') {
    if (act === 'create') return base(3, { reversible: false, reason: 'a payout instruction is a money-out act', classified_by: 'money-out' });
    if (act === 'cancel') return base(1, { reason: 'canceling an unexecuted instruction is reversible', classified_by: 'money-out' });
    if (act === 'execute') return base(3, { reversible: false, reason: 'executing a payout moves money', classified_by: 'money-out' });
    return base(0, { reason: 'payout read', classified_by: 'money-out' });
  }
  if (key === 'harness/detectors') {
    return run && act === 'run'
      ? base(1, { reason: 'a detector run only reads and logs its own summary', classified_by: 'detectors' })
      : base(0, { reason: 'detector read', classified_by: 'detectors' });
  }
  if (key === 'seo/field-2029') {
    if (act === 'approve-snapshot' || act === 'approve-city-proof' || act === 'save-agentic-settings' || act === 'push-wp-draft') {
      return base(3, { reversible: false, external_audience: true, reason: 'controls public /pros/:domain/ machine-readable disclosures or WordPress drafts', classified_by: 'field-2029' });
    }
    if (act === 'mine-evidence' || act === 'archive-snapshot' || act === 'mine-city-proof' || act === 'archive-city-proof') {
      return base(1, { reason: 'internal reversible k-anonymous evidence or city proof draft/archive', classified_by: 'field-2029' });
    }
    return base(0, { reason: 'field-2029 read', classified_by: 'field-2029' });
  }
  // Lead Builder (owner order, Dec 22, 2026): the quote is a pure catalog
  // computation — it reads the stored campaign spec and prices it from the
  // adapter catalog; it fetches nothing, spends nothing and writes nothing,
  // so it is a read (Tier 0) even with run=true. Every other lead-builder
  // action keeps its existing gate (create-campaign / push-crm fall through
  // to the Tier 3 default; run stays the Tier 2 bounded mutation).
  // Starter Brain Report (launch-asset spec §3, Dec 22, 2026): the owner
  // generating a branded report from their OWN workspace's Brain snapshot —
  // read-class self-service (Tier 1: reversible, internal, rate-limited
  // 10/day/workspace in the route). It must NOT inherit the Tier-3 treatment
  // of the proposal snapshot-pdf action, which is a customer-facing money
  // document; this document never leaves the workspace except as a copy
  // emailed to the account's own address.
  if (key === 'harness/starter-brain-report') {
    return base(1, { reason: 'starter brain report: the owner renders a document from their own workspace Brain snapshot — read-class, rate-limited, never a customer-facing money document', classified_by: 'starter-brain-report' });
  }
  // Brain Vault Sync (Dec 22, 2026 phase 1; Dec 23 phase 2): a device
  // pulls its own project's Brain as .md files + a hash manifest —
  // read-class self-service (Tier 1: reversible, internal, rate-limited
  // 10/day/workspace in the handler), scoped by the dispatcher to the
  // key's own workspace + the resolved project. It is a sync of the
  // workspace's own knowledge, not a Brain source administration change,
  // so it must NOT inherit the Tier-3 treatment the brain-(purge|connect|
  // sync) rule above gives source administration. Phase 2's push is the
  // one write: a device edit landing as a new document version in its own
  // project — a bounded mutation (Tier 2), versioned and conflict-checked
  // in the handler (a stale base never overwrites), so it executes inside
  // the key's write scope instead of queueing like a source change.
  if (key === 'harness/brain-vault') {
    if (act === 'push') return base(2, { reason: 'brain vault push: a device edit lands as a new version of its own project document — versioned, base-hash conflict-checked, never a silent overwrite', classified_by: 'brain-vault' });
    if (act === 'resolve-conflict') return base(2, { reason: 'brain vault conflict resolution (G-17): keep_device applies the preserved pushed body as a new version only over the recorded server hash, keep_server writes nothing — a bounded, versioned mutation of its own project document', classified_by: 'brain-vault' });
    return base(1, { reason: 'brain vault pull: the workspace pulls its own Brain as .md files + hash manifest — read-class, rate-limited, own project only', classified_by: 'brain-vault' });
  }
  if (key === 'grow/lead-builder' && act === 'quote') {
    return base(0, { reason: 'lead-builder quote: computed from the adapter catalog — no fetch, no spend, no write', classified_by: 'lead-builder' });
  }
  // Phase 6.1 (Dec 24, 2026): the App Factory work records. Reads are Tier 0.
  // The four writes are bounded, reversible edits of the workspace's OWN
  // Idea to Launch records (ideas/specs/board items in the app's store) —
  // nothing is sent, published or charged, and every write is visible in the
  // app itself, so they execute inside the key's write scope like the GTM /
  // Lead Builder Tier 2 reclassifications. There are no delete actions.
  if (key === 'apps/factory') {
    if (['createspec', 'createitem', 'updateitem', 'updatespec'].includes(act)) {
      return base(2, { reason: 'factory work-record write: a bounded, reversible edit of the workspace\'s own Idea to Launch records — nothing leaves the workspace', classified_by: 'apps-factory' });
    }
    // Phase 6.4: native change packets — a Lane-B filing on a work item
    // (spec delta, patch description, verification plan, evidence) and
    // its state moves. A bounded, reversible record inside the workspace;
    // the key gains no repo or deploy reach by filing one. Tier 2.
    if (['filepacket', 'updatepacket'].includes(act)) {
      return base(2, { reason: 'factory change-packet write (Phase 6.4): a Lane-B filing on the workspace\'s own work item — a record, never repo or deploy reach', classified_by: 'apps-factory' });
    }
    // Factory × GTM merge: launch creates the idea's launch stage — a
    // GTM campaign inside the same workspace and lineage (the same act
    // GTM's own create-campaign classifies Tier 2) — and writes the
    // campaign id back onto the idea. Internal, reversible, no send.
    if (act === 'launch') {
      return base(2, { reason: 'factory launch: creates the idea\'s GTM launch-stage campaign in the same workspace and links the lineage both ways — internal, reversible, nothing leaves the workspace', classified_by: 'apps-factory' });
    }
    return base(0, { reason: 'factory work-record read', classified_by: 'apps-factory' });
  }
  // Video Editor (Dec 25, 2026): the editor's records — projects, media
  // bins, timelines, render rows — in the workspace's own database.
  // Reads are Tier 0. The writes are bounded, reversible edits of the
  // workspace's own records; queue_render enqueues an internal ffmpeg job
  // whose output is a file in the project's own pipeline — nothing is
  // published, posted or sent (posting stays with the existing Shorts
  // flow, which carries its own gates), so the writes execute inside the
  // key's write scope at Tier 2. There are no delete or publish actions.
  if (key === 'apps/video-editor') {
    if (['create_project', 'update_project', 'add_media', 'set_timeline', 'queue_render'].includes(act)) {
      return base(2, { reason: 'video editor write: a bounded, reversible edit of the workspace\'s own video records — renders land as files, nothing is published or sent', classified_by: 'apps-video-editor' });
    }
    return base(0, { reason: 'video editor read', classified_by: 'apps-video-editor' });
  }
  // Live Edit annotations (Dec 25, 2026): the owner's visual fix-it notes
  // from the in-app panel. Reads are Tier 0. Resolving one is a bounded,
  // reversible status write on the workspace's own record — the agent
  // claims the work and closes it with a note; nothing is sent, published
  // or charged, and the CSS overrides are never reachable from a key at
  // all (owner browser session only, by design).
  if (key === 'harness/live-edit') {
    if (act === 'resolveannotation') {
      return base(2, { reason: 'live-edit annotation resolve: a status write on the workspace\'s own annotation record — the fix itself lands through the normal build/deploy gates', classified_by: 'live-edit' });
    }
    return base(0, { reason: 'live-edit annotation read', classified_by: 'live-edit' });
  }
  // Activation funnel (Dec 26, 2026): the launch scoreboard read over the
  // first-occurrence activation stamps. Pure read of platform funnel facts —
  // no writes, no sends, no money. The handler itself gates the audience
  // (platform workspace or owner session); the tier is 0 like every read.
  if (key === 'harness/activation-funnel') {
    return base(0, { reason: 'activation funnel read: first-occurrence stamps only, no writes', classified_by: 'activation-funnel' });
  }
  if (key === 'harness/approvals') {
    if (act === 'approve-under-grant') return base(1, { reason: 'the delegation decision path itself (grant coverage, the envelope and the Tier 3 refusal are enforced in decideApprovalUnderGrant, never by the tier)', classified_by: 'harness' });
    if (act === 'approve' || act === 'reject') return base(1, { reason: 'the owner decision path itself (owner role + no self-approval, enforced by the handler)', classified_by: 'harness' });
    return base(0, { reason: 'approval queue read', classified_by: 'harness' });
  }
  if (T1_TOOLS.has(key)) return base(1, { reason: 'own working memory: reversible (snapshot-first), internal', classified_by: 'harness' });
  if (T3_TOOLS.has(key)) return base(3, { reversible: false, reason: 'owner-authority tool', classified_by: 'harness' });
  // Harness Wave 5 tools, classified in this catalog like the Brain tools above.
  if (key === 'harness/sop-list' || key === 'harness/sop-get') return base(0, { reason: 'SOP read: metadata, or a governed body load that counts itself', classified_by: 'harness' });
  if (key === 'harness/sop-propose') return base(3, { reversible: false, reason: 'a durable SOP write is a signing-authority act: it queues as a proposal and goes live only on owner approval', classified_by: 'harness' });
  if (key === 'harness/shift-review') return base(2, { reason: 'shift review distils recent work-log patterns into queued Tier 3 SOP proposals (nothing goes live unapproved)', classified_by: 'harness' });
  if (key === 'harness/routines') {
    if (!act || act === 'preflight') return base(0, { reason: 'routine inbox / deterministic preflight read', classified_by: 'harness' });
    if (['ack', 'done', 'reopen'].includes(act)) return base(1, { reason: 'reversible internal routine finding triage', classified_by: 'harness' });
    return base(2, { reason: 'bounded read-only routine scan or internal CRM follow-up task creation (never sends externally)', classified_by: 'harness' });
  }
  if (key === 'harness/agent-bridge') {
    if (!act || ['preview', 'export', 'client-kit', 'readiness'].includes(act)) return base(0, { reason: 'portable agent bridge read, dry-run preview, export, or BYO-AI connection kit', classified_by: 'harness' });
    if (act === 'apply-constitution') return base(3, { reversible: false, reason: 'applying an imported constitution proposal is a signing-authority act', classified_by: 'harness' });
    return base(2, { reason: 'governed portable agent bundle import: durable constitution and SOP changes queue as Tier 3 owner approvals', classified_by: 'harness' });
  }
  if (key === 'harness/delegate') return base(2, { reason: 'bounded delegation: a Flows run created under its own Wave 3 budget envelope', classified_by: 'harness' });
  if (key === 'harness/delegate-evaluate') return base(1, { reason: 'the read-only evaluator recording its verdict on a harness record', classified_by: 'harness' });
  if (key === 'harness/delegate-progress') {
    if (act === 'complete') return base(2, { reason: 'completing a delegated run is a bounded mutation, gated by the checklist and (where required) the evaluator', classified_by: 'harness' });
    return base(1, { reason: 'the worker\u2019s own progress record: reversible, internal', classified_by: 'harness' });
  }
  // Agent Library / role administration: hiring, activating a role, or editing its scopes
  // or approval policy is Tier 3 — an agent cannot hire itself a colleague or raise its
  // own budget (Paperclip amendment).
  if (key.startsWith('agents/')) return base(3, { reversible: false, reason: 'role activation / scope / policy administration is a signing-authority act', classified_by: 'agents' });
  // Harness Wave 8a — custom tools (§3.10). Installing one is a signing-authority
  // act: activation is Tier 3 always, on the content-hashed version, and the
  // author can never be its approver. Stopping power is never gated: pause /
  // resume / kill, rollback to a previously approved byte-identical version
  // (the handler enforces the prior-approval invariant — an unapproved target
  // refuses there), and sealing a secret value are Tier 1. Draft define/edit is
  // a bounded, reversible write (Tier 2): a draft is inert until activation.
  if (key === 'harness/custom-tools') {
    if (act === 'activate') return base(3, { reversible: false, reason: 'activating a custom tool installs a new capability: a signing-authority act on the content-hashed version', classified_by: 'custom-tools' });
    if (['pause', 'resume', 'kill', 'kill-all', 'rollback', 'set-secret'].includes(act)) return base(1, { reason: `custom tool '${act}': stopping power and previously-approved states are never gated`, classified_by: 'custom-tools' });
    if (act === 'test-run') return base(2, { reason: 'draft test-run (Phase 6.2): sandbox-confined execution of an inert draft — no activation, no spend, results recorded on the version', classified_by: 'custom-tools' });
    if (act === 'bundle' || act === 'bundle-attach' || act === 'file-outcome') return base(2, { reason: 'gate bundle / activation-loop evidence write (Phase 6.3): never a decision, never an activation', classified_by: 'custom-tools' });
    return base(2, { reason: 'custom tool draft / lifecycle write: inert until Tier 3 activation', classified_by: 'custom-tools' });
  }
  // A custom tool CALL: the tier was resolved at activation from the definition's
  // declared flags and is stored on the approved version; evaluateCall reads it
  // from the store and overrides this gateway default. Unresolvable (no active
  // version) defaults to Tier 3 here — and dispatch 404s it before this matters.
  if (key.startsWith('custom/')) {
    return base(3, { reversible: false, reason: 'custom tool call: tier resolved at activation (stored on the approved version)', classified_by: 'custom-tools' });
  }
  // Owner configuration may reclassify a tool — it lives in the policy record, so changing
  // it is itself a Tier 3 act (above). It never applies to the harness/agents rules above.
  if (act && SEND_ACTIONS.has(act)) return base(3, { reversible: false, external_audience: true, reason: `external-facing action '${act}'`, classified_by: 'action' });
  if (act && MONEY_ACTIONS.has(act)) return base(3, { reversible: false, moves_money: true, reason: `money-moving action '${act}'`, classified_by: 'action' });
  if (act && ERASE_ACTIONS.has(act)) return base(3, { reversible: false, reason: `record-erasing action '${act}'`, classified_by: 'action' });
  if (act && ACCESS_ACTIONS.has(act)) return base(3, { reversible: false, reason: `access-changing action '${act}'`, classified_by: 'action' });
  if (/payment|invoice|billing/.test(slug) && act && !T1_ACTIONS.has(act)) {
    return base(3, { reversible: false, moves_money: true, reason: 'financial record write', classified_by: 'tool' });
  }
  // Alias-aware (Factory × GTM merge): an owner override recorded under
  // any spelling of a tool's key binds the tool under its canonical
  // key — the override was the owner's act, and a rename must not
  // silently drop it. The canonical spelling wins when both exist.
  const overrides = policy?.tier_overrides || {};
  let override = overrides[key];
  if (override == null) {
    for (const [storedKey, v] of Object.entries(overrides)) {
      if (canonicalKey(storedKey) === key) { override = v; break; }
    }
  }
  if (override != null && [0, 1, 2, 3].includes(Number(override))) {
    return base(Number(override), { reason: `owner tier override for ${key}`, classified_by: 'owner_override' });
  }
  // GTM Harness + Lead Builder (owner order, Dec 24, 2026): EVERY write action of
  // these two tools is classified in the tables below, deliberately — the Dec 23–24
  // bottleneck was attach-runner / run-waterfall / backfill-contact-locations
  // falling through to the unclassified Tier 3 default and queueing for an app tap
  // every time. Tier 2 here means: internal, reversible, and bounded by the tool's
  // own caps (the waterfall's per-contact cent cap enforced before every provider
  // call, the campaign's cap_micro, fills-only-empty repairs). Tier 3 stays for
  // what changes the owner's risk: overriding a hard layer gate, deleting a
  // record, bulk-importing provider data into the CRM book. An action missing
  // from the table still defaults to Tier 3 — and says so, so the gap is visible
  // instead of silent. (The generic SEND/MONEY/ERASE/ACCESS checks above run
  // first; no table entry is one of those kinds, by construction and by test.)
  if (key === 'apps/gtm-harness' && act) {
    const GTM_T2 = {
      'create-campaign': "a campaign record on the workspace's own GTM board — internal, reversible, spends nothing",
      'seed-launch': "seeds the launch campaign's items and jobs inside the workspace — internal, reversible, nothing leaves the building",
      'toggle-item': 'flips a campaign item through the layer gate check — internal state, reversible',
      'save-icp': "saves the campaign's ICP record — internal, reversible",
      'save-signal': 'saves a signal matrix row — internal, reversible',
      'link-pipeline': 'links the campaign to a CRM pipeline in the same workspace — internal, reversible',
      'set-status': 'sets campaign status — internal, reversible',
      'create-job': 'creates a RankHub job in Needs Bid from a campaign item — internal, reversible',
      'attach-runner': 'attaches a runner to a campaign item — configuration, reversible; the runs it enables carry their own caps',
      'set-runner-mode': "sets a runner's mode — configuration, reversible",
      'run-waterfall': 'enrichment run bounded by the per-contact cent cap the waterfall enforces before every provider call',
      'run-probe': 'foundation probes read DNS/auth records and store evidence — the runner has no send path',
      'run-measurement': 'measurement classifies recorded replies and proposes verdicts — it changes no campaign state',
      'run-drafter': 'drafting produces approval drafts only — the runner imports no send path',
      'run-watcher': 'signal watcher scores a recorded batch and writes signals exactly-once — no outreach',
      'set-item-deps': 'edits the stage dependency graph — internal, reversible, cycle-checked',
      'work-next': "works the next ready stage item through the existing executors — every effect is the item's own classified action",
    };
    const GTM_T3 = {
      'override-gate': "overriding a hard layer gate is the owner's judgment call — never auto-run, never delegated",
      'delete-signal': 'deletes a signal record — record-erasing acts stay Tier 3',
      'draft-send': "the content decision on runner-drafted outreach copy: owner-decided — executing it materializes the reviewed draft as a CRM message and queues the Tier 3 batch send (src/gtm/draft-send.js); it never sends by itself, and the send stays a separate Tier 3 decision",
    };
    if (GTM_T2[act]) return base(2, { reason: `GTM harness '${act}': ${GTM_T2[act]}`, classified_by: 'gtm-harness' });
    if (GTM_T3[act]) return base(3, { reversible: false, reason: `GTM harness '${act}': ${GTM_T3[act]}`, classified_by: 'gtm-harness' });
    return base(3, { reversible: false, reason: `unclassified GTM harness action '${act}' defaults to Tier 3 (the classification table is exhaustive — add new actions deliberately)`, classified_by: 'gtm-harness' });
  }
  if (key === 'grow/lead-builder' && act) {
    const LB_T2 = {
      'create-campaign': 'a campaign spec record — quoted before any spend, reversible, writes nothing external',
      'run': "a mining run bounded by the campaign's own cost cap (cap_micro) the engine enforces before provider spend",
      'backfill-contact-locations': "a reversible data repair: parses city/state from the contact's own lead record, fills only empty fields, never overwrites",
    };
    if (LB_T2[act]) return base(2, { reason: `lead builder '${act}': ${LB_T2[act]}`, classified_by: 'lead-builder' });
    if (act === 'push-crm') return base(3, { reversible: false, reason: "lead builder 'push-crm': bulk-imports third-party provider data into the CRM book (contacts + deals) — the owner reviews what enters the book", classified_by: 'lead-builder' });
    return base(3, { reversible: false, reason: `unclassified lead builder action '${act}' defaults to Tier 3 (the classification table is exhaustive — add new actions deliberately)`, classified_by: 'lead-builder' });
  }
  // KW Wave 1 classification (Dec 24, 2026): the Wave 1 crm/contacts actions shipped
  // (F1 health, F2 never-contacted worklist, F3 AI summaries, F4 timeline) without
  // entries in this catalog, so EVERY one of them — including four pure reads — fell
  // through to the unclassified Tier 3 default for API-key callers and queued an owner
  // approval instead of executing (the Wave 1 landing's live proof: key #16 calling
  // `health` / `never-contacted` on Project 2 queued approvals #662/#663 and returned
  // no data; owner sessions in-app were never affected). The table below names ONLY
  // the Wave 1 actions, deliberately, one by one. Unlike the GTM / Lead Builder
  // tables it does NOT end in a tool-wide default: crm/contacts carries ~100 older
  // actions whose generic classification (add-note Tier 1, create Tier 2, send
  // Tier 3…) is unchanged — an unlisted action falls through to the generic sets
  // and the unclassified Tier 3 default exactly as before. (The generic
  // SEND/MONEY/ERASE/ACCESS checks above run first; no entry here is one of those
  // kinds — worklist-text saves a draft and sends nothing, by construction and by
  // the never-contacted suite.)
  if (key === 'crm/contacts' && act) {
    const KW1_READS = {
      'health': 'database health: a live computation over the contact records (one contact or the project roll-up) — writes nothing',
      'never-contacted': 'the never-contacted list: a tenant-scoped read of contacts with no recorded touch',
      'summary': "the contact's newest stored AI summary — a read of an existing row",
      'timeline': "the contact's unified timeline: a paged read over the record's own activity, notes, messages, tasks and stage moves",
    };
    const KW1_T2 = {
      'recompute-health': 'queues the background recompute that stamps the cached health_score across the project — a real stored-state write, but internal, deterministic (a pure function of the records) and the same stamp the nightly job applies',
      'worklist-call': 'logs the call the operator made (a durable crm_call_logs record) plus the worklist disposition that removes the contact from the list — internal, nothing sent',
      'worklist-text': 'saves a text DRAFT on the contact\'s thread plus the disposition — drafting never sends (the send stays gated downstream), the run-drafter precedent',
      'worklist-contacted': 'records the disposition and can create an assigned follow-up manual action for the operator — bounded internal work creation',
      'summarize': 'queues one AI summary generation on the job queue (the workspace AI door, from that contact\'s own records only) — Tier 2 as the Wave 1 build intended',
      'summarize-stale': 'files ONE Tier 2 approval covering the stale-summary batch and executes nothing itself — the batch still runs only on the owner\'s decision of that filed approval',
      'summarize-batch': 'runs ONLY as the executed summarize-stale approval (the handler refuses a bare request without the server-built approval marker); Tier 2 matches the tier its approvals are filed at, so the execution-time policy_tier_raised re-check passes',
    };
    if (KW1_READS[act]) return base(0, { reason: `KW Wave 1 read '${act}': ${KW1_READS[act]}`, classified_by: 'crm-contacts' });
    if (act === 'worklist-skip') return base(1, { reason: "KW Wave 1 disposition 'worklist-skip': one activity marker row — no business record, no artifact, nothing sent; reversible internal bookkeeping", classified_by: 'crm-contacts' });
    if (KW1_T2[act]) return base(2, { reason: `KW Wave 1 write '${act}': ${KW1_T2[act]}`, classified_by: 'crm-contacts' });
  }
  if (act && ((key === 'field/job' && DRAFT_BID_ACTIONS.has(act))
    || (key === 'field/estimate' && DRAFT_ESTIMATE_ACTIONS.has(act))
    || ((key === 'field/proposals' || key === 'field/proposal') && DRAFT_PROPOSAL_ACTIONS.has(act)))) {
    return base(2, { reason: `draft bid/estimate write '${act}': internal draft — nothing sent, published or charged`, classified_by: 'draft-family' });
  }
  if (act && T1_ACTIONS.has(act)) return base(1, { reason: `reversible internal action '${act}'`, classified_by: 'action' });
  if (act && T2_ACTIONS.has(act)) return base(2, { reason: `bounded mutation '${act}'`, classified_by: 'action' });
  if (!act) return base(2, { reason: 'a run with no named action: a bounded, capped run (plan caps + envelope apply)', classified_by: 'run' });
  return base(3, { reversible: false, reason: `unclassified write action '${act}' defaults to Tier 3`, classified_by: 'default' });
}

// ---------------------------------------------------------------- roles + budgets
// Role identity for a call: the key's `role:<id>` scopes entry (or a scopes object's role),
// else an explicit role_id argument. Identity comes from the credential first — the
// argument is a fallback for session-labelled runs, never an override of the key's role.
export const roleOf = trustedRole;

export async function roleBudgetState(workspaceId, roleId, policyRecord = null) {
  const record = policyRecord || (await getPolicy(workspaceId)).record;
  const cfg = record.role_budgets?.[roleId] || {};
  let cap = cfg.cap_usd_month == null ? null : Number(cfg.cap_usd_month);
  if (cap == null) {
    // Wave 7 (migration 845): the cap stored on the Agent Library package —
    // the registry is where a role's cap lives; the policy record above is
    // the owner's override and wins whenever it names one. Role identity is
    // the package slug (the same string the work log records as role_id).
    const pkgRows = await q('SELECT budget_cap_cents FROM va_agent_packages WHERE workspace_id = ? AND slug = ? LIMIT 1', [Number(workspaceId), roleId]).catch(() => []);
    if (pkgRows[0]?.budget_cap_cents != null) cap = Number(pkgRows[0].budget_cap_cents) / 100;
  }
  const roll = await roleRollup(workspaceId, monthStartUtc());
  const mine = roll.find((r) => r.role_id === roleId);
  const spent = money(mine?.cost_usd || 0);
  const pct = cap ? Math.floor((spent / cap) * 10000) / 100 : null;
  let state = 'ok';
  if (cfg.paused) state = 'exhausted';
  else if (cap != null && pct >= 100) state = 'exhausted';
  else if (cap != null && pct >= 80) state = 'warn';
  return { role_id: roleId, cap_usd_month: cap, month_cost_usd: spent, pct, state, paused: !!cfg.paused, entries: mine?.entries || 0, last_activity: mine?.last_activity || null };
}

// Every role the owner can see on the AI permissions screen: roles with a configured cap,
// roles the work log has actually recorded spend/activity for, and the workspace's Agent
// Library packages (the registry) — the join is the role_id string the log carries, which
// for a hired package is its slug.
export async function roleBudgetStates(workspaceId) {
  const { record } = await getPolicy(workspaceId);
  const ids = new Set(Object.keys(record.role_budgets || {}));
  const roll = await roleRollup(workspaceId, monthStartUtc());
  for (const r of roll) if (r.role_id) ids.add(r.role_id);
  const packages = await q('SELECT slug, name, status FROM va_agent_packages WHERE workspace_id = ? ORDER BY id', [Number(workspaceId)]).catch(() => []);
  for (const p of packages) if (p.slug) ids.add(p.slug);
  const states = [];
  for (const id of ids) states.push({ ...(await roleBudgetState(workspaceId, id, record)), package: packages.find((p) => p.slug === id) || null });
  return { states, unroled: roll.find((r) => r.role_id === null) || null, packages };
}

// ---------------------------------------------------------------- run envelopes
const envelopeOut = (r) => (r ? {
  ...r, id: Number(r.id), workspace_id: Number(r.workspace_id), project_id: r.project_id == null ? null : Number(r.project_id),
  max_cost_usd: r.max_cost_usd == null ? null : Number(r.max_cost_usd), cost_used: Number(r.cost_used || 0),
  calls_used: Number(r.calls_used || 0), tokens_used: Number(r.tokens_used || 0),
  max_calls: r.max_calls == null ? null : Number(r.max_calls), max_wall_ms: r.max_wall_ms == null ? null : Number(r.max_wall_ms),
  max_tokens: r.max_tokens == null ? null : Number(r.max_tokens),
} : null);

export async function ensureEnvelope(workspaceId, { projectId = null, label, roleId = null, defaults = null } = {}) {
  const ws = Number(workspaceId);
  const lbl = String(label || '').slice(0, 120);
  if (!lbl) throw Object.assign(new Error('an envelope needs a session label'), { code: 'envelope_label_required' });
  const existing = await one('SELECT * FROM harness_run_envelopes WHERE workspace_id = ? AND label = ?', [ws, lbl]);
  if (existing) return envelopeOut(existing);
  const d = defaults || (await getPolicy(ws)).record.envelope_defaults || {};
  const r = await q(`INSERT INTO harness_run_envelopes (workspace_id, project_id, label, role_id, max_calls, max_wall_ms, max_tokens, max_cost_usd, created_by_json)
    VALUES (?,?,?,?,?,?,?,?,?)`, [ws, projectId, lbl, roleId, d.max_calls ?? null, d.max_wall_ms ?? null, d.max_tokens ?? null, d.max_cost_usd ?? null, JSON.stringify({ via: 'policy gateway' })]);
  return envelopeOut(await one('SELECT * FROM harness_run_envelopes WHERE id = ? AND workspace_id = ? AND project_id <=> ?', [Number(r.insertId),ws,projectId]));
}

export async function getEnvelope(workspaceId, id) {
  if (!id) return null;
  return envelopeOut(await one('SELECT * FROM harness_run_envelopes WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]));
}
export async function getEnvelopeByLabel(workspaceId, label) {
  return envelopeOut(await one('SELECT * FROM harness_run_envelopes WHERE workspace_id = ? AND label = ?', [Number(workspaceId), String(label || '').slice(0, 120)]));
}

export function envelopeExhaustion(env, now = new Date()) {
  if (!env) return null;
  if (env.status !== 'active') return env.exhausted_reason || 'envelope is inactive';
  if (env.max_calls != null && env.calls_used >= env.max_calls) return `call ceiling reached (${env.calls_used}/${env.max_calls})`;
  if (env.max_cost_usd != null && env.cost_used >= env.max_cost_usd) return `money ceiling reached ($${env.cost_used.toFixed(2)}/$${Number(env.max_cost_usd).toFixed(2)})`;
  if (env.max_tokens != null && env.tokens_used >= env.max_tokens) return `token ceiling reached (${env.tokens_used}/${env.max_tokens})`;
  if (env.max_wall_ms != null && env.started_at && now.getTime() - new Date(env.started_at).getTime() >= env.max_wall_ms) return 'wall-clock ceiling reached';
  return null;
}

// Claims consume a call and its fixed allocation even on a failed attempt.
// This envelope bounds attempts. The spend ledger separately settles charges.
export async function reserveEnvelopeCall(env, fixedUsd = 0) {
  if (!Number.isFinite(fixedUsd) || fixedUsd < 0) return false;
  const r = await q(`UPDATE harness_run_envelopes SET calls_used=calls_used+1, cost_used=cost_used+?
    WHERE workspace_id=? AND project_id <=> ? AND id=? AND status='active'
      AND (max_calls IS NULL OR calls_used < max_calls)
      AND (max_tokens IS NULL OR tokens_used < max_tokens)
      AND (max_cost_usd IS NULL OR (cost_used < max_cost_usd AND cost_used + ? <= max_cost_usd))
      AND (max_wall_ms IS NULL OR TIMESTAMPDIFF(MICROSECOND,started_at,CURRENT_TIMESTAMP(3)) < max_wall_ms*1000)`,
    [fixedUsd,env.workspace_id,env.project_id,env.id,fixedUsd]);
  return r.affectedRows === 1;
}

export async function chargeEnvelope(env, opts = {}, maybeOpts) {
  // Two call shapes: chargeEnvelope(envelope, {calls, costUsd, tokens}) and the
  // legacy chargeEnvelope(workspaceId, envelopeId, {calls, costUsd, tokens}),
  // which resolves the envelope workspace-scoped first (a foreign workspace's
  // envelope resolves to nothing and charges nothing). Returns whether a row
  // was charged.
  if (typeof env === 'number' || typeof env === 'string') {
    const row = await one('SELECT * FROM harness_run_envelopes WHERE id = ? AND workspace_id = ?', [Number(opts), Number(env)]);
    if (!row) return false;
    return chargeEnvelope(row, maybeOpts || {});
  }
  const { calls = 1, costUsd = 0, tokens = 0 } = opts || {};
  const nonnegative = n => Number.isFinite(Number(n)) ? Math.max(0, Number(n)) : 0;
  const r = await q(`UPDATE harness_run_envelopes SET calls_used = calls_used + ?, cost_used = cost_used + ?, tokens_used = tokens_used + ?
    WHERE workspace_id = ? AND project_id <=> ? AND id = ?`,
    [nonnegative(calls),money(nonnegative(costUsd)),nonnegative(tokens),env.workspace_id,env.project_id,env.id]);
  return r.affectedRows === 1;
}

async function markEnvelopeExhausted(env, reason) {
  await q("UPDATE harness_run_envelopes SET status = 'exhausted', exhausted_reason = ? WHERE workspace_id = ? AND project_id <=> ? AND id = ? AND status = 'active'", [String(reason).slice(0, 300), env.workspace_id,env.project_id,env.id]);
}

async function logGatewayEntry({ workspaceId, projectId, tool, actor, state, summary, roleId = null, costUsd = 0, approver }) {
  if (!worklogEnabled()) return;
  await writeWorkLogEntry({
    workspaceId, projectId, tool, actor, request: { tool, gateway: true }, response: { state },
    approver, resultState: { state, tool }, state, summary, roleId, costUsd,
    verified: { verified: ['deterministic policy gateway decision (src/harness/policy.js)'], not_checked: ['business outcome of the refused/queued call — it did not run'] },
  }).catch(() => {});
}

// ---------------------------------------------------------------- the approval queue
// V118 post-mortem: a decided or expired row explains itself after the fact —
// what the outcome was, who decided, how long the decision took, and, on
// failure, the stored failure in the handler's own words. Derived from the
// stored decision/result at read time; nothing new is written to the row.
const postMortemOf = (row) => {
  if (!row || row.status === 'pending' || row.status === 'executing') return null;
  const decision = row.decision && typeof row.decision === 'object' ? row.decision : null;
  const result = row.result && typeof row.result === 'object' ? row.result : null;
  const created = row.created_at ? new Date(row.created_at).getTime() : null;
  const decided = row.decided_at ? new Date(row.decided_at).getTime() : null;
  const expires = row.expires_at ? new Date(row.expires_at).getTime() : null;
  const outcome = row.status === 'executed' ? 'executed'
    : row.status === 'failed' ? 'failed'
    : row.status === 'rejected' ? 'rejected'
    : row.status === 'expired' ? 'expired_unacted'
    : row.status;
  return {
    outcome,
    decision: decision?.decision || null,
    decided_by: decision?.by || null,
    decided_at: row.decided_at || null,
    note: decision?.note || null,
    time_to_decision_ms: created != null && decided != null ? Math.max(0, decided - created) : null,
    pending_window_ms: created != null && expires != null ? Math.max(0, expires - created) : null,
    failure: row.status === 'failed' && result
      ? { code: result.code || 'execution_failed', message: result.message || '', status: result.status ?? null }
      : null,
    decision_attempts: Array.isArray(decision?.attempts) ? decision.attempts : [],
  };
};

const approvalOut = (r) => {
  if (!r) return null;
  const row = {
    ...r, id: Number(r.id), workspace_id: Number(r.workspace_id), project_id: r.project_id == null ? null : Number(r.project_id),
    tier: Number(r.tier), policy_version: Number(r.policy_version),
    payload: parseJson(r.payload_json), requester: parseJson(r.requester_json), facts: parseJson(r.facts_json) || [],
    decision: parseJson(r.decision_json), result: parseJson(r.result_json),
    payload_json: undefined, requester_json: undefined, facts_json: undefined, decision_json: undefined, result_json: undefined,
  };
  // A delegated decision (HARNESS_DELEGATION) is derived from the stored
  // decision so BOTH shells can mark the row "decided by your AI under grant
  // …" wherever they render the queue — the marker travels with the record.
  const by = row.decision?.by;
  const delegatedDecision = by && by.via === 'delegation_grant' ? {
    grant_id: by.grant_id, grant_label: by.grant_label || null,
    instruction_ref: row.decision?.instruction_ref || null,
    api_key_id: by.api_key_id ?? null, decided_at: row.decided_at || null,
  } : null;
  // Same derivation for a bulk decision (Approve all / Deny all): the stamp
  // lives in decision_json (bulk_run_id, written by claimAndExecute /
  // rejectApproval from the bulk run's decisionExtra) — no migration.
  const bulkDecision = row.decision?.bulk_run_id ? {
    bulk_run_id: row.decision.bulk_run_id, decision: row.decision.decision || null,
    decided_at: row.decided_at || null,
  } : null;
  return { ...row, review_hash: actionDigest(row), post_mortem: postMortemOf(row), delegated_decision: delegatedDecision, bulk_decision: bulkDecision };
};

export async function queueApproval(workspaceId, { projectId = null, tool, action = null, entityRef = null, payload, requester = {}, tier = 3, reason = '', facts = [], policyVersion = null, policyHash = null, envelopeId = null, expiresAt = null, ttlMinutes = null } = {}) {
  const ws = Number(workspaceId);
  let version = policyVersion, hash = policyHash, ttl = ttlMinutes;
  if (version == null || hash == null || ttl == null) {
    const p = await getPolicy(ws);
    version = version ?? p.version; hash = hash ?? p.hash; ttl = ttl ?? p.record.approval_ttl_minutes;
  }
  const exp = expiresAt ? new Date(expiresAt) : new Date(Date.now() + Math.max(1, Number(ttl) || 1440) * 60000);
  const exact = JSON.parse(JSON.stringify(payload ?? null));
  if (canonical(redact(exact)) !== canonical(exact)) {
    throw Object.assign(new Error('This action cannot be stored exactly without redaction or truncation. Shorten it or remove credentials.'), { code: 'unsafe_approval_payload' });
  }
  const r = await q(`INSERT INTO harness_approvals (workspace_id, project_id, tool, action, entity_ref, payload_json, requester_json, tier, reason, facts_json, policy_version, policy_hash, envelope_id, status, expires_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?)`,
    [ws, projectId, String(tool || '').slice(0, 120), action ? String(action).slice(0, 120) : null, entityRef ? String(entityRef).slice(0, 120) : null,
     JSON.stringify(exact), JSON.stringify(requester || {}), Number(tier) || 3, String(reason || '').slice(0, 500),
     JSON.stringify((facts || []).map(String).slice(0, 6)), version, hash, envelopeId || null, exp.toISOString().slice(0, 23).replace('T', ' ')]);
  return approvalOut(await one('SELECT * FROM harness_approvals WHERE id = ? AND workspace_id = ?', [Number(r.insertId), ws]));
}

async function expireIfStale(row) {
  if (row && row.status === 'pending' && new Date(row.expires_at).getTime() <= Date.now()) {
    await q("UPDATE harness_approvals SET status = 'expired' WHERE id = ? AND workspace_id = ? AND status = 'pending' AND expires_at <= UTC_TIMESTAMP(3)", [row.id, row.workspace_id]);
    row.status = 'expired';
  }
  return row;
}

export async function getApproval(workspaceId, id) {
  if (!id) return null;
  const row = await one('SELECT * FROM harness_approvals WHERE id = ? AND workspace_id = ?', [Number(id), Number(workspaceId)]);
  return approvalOut(await expireIfStale(row));
}

export async function listApprovals(workspaceId, { status = null, projectId = null, limit = 50, requesterApiKeyId = null } = {}) {
  const args = [Number(workspaceId)]; let where = 'workspace_id = ?';
  if (status) { where += ' AND status = ?'; args.push(String(status)); }
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  // V117 remainder: the "mine" scope — an agent reads its OWN queued items.
  // Requester identity was stored by queueApproval from the verified credential
  // (policy.js evaluateCall), never from model-supplied arguments, so filtering
  // on it cannot be forged by the caller.
  if (requesterApiKeyId != null) { where += " AND JSON_UNQUOTE(JSON_EXTRACT(requester_json, '$.api_key_id')) = ?"; args.push(String(Number(requesterApiKeyId))); }
  const rows = await q(`SELECT * FROM harness_approvals WHERE ${where} ORDER BY id DESC LIMIT ?`, [...args, Math.min(200, Math.max(1, Number(limit) || 50))]);
  for (const r of rows) await expireIfStale(r);
  return rows.filter(row => !status || row.status === status).map(approvalOut);
}

// The executor is registered by the dispatch layer (src/api/tools.js) so this module never
// imports the dispatcher: executing an approval re-enters runTool with a server-built
// auth marker (auth.harnessApproval) that no model-supplied argument can forge.
let toolExecutor = null;
export function setToolExecutor(fn) { toolExecutor = fn; }

async function executePayload(workspaceId, approval, { decidedBy, auth }) {
  const payload = approval.payload || {};
  if (payload.kind === 'email_send') {
    const { deliver } = await import('../crm/email-out.js');
    const approvalControl = { startedAt: approval.created_at, apiKeyId: approval.requester?.api_key_id, runId: approval.requester?.delegated_run_id, roleId: approval.requester?.role_id };
    if (Array.isArray(payload.messages)) {
      // GTM draft-send batch (Dec 24, 2026): ONE Tier-3 decision covering
      // the exact message set the payload names, each entry bound by its
      // own content digest. Every message still faces deliver() alone —
      // eligibility, the DNC scrub, quiet hours and caps are per-message
      // at send time — and one contact's refusal is recorded in the
      // batch result without stopping the rest of the batch. The batch
      // approval EXECUTES (the decision was carried out) even when the
      // channel gates refuse some or all of the sends; the per-message
      // outcomes are the record of what the gates did.
      const outcomes = [];
      for (const entry of payload.messages) {
        let out;
        try {
          out = await deliver(workspaceId, Number(entry.message_id), { projectId: approval.project_id ?? payload.project_id ?? null, actorId: decidedBy?.user_id ?? null, policyApproved: true, approvedEmailDigest: entry.email_digest || null, approvalControl });
        } catch (e) { out = { status: 'failed', reason: e.message }; }
        outcomes.push({
          message_id: Number(entry.message_id), contact_id: entry.contact_id ?? null,
          status: out?.skip ? `skipped_${out.status || 'missing'}` : (out?.status || 'failed'),
          sent: out?.sent === true,
          ...(out?.reason ? { reason: String(out.reason).slice(0, 200) } : {}),
        });
      }
      return { status: 200, body: {
        state: 'batch_complete', batch: true, total: outcomes.length,
        sent: outcomes.filter((o) => o.sent).length,
        blocked: outcomes.filter((o) => o.status === 'blocked').length,
        queued: outcomes.filter((o) => o.status === 'queued').length,
        outcomes: outcomes.map(({ sent, ...o }) => o),
      } };
    }
    if (!payload.email_digest) throw Object.assign(new Error('This message predates content checks. Queue a new send.'), {code: 'approval_changed'});
    const out = await deliver(workspaceId, Number(payload.message_id), { projectId: approval.project_id ?? payload.project_id ?? null, actorId: decidedBy?.user_id ?? null, policyApproved: true, approvedEmailDigest: payload.email_digest,
      approvalControl });
    if (out?.status !== 'sent') throw Object.assign(new Error(`the approved send did not go out: ${out?.reason || out?.status || 'unknown'}`), { code: 'execution_failed', result: out });
    return { status: 200, body: { state: 'sent', message_id: Number(payload.message_id) } };
  }
  if (payload.kind === 'outreach-draft' || payload.kind === 'launch-checklist') {
    // GTM Phase 3 completion (Dec 24, 2026): the draft-send executor —
    // materializes the approved draft as a real CRM message and queues
    // the Tier-3 batch send (src/gtm/draft-send.js). It never delivers
    // anything itself; delivery stays in the email_send branch above.
    const { executeDraftApproval } = await import('../gtm/draft-send.js');
    return executeDraftApproval(workspaceId, approval, { decidedBy });
  }
  if (!toolExecutor) throw Object.assign(new Error('no tool executor registered'), { code: 'no_executor' });
  return toolExecutor({ approval, decidedBy, auth });
}

async function reviewedDecision(ws, id, { auth, projectId, reviewHash }) {
  if (!humanOwner(auth, ws)) throw Object.assign(new Error('A direct owner session is required.'), {code:'owner_only'});
  const approval = await getApproval(ws, id);
  validateReview(approval, {auth, projectId, reviewHash});
  if (approval.status === 'expired') throw Object.assign(new Error('Approval expired. Queue the action again.'), {code:'approval_expired'});
  if (approval.status !== 'pending') {
    // FM5: a repeated decide is not an error to decode — report the decided
    // state, when it was decided, and (on failure) the stored reason.
    const when = approval.decided_at ? ` at ${approval.decided_at}` : '';
    const detail = approval.status === 'failed' && approval.result?.message ? ` — ${approval.result.message}` : '';
    throw Object.assign(new Error(`Approval #${approval.id} was already ${approval.status}${when}${detail}.`), { code: 'already_decided', approval_status: approval.status });
  }
  return { approval, decidedBy: { kind:'session', user_id: Number(auth.user.id), api_key_id:null } };
}

// FM2: the policy comparison is scoped to the fields that are material to THIS
// action. The old whole-record hash equality let any unrelated policy save (a
// role cap for another agent, a quiet-hours edit) — or a DEFAULT_POLICY change
// shipped in a deploy — invalidate every pending approval in the workspace.
// What still refuses: the action's tier would RISE under the current policy
// (including a tier override landing on its tool), or, for an external send,
// the sends rule itself changed. Each refusal names the field that changed.
function materialPolicyChange(approval, policy) {
  if (approval.payload?.kind !== 'tool') return null;
  const now = classifyCall({ tool: approval.tool, action: approval.action, run: true, args: approval.payload?.args || {}, policy: policy.record });
  if (now.tier > Number(approval.tier)) {
    return { code: 'policy_tier_raised', message: `Policy changed since this was queued: ${approval.tool} now classifies as Tier ${now.tier} (it was Tier ${approval.tier} when queued) — ${now.reason}. Queue the action again to review it under the new policy.` };
  }
  if (now.external_audience) {
    const queuedFact = (approval.facts || []).find((f) => /sends=/.test(String(f)));
    const queuedSends = queuedFact && /sends=(\w+)/.exec(String(queuedFact))?.[1];
    if (queuedSends && queuedSends !== policy.record.sends) {
      return { code: 'policy_sends_changed', message: `Policy changed since this was queued: the sends rule changed from ${queuedSends} to ${policy.record.sends}. Queue the action again to review it under the new policy.` };
    }
  }
  return null;
}

// FM4: a decision attempt that refuses is recorded on the record (decision_json
// attempts) without deciding it — the owner can see WHY the button "did
// nothing" instead of the attempt vanishing. Guarded on status='pending' so a
// decided record is never rewritten by a late attempt.
async function recordDecisionAttempt(ws, approval, { code, message, by }) {
  const prev = approval.decision && typeof approval.decision === 'object' ? approval.decision : {};
  const attempts = [...(Array.isArray(prev.attempts) ? prev.attempts : []), { code, message: String(message || '').slice(0, 500), at: new Date().toISOString(), by: by?.user_id ?? null }].slice(-10);
  await q("UPDATE harness_approvals SET decision_json = ? WHERE id = ? AND workspace_id = ? AND project_id = ? AND status = 'pending'",
    [JSON.stringify({ ...prev, attempts }), approval.id, ws, approval.project_id]).catch(() => {});
}

// Re-enter dispatch as the original worker with its CURRENT ceiling. An owner
// signature authorizes the reviewed operation only, never a new owner session.
// FM1: decide time separates AUTHORITY from RUN CONTEXT. The owner's signature
// supersedes the run the action was queued inside — envelope exhaustion or
// liveness and a delegated run completing are properties of the agent's run,
// not of the owner's authority to approve the reviewed action (execution
// already bypasses the gateway under the harnessApproval marker). Envelope
// existence + project match stay as integrity checks. What remains are true
// authority checks — the requesting key still live and still allowed this
// tool, the requester still the same active user — and each refuses with a
// SPECIFIC code and a message naming what changed, never one generic string.
async function executionIdentity(ws, approval, auth) {
  const policy = await getPolicy(ws);
  const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };
  if (policy.version !== approval.policy_version || policy.hash !== approval.policy_hash) {
    const material = materialPolicyChange(approval, policy);
    if (material) refuse(material.code, material.message);
  }
  if (approval.envelope_id) {
    const envelope = await getEnvelope(ws, approval.envelope_id);
    if (!envelope) refuse('envelope_missing', 'The run envelope this approval was queued under no longer exists. Queue the action again.');
    if (Number(envelope.project_id) !== Number(approval.project_id)) refuse('envelope_scope', 'The run envelope this approval was queued under belongs to a different project. Queue the action again.');
  }
  // Author != approver for endpoint activations (the Codex runtime rule: a
  // human author cannot greenlight their own version, even the owner, even
  // from another key). Code-kind activations keep the Wave 8b rule — the
  // owner may approve their own draft; a non-owner author and the requesting
  // key are refused in the store (activateVersion).
  if (config.harness.runtime && approval.tool === 'harness/custom-tools' && approval.action === 'activate' &&
      approval.payload?.args?.params?.kind !== 'code' &&
      approval.payload?.args?.params?.author === 'user '+auth.user.id) {
    throw Object.assign(new Error('Another owner must review this draft.'),{code:'self_approval_refused'});
  }
  const request = approval.requester || {};
  const approvedProjectId = approval.project_id;
  if (approval.payload?.kind === 'email_send' && request.kind === 'channel') return { ...auth, approvedProjectId };
  if ((approval.payload?.kind === 'outreach-draft' || approval.payload?.kind === 'launch-checklist') &&
      approval.tool === 'gtm-harness' && approval.action === 'draft-send') {
    // GTM draft-send approvals are queued by the in-app activation
    // drafter (requester {runner: 'activation-drafter'}, no API key):
    // there is no key principal whose liveness or scope could have
    // changed since queueing. The decider has already passed
    // reviewedDecision → humanOwner, so — exactly like the no-API-key
    // path below — the owner's session is the authority and the
    // approval itself is the provenance. What executes is bounded by
    // the executor: it materializes the reviewed draft as a CRM
    // message and queues the Tier 3 batch send; it never sends.
    return { ...auth, approvedProjectId };
  }
  if (approval.payload?.kind !== 'tool' || approval.tool !== approval.payload.toolkit + '/' + approval.payload.slug ||
      approval.tool === 'harness/approvals') refuse('payload_mismatch', 'The stored approval payload no longer matches the action that was reviewed. Queue the action again.');
  if (request.api_key_id == null) {
    // No API key requested this action, so there is no key principal whose
    // liveness or scope could have changed. The decider has already passed
    // reviewedDecision() → humanOwner(auth, ws): a direct owner session of
    // the OWNING workspace (the approval was loaded scoped by that same
    // workspace). The requester's kind/session is provenance, not authority —
    // the old session-identity binding here made everything the workspace's
    // own automations queue (shift-review SOP proposals with requester
    // {kind:'routine'}, delegated-run completions) permanently undecidable
    // by its owner (live #214/#221, Dec 20, 2026). The API-key path below is
    // unchanged: those requester_mismatch checks compare key principals.
    return { ...auth, approvedProjectId };
  }
  const { keyAllowsTool, parseKeyScopes, idleKeyClause, runtimeKeyReady } = await import('../api/keys.js');
  const idle = idleKeyClause();
  const apiKey = await one(`SELECT id, workspace_id, created_by, name, prefix, rate_per_min, scopes, max_spend_usd_month, is_master FROM api_keys
    WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())${idle.sql}`,
    [ws, request.api_key_id, ...idle.args]);
  if (!apiKey) {
    const anyKey = await one('SELECT revoked_at, expires_at FROM api_keys WHERE workspace_id = ? AND id = ?', [ws, request.api_key_id]);
    if (anyKey?.revoked_at) refuse('key_revoked', `The API key that requested this action (key #${request.api_key_id}) has been revoked. Queue the action again with a live key.`);
    if (anyKey?.expires_at && new Date(anyKey.expires_at).getTime() <= Date.now()) refuse('key_expired', `The API key that requested this action (key #${request.api_key_id}) has expired. Queue the action again with a live key.`);
    refuse('key_revoked', `The API key that requested this action (key #${request.api_key_id}) is no longer active. Queue the action again with a live key.`);
  }
  // Runtime-readiness is a CONFIGURATION property of a live key (a monthly
  // budget and an explicit tool list, or not) — not a liveness or authority
  // revocation. A master key is never runtime-ready by construction
  // (runtimeKeyReady refuses is_master outright), so refusing here made every
  // approval the pre-runtime master key queued permanently undecidable by
  // its owner (live #257/#258, Project 22, Dec 20-21, 2026: the owner clicks
  // Approve and the tile stays pending). The decider is a direct owner
  // session (reviewedDecision → humanOwner), so for a NON-delegated approval
  // the flag is computed here and applied at the return below: the liveness
  // and scope checks that follow still run and still refuse (key_revoked /
  // key_expired above; key_scope_changed / scopes_changed /
  // requester_inactive / requester_mismatch below), and only then does the
  // reviewed action execute under the OWNER's session authority instead of
  // re-entering as the key — dispatch refuses a non-runtime-ready api-key
  // actor outright (runtime_key_required in src/api/tools.js), so the key
  // cannot be the execution vehicle, and the harnessApproval marker carries
  // the approval as provenance. Delegated-run approvals are exempt: they
  // re-enter as the run's worker, and the refusal below stays for them.
  const keyNotReady = config.harness.runtime && !runtimeKeyReady(apiKey);
  if (!keyAllowsTool(apiKey.scopes, approval.tool)) refuse('key_scope_changed', `The requesting API key no longer allows ${approval.tool}. Queue the action again with a key that carries it.`);
  const scopes = parseKeyScopes(apiKey.scopes).entries;
  if (!scopes.includes('run')) refuse('key_scope_changed', 'The requesting API key no longer carries the run scope. Queue the action again with a key that carries it.');
  if (request.scopes_hash && request.scopes_hash !== sha(canonical(scopes))) refuse('scopes_changed', 'The requesting API key\u2019s scopes changed since this action was queued. Queue the action again.');
  const user = await one('SELECT id, workspace_id, email, name, role, email_verified_at, session_version, ui_mode FROM users WHERE id = ? AND workspace_id = ? AND deactivated_at IS NULL', [request.user_id, ws]);
  if (!user) refuse('requester_inactive', 'The user who requested this action is deactivated or no longer in this workspace. Queue the action again.');
  if (config.isProd() && !user.email_verified_at) refuse('requester_inactive', 'The requesting user\u2019s email is not verified. Queue the action again.');
  if (apiKey.created_by && Number(apiKey.created_by) !== Number(user.id)) refuse('requester_mismatch', 'The requesting API key now belongs to a different user than the one who queued this action. Queue the action again.');
  const actor = { kind: 'api-key', apiKey, apiKeyId: apiKey.id, user, workspace: auth.workspace, scopes, approvedProjectId };
  if (request.delegated_run_id != null) {
    // Delegated runs keep the runtime-ready refusal: the run's approvals
    // re-enter dispatch as the run's worker under the requesting key, and a
    // run is only ever started by a runtime-ready key (delegated-worker.js
    // refuses a non-ready key with authority_revoked).
    if (keyNotReady) refuse('key_not_ready', 'The requesting API key is not runtime-ready. Queue the action again with a ready key.');
    // FM1: the run's STATUS is run context, not authority — a run that
    // completed (the normal outcome) no longer kills its pending approvals.
    // The linkage itself (run exists, same envelope, same requesting key)
    // stays an integrity check.
    const run = await one('SELECT actor_json, envelope_id, status FROM harness_delegated_runs WHERE workspace_id = ? AND project_id = ? AND id = ?',
      [ws, approvedProjectId, request.delegated_run_id]);
    if (!run) refuse('delegated_run_missing', 'The delegated run that requested this action no longer exists. Queue the action again.');
    if (!approval.envelope_id || Number(run.envelope_id) !== Number(approval.envelope_id)) refuse('envelope_scope', 'The delegated run\u2019s envelope does not match this approval. Queue the action again.');
    if (Number(parseJson(run.actor_json)?.api_key_id) !== Number(apiKey.id)) refuse('requester_mismatch', 'The delegated run was requested by a different API key. Queue the action again.');
    actor.delegatedRunId = request.delegated_run_id;
    const original=parseJson(run.actor_json);
    if (original?.owner_goal_id && ['running','waiting'].includes(run.status)) {
      const {assertGoalScope}=await import('./goal-scope.js');
      await assertGoalScope(ws,approvedProjectId,actor.delegatedRunId,original,approval);
    }
  }
  const role = roleOf(actor);
  if ('role_id' in request && role !== request.role_id) refuse('scopes_changed', 'The requesting key\u2019s role changed since this action was queued. Queue the action again.');
  // FM1: the requester role's monthly budget state is run context too — it
  // gated the agent's Tier 1/2 work at call time; it does not gate the
  // owner's signature on a Tier 3 action the owner has reviewed.
  if (keyNotReady) {
    // Owner-authority execution (Dec 21, 2026): every liveness/scope check
    // above passed — the requesting key is live and still allowed this
    // action; it is merely not runtime-shaped (the master-key case). The
    // owner's signature is the authority, so the reviewed action executes
    // under the owner's session — the same actor the no-API-key path above
    // returns — with the approval itself as provenance.
    return { ...auth, approvedProjectId };
  }
  return actor;
}

export async function executeApproval(workspaceId, id, options = {}) {
  // Wave 8b compat: when the caller explicitly identifies as the requesting
  // API key of a custom-tool activation, the refusal is the specific one —
  // self-approval — rather than the generic owner-only refusal below.
  if (options.decidedBy?.api_key_id != null) {
    const pre = await getApproval(workspaceId, id).catch(() => null);
    if (pre?.tool === 'harness/custom-tools' && pre?.action === 'activate' &&
        Number(pre.requester?.api_key_id) === Number(options.decidedBy.api_key_id)) {
      throw Object.assign(new Error('The requesting key cannot approve its own custom-tool activation.'), { code: 'self_approval_refused' });
    }
  }
  const ws = Number(workspaceId);
  const { approval, decidedBy } = await reviewedDecision(ws, id, options);
  let auth;
  try {
    auth = await executionIdentity(ws, approval, options.auth);
  } catch (e) {
    // FM4: the refusal is recorded on the record before it propagates — the
    // item stays pending, and the owner can see exactly why the decide did
    // not take instead of the attempt vanishing.
    if (e.code) await recordDecisionAttempt(ws, approval, { code: e.code, message: e.message, by: decidedBy });
    throw e;
  }
  return claimAndExecute(ws, approval, decidedBy, auth, options.decisionExtra || {});
}

// The claim + execute + record block, shared by the owner decision path
// (executeApproval) and the delegation path (decideApprovalUnderGrant): a
// delegated decision executes through the SAME approval record, the SAME
// exactly-once claim and the SAME payload executor — there is no shadow
// path. decisionExtra lands on decision_json next to `by` (the delegation
// path records grant_id / instruction_ref there).
async function claimAndExecute(ws, approval, decidedBy, auth, decisionExtra = {}) {
  const claim = await q("UPDATE harness_approvals SET status = 'executing', decided_at = CURRENT_TIMESTAMP(3), decision_json = ? WHERE id = ? AND workspace_id = ? AND project_id = ? AND status = 'pending' AND expires_at > UTC_TIMESTAMP(3)",
    [JSON.stringify({ decision: 'approved', by: decidedBy, ...decisionExtra, review_hash: approval.review_hash, at: new Date().toISOString(), attempts: approval.decision?.attempts || [] }), approval.id, ws, approval.project_id]);
  if (!claim.affectedRows) throw Object.assign(new Error('approval was decided concurrently'), { code: 'already_decided' });
  let result;
  try {
    result = await executePayload(ws, approval, { decidedBy, auth });
    if (result?.body?.error === 'outcome_uncertain') {
      throw Object.assign(new Error('Outcome needs reconciliation. Do not repeat this action.'), {code:'outcome_uncertain'});
    }
    if (!Number.isInteger(result?.status) || result.status < 200 || result.status >= 300 || result.status === 202 ||
        ['error','blocked','refused','queued','failed'].includes(result.body?.state)) {
      // FM4: the handler's own words are the failure reason — carry them into
      // the thrown error AND the stored result instead of a generic sentence.
      const real = result.body?.message || result.body?.error || result.body?.flash || 'The approved operation did not report completion. Check its outcome before retrying.';
      throw Object.assign(new Error(real), { code: 'execution_failed', status: result.status });
    }
  } catch (e) {
    if (e.code === 'outcome_uncertain') throw e;
    await q("UPDATE harness_approvals SET status = 'failed', result_json = ? WHERE id = ? AND workspace_id = ? AND project_id = ? AND status = 'executing'", [JSON.stringify({ code: e.code || 'execution_failed', message: e.message, status: e.status ?? result?.status ?? null, tool: approval.tool, at: new Date().toISOString() }), approval.id, ws, approval.project_id]).catch(() => {});
    throw e;
  }
  // An external effect may already exist. If recording its receipt fails, leave the
  // claim in executing for reconciliation instead of declaring a failed operation.
  const saved = await q("UPDATE harness_approvals SET status = 'executed', result_json = ? WHERE id = ? AND workspace_id = ? AND project_id = ? AND status = 'executing'", [JSON.stringify(redact(result.body ?? {})), approval.id, ws, approval.project_id]);
  if (!saved.affectedRows) throw Object.assign(new Error('Outcome needs reconciliation. Do not repeat this action.'), { code:'outcome_uncertain' });
  return { approval: await getApproval(ws, approval.id), result };
}

export async function rejectApproval(workspaceId, id, options = {}) {
  const ws = Number(workspaceId);
  const { note } = options;
  const { approval, decidedBy } = await reviewedDecision(ws, id, options);
  const r = await q("UPDATE harness_approvals SET status = 'rejected', decided_at = CURRENT_TIMESTAMP(3), decision_json = ? WHERE id = ? AND workspace_id = ? AND project_id = ? AND status = 'pending' AND expires_at > UTC_TIMESTAMP(3)",
    [JSON.stringify({ decision: 'rejected', by: decidedBy, ...(options.decisionExtra || {}), note: String(note || ''), review_hash: approval.review_hash, at: new Date().toISOString() }), approval.id, ws, approval.project_id]);
  if (!r.affectedRows) throw Object.assign(new Error('approval was decided concurrently'), { code: 'already_decided' });
  return getApproval(ws, approval.id);
}

// ---------------------------------------------------------------- bulk decide
// Approve all / Deny all (Marcos's order + mockup approval, Dec 24, 2026 —
// the live queue held 184 draft-send approvals and the owner faced 184
// clicks). The confirm modal in both shells snapshots the pending ids of
// the current project; this function decides EXACTLY those ids, one by one,
// through the same reviewedDecision → executionIdentity → claimAndExecute
// path a single owner tap uses (executeApproval / rejectApproval) — there
// is no parallel shortcut and no batch UPDATE. Every item keeps its own
// decision record, stamped in decision_json with the run's bulk_run_id
// (via decisionExtra — the same stamp slot the delegation path uses for
// grant_id; no migration).
//
// The hard lines, enforced here in the policy layer (not just in the UI):
//  - Owner session ONLY (humanOwner). An API key — even the owner's — gets
//    owner_only, and delegation grants never cover a bulk run: a grant is
//    a standing instruction for named routine classes, not a blank cheque
//    over a whole queue.
//  - Tier 3 is NEVER bulk-decided. The modal excludes Tier 3 from the
//    snapshot; a forged snapshot naming a Tier 3 id gets that id REFUSED
//    here (outcome 'refused', code tier3_not_bulk_decidable) and the item
//    stays pending for a single owner decision. The refusal attempt is
//    recorded on the record (FM4), like every refused decision attempt.
//  - Skips are not errors: expired and already-decided ids report
//    'skipped' and are never re-executed, so re-running a snapshot (or the
//    UI's chunked drive of one) is idempotent.
//  - A failure is per-item: the executor's own words land in the result
//    list and the run continues. An item that failed INSIDE a bulk run
//    (its decision record carries a bulk_run_id) may be re-queued by a
//    later bulk approve run — the UI's "Retry failed only". A failure from
//    a single owner decision stays terminal; bulk retry never resurrects
//    it, and an 'executing' (outcome_uncertain) item is never touched.
//  - Chunking: one call decides at most BULK_CHUNK_MAX ids and refuses a
//    larger set BY NAME (bulk_chunk_too_large) instead of truncating it.
//    The shells page the snapshot through repeated calls under one
//    bulk_run_id, so the full set — however large — is decided; the cap
//    only bounds a single request's server-side run time.
export const BULK_CHUNK_MAX = 50;

async function decideOneBulk(ws, id, { decision, auth, projectId, bulkRunId }) {
  let approval = await getApproval(ws, id);
  if (!approval) return { id, outcome: 'skipped', code: 'not_found', reason: 'No such approval in this workspace.' };
  if (projectId != null && Number(approval.project_id) !== Number(projectId)) {
    return { id, outcome: 'skipped', code: 'wrong_project', reason: 'The approval belongs to a different project than this bulk run.' };
  }
  if (approval.status === 'failed' && decision === 'approve' && approval.decision?.bulk_run_id) {
    // Retry-failed: re-queue ONLY a bulk-run failure (see the header). The
    // guarded UPDATE flips the row back to pending; the fresh read below
    // re-applies expiry, and claimAndExecute preserves the decision
    // attempts history when it writes the new decision record.
    const reset = await q("UPDATE harness_approvals SET status = 'pending', decided_at = NULL WHERE id = ? AND workspace_id = ? AND project_id = ? AND status = 'failed'",
      [approval.id, ws, approval.project_id]);
    if (reset.affectedRows) approval = await getApproval(ws, id);
  }
  if (approval.status === 'expired') return { id, outcome: 'skipped', code: 'approval_expired', reason: 'Approval expired before the bulk run reached it.' };
  if (approval.status !== 'pending') return { id, outcome: 'skipped', code: 'already_decided', reason: `Approval was already ${approval.status}.` };
  if (Number(approval.tier) >= 3) {
    await recordDecisionAttempt(ws, approval, { code: 'tier3_not_bulk_decidable', message: 'Tier 3 approvals are decided one by one — never in a bulk run.', by: { user_id: Number(auth.user.id) } });
    return { id, outcome: 'refused', code: 'tier3_not_bulk_decidable', reason: 'Tier 3 — decided one by one, never in bulk.' };
  }
  const options = { auth, projectId, decisionExtra: { bulk_run_id: bulkRunId, via: 'bulk_decision' } };
  try {
    if (decision === 'approve') {
      await executeApproval(ws, id, options);
      return { id, outcome: 'approved' };
    }
    await rejectApproval(ws, id, { ...options, note: `Bulk deny — run ${bulkRunId}` });
    return { id, outcome: 'denied' };
  } catch (e) {
    if (e.code === 'already_decided') return { id, outcome: 'skipped', code: e.code, reason: e.message };
    if (e.code === 'approval_expired') return { id, outcome: 'skipped', code: e.code, reason: 'Approval expired before the bulk run reached it.' };
    return { id, outcome: 'failed', code: e.code || 'execution_failed', reason: String(e.message || 'execution failed').slice(0, 500) };
  }
}

export async function decideApprovalsBulk(workspaceId, ids, { decision, auth, projectId = undefined, bulkRunId = null } = {}) {
  const ws = Number(workspaceId);
  const refuse = (code, message) => Object.assign(new Error(message), { code });
  if (!humanOwner(auth, ws)) throw refuse('owner_only', 'Bulk decisions are the owner personally: a direct owner session is required — API keys and delegation grants never cover a bulk run.');
  if (!['approve', 'deny'].includes(decision)) throw refuse('bulk_decision_invalid', "A bulk run decides 'approve' or 'deny'.");
  const clean = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!clean.length) throw refuse('bulk_ids_required', 'A bulk run names at least one approval id (the modal snapshot).');
  if (clean.length > BULK_CHUNK_MAX) throw refuse('bulk_chunk_too_large', `A bulk run decides at most ${BULK_CHUNK_MAX} approvals per call — the client pages the snapshot in chunks under one bulk_run_id. ${clean.length} ids were sent; nothing was decided.`);
  const runId = /^[A-Za-z0-9_-]{8,64}$/.test(String(bulkRunId || '')) ? String(bulkRunId) : `bulk_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const results = [];
  const counts = { total: clean.length, approved: 0, denied: 0, skipped: 0, failed: 0, refused: 0 };
  for (const id of clean) {
    const r = await decideOneBulk(ws, id, { decision, auth, projectId, bulkRunId: runId });
    results.push(r);
    if (r.outcome === 'approved') counts.approved++;
    else if (r.outcome === 'denied') counts.denied++;
    else if (r.outcome === 'skipped') counts.skipped++;
    else if (r.outcome === 'failed') counts.failed++;
    else if (r.outcome === 'refused') counts.refused++;
  }
  if (worklogEnabled()) {
    await writeWorkLogEntry({
      workspaceId: ws, projectId: projectId ?? null, tool: 'harness/approvals',
      actor: { user_id: Number(auth.user.id), api_key_id: null, kind: 'session' },
      request: { tool: 'harness/approvals', action: 'decide-bulk', bulk_run_id: runId, decision, total: counts.total },
      response: { state: 'bulk_decided' },
      approver: { kind: 'session', user_id: Number(auth.user.id) },
      resultState: { state: 'bulk_decided', bulk_run_id: runId, ...counts },
      state: 'bulk_decided',
      summary: `Owner bulk ${decision} run ${runId}: ${counts.approved + counts.denied} decided, ${counts.skipped} skipped, ${counts.refused} refused (Tier 3), ${counts.failed} failed, of ${counts.total}.`,
      roleId: null, costUsd: 0,
      verified: { verified: ['per-item decision records stamped with the bulk_run_id (src/harness/policy.js decideApprovalsBulk)'], not_checked: ['business outcome of each executed action — see each approval\u2019s own result'] },
    }).catch(() => {});
  }
  return { bulk_run_id: runId, decision, counts, results };
}

// ---------------------------------------------------------------- delegation grants
// Owner delegation (HARNESS_DELEGATION, owner order Dec 24, 2026: "I want you
// to have authority to approve those. I say approve you click them."). The
// bottleneck this removes: routine Tier 2 writes that reached the queue under
// the old unclassified default each needed the owner to open the app and tap.
// A grant is the owner's standing, scoped answer: named action classes, named
// projects, an optional amount cap, an optional expiry — created and revoked
// ONLY by the owner in the app (humanOwner, checked here in the policy layer
// as well as at the routes), stored on the policy record (no migration).
//
// The hard lines, enforced in code and proven by test:
//  - Tier 3 is NEVER delegable: validateDelegationClasses refuses a grant
//    naming a Tier 3 action at creation, and decideApprovalUnderGrant
//    re-classifies at decision time and refuses Tier 3 again — so a forged
//    or stale grant still cannot decide a send, a payment, a delete, a gate
//    override, or a policy change. Non-tool payloads (email sends) refuse too.
//  - A delegated decision executes through the SAME approval record and the
//    SAME claim/execute path as an owner decision (claimAndExecute) — the
//    grant is a decision rule, never a shadow execution path.
//  - Every delegated decision is audited twice: on the approval record
//    (decision_json names the grant, the deciding key and the owner's
//    instruction reference) and in the work log (state 'agent_decided').
//  - Revocation is immediate: coverage is read from the live policy record
//    at decision time, so a revoked grant covers nothing from that moment.
//  - The decider must be the owner's own agent: an API key whose owning
//    user is owner/admin of the workspace. A member's key cannot decide.
export const delegationEnabled = () => !!config.harness?.delegation;

export function validateDelegationClasses(classes) {
  if (!Array.isArray(classes) || !classes.length) return { code: 'grant_classes_required', message: 'A delegation grant names at least one action class.' };
  for (const cls of classes) {
    const tool = String(cls?.tool || '');
    const actions = Array.isArray(cls?.actions) ? cls.actions.map(String) : [];
    if (!tool || !actions.length) return { code: 'grant_classes_required', message: 'Each grant class names a tool and its actions.' };
    if (tool === 'harness/approvals' || tool === 'harness/policy') {
      return { code: 'grant_covers_tier3', message: `${tool} is the decision/policy machinery itself — it can never be delegated.` };
    }
    if (actions.includes('*')) return { code: 'grant_wildcard_refused', message: `The grant for ${tool} uses '*': grants name actions explicitly, so a future action can never slip into a standing grant.` };
    for (const action of actions) {
      const c = classifyCall({ tool, action, run: true, args: {} });
      if (c.tier >= 3) return { code: 'grant_covers_tier3', message: `${tool} ${action} is Tier 3 (${c.reason}) — Tier 3 is never delegable.` };
    }
  }
  return null;
}

export function grantCovers(grant, { tool, action, projectId = null, amountUsd = null, now = new Date() } = {}) {
  const no = (reason) => ({ covered: false, reason });
  if (!grant) return no('no grant');
  if (grant.revoked_at) return no('the grant was revoked');
  if (grant.expires_at && new Date(grant.expires_at).getTime() <= now.getTime()) return no('the grant expired');
  // Alias-safe (Factory × GTM merge): a grant recorded under a tool's
  // old key covers the same tool under its canonical key, and the
  // reverse — the Dec 24, 2026 grants name 'grow/gtm-harness', the
  // merged tool is 'apps/gtm-harness', and neither side may strand the
  // owner's standing delegation.
  const canonTool = canonicalKey(String(tool || ''));
  const cls = (grant.classes || []).find((c) => canonicalKey(String(c.tool || '')) === canonTool && Array.isArray(c.actions) && c.actions.includes(action));
  if (!cls) return no(`no class in the grant covers ${tool} ${action}`);
  if (Array.isArray(grant.project_ids) && grant.project_ids.length) {
    if (projectId == null || !grant.project_ids.map(Number).includes(Number(projectId))) {
      return no(`project ${projectId} is outside the grant's project envelope`);
    }
  }
  if (grant.max_amount_usd != null && amountUsd != null && Number(amountUsd) > Number(grant.max_amount_usd)) {
    return no(`amount $${amountUsd} is over the grant's $${grant.max_amount_usd} cap envelope`);
  }
  return { covered: true, reason: 'covered' };
}

export async function listDelegationGrants(workspaceId) {
  const { record } = await getPolicy(workspaceId);
  return Array.isArray(record.delegation_grants) ? record.delegation_grants : [];
}

export async function createDelegationGrant(workspaceId, input = {}, { auth } = {}) {
  const ws = Number(workspaceId);
  if (!humanOwner(auth, ws)) throw Object.assign(new Error('Delegation grants are created by the owner in the app only.'), { code: 'owner_only' });
  const invalid = validateDelegationClasses(input.classes);
  if (invalid) throw Object.assign(new Error(invalid.message), { code: invalid.code });
  const label = String(input.label || '').slice(0, 120);
  if (!label) throw Object.assign(new Error('A grant needs a label the owner will recognise in the audit trail.'), { code: 'grant_label_required' });
  const instructionRef = String(input.instruction_ref || '').slice(0, 300);
  if (!instructionRef) throw Object.assign(new Error('A grant carries the owner instruction it stands on (his words, or where he gave them) — the audit trail names it on every decision.'), { code: 'grant_instruction_required' });
  const projectIds = input.project_ids == null ? null : [...new Set((Array.isArray(input.project_ids) ? input.project_ids : []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  const maxAmount = input.max_amount_usd == null || input.max_amount_usd === '' ? null : Number(input.max_amount_usd);
  if (maxAmount != null && (!Number.isFinite(maxAmount) || maxAmount < 0)) throw Object.assign(new Error('The grant amount cap must be a non-negative number or blank.'), { code: 'grant_cap_invalid' });
  const grant = {
    id: 'dg_' + crypto.randomBytes(6).toString('hex'),
    label,
    classes: input.classes.map((c) => ({ tool: String(c.tool), actions: c.actions.map(String) })),
    project_ids: projectIds && projectIds.length ? projectIds : null,
    max_amount_usd: maxAmount,
    instruction_ref: instructionRef,
    created_by: Number(auth.user.id),
    created_at: new Date().toISOString(),
    expires_at: (() => { if (!input.expires_at) return null; const d = new Date(input.expires_at); if (Number.isNaN(d.getTime())) throw Object.assign(new Error('The grant expiry is not a readable date.'), { code: 'grant_expires_invalid' }); return d.toISOString(); })(),
    revoked_at: null, revoked_by: null,
  };
  const grants = await listDelegationGrants(ws);
  await savePolicy(ws, { delegation_grants: [...grants, grant] }, { userId: Number(auth.user.id) });
  return grant;
}

export async function revokeDelegationGrant(workspaceId, grantId, { auth } = {}) {
  const ws = Number(workspaceId);
  if (!humanOwner(auth, ws)) throw Object.assign(new Error('Delegation grants are revoked by the owner in the app only.'), { code: 'owner_only' });
  const grants = await listDelegationGrants(ws);
  const grant = grants.find((g) => g.id === String(grantId));
  if (!grant) throw Object.assign(new Error('No such delegation grant.'), { code: 'not_found' });
  if (grant.revoked_at) return grant;
  grant.revoked_at = new Date().toISOString();
  grant.revoked_by = Number(auth.user.id);
  await savePolicy(ws, { delegation_grants: grants }, { userId: Number(auth.user.id) });
  return grant;
}

export async function decideApprovalUnderGrant(workspaceId, id, { auth, projectId = undefined, instructionRef = null } = {}) {
  const ws = Number(workspaceId);
  const refuse = (code, message) => Object.assign(new Error(message), { code });
  if (!delegationEnabled()) throw refuse('delegation_disabled', 'Approval delegation is off (HARNESS_DELEGATION unset) — the owner decides in the app, exactly as before.');
  if (auth?.kind !== 'api-key' || auth.apiKeyId == null) throw refuse('agent_credential_required', "A grant decision is made by the agent's API key. An owner session uses the owner decision path.");
  const approval = await getApproval(ws, id);
  if (!approval) throw refuse('not_found', 'Approval not found.');
  if (projectId !== undefined && (!(Number(projectId) > 0) || Number(projectId) !== Number(approval.project_id))) throw refuse('not_found', 'Approval not found.');
  if (approval.status === 'expired') throw refuse('approval_expired', 'Approval expired. Queue the action again.');
  if (approval.status !== 'pending') {
    const when = approval.decided_at ? ` at ${approval.decided_at}` : '';
    const detail = approval.status === 'failed' && approval.result?.message ? ` — ${approval.result.message}` : '';
    throw refuse('already_decided', `Approval #${approval.id} was already ${approval.status}${when}${detail}.`);
  }
  // The decider must be the owner's own agent: an API key whose owning user
  // is owner/admin of this workspace. Any other key in the workspace cannot
  // spend the owner's standing instruction.
  const keyRow = await one('SELECT id, created_by FROM api_keys WHERE workspace_id = ? AND id = ? AND revoked_at IS NULL', [ws, Number(auth.apiKeyId)]);
  const decider = keyRow?.created_by ? await one('SELECT id, role FROM users WHERE id = ? AND workspace_id = ? AND deactivated_at IS NULL', [keyRow.created_by, ws]) : null;
  if (!decider || !['owner', 'admin'].includes(decider.role)) throw refuse('grant_decider_not_owner_key', 'Only an API key belonging to the workspace owner/admin can decide under a delegation grant.');
  const attemptBy = { user_id: Number(decider.id) };
  if (approval.payload?.kind !== 'tool') {
    await recordDecisionAttempt(ws, approval, { code: 'not_delegable_kind', message: `payload kind '${approval.payload?.kind}' is never delegable`, by: attemptBy });
    throw refuse('not_delegable_kind', `Approvals of kind '${approval.payload?.kind}' are never delegable — sends wait for the owner personally.`);
  }
  // Delegability is judged on the CURRENT classification, not the tier the
  // record happened to queue under: a pre-fix record queued at Tier 3 for an
  // action the table now classifies Tier 2 is delegable; anything that
  // classifies Tier 3 today refuses, whatever the record or grant says.
  const { record } = await getPolicy(ws);
  const nowClass = classifyCall({ tool: approval.tool, action: approval.action, run: true, args: approval.payload?.args || {}, policy: record });
  if (nowClass.tier >= 3) {
    await recordDecisionAttempt(ws, approval, { code: 'tier3_not_delegable', message: `${approval.tool} ${approval.action} is Tier 3: ${nowClass.reason}`, by: attemptBy });
    throw refuse('tier3_not_delegable', `${approval.tool} ${approval.action || ''} is Tier 3 (${nowClass.reason}) — Tier 3 is never delegable. It stays queued for the owner.`);
  }
  const amount = amountUsdOf(approval.payload?.args || {});
  let covering = null, lastReason = 'no delegation grants exist for this workspace';
  for (const g of record.delegation_grants || []) {
    const cov = grantCovers(g, { tool: approval.tool, action: approval.action, projectId: approval.project_id, amountUsd: amount });
    if (cov.covered) { covering = g; break; }
    lastReason = cov.reason;
  }
  if (!covering) {
    await recordDecisionAttempt(ws, approval, { code: 'no_covering_grant', message: lastReason, by: attemptBy });
    throw refuse('no_covering_grant', `No active delegation grant covers ${approval.tool} ${approval.action || ''} here (${lastReason}). It stays queued for the owner.`);
  }
  const instruction = instructionRef ? String(instructionRef).slice(0, 300) : (covering.instruction_ref || null);
  const decidedBy = { kind: 'agent', via: 'delegation_grant', grant_id: covering.id, grant_label: covering.label, api_key_id: Number(auth.apiKeyId), user_id: Number(decider.id) };
  let execAuth;
  try {
    execAuth = await executionIdentity(ws, approval, auth);
  } catch (e) {
    if (e.code) await recordDecisionAttempt(ws, approval, { code: e.code, message: e.message, by: attemptBy });
    throw e;
  }
  const out = await claimAndExecute(ws, approval, decidedBy, execAuth, { grant_id: covering.id, grant_label: covering.label, instruction_ref: instruction });
  if (worklogEnabled()) {
    await writeWorkLogEntry({
      workspaceId: ws, projectId: approval.project_id, tool: approval.tool,
      actor: { user_id: Number(decider.id), api_key_id: Number(auth.apiKeyId), kind: 'api-key' },
      request: { tool: approval.tool, action: approval.action, approval_id: approval.id, grant_id: covering.id },
      response: { state: 'agent_decided' },
      approver: { kind: 'delegation_grant', grant_id: covering.id },
      resultState: { state: 'agent_decided', approval_id: approval.id, grant_id: covering.id },
      state: 'agent_decided',
      summary: `Agent decided approval #${approval.id} under delegation grant ${covering.id} (${covering.label}): ${approval.tool} ${approval.action || ''} — owner instruction: ${instruction || 'standing grant'}`,
      roleId: null, costUsd: 0,
      verified: { verified: ['delegation grant coverage + current Tier 1–2 classification (src/harness/policy.js)'], not_checked: ['business outcome of the executed action — see the approval result'] },
    }).catch(() => {});
  }
  return out;
}

// ---------------------------------------------------------------- evidence facts
// The owner sees a decision, not a transcript: the proposed action, the 2-3 facts that
// matter, and the policy it queued under.
export function factsFor({ tool, action, args = {}, classification, policy, routing = null, amountUsd = null }) {
  const facts = [`${tool}${action ? ` (${action})` : ''} — Tier ${classification.tier}: ${classification.reason}`];
  const amt = amountUsd ?? amountUsdOf(args);
  if (amt != null) facts.push(`Amount: $${Number(amt).toLocaleString('en-US')}${policy?.record?.approve_above_usd != null ? ` (approval threshold $${policy.record.approve_above_usd})` : ''}`);
  const bag = { ...(args || {}), ...(args?.params || {}) };
  const dest = bag.to || bag.recipient || bag.email || bag.destination || bag.phone;
  if (dest) facts.push(`Recipient: ${String(dest).slice(0, 120)}`);
  if (classification.external_audience) facts.push('External-facing: a customer or the public would see this');
  if (classification.moves_money) facts.push('Moves money');
  facts.push(`Policy v${policy?.version ?? 1} · sends=${policy?.record?.sends ?? 'confirm'} · approver: ${routing?.approver_name || 'workspace owner'}`);
  return facts.slice(0, 6);
}

// ---------------------------------------------------------------- the gateway
// One evaluation of one call. Returns a decision object; when the decision is 'queue' the
// approval row has already been created (the queue IS the gateway's output for Tier 3).
export async function evaluateCall({ workspaceId, projectId = null, tool, action = null, run = false, args = {}, auth = {}, customTier = null }) {
  const ws = Number(workspaceId);
  const { record, version, hash } = await getPolicy(ws);
  const classification = run && tool.startsWith('custom/') && [1,2,3].includes(customTier)
    ? base(customTier, {reason:'Tier set by the approved endpoint definition',classified_by:'custom-tools'})
    : classifyCall({ tool, action, run, args, policy: record });
  // Harness Wave 8a/8b: when dispatch did not pin the tier from the resolved
  // definition, read it from the definition store (the version's classified
  // tier) rather than the caller's word. The dynamic import keeps policy.js
  // free of a static cycle (custom-tools.js imports the queue).
  if (run && tool.startsWith('custom/') && classification.classified_by !== 'custom-tools') {
    const { resolveActiveTool } = await import('./custom-tools.js').catch(() => ({}));
    const resolved = resolveActiveTool ? await resolveActiveTool(ws, tool.slice('custom/'.length)).catch(() => null) : null;
    if (resolved?.version?.tier != null) {
      classification.tier = Number(resolved.version.tier);
      classification.reason = `custom tool call: Tier ${classification.tier} resolved at activation from the definition's declared flags`;
      classification.classified_by = 'custom-tools';
    }
  }  const roleId = roleOf(auth, args);
  const approver = { kind: 'policy', policy_version: version, policy_hash: hash, tier: classification.tier, decision: 'auto' };
  const out = { decision: 'allow', tier: classification.tier, classification, reason: classification.reason, policy_version: version, policy_hash: hash, approver, role_id: roleId, budget_warning: null, envelope: null, approval: null };
  if (!run) return out; // Tier 0 read: auto-allow within key read scope (existing caps apply in handlers)

  // Envelope: a session-labelled run (or an explicit envelope_id) carries a budget
  // envelope, enforced here, outside the model.
  const label = args.session || args.session_label || null;
  let env = null;
  if (args.envelope_id != null) env = await getEnvelope(ws, Number(args.envelope_id));
  else if (label) env = await ensureEnvelope(ws, { projectId, label: String(label), roleId, defaults: record.envelope_defaults });
  if ((args.envelope_id != null && !env) || (env && (Number(env.project_id) !== Number(projectId) ||
      (env.role_id || null) !== (roleId || null) || (env.label.startsWith('delegate:') && !auth.delegatedRunId)))) {
    return {...out, decision:'refuse', code:'envelope_scope', reason:'Run budget is unavailable in this project or role.'};
  }
  if (env) {
    out.envelope = env;
    const exhausted = envelopeExhaustion(env);
    if (exhausted) {
      await markEnvelopeExhausted(env, exhausted);
      out.decision = 'refuse'; out.code = 'envelope_exhausted'; out.reason = `run envelope exhausted: ${exhausted}`;
      await logGatewayEntry({ workspaceId: ws, projectId, tool, actor: { user_id: auth.user?.id ?? null, api_key_id: auth.apiKeyId ?? null, kind: auth.kind || null }, state: 'refused', summary: `${tool} refused: run envelope '${env.label}' exhausted (${exhausted})`, roleId, approver: { ...approver, decision: 'refused', code: 'envelope_exhausted' } });
      return out;
    }
  }

  if (projectId && (auth.delegatedRunId || env?.id)) {
    const runRow = await one(
      'SELECT id, takeover_state, handback_gate FROM harness_delegated_runs WHERE workspace_id = ? AND project_id = ? AND (id = ? OR envelope_id = ?) ORDER BY id DESC LIMIT 1',
      [ws, Number(projectId), Number(auth.delegatedRunId || 0), Number(env?.id || 0)],
    );
    if (runRow?.takeover_state === 'human_control') {
      out.decision = 'refuse';
      out.code = 'human_takeover_active';
      out.reason = 'Human owner takeover is active on this delegated run.';
      await logGatewayEntry({ workspaceId: ws, projectId, tool, actor: { user_id: auth.user?.id ?? null, api_key_id: auth.apiKeyId ?? null, kind: auth.kind || null }, state: 'refused', summary: `${tool} refused: owner holds active takeover on delegated run #${runRow.id}`, roleId, approver: { ...approver, decision: 'refused', code: 'human_takeover_active' } });
      return out;
    }
    if (runRow?.handback_gate === 'approve_each_action' && out.tier >= 1 && tool !== 'harness/delegate-evaluate') {
      if (out.tier === 2 && auth.kind === 'api-key') {
        const scopes = typeof auth.apiKey?.scopes === 'string' ? parseJson(auth.apiKey.scopes) : (auth.apiKey?.scopes ?? auth.scopes);
        if (Array.isArray(scopes) && scopes.length && !scopes.includes('write') && !scopes.includes('publish')) {
          out.decision = 'refuse'; out.code = 'key_scope'; out.reason = 'this API key does not carry the write scope';
          return out;
        }
      }
      out.tier = 3;
      out.classification = { ...classification, tier: 3 };
      out.reason = `approve-each-action gate active after owner hand-back on delegated run #${runRow.id}`;
    }
  }

  // Brain ingest is Tier 2 only inside an envelope; outside one it escalates to Tier 3.
  if (classification.needs_envelope && !env) {
    out.tier = 3; out.classification = { ...classification, tier: 3 };
    out.reason = 'Brain ingest outside an approved run envelope queues for the owner';
  }

  // Per-role monthly budget (80/100): at 100% the role is auto-paused for Tier 1/2.
  if (roleId) {
    const budget = await roleBudgetState(ws, roleId, record);
    out.budget = budget;
    if (budget.state === 'exhausted' && out.tier >= 1 && out.tier <= 2) {
      out.decision = 'refuse'; out.code = 'role_budget_exhausted';
      out.reason = `role '${roleId}' is at ${budget.pct}% of its $${budget.cap_usd_month}/month budget and is paused; only the owner can raise the cap`;
      await logGatewayEntry({ workspaceId: ws, projectId, tool, actor: { user_id: auth.user?.id ?? null, api_key_id: auth.apiKeyId ?? null, kind: auth.kind || null }, state: 'refused', summary: `${tool} refused: role '${roleId}' budget exhausted (${budget.pct}% of $${budget.cap_usd_month}/mo)`, roleId, approver: { ...approver, decision: 'refused', code: 'role_budget_exhausted' } });
      return out;
    }
    if (budget.state === 'warn') out.budget_warning = { role_id: roleId, pct: budget.pct, cap_usd_month: budget.cap_usd_month, month_cost_usd: budget.month_cost_usd, message: `role '${roleId}' is at ${budget.pct}% of its monthly budget` };
  }

  if (out.tier <= 1) return out;

  if (out.tier === 2) {
    // Key scope: an API key without the write scope cannot run bounded mutations.
    if (auth.kind === 'api-key') {
      const scopes = typeof auth.apiKey?.scopes === 'string' ? parseJson(auth.apiKey.scopes) : (auth.apiKey?.scopes ?? auth.scopes);
      if (Array.isArray(scopes) && scopes.length && !scopes.includes('write') && !scopes.includes('publish')) {
        out.decision = 'refuse'; out.code = 'key_scope'; out.reason = 'this API key does not carry the write scope';
        return out;
      }
    }
    const amount = amountUsdOf(args);
    if (amount != null && record.approve_above_usd != null && amount > Number(record.approve_above_usd)) {
      out.tier = 3; out.classification = { ...classification, tier: 3 };
      out.reason = `$${amount} is above the $${record.approve_above_usd} approval threshold`;
    } else return out;
  }

  // FM3: payload fidelity before anything is stored — an action that could
  // never execute (missing a required input, or an id naming the wrong kind
  // of entity) refuses HERE, at queue time, with the specific reason, instead
  // of reaching the owner, being approved, and failing at execution.
  const invalid = await validateQueuedPayload({ workspaceId: ws, projectId, tool, action, args });
  if (invalid) {
    out.decision = 'refuse'; out.code = invalid.code; out.reason = invalid.message;
    await logGatewayEntry({ workspaceId: ws, projectId, tool, actor: { user_id: auth.user?.id ?? null, api_key_id: auth.apiKeyId ?? null, kind: auth.kind || null }, state: 'refused', summary: `${tool} refused at queue time: ${invalid.message}`, roleId, approver: { ...approver, decision: 'refused', code: invalid.code } });
    return out;
  }

  // Tier 3 always requires an independent human decision. Model confirmation is data.
  const routing = await approverRouting(ws);
  let scopesHash = null;
  if (auth.kind === 'api-key') {
    const { parseKeyScopes } = await import('../api/keys.js');
    scopesHash = sha(canonical(parseKeyScopes(auth.apiKey?.scopes ?? auth.scopes).entries));
  }
  const approval = await queueApproval(ws, {
    projectId, tool, action,
    entityRef: `tool:${tool}`,
    payload: { kind: 'tool', toolkit: String(tool).split('/')[0], slug: String(tool).split('/').slice(1).join('/'), args },
    requester: { api_key_id: auth.apiKeyId ?? null, user_id: auth.user?.id ?? null, kind: auth.kind || null, role_id: roleId, session_label: label || null, delegated_run_id: auth.delegatedRunId ?? null, scopes_hash: scopesHash },
    tier: out.tier, reason: out.reason,
    facts: factsFor({ tool, action, args, classification: out.classification, policy: { record, version }, routing, amountUsd: amountUsdOf(args) }),
    policyVersion: version, policyHash: hash, envelopeId: env?.id ?? null,
  });
  // Phase 6.3: a custom-tool activation submission carries its gate
  // bundle — the newest open bundle for the exact version attaches to
  // the approval at queue time, so the owner's decision reads the
  // evidence with the item. Best-effort by design (the helper never
  // throws past this catch): the queue is the safety-critical record
  // and must not fail because an evidence table hiccuped; a bundle left
  // open can still be attached explicitly (bundle-attach).
  if (tool === 'harness/custom-tools' && action === 'activate') {
    const { attachLatestBundleForApproval } = await import('./gate-bundles.js').catch(() => ({}));
    if (attachLatestBundleForApproval) await attachLatestBundleForApproval(ws, approval).catch(() => null);
  }
  out.decision = 'queue'; out.approval = approval;
  out.approver = { kind: 'owner_queue', policy_version: version, policy_hash: hash, tier: out.tier, decision: 'queued', approval_id: approval.id };
  return out;
}

// ---------------------------------------------------------------- channel consumer
// email-out (and later channels) read their gates from the policy. At the default policy
// this returns allow for everything and behavior is exactly the pre-Wave-3 chain: the
// workspace's own switch/consent/quiet-hours/cap gates in email-out are the default policy
// in code. Non-default rules: sends draft_only/owner_queue hold the send in the approval
// queue (deduped per message); a policy quiet-hours window or cross-channel daily cap
// queues the send instead of sending it.
function policyQuietUntil(now, qh) {
  if (!qh || !qh.start || !qh.end) return null;
  const mins = (s) => { const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s)); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const start = mins(qh.start), end = mins(qh.end);
  if (start == null || end == null || start === end) return null;
  let parts;
  try { parts = new Intl.DateTimeFormat('en-US', { timeZone: qh.tz || 'UTC', hour12: false, hour: '2-digit', minute: '2-digit' }).formatToParts(now); }
  catch { return null; }
  const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
  const minute = get('hour') * 60 + get('minute');
  const inside = start < end ? (minute >= start && minute < end) : (minute >= start || minute < end);
  if (!inside) return null;
  const until = new Date(now.getTime() + 60 * 60000); // re-check hourly until the window ends; the channel's own queue machinery owns the exact wake time
  return until;
}

export async function channelSendDecision(workspaceId, { channel = 'email', messageId = null, projectId = null, actorId = null, message = null, policyApproved = false } = {}) {
  if (!policyEnabled()) return { allow: true };
  const ws = Number(workspaceId);
  const { record, version, hash } = await getPolicy(ws);
  const quiet = policyQuietUntil(new Date(), record.quiet_hours);
  if (quiet) return { allow: false, action: 'queue', until: quiet, reason: `AI policy quiet hours (${record.quiet_hours.start}-${record.quiet_hours.end} ${record.quiet_hours.tz || ''})` };
  if (record.daily_send_cap != null && channel === 'email') {
    const start = new Date(); start.setHours(0, 0, 0, 0);
    const row = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id = ? AND channel = 'email' AND status IN ('sending','sent') AND sent_at >= ?", [ws, start.toISOString().slice(0, 19).replace('T', ' ')]);
    if (row && Number(row.n) >= Number(record.daily_send_cap)) {
      const until = new Date(start.getTime() + 24 * 3600000);
      return { allow: false, action: 'queue', until, reason: `AI policy daily send cap (${record.daily_send_cap}) reached` };
    }
  }
  if (!policyApproved && (record.sends === 'draft_only' || record.sends === 'owner_queue')) {
    let approval = null;
    if (messageId != null) {
      const existing = await one("SELECT * FROM harness_approvals WHERE workspace_id = ? AND project_id <=> ? AND entity_ref = ? AND status = 'pending' AND expires_at > UTC_TIMESTAMP(3)", [ws, projectId, `email_message:${messageId}`]);
      approval = existing ? approvalOut(existing) : null;
    }
    if (!approval) {
      const routing = await approverRouting(ws);
      approval = await queueApproval(ws, {
        projectId, tool: 'crm/email-out', action: 'send', entityRef: messageId != null ? `email_message:${messageId}` : null,
        payload: { kind: 'email_send', message_id: messageId != null ? Number(messageId) : null, project_id: projectId, email_digest: message ? emailDigest(message) : null,
          destination: message?.destination, cc: message?.cc, bcc: message?.bcc, subject: message?.subject, attachments: message?.attachment_manifest, preview: message?.body?.slice(0, 1000) },
        requester: { user_id: actorId, kind: 'channel', channel },
        tier: 3, reason: record.sends === 'draft_only' ? 'policy sends rule is draft_only: sends wait for the owner' : 'policy sends rule is owner_queue: sends wait for the owner',
        facts: [`Email send held by the AI policy (sends=${record.sends})`, messageId != null ? `Message #${messageId}` : 'Direct send', `Policy v${version} · approver: ${routing.approver_name || 'workspace owner'}`],
        policyVersion: version, policyHash: hash,
      });
    }
    return { allow: false, action: 'block', approval_id: approval.id, reason: record.sends === 'draft_only'
      ? `AI policy: sends are draft-only — this email was queued for owner approval (approval #${approval.id}) and not sent`
      : `AI policy: sends queue for owner approval — this email was queued (approval #${approval.id}) and not sent` };
  }
  return { allow: true };
}
