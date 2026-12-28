// Harness Wave 1 tool handlers (flag HARNESS_BRIEF; this module is loaded only while the flag is
// on — see src/tools/index.js — so with the flag off the tools do not exist at all). brief and
// constitution are READ-ONLY by construction: any run/action/params a caller sends them are
// ignored. The constitution's write path is profile-update (below): governed, never silent —
// an API key's write files as a Tier 3 owner proposal and lands only on the owner's approval
// (or a direct owner session), through src/harness/profile-update.js → constitution.js
// save/restore, the same store the owner's ROS settings UI writes.

import { registerTool } from './registry.js';
import { assembleBrief } from '../harness/brief.js';
import { getConstitution, renderConstitutionMarkdown } from '../harness/constitution.js';
import { normalizeProfilePatch, applyProfilePatch, proposeProfileUpdate, PROFILE_PATCH_FIELDS } from '../harness/profile-update.js';

async function briefTool(ctx) {
  const clientHint = String(ctx.req?.query?.client || ctx.req?.query?.model || '').slice(0, 80);
  const brief = await assembleBrief({
    workspaceId: ctx.workspace.id,
    projectId: ctx.project.id,
    auth: { ...(ctx.req?.auth || {}), clientHint },
  });
  return { title: 'Harness brief', state: 'ok', brief };
}

async function constitutionTool(ctx) {
  const { record, version, source, updated_at } = await getConstitution(ctx.workspace.id, ctx.project.id);
  return {
    title: 'Business constitution (read-only)',
    state: 'ok',
    constitution: { version, source, updated_at, ...record },
    markdown: renderConstitutionMarkdown(record),
  };
}

// ---- profile-update: the governed constitution write path ----
// Read (default / action=read) returns the full stored profile. Write
// (action=update, run=true) is classified Tier 3 by the Wave 3 gateway, so an API
// key's call is QUEUED before this handler ever runs; the handler applies only
// under the approval marker or for an owner session, and files the proposal
// itself when reached without either (gateway off) — a key never rewrites the
// constitution on its own say-so. Validation runs BEFORE queueing, so a malformed
// patch (unknown field, a price inside a service entry) refuses immediately
// instead of reaching the owner's queue.
const parsePatchValue = (v) => { if (v == null || typeof v === 'object') return v; try { return JSON.parse(v); } catch { return v; } };
// Dispatch-level fields that ride along with every call and are never patch data.
const PROFILE_RESERVED_KEYS = new Set(['project', 'project_domain', 'run', 'confirm', 'action', 'mode', 'session', 'session_label', 'envelope_id', 'request_id', 'brief_receipt', 'skip_automations', 'client', 'model', 'format', 'table', 'params']);
function extractProfilePatch(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const fromParams = parsePatchValue(body.params ?? query.params) || {};
  const raw = {};
  // Every non-reserved key the caller sent is patch data — including keys the
  // validator will refuse as unknown_field. Filtering unknowns out here would
  // silently swallow them, so they pass through and normalizeProfilePatch rules.
  for (const src of [typeof fromParams === 'object' ? fromParams : {}, body, query]) {
    for (const [k, v] of Object.entries(src)) {
      if (!PROFILE_RESERVED_KEYS.has(k) && raw[k] === undefined && v !== undefined) raw[k] = parsePatchValue(v);
    }
  }
  for (const k of PROFILE_PATCH_FIELDS) {
    const v = body[k] ?? query[k] ?? (typeof fromParams === 'object' ? fromParams[k] : undefined);
    if (v !== undefined) raw[k] = parsePatchValue(v);
  }
  return raw;
}
const profileErr = (e) => ({
  title: 'Business profile', state: 'error',
  statusCode: e.statusCode || (e.code === 'not_found' ? 404 : 422),
  code: e.code || 'profile_update_failed', message: e.message,
});

async function profileUpdateTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const action = String(body.action || query.action || query.mode || (ctx.req?.method === 'POST' ? 'update' : 'read')).toLowerCase();
  try {
    if (action !== 'update') {
      const { record, version, source, updated_at } = await getConstitution(ctx.workspace.id, ctx.project.id);
      return {
        title: 'Business profile', state: 'ok',
        profile: { version, source, updated_at, ...record },
        markdown: renderConstitutionMarkdown(record),
      };
    }
    if (ctx.req?.method !== 'POST') return { title: 'Business profile', state: 'error', statusCode: 400, code: 'run_required', message: 'Updating the business profile requires run=true.' };
    const rawPatch = extractProfilePatch(ctx);
    let normalized;
    try { normalized = normalizeProfilePatch(rawPatch); } catch (e) { return profileErr(e); }
    const marker = ctx.req?.auth?.harnessApproval;
    const sessionOwner = ctx.req?.auth?.kind !== 'api-key' && isOwnerRole(ctx);
    if (marker || sessionOwner) {
      const out = await applyProfilePatch(ctx.workspace.id, ctx.project.id, normalized.patch, { userId: ctx.user?.id ?? null });
      return {
        title: 'Business profile updated', state: 'ok',
        profile: { version: out.version, source: out.source, updated_at: out.updated_at, ...out.record },
        constitution_version: out.version,
      };
    }
    const approval = await proposeProfileUpdate(ctx.workspace.id, ctx.project.id, rawPatch, {
      requester: { api_key_id: ctx.req?.auth?.apiKeyId ?? null, user_id: ctx.user?.id ?? null, kind: ctx.req?.auth?.kind || null },
      facts: normalized.facts,
    });
    return {
      title: 'Business profile update proposed', state: 'queued', statusCode: 202, approval_id: approval.id,
      message: `The profile change is queued for the owner (approval #${approval.id}); the live constitution is untouched.`,
    };
  } catch (e) {
    return profileErr(e);
  }
}

import { config as exportConfig } from '../config.js';

function readOrPostAction(ctx, readAllowed = [], defaultRead = '') {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  if (ctx.req?.method === 'POST') return { action: String(body.action || query.action || defaultRead), refusal: null };
  const raw = String(body.action || query.action || query.mode || '');
  if (!raw) return { action: defaultRead, refusal: null };
  if (readAllowed.includes(raw)) return { action: raw, refusal: null };
  return { action: '', refusal: { title: 'Run required', state: 'error', statusCode: 400, code: 'run_required', message: `Action '${raw}' requires run=true.` } };
}

if (process.env.HARNESS_BRIEF === '1' || exportConfig.harness?.brief) {
  registerTool('harness/brief', briefTool);
  registerTool('harness/constitution', constitutionTool);
  registerTool('harness/profile-update', profileUpdateTool);
}

// ---- Harness Wave 2 handlers (flag HARNESS_WORKLOG; module loaded under brief OR worklog) ----
// Read/write discipline mirrors Wave 1: memory writes go only through src/harness/memory.js's
// charter enforcement; the work log itself is append-only and written by the central dispatch.
import { listEntries, roleRollup, meterRollup, searchEntries, exportBundle, anchorLegacyEntries } from '../harness/worklog.js';
import { verifyEntry, verifyRecentOutcomes } from '../harness/verify.js';
import { listNotes, getNote, updateNote, restoreNote } from '../harness/memory.js';
import { monthStartUtc } from '../plans.js';

const pidOf = (ctx) => ctx.project.id;

async function worklogTool(ctx) {
  const entries = await listEntries(ctx.workspace.id, { projectId: pidOf(ctx), limit: Number(ctx.req?.query?.limit) || 50 });
  const roles = await roleRollup(ctx.workspace.id, monthStartUtc());
  // Stage 2 (V132/V138): the meter split rides the same read — per-key/per-role
  // and agent-vs-human spend rolled up from the log itself, project-scoped.
  const meter = await meterRollup(ctx.workspace.id, { projectId: pidOf(ctx), since: monthStartUtc() });
  return { title: 'AI work log', state: 'ok', entries: entries.map(({ request, response, ...e }) => e), role_rollup: roles, meter_rollup: meter };
}
async function activitySearchTool(ctx) {
  const query = String(ctx.req?.query?.query || ctx.req?.query?.q || '');
  const found = await searchEntries(ctx.workspace.id, { projectId: pidOf(ctx), query });
  const notes = (await listNotes(ctx.workspace.id, pidOf(ctx))).filter((n) => !query || (n.title + ' ' + n.digest).toLowerCase().includes(query.toLowerCase()));
  return { title: 'AI activity search', state: 'ok', query, entries: found.map(({ request, response, ...e }) => e), notes };
}
async function activityVerifyTool(ctx) {
  // The export spans every project in the workspace. A project key cannot
  // receive it even when its tool allowlist includes activity-verify.
  if ((exportConfig.harness.runtime || process.env.HARNESS_ANCHOR === '1') && !isOwnerRole(ctx)) {
    return { title: 'AI activity verification export', state: 'empty', statusCode: 403, code: 'owner_only' };
  }
  const bundle = await exportBundle(ctx.workspace.id);
  return { title: 'AI activity verification export', state: 'ok', bundle };
}
async function memoryListTool(ctx) {
  const notes = await listNotes(ctx.workspace.id, pidOf(ctx));
  return { title: 'Working memory notes', state: 'ok', notes: notes.map((n) => ({ ...n, id: Number(n.id) })) };
}
async function memoryGetTool(ctx) {
  const note = await getNote(ctx.workspace.id, pidOf(ctx), Number(ctx.req?.query?.note_id || ctx.req?.query?.id));
  if (!note) return { title: 'Working memory note', state: 'empty', statusCode: 404, message: 'No such working note in this project.' };
  return { title: 'Working memory note', state: 'ok', note: { ...note, id: Number(note.id) } };
}
async function memoryUpdateTool(ctx) {
  if (ctx.req?.method !== 'POST') return { title: 'Working memory', state: 'error', statusCode: 400, code: 'run_required', message: 'Updating working memory requires run=true.' };
  const body = ctx.req?.body || {};
  try {
    const note = await updateNote(ctx.workspace.id, pidOf(ctx), {
      noteId: body.note_id ? Number(body.note_id) : null, title: body.title || 'Working notes',
      body: body.body_md ?? body.body, kind: body.kind || 'working',
      scopeKind: body.scope_kind || 'project', scopeId: body.scope_id ? Number(body.scope_id) : null,
    });
    if (!note) return { title: 'Working memory', state: 'empty', statusCode: 404, message: 'No such working note in this project.' };
    return { title: 'Working memory updated', state: 'ok', note: { ...note, id: Number(note.id) } };
  } catch (e) {
    return { title: 'Working memory refused', state: 'error', statusCode: 422, message: e.message, code: e.code || 'memory_write_failed' };
  }
}
async function memoryRestoreTool(ctx) {
  if (ctx.req?.method !== 'POST') return { title: 'Working memory', state: 'error', statusCode: 400, code: 'run_required', message: 'Restoring working memory requires run=true.' };
  const body = ctx.req?.body || {};
  try {
    const note = await restoreNote(ctx.workspace.id, pidOf(ctx), Number(body.note_id), Number(body.revision));
    if (!note) return { title: 'Working memory', state: 'empty', statusCode: 404, message: 'No such working note in this project.' };
    return { title: 'Working memory restored', state: 'ok', note: { ...note, id: Number(note.id) } };
  } catch (e) {
    return { title: 'Working memory restore refused', state: 'error', statusCode: 422, message: e.message, code: e.code || 'restore_failed' };
  }
}

async function chainAnchorTool(ctx) {
  // Owner/admin authority, checked on the caller's workspace role: can(auth, 'admin') can
  // never pass for an API key (security.js makes 'admin' session-only by design), and this
  // tool is API-first — the owner's key, master key included, must be able to run it. The
  // refusal keeps the state 'empty' + 403 shape, which dispatch hides as a 404 (Stress #56).
  const role = ctx.user?.role || ctx.req?.auth?.user?.role;
  if (!['owner', 'admin'].includes(role)) return { title: 'Chain anchor', state: 'empty', statusCode: 403, message: 'The chain anchor is for the workspace owner and admins.' };
  if (ctx.req?.method !== 'POST') return { title: 'Chain anchor', state: 'error', statusCode: 400, code: 'run_required', message: 'Chain anchoring requires run=true.' };
  const result = await anchorLegacyEntries(ctx.workspace.id, {
    actor: { user_id: ctx.user?.id ?? null, api_key_id: ctx.req?.auth?.apiKeyId ?? null, kind: ctx.req?.auth?.kind || null },
  });
  return { title: 'Chain anchor', state: 'ok', ...result };
}

async function verifyOutcomesTool(ctx) {
  // Stage 2 (V113): outcome verification appends NEW chained work-log entries —
  // a write to the log, so it is owner/admin only, same authority as the chain
  // anchor. API keys of owner/admin users qualify (can() 'admin' is session-only
  // by design; the role check mirrors chainAnchorTool).
  const role = ctx.user?.role || ctx.req?.auth?.user?.role;
  if (!['owner', 'admin'].includes(role)) return { title: 'Outcome verification', state: 'empty', statusCode: 403, message: 'Outcome verification is for the workspace owner and admins.' };
  if (ctx.req?.method !== 'POST') return { title: 'Outcome verification', state: 'error', statusCode: 400, code: 'run_required', message: 'Outcome verification requires run=true.' };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const actor = { user_id: ctx.user?.id ?? null, api_key_id: ctx.req?.auth?.apiKeyId ?? null, kind: ctx.req?.auth?.kind || null };
  try {
    const seq = Number(body.sequence_no || query.sequence_no || 0) || null;
    if (seq) {
      const out = await verifyEntry(ctx.workspace.id, seq, { actor });
      return { title: 'Outcome verification', state: 'ok', sequence_no: seq, ...out };
    }
    const out = await verifyRecentOutcomes(ctx.workspace.id, { projectId: pidOf(ctx), limit: Number(body.limit || query.limit) || 10, actor });
    return { title: 'Outcome verification', state: 'ok', ...out };
  } catch (e) {
    return { title: 'Outcome verification', state: 'error', statusCode: e.code === 'not_found' ? 404 : 422, code: e.code || 'verify_failed', message: e.message };
  }
}

// ---- G-09 handlers (flag HARNESS_SPINE) ----
// harness/event-spine: the one-context read/write for the job lifecycle. Read (default)
// returns the assembled context for a stream (job_id or stream_key) or lists raw events
// (action=list); action=append with run=true appends one event. Appends from the wired
// surfaces (field store, estimator, invoices) ride src/harness/event-spine.js directly.
import { appendEvent, assembleContext, listEvents, streamKeyForJob } from '../harness/event-spine.js';

async function eventSpineTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const action = String(body.action || query.action || 'context');
  if (action === 'append') {
    if (ctx.req?.method !== 'POST') return { title: 'Event spine', state: 'error', statusCode: 400, code: 'run_required', message: 'Appending a spine event requires run=true.' };
    try {
      const appended = await appendEvent({
        workspaceId: ctx.workspace.id, projectId: pidOf(ctx),
        streamKey: body.stream_key || null, jobId: body.job_id != null ? Number(body.job_id) : null,
        eventType: body.event_type, payload: body.payload || {}, actor: { kind: 'agent', tool: 'harness/event-spine', user_id: ctx.user?.id ?? null },
        correlationId: body.correlation_id || null, causationId: body.causation_id != null ? Number(body.causation_id) : null,
      });
      return { title: 'Event spine — event appended', state: 'ok', appended };
    } catch (e) {
      return { title: 'Event spine append refused', state: 'error', statusCode: 422, message: e.message, code: e.code || 'spine_append_failed' };
    }
  }
  try {
    if (action === 'list') {
      const events = await listEvents(ctx.workspace.id, { projectId: pidOf(ctx), streamKey: query.stream_key || (query.job_id ? streamKeyForJob(query.job_id) : null), eventType: query.event_type || null, limit: Number(query.limit) || 100 });
      return { title: 'Event spine — events', state: events.length ? 'ok' : 'empty', events };
    }
    const context = await assembleContext(ctx.workspace.id, { projectId: pidOf(ctx), streamKey: query.stream_key || body.stream_key || null, jobId: query.job_id || body.job_id ? Number(query.job_id || body.job_id) : null, limit: Number(query.limit) || 200 });
    return { title: 'Event spine — job context', state: context.event_count ? 'ok' : 'empty', context };
  } catch (e) {
    return { title: 'Event spine read refused', state: 'error', statusCode: 422, message: e.message, code: e.code || 'spine_read_failed' };
  }
}

if (process.env.HARNESS_SPINE === '1' || exportConfig.harness?.spine) {
  registerTool('harness/event-spine', eventSpineTool);
}

if (process.env.HARNESS_WORKLOG === '1' || exportConfig.harness?.worklog) {
  registerTool('harness/worklog', worklogTool);
  registerTool('harness/verify-outcomes', verifyOutcomesTool);
  registerTool('harness/chain-anchor', chainAnchorTool);
  registerTool('harness/activity-search', activitySearchTool);
  registerTool('harness/activity-verify', activityVerifyTool);
  registerTool('harness/memory-list', memoryListTool);
  registerTool('harness/memory-get', memoryGetTool);
  registerTool('harness/memory-update', memoryUpdateTool);
  registerTool('harness/memory-restore', memoryRestoreTool);
}

// ---- Harness Wave 3 handlers (flag HARNESS_POLICY) ----
// harness/policy: read = the workspace policy record + role budget states (owner/admin
// only — policy is the business's signing authority, not something every key reads in
// full). Write (action=update) is classified Tier 3 by the gateway, so an API key's call
// is QUEUED before it ever reaches this handler; the handler applies a change only for an
// owner session or for an approval execution (the server-built auth marker) — never for a
// bare API key.
// harness/approvals: list/get are readable by a project-scoped API key (B1 — the queue
// is the agent's own outbox; rows carry decision_facts); approve/reject is the
// owner-session-only decision path. The requesting key can never decide its own queued
// action (enforced in policy.js executeApproval/rejectApproval and surfaced here as a
// 403 with its code).
import { getPolicy, savePolicy, roleBudgetStates, approverRouting, listApprovals, getApproval, executeApproval, rejectApproval, decideApprovalUnderGrant, decideApprovalsBulk } from '../harness/policy.js';

import { humanOwner } from '../harness/approval-identity.js';
const isOwnerRole = (ctx) => humanOwner(ctx.req?.auth, ctx.workspace.id);
const ownerRefusal = (title) => ({ title, state: 'empty', statusCode: 403, message: 'A direct owner session is required.' });

async function policyTool(ctx) {
  const body = ctx.req?.body || {};
  const { action, refusal } = readOrPostAction(ctx, ['get'], 'get');
  if (refusal) return { ...refusal, title: 'AI policy' };
  if (action === 'update') {
    if (ctx.req?.method !== 'POST') return ownerRefusal('AI policy');
    const marker = ctx.req?.auth?.harnessApproval;
    const sessionOwner = ctx.req?.auth?.kind !== 'api-key' && isOwnerRole(ctx);
    if (!marker && !sessionOwner) {
      // Unreachable while the gateway is on (Tier 3 queues first); kept as a hard stop so
      // this handler can never become a policy write path for a bare key on its own.
      return { title: 'AI policy', state: 'error', statusCode: 403, code: 'owner_approval_required', message: 'Policy changes queue for the owner (Tier 3); an API key cannot apply one directly.' };
    }
    const patch = {};
    for (const k of ['sends', 'approve_above_usd', 'quiet_hours', 'daily_send_cap', 'approval_ttl_minutes', 'evaluator_threshold_usd', 'envelope_defaults', 'tier_overrides', 'role_budgets']) {
      if (body[k] === undefined) continue;
      let v = body[k];
      // Structured fields travel as JSON strings through the form-field dispatch (and an
      // approval execution re-dispatch encodes them the same way); parse them back.
      if (typeof v === 'string' && ['quiet_hours', 'envelope_defaults', 'tier_overrides', 'role_budgets'].includes(k)) { try { v = JSON.parse(v); } catch { /* keep the string; savePolicy validation shapes it */ } }
      if (['approve_above_usd', 'daily_send_cap', 'approval_ttl_minutes', 'evaluator_threshold_usd'].includes(k) && v !== null && v !== '') v = Number(v);
      patch[k] = v;
    }
    const saved = await savePolicy(ctx.workspace.id, patch, { userId: marker?.decided_by?.user_id ?? ctx.user?.id ?? null });
    return { title: 'AI policy updated', state: 'ok', policy: saved };
  }
  // B3 (CEO audit F7): the read must dispatch for the callers the MCP description
  // promises it to. The old refusal was ownerRefusal's state 'empty' + 403, which the
  // central dispatch hides as a 404 unknown_tool (Stress #56) — so harness_policy was
  // catalogued, described, and unanswerable. Read is now open to a human owner session
  // OR an API key whose user is owner/admin of this workspace (the agent has to be able
  // to read the policy it operates under), and every refusal is a structured
  // owner_only with state 'error', which dispatch passes through as the 403 it is.
  const keyOwner = ctx.req?.auth?.kind === 'api-key' && ['owner', 'admin'].includes(ctx.user?.role || ctx.req?.auth?.user?.role);
  if (!isOwnerRole(ctx) && !keyOwner) {
    return { title: 'AI policy', state: 'error', statusCode: 403, code: 'owner_only', message: 'The AI policy is readable by the workspace owner (a direct owner session, or an owner/admin API key) only.' };
  }
  const policy = await getPolicy(ctx.workspace.id);
  const roles = await roleBudgetStates(ctx.workspace.id);
  const routing = await approverRouting(ctx.workspace.id);
  return { title: 'AI policy', state: 'ok', policy, role_budgets: roles.states, unroled: roles.unroled, approver: routing };
}

// B1 (CEO audit F6/G5): the decision facts an owner sees are the facts the agent
// needs to present the numbered decision queue — what, how much, who it affects.
// queueApproval stores them in `facts`; rows queued before facts existed derive
// them from the record itself so a list row never arrives fact-free.
const decisionFactsOf = (a) => {
  const stored = Array.isArray(a?.facts) ? a.facts.filter((f) => typeof f === 'string' && f.trim()) : [];
  if (stored.length) return stored;
  return [
    `${a?.tool || 'tool'}${a?.action ? ` ${a.action}` : ''}`,
    a?.reason || null,
    a?.entity_ref ? `Affects ${a.entity_ref}` : null,
  ].filter(Boolean);
};
const withDecisionFacts = (a) => (a ? { ...a, decision_facts: decisionFactsOf(a) } : a);

// Phase 6.3: a custom-tool activation approval reads with its gate bundle
// attached — the summary (validate verdict, fixture counts, outcome
// state) rides the approval object so the owner decides with the
// evidence in hand. This tool serves REST and MCP identically, so the
// attachment is visible on both transports. Best-effort: a bundle-store
// hiccup never breaks the queue read.
const withGateBundles = async (workspaceId, approvals) => {
  const ids = approvals.filter((a) => a && a.tool === 'harness/custom-tools' && a.action === 'activate').map((a) => a.id);
  if (!ids.length) return approvals;
  const { bundlesForApprovals } = await import('../harness/gate-bundles.js');
  const map = await bundlesForApprovals(workspaceId, ids).catch(() => new Map());
  if (!map.size) return approvals;
  return approvals.map((a) => (map.has(a.id) ? { ...a, gate_bundle: map.get(a.id) } : a));
};

// Bulk decide (Approve all / Deny all) accepts its id list as a JSON array
// (API/MCP bodies), a comma-separated string, or a JSON-array string (form
// dispatch) — normalization to numbers happens in policy.js.
const parseBulkIds = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); if (Array.isArray(p)) return p; } catch { /* not JSON — fall through to comma split */ }
    return v.split(',');
  }
  return [];
};

async function approvalsTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['list', 'get', 'session'], 'list');
  if (refusal) return { ...refusal, title: 'AI approvals' };
  const approvalId = Number(body.approval_id || query.approval_id || 0) || null;
  // B1: the READ side (list/get) is the agent's own queue — an API key may read the
  // approvals queued in its project (project scoping is enforced below, workspace
  // scoping by the queries themselves). The DECISION side (approve/reject) stays
  // owner-session-only, exactly as before: a key can never decide its own queue.
  // approve-under-grant is the one agent decision path: it runs only under an
  // owner-created delegation grant (HARNESS_DELEGATION), and policy.js enforces
  // the grant coverage, the envelope and the Tier 3 refusal — the handler just
  // routes the click.
  const isDecision = ['approve', 'reject', 'decide-bulk'].includes(action);
  const isGrantDecision = action === 'approve-under-grant';
  if (!isOwnerRole(ctx) && (isDecision || (ctx.req?.auth?.kind !== 'api-key' && !isGrantDecision))) {
    return { ...ownerRefusal('AI approvals'), state: 'error', code: 'owner_only' };
  }
  if ((isDecision || isGrantDecision) && ctx.req.method !== 'POST') return ownerRefusal('AI approvals');
  const options = { auth: ctx.req.auth, projectId: ctx.project.id, reviewHash: body.review_hash };
  try {
    // Stage 5 (V70/V278): the queue read as a session — grouped pending items,
    // the attention budget, soon-expiring ids, each item's designed no-decision
    // path, and 7 days of outcomes. Read-only; deciding stays owner-only.
    if (action === 'session') {
      const { approvalSession } = await import('../harness/approval-session.js');
      const session = await approvalSession(ctx.workspace.id, { projectId: ctx.project.id });
      return { title: 'Approval session', state: 'ok', session };
    }
    if (action === 'approve-under-grant') {
      if (!approvalId) return { title: 'AI approvals', state: 'error', statusCode: 400, code: 'approval_id_required', message: 'approve-under-grant needs params.approval_id' };
      const { approval } = await decideApprovalUnderGrant(ctx.workspace.id, approvalId, { auth: ctx.req.auth, projectId: ctx.project.id, instructionRef: body.instruction_ref || null });
      return { title: 'Approval executed under delegation grant', state: 'ok', approval };
    }
    if (action === 'decide-bulk') {
      // Approve all / Deny all: owner session ONLY — the gate above already
      // refused every non-owner caller with owner_only (an API key lands in
      // isDecision and isOwnerRole is session-only), and policy.js refuses
      // again in decideApprovalsBulk. Delegation grants never cover bulk:
      // there is deliberately no grant branch here.
      const decision = String(body.decision || '');
      try {
        const out = await decideApprovalsBulk(ctx.workspace.id, parseBulkIds(body.approval_ids ?? body.ids ?? query.approval_ids), {
          decision, auth: ctx.req.auth, projectId: ctx.project.id, bulkRunId: body.bulk_run_id || null,
        });
        return { title: decision === 'deny' ? 'Bulk denial complete' : 'Bulk approval complete', state: 'ok', ...out };
      } catch (e) {
        const statusCode = e.code === 'owner_only' ? 403
          : ['bulk_chunk_too_large', 'bulk_ids_required', 'bulk_decision_invalid'].includes(e.code) ? 400 : 422;
        return { title: 'AI approvals', state: 'error', statusCode, code: e.code || 'bulk_failed', message: e.message };
      }
    }
    if (action === 'approve') {
      if (!approvalId) return { title: 'AI approvals', state: 'error', statusCode: 400, code: 'approval_id_required', message: 'approve needs params.approval_id' };
      const { approval } = await executeApproval(ctx.workspace.id, approvalId, options);
      return { title: 'Approval executed', state: 'ok', approval };
    }
    if (action === 'reject') {
      if (!approvalId) return { title: 'AI approvals', state: 'error', statusCode: 400, code: 'approval_id_required', message: 'reject needs params.approval_id' };
      const approval = await rejectApproval(ctx.workspace.id, approvalId, { ...options, note: body.note || '' });
      return { title: 'Approval rejected', state: 'ok', approval };
    }
    // Stage 2 (V117 remainder): "mine" — an API key reads its OWN queued items
    // only. The filter keys off the verified credential's apiKeyId and the
    // requester identity stored at queue time; a caller cannot name another
    // key's id here (there is no parameter for it).
    const mine = (body.mine === true || body.mine === 'true' || body.mine === '1' || query.mine === 'true' || query.mine === '1')
      && ctx.req?.auth?.kind === 'api-key' && ctx.req?.auth?.apiKeyId != null;
    if (approvalId) {
      const approval = await getApproval(ctx.workspace.id, approvalId);
      if (!approval || approval.project_id !== Number(ctx.project.id)) return { title: 'AI approvals', state: 'empty', statusCode: 404, message: 'No such approval in this workspace.' };
      if (mine && Number(approval.requester?.api_key_id) !== Number(ctx.req.auth.apiKeyId)) return { title: 'AI approvals', state: 'empty', statusCode: 404, message: 'No such approval in this workspace.' };
      const [withBundle] = await withGateBundles(ctx.workspace.id, [approval]);
      return { title: 'AI approval', state: 'ok', approval: withDecisionFacts(withBundle) };
    }
    const approvals = await listApprovals(ctx.workspace.id, { status: body.status || query.status || null, projectId: ctx.project.id, limit: Number(body.limit || query.limit) || 50, ...(mine ? { requesterApiKeyId: Number(ctx.req.auth.apiKeyId) } : {}) });
    return { title: 'AI approvals', state: 'ok', approvals: (await withGateBundles(ctx.workspace.id, approvals)).map(withDecisionFacts) };
  } catch (e) {
    const statusCode = e.code === 'not_found' ? 404 : e.code === 'self_approval_refused' ? 403 : e.code === 'already_decided' || e.code === 'approval_expired' ? 409 : 422;
    return { title: 'AI approvals', state: 'error', statusCode, code: e.code || 'approval_failed', message: e.message };
  }
}

if (process.env.HARNESS_POLICY === '1' || exportConfig.harness?.policy) {
  registerTool('harness/policy', policyTool);
  registerTool('harness/approvals', approvalsTool);
}

// ---- Harness Wave 5 handlers (flags HARNESS_SOPS / HARNESS_DELEGATE) ----
// SOPs: sop-list discloses metadata only; sop-get is the governed load (body +
// body-pointed references, counted). sop-propose is the durable-write gate: classified
// Tier 3 by the Wave 3 gateway, so an API key's call is QUEUED before this handler
// ever runs; the handler publishes only under the approval marker or for an owner
// session, and queues the draft itself when reached without either (gateway off) —
// an AI's draft never goes live on the AI's own write (§3.5).
// Delegation: delegate creates the bounded run; delegate-progress is the worker path
// (progress / wait / complete); delegate-evaluate is the separate read-only evaluator.
import { listSops, getSop, proposeSop, publishSop, normalizeDraft } from '../harness/sops.js';
import { createRun, getRun, listRuns, updateProgress, requestWait, evaluateRun, completeRun } from '../harness/delegation.js';
import { roleOf } from '../harness/policy.js';

const parseMaybeJson = (v) => { if (v == null || typeof v === 'object') return v; try { return JSON.parse(v); } catch { return v; } };
const actorOf = (ctx) => ({
  ...(ctx.req?.auth?.ownerGoalId ? {owner_goal_id:ctx.req.auth.ownerGoalId} : {}),
  user_id: ctx.user?.id ?? null,
  api_key_id: ctx.req?.auth?.apiKeyId ?? null,
  kind: ctx.req?.auth?.kind || null,
  session_label: ctx.req?.query?.session || ctx.req?.body?.session || null,
  role_id: roleOf(ctx.req?.auth || {}, {}),
});
const errShape = (title, e) => {
  const statusCode = e.code === 'human_takeover_active' || e.statusCode === 423 ? 423
    : e.code === 'not_found' ? 404
    : ['submission_busy','request_id_conflict','project_run_active', 'already_completed', 'evaluator_read_only'].includes(e.code) ? 409 : 422;
  return { title, state: 'error', statusCode, code: e.code || 'harness_wave5_failed', message: e.message };
};

// Harness Wave 8c: the caller's seat collection visibility, resolved from the
// credential (never the conversation). Null = no seat filtering.
const seatCollectionsOf = async (ctx, kind) => {
  try {
    if (!SEATS.seatsEnabled()) return null;
    const seat = await SEATS.seatForAuth(ctx.workspace.id, ctx.req?.auth || {});
    return SEATS.visibleCollections(seat?.profile ?? null, kind);
  } catch { return null; }
};

async function sopListTool(ctx) {
  const sops = await listSops(ctx.workspace.id, pidOf(ctx), { collections: await seatCollectionsOf(ctx, 'sop') });
  return { title: 'SOP library', state: 'ok', sops };
}
async function sopGetTool(ctx) {
  const slug = ctx.req?.query?.slug || ctx.req?.body?.slug || '';
  const collections = await seatCollectionsOf(ctx, 'sop');
  if (collections != null && !collections.includes('procedures')) {
    return { title: 'SOP', state: 'empty', statusCode: 403, message: 'No such SOP in this project.' };
  }
  const out = await getSop(ctx.workspace.id, pidOf(ctx), slug, { collections });
  if (!out) return { title: 'SOP', state: 'empty', statusCode: 404, message: 'No such SOP in this project.' };
  return { title: 'SOP', state: 'ok', sop: out.sop, references: out.references };
}
async function sopProposeTool(ctx) {
  if (ctx.req?.method !== 'POST') return { title: 'SOP proposal', state: 'error', statusCode: 400, code: 'run_required', message: 'Proposing an SOP requires run=true.' };
  const body = ctx.req?.body || {};
  const draft = normalizeDraft({
    slug: body.slug, title: body.title, description: body.description,
    body_md: body.body_md ?? body.body, references: parseMaybeJson(body.references ?? body.references_json),
  });
  const marker = ctx.req?.auth?.harnessApproval;
  const sessionOwner = ctx.req?.auth?.kind !== 'api-key' && isOwnerRole(ctx);
  try {
    if (marker || sessionOwner) {
      const sop = await publishSop(ctx.workspace.id, pidOf(ctx), draft, {
        updatedBy: marker ? `approval:${marker.id}` : `user:${ctx.user?.id}`,
        via: marker ? 'approval' : 'owner',
      });
      return { title: 'SOP published', state: 'ok', sop: { slug: sop.slug, title: sop.title, version: sop.version, status: sop.status } };
    }
    const approval = await proposeSop(ctx.workspace.id, pidOf(ctx), draft, {
      requester: { api_key_id: ctx.req?.auth?.apiKeyId ?? null, user_id: ctx.user?.id ?? null, kind: ctx.req?.auth?.kind || null },
      source: 'ai draft',
    });
    return { title: 'SOP proposal queued', state: 'queued', statusCode: 202, approval_id: approval.id, message: `Draft SOP '${draft.slug}' is queued for the owner (approval #${approval.id}); it is not live.` };
  } catch (e) {
    return errShape('SOP proposal', e);
  }
}

import { previewShiftReview, runShiftReview } from '../harness/shift-review.js';

async function shiftReviewTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['preview'], ctx.req?.method === 'POST' ? '' : 'preview');
  if (refusal) return { ...refusal, title: 'Shift review' };
  const sinceHours = Number(body.since_hours || query.since_hours) || 24;
  try {
    if (ctx.req?.method !== 'POST' || action === 'preview') {
      const { notes, ...preview } = await previewShiftReview(ctx.workspace.id, { projectId: pidOf(ctx), sinceHours });
      return { title: 'Shift review preview', state: 'ok', ...preview };
    }
    const out = await runShiftReview(ctx.workspace.id, { projectId: pidOf(ctx), sinceHours, actor: actorOf(ctx) });
    return { title: 'Shift review completed', state: 'ok', ...out };
  } catch (e) {
    return errShape('Shift review', e);
  }
}

if (process.env.HARNESS_SOPS === '1' || exportConfig.harness?.sops) {
  registerTool('harness/sop-list', sopListTool);
  registerTool('harness/sop-get', sopGetTool);
  registerTool('harness/sop-propose', sopProposeTool);
  registerTool('harness/shift-review', shiftReviewTool);
}

const capsOf = (body) => {
  const caps = {};
  for (const k of ['max_calls', 'max_wall_ms', 'max_tokens', 'max_cost_usd', 'est_cost_usd']) {
    if (body[k] != null && body[k] !== '') caps[k] = Number(body[k]);
  }
  return caps;
};

async function delegateTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['list', 'get'], '');
  if (refusal) return { ...refusal, title: 'Delegated run' };
  try {
    if (ctx.req?.method === 'POST' && (!action || action === 'create')) {
      if (!body.title && !body.goal && !body.request && !body.tasks && !body.checklist) return {title:'Delegated run',state:'error',statusCode:400,code:'request_required'};
      const run = await createRun(ctx.workspace.id, {
        requestId:body.request_id,
        projectId: pidOf(ctx),
        title: body.title || '', request: body.request || body.goal || '',
        toolFamilies: parseMaybeJson(body.tool_families) || [],
        tasks: parseMaybeJson(body.tasks ?? body.checklist),
        definitionOfDone: body.definition_of_done || null,
        caps: capsOf(body), actor: actorOf(ctx),
        sessionLabel: body.session || query.session || null,
      });
      return { title: run.replayed ? 'Existing delegated run' : 'Delegated run created', state: 'ok', run };
    }
    const runId = Number(body.run_id || query.run_id || 0) || null;
    if (runId) {
      const run = await getRun(ctx.workspace.id, runId, pidOf(ctx));
      if (!run) return { title: 'Delegated run', state: 'empty', statusCode: 404, message: 'No such delegated run in this workspace.' };
      return { title: 'Delegated run', state: 'ok', run };
    }
    const runs = await listRuns(ctx.workspace.id, { projectId: pidOf(ctx), limit: 50 });
    return { title: 'Delegated runs', state: 'ok', runs };
  } catch (e) {
    return errShape('Delegated run', e);
  }
}

async function delegateProgressTool(ctx) {
  const body = ctx.req?.body || {};
  const { action, refusal } = readOrPostAction(ctx, ['get', 'status'], ctx.req?.method === 'POST' ? 'progress' : 'get');
  if (refusal) return { ...refusal, title: 'Delegated run progress' };
  const runId = Number(body.run_id || ctx.req?.query?.run_id || 0) || null;
  const actor = actorOf(ctx);
  try {
    if (ctx.req?.method !== 'POST' || action === 'get' || action === 'status') {
      const run = await getRun(ctx.workspace.id, runId, pidOf(ctx));
      if (!run) return {title:'Delegated run',state:'empty',statusCode:404,message:'No such delegated run in this project.'};
      return {title:'Delegated run progress',state:'ok',run};
    }
    if (action === 'wait') {
      const run = await requestWait(ctx.workspace.id, runId, { projectId:pidOf(ctx), seconds: Number(body.seconds), reason: body.reason || '', actor });
      return { title: 'Delegated run waiting', state: 'ok', run };
    }
    if (action === 'complete') {
      const run = await completeRun(ctx.workspace.id, runId, { projectId:pidOf(ctx), summary: body.summary || '', actor });
      if (run.status === 'reported') return {title:'Checklist reported by caller',state:'reported',message:'The business outcome has not been independently verified.',run};
      return { title: 'Delegated run completed', state: 'ok', run };
    }
    const run = await updateProgress(ctx.workspace.id, runId, {
      projectId:pidOf(ctx), itemId: body.item_id ? Number(body.item_id) : null,
      ordinal: body.ordinal != null && body.ordinal !== '' ? Number(body.ordinal) : null,
      status: body.status || 'in_progress',
      note: body.note, evidence: parseMaybeJson(body.evidence ?? body.evidence_json), actor,
    });
    return { title: 'Delegated run progress', state: 'ok', run };
  } catch (e) {
    return errShape('Delegated run progress', e);
  }
}

async function delegateEvaluateTool(ctx) {
  const body = ctx.req?.body || {};
  try {
    if (ctx.req?.method !== 'POST') return {title:'Delegated run evaluation',state:'error',statusCode:400,code:'run_required'};
    const { run, verdict, checks } = await evaluateRun(ctx.workspace.id, Number(body.run_id || 0) || null, { projectId:pidOf(ctx), actor: actorOf(ctx), note: body.note || '' });
    return { title: 'Delegated run evaluation', state: 'ok', run, verdict, checks };
  } catch (e) {
    return errShape('Delegated run evaluation', e);
  }
}

if (process.env.HARNESS_DELEGATE === '1' || exportConfig.harness?.delegate) {
  registerTool('harness/delegate', delegateTool);
  registerTool('harness/delegate-progress', delegateProgressTool);
  registerTool('harness/delegate-evaluate', delegateEvaluateTool);
}

// ---- Harness Wave 6 handlers (flag HARNESS_BRAIN) ----
// The Brain (§3.9): brain-search / brain-get are Tier 0 reads of the workspace's own
// knowledge, every chunk carrying provenance. brain-ingest is Tier 2 inside a run
// envelope (the gateway escalates it to Tier 3 without one) and returns the manifest
// before anything runs. brain-connect is Tier 3 — connecting a source is the owner's
// consent act, so the handler runs only for an owner session or under the approval
// marker; the same dual path as sop-propose guards brain-constitution's apply.
// brain-learn files drafts in the approval queue via the SOP proposal path; nothing
// from /learn or a seed proposal is live on the AI's own write.
import * as BRAIN_SOURCES from '../harness/brain/sources.js';
import * as BRAIN_INGEST from '../harness/brain/ingest.js';
import * as BRAIN_SEARCH from '../harness/brain/search.js';
import * as BRAIN_LEARN from '../harness/brain/learn.js';
import * as BRAIN_CONST from '../harness/brain/constitution-proposal.js';
import * as BRAIN_VAULT from '../harness/brain/vault.js';
import * as BRAIN_VAULT_SYNC from '../harness/brain/vault-sync.js';
import * as BRAIN_VAULT_CONFLICTS from '../harness/brain/vault-conflicts.js';
import { consumeRateLimit } from '../security.js';

async function brainSearchTool(ctx) {
  const query = ctx.req?.query?.query || ctx.req?.query?.q || ctx.req?.body?.query || '';
  const results = await BRAIN_SEARCH.searchBrain(ctx.workspace.id, {
    projectId: pidOf(ctx), query,
    collection: ctx.req?.query?.collection || ctx.req?.body?.collection || null,
    limit: Number(ctx.req?.query?.limit || ctx.req?.body?.limit) || 10,
    collections: await seatCollectionsOf(ctx, 'brain'),
  });
  return { title: 'Brain search', state: 'ok', query, results };
}

async function brainGetTool(ctx) {
  const id = Number(ctx.req?.query?.document_id || ctx.req?.query?.id || ctx.req?.body?.document_id || ctx.req?.body?.id || 0) || null;
  const collections = await seatCollectionsOf(ctx, 'brain');
  if (id && collections != null) {
    const visibleDoc = await BRAIN_SEARCH.getBrainDocument(ctx.workspace.id, { projectId: pidOf(ctx), id });
    if (visibleDoc && !collections.includes(visibleDoc.collection)) {
      return { title: 'Brain document', state: 'empty', statusCode: 403, message: 'No such Brain document in this workspace.' };
    }
  }
  const doc = id ? await BRAIN_SEARCH.getBrainDocument(ctx.workspace.id, { projectId: pidOf(ctx), id, collections }) : null;
  if (!doc) return { title: 'Brain document', state: 'empty', statusCode: 404, message: 'No such Brain document in this workspace.' };
  return { title: 'Brain document', state: 'ok', document: doc };
}

async function brainIngestTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['manifest'], 'manifest');
  if (refusal) return { ...refusal, title: 'Brain ingest' };
  // Dispatch flattens args through toQuery (src/api/tools.js): boolean
  // confirm:true arrives here as the string '1' in BOTH body and query, so
  // the dispatcher's shapes are part of the contract — accept '1' alongside
  // true / 'true'. (Without this, every API/MCP ingest run refused 422
  // confirm_required even after the owner approved it.)
  const confirmOk = () => body.confirm === true || body.confirm === '1' || body.confirm === 'true' || query.confirm === 'true' || query.confirm === '1';
  const confirmRefusal = { title: 'Brain ingest', state: 'error', statusCode: 422, code: 'confirm_required', message: 'Ingest execution requires confirm=true after the manifest has been shown.' };
  // Resume a paused ingest job from its saved cursor (the pipeline's
  // resumeIngest previously had no caller). Same classification as run —
  // Tier 2 inside a run envelope, escalated to Tier 3 without one — and the
  // same confirm gate: the gateway queues it before this handler ever runs.
  if (action === 'resume') {
    const jobId = Number(body.job_id || query.job_id || body.params?.job_id || query.params?.job_id || 0) || null;
    if (!jobId) return { title: 'Brain ingest', state: 'error', statusCode: 400, code: 'job_id_required', message: 'brain-ingest action=resume needs params.job_id' };
    if (!confirmOk()) return confirmRefusal;
    try {
      const existing = await BRAIN_INGEST.getIngestJob(ctx.workspace.id, jobId);
      if (!existing || existing.project_id !== pidOf(ctx)) {
        return { title: 'Brain ingest', state: 'empty', statusCode: 404, message: 'No such Brain ingest job in this project.' };
      }
      const job = await BRAIN_INGEST.resumeIngest(ctx.workspace.id, jobId, { actor: actorOf(ctx) });
      return { title: 'Brain ingest resumed', state: 'ok', job };
    } catch (e) {
      return errShape('Brain ingest', e);
    }
  }
  const sourceId = Number(body.source_id || query.source_id || 0) || null;
  if (!sourceId) return { title: 'Brain ingest', state: 'error', statusCode: 400, code: 'source_id_required', message: 'brain-ingest needs params.source_id' };
  try {
    if (action !== 'run') {
      const manifest = await BRAIN_INGEST.buildManifest(ctx.workspace.id, sourceId, { projectId: pidOf(ctx) });
      return { title: 'Brain ingest manifest', state: 'ok', manifest, message: 'Nothing has run. Re-call with action=run and confirm=true inside a run envelope to start the ingest.' };
    }
    if (!confirmOk()) return confirmRefusal;
    const job = await BRAIN_INGEST.startIngest(ctx.workspace.id, {
      projectId: pidOf(ctx), sourceId,
      actor: actorOf(ctx), envelopeId: body.envelope_id ? Number(body.envelope_id) : null,
    });
    return { title: 'Brain ingest started', state: 'ok', job };
  } catch (e) {
    return errShape('Brain ingest', e);
  }
}

async function brainConnectTool(ctx) {
  if (ctx.req?.method !== 'POST') return { title: 'Brain connect', state: 'error', statusCode: 400, code: 'run_required', message: 'Connecting a Brain source requires run=true.' };
  const body = ctx.req?.body || {};
  const marker = ctx.req?.auth?.harnessApproval;
  const sessionOwner = ctx.req?.auth?.kind !== 'api-key' && isOwnerRole(ctx);
  if (!marker && !sessionOwner) {
    // Unreachable while the gateway is on (Tier 3 queues first); the hard stop keeps
    // this handler from ever becoming a connect path for a bare key on its own.
    return { title: 'Brain connect', state: 'error', statusCode: 403, code: 'owner_approval_required', message: 'Connecting a Brain source is the owner\u2019s consent act (Tier 3); an API key cannot connect one directly.' };
  }
  try {
    const source = await BRAIN_SOURCES.connectSource(ctx.workspace.id, {
      projectId: pidOf(ctx), type: body.type, name: body.name || '',
      scope: parseMaybeJson(body.scope) || {}, mode: body.mode || 'snapshot',
      onRevoke: body.on_revoke || 'retain',
      credential: parseMaybeJson(body.credential) || null,
      consentBy: { user_id: ctx.user?.id ?? null, via: marker ? `approval:${marker.id}` : 'owner session' },
    });
    return { title: 'Brain source connected', state: 'ok', source };
  } catch (e) {
    return errShape('Brain connect', e);
  }
}

async function brainManageTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['status'], 'status');
  if (refusal) return { ...refusal, title: 'Brain' };
  try {
    if (action === 'pin') {
      if (!isOwnerRole(ctx)) return ownerRefusal('Brain');
      const doc = await BRAIN_SEARCH.pinDocument(ctx.workspace.id, Number(body.document_id || query.document_id || 0), { projectId: pidOf(ctx), by: { user_id: ctx.user?.id ?? null } });
      if (!doc) return { title: 'Brain', state: 'empty', statusCode: 404, message: 'No such Brain document in this workspace.' };
      return { title: 'Brain — pinned authoritative', state: 'ok', document: { id: doc.id, title: doc.title, pinned: doc.pinned } };
    }
    if (action === 'revoke') {
      if (!isOwnerRole(ctx)) return ownerRefusal('Brain');
      const source = await BRAIN_SOURCES.revokeSource(ctx.workspace.id, Number(body.source_id || query.source_id || 0), { projectId: pidOf(ctx), by: { user_id: ctx.user?.id ?? null } });
      if (!source) return { title: 'Brain', state: 'empty', statusCode: 404, message: 'No such Brain source in this workspace.' };
      return { title: 'Brain — source revoked', state: 'ok', source };
    }
    if (action === 'reconcile') {
      // Approval replay re-enters with the server-built harnessApproval marker and an
      // api-key actor; humanOwner() is false by design in both cases, so a bare
      // isOwnerRole check made reconcile unexecutable through the queue (the second
      // link in approval #250's silent failure). Mirror brainConnectTool: a direct
      // owner session OR the approval marker authorizes; a bare key on its own never
      // reaches here (Tier 3 queues first).
      const marker = ctx.req?.auth?.harnessApproval;
      const sessionOwner = ctx.req?.auth?.kind !== 'api-key' && isOwnerRole(ctx);
      if (!marker && !sessionOwner) return ownerRefusal('Brain');
      const jobId = Number(body.ingest_job_id || query.ingest_job_id || 0);
      if (!jobId) return { title: 'Brain', state: 'error', statusCode: 400, code: 'ingest_job_id_required', message: 'brain action=reconcile needs params.ingest_job_id' };
      const out = await BRAIN_INGEST.reconcileIngestJob(ctx.workspace.id, jobId);
      return { title: 'Brain — ingest job reconciled to Brain ground truth', state: 'ok', reconciled: out.reconciled, previous: out.previous || null, job: { id: out.job.id, status: out.job.status, counts: out.job.counts, document_ids: out.job.document_ids } };
    }
    const status = await BRAIN_SEARCH.brainStatus(ctx.workspace.id, { projectId: pidOf(ctx) });
    const collisions = await BRAIN_SEARCH.listCollisions(ctx.workspace.id, { projectId: pidOf(ctx), status: 'open' });
    return { title: 'Brain', state: 'ok', status, collisions };
  } catch (e) {
    return errShape('Brain', e);
  }
}

async function brainLearnTool(ctx) {
  if (ctx.req?.method !== 'POST') return { title: '/learn', state: 'error', statusCode: 400, code: 'run_required', message: '/learn requires run=true.' };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const action = String(body.action || query.action || 'document');
  const requester = { api_key_id: ctx.req?.auth?.apiKeyId ?? null, user_id: ctx.user?.id ?? null, kind: ctx.req?.auth?.kind || null };
  try {
    if (action === 'video') {
      const { approval, draft } = await BRAIN_LEARN.learnFromVideo(ctx.workspace.id, pidOf(ctx), {
        title: body.title || query.title || 'Video procedure', video_ref: body.video_ref || query.video_ref || '',
        source_id: body.source_id ? Number(body.source_id) : null,
      }, { requester });
      return { title: '/learn — draft filed', state: 'queued', statusCode: 202, approval_id: approval.id, draft: { slug: draft.slug, title: draft.title }, message: `Draft procedure '${draft.slug}' is queued for the owner (approval #${approval.id}); it is not live.` };
    }
    const documentId = Number(body.document_id || query.document_id || 0) || null;
    if (!documentId) return { title: '/learn', state: 'error', statusCode: 400, code: 'document_id_required', message: '/learn action=document needs params.document_id' };
    const { approval, draft } = await BRAIN_LEARN.learnFromDocument(ctx.workspace.id, pidOf(ctx), documentId, { requester });
    return { title: '/learn — draft filed', state: 'queued', statusCode: 202, approval_id: approval.id, draft: { slug: draft.slug, title: draft.title }, message: `Draft procedure '${draft.slug}' is queued for the owner (approval #${approval.id}); it is not live.` };
  } catch (e) {
    return errShape('/learn', e);
  }
}

async function brainConstitutionTool(ctx) {
  if (ctx.req?.method !== 'POST') return { title: 'Brain constitution seed', state: 'error', statusCode: 400, code: 'run_required', message: 'Seeding the constitution requires run=true.' };
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const action = String(body.action || query.action || 'propose');
  const marker = ctx.req?.auth?.harnessApproval;
  const sessionOwner = ctx.req?.auth?.kind !== 'api-key' && isOwnerRole(ctx);
  try {
    if (action === 'apply') {
      if (!marker && !sessionOwner) {
        return { title: 'Brain constitution seed', state: 'error', statusCode: 403, code: 'owner_approval_required', message: 'A constitution seed applies only on the owner\u2019s confirmation.' };
      }
      const record = parseMaybeJson(body.record ?? body.params?.record);
      if (!record) return { title: 'Brain constitution seed', state: 'error', statusCode: 400, code: 'record_required', message: 'apply needs the seeded record from the proposal' };
      const saved = await BRAIN_CONST.applyConstitutionSeed(ctx.workspace.id, pidOf(ctx), record, { userId: ctx.user?.id ?? null });
      return { title: 'Constitution seeded from the Brain', state: 'ok', constitution_version: saved.version };
    }
    const documentId = Number(body.document_id || query.document_id || body.params?.document_id || 0) || null;
    if (!documentId) return { title: 'Brain constitution seed', state: 'error', statusCode: 400, code: 'document_id_required', message: 'propose needs params.document_id' };
    const { approval, anchors } = await BRAIN_CONST.proposeConstitutionFromDocument(ctx.workspace.id, pidOf(ctx), documentId, {
      requester: { api_key_id: ctx.req?.auth?.apiKeyId ?? null, user_id: ctx.user?.id ?? null, kind: ctx.req?.auth?.kind || null },
    });
    return { title: 'Constitution seed proposed', state: 'queued', statusCode: 202, approval_id: approval.id, anchors, message: `The seed is queued for the owner (approval #${approval.id}); the live constitution is untouched.` };
  } catch (e) {
    return errShape('Brain constitution seed', e);
  }
}

if (process.env.HARNESS_BRAIN === '1' || exportConfig.harness?.brain) {
  registerTool('harness/brain-search', brainSearchTool);
  registerTool('harness/brain-get', brainGetTool);
  registerTool('harness/brain-ingest', brainIngestTool);
  registerTool('harness/brain-connect', brainConnectTool);
  registerTool('harness/brain', brainManageTool);
  registerTool('harness/brain-learn', brainLearnTool);
  registerTool('harness/brain-constitution', brainConstitutionTool);
}

// Brain Vault Sync (flag BRAIN_VAULT_SYNC, default off; needs
// HARNESS_BRAIN): the per-project vault sync endpoint. A device pulls its
// workspace's Brain as .md files + a hash manifest (src/harness/brain/
// vault.js). Read-class (Tier 1 in src/harness/policy.js): the dispatcher
// has already resolved the call to the key's own workspace and ONE project
// (pidOf(ctx)) — a foreign project id 404s in dispatch before this handler
// runs, and the vault query is workspace+project scoped besides, so a pull
// can only ever carry the resolved project's current documents. Actions:
//   manifest (default read) — the hash manifest only, no file bodies;
//   pull (read) — manifest + every file's content, rate-limited;
//   materialize (run) — write the vault to disk server-side, return the
//     manifest. Pull + materialize share the Starter Brain Report rate
//     precedent: 10/day/workspace (the manifest stays unrated — it is the
//     cheap check a device polls before deciding to pull).
// Phase 2 (vault-sync.js) adds the device side and two-way sync:
//   sync (read) — delta pull: the device presents the manifest entries it
//     holds (`known`); only the files whose hash moved transfer, plus the
//     new manifest and the paths to delete. Shares the pull rate bucket.
//   push (run, Tier 2 bounded mutation) — device-edited files land as new
//     document versions when their base hash still matches the server; a
//     stale base is a CONFLICT, surfaced with both sides' hashes, and the
//     server copy is never overwritten. Rate-limited like the pull.
async function brainVaultTool(ctx) {
  const { action, refusal } = readOrPostAction(ctx, ['manifest', 'pull', 'sync', 'conflicts'], 'manifest');
  if (refusal) return { ...refusal, title: 'Brain vault' };
  try {
    const collections = await seatCollectionsOf(ctx, 'brain');
    if (action === 'conflicts') {
      const conflicts = await BRAIN_VAULT_CONFLICTS.listConflicts(ctx.workspace.id, { projectId: pidOf(ctx) });
      return { title: 'Brain vault conflicts', state: 'ok', conflicts, open_count: conflicts.length };
    }
    if (action === 'resolve-conflict') {
      const body = ctx.req?.body || {}; const query = ctx.req?.query || {};
      const conflictId = Number(body.conflict_id || query.conflict_id || body.params?.conflict_id || 0) || null;
      const resolutionRaw = String(body.resolution || query.resolution || '');
      const resolution = resolutionRaw === 'keep_device' ? 'keep_device' : resolutionRaw === 'keep_server' ? 'keep_server' : null;
      if (!conflictId) return { title: 'Brain vault', state: 'error', statusCode: 400, code: 'conflict_id_required', message: 'resolve-conflict needs params.conflict_id' };
      if (!resolution) return { title: 'Brain vault', state: 'error', statusCode: 400, code: 'resolution_required', message: 'resolve-conflict needs resolution=keep_server or keep_device' };
      const out = await BRAIN_VAULT_CONFLICTS.resolveConflict(ctx.workspace.id, conflictId, { projectId: pidOf(ctx), resolution, resolvedBy: ctx.user?.id ? `user:${ctx.user.id}` : 'vault-sync' });
      if (!out) return { title: 'Brain vault', state: 'empty', statusCode: 404, message: 'No such vault conflict in this project.' };
      return { title: 'Brain vault conflict resolution', state: 'ok', ...out };
    }
    if (action === 'manifest') {
      const { manifest } = await BRAIN_VAULT.buildVault(ctx.workspace.id, { projectId: pidOf(ctx), collections });
      return { title: 'Brain vault manifest', state: 'ok', manifest };
    }
    if (action === 'push') {
      if (!(await consumeRateLimit(`brain-vault-push:${Number(ctx.workspace.id)}`, { limit: BRAIN_VAULT_SYNC.BRAIN_VAULT_PUSH_DAILY_LIMIT, seconds: BRAIN_VAULT.BRAIN_VAULT_RATE_WINDOW_SECONDS })))
        return { title: 'Brain vault', state: 'error', statusCode: 429, code: 'rate_limited', message: `Brain vault push is limited to ${BRAIN_VAULT_SYNC.BRAIN_VAULT_PUSH_DAILY_LIMIT} per day for this workspace.` };
      const files = parseMaybeJson(ctx.req?.body?.files ?? ctx.req?.body?.params?.files ?? ctx.req?.query?.files);
      if (!Array.isArray(files) || !files.length)
        return { title: 'Brain vault', state: 'error', statusCode: 400, code: 'files_required', message: 'Push needs at least one file: [{ path, content, base_content_hash }]. Nothing was written.' };
      const out = await BRAIN_VAULT_SYNC.pushDocuments(ctx.workspace.id, { projectId: pidOf(ctx), collections, files, updatedBy: 'vault-sync' });
      // G-17: persist every conflict (with its pushed body) in the inbox —
      // the push response alone is not a durable record.
      if (out.conflicts?.length) await BRAIN_VAULT_CONFLICTS.recordConflicts(ctx.workspace.id, { projectId: pidOf(ctx), conflicts: out.conflicts, files });
      return { title: 'Brain vault push', state: 'ok', ...out };
    }
    if (action === 'pull' || action === 'materialize' || action === 'sync') {
      if (!(await consumeRateLimit(`brain-vault-sync:${Number(ctx.workspace.id)}`, { limit: BRAIN_VAULT.BRAIN_VAULT_PULL_DAILY_LIMIT, seconds: BRAIN_VAULT.BRAIN_VAULT_RATE_WINDOW_SECONDS })))
        return { title: 'Brain vault', state: 'error', statusCode: 429, code: 'rate_limited', message: `Brain vault pull is limited to ${BRAIN_VAULT.BRAIN_VAULT_PULL_DAILY_LIMIT} per day for this workspace.` };
      if (action === 'pull') {
        const { manifest, files } = await BRAIN_VAULT.buildVault(ctx.workspace.id, { projectId: pidOf(ctx), collections });
        return { title: 'Brain vault pull', state: 'ok', manifest, files: files.map((f) => ({ path: f.path, sha256: f.sha256, content: f.content })) };
      }
      if (action === 'sync') {
        const known = parseMaybeJson(ctx.req?.body?.known ?? ctx.req?.body?.params?.known ?? ctx.req?.query?.known);
        const { manifest, files, deleted, unchanged_count } = await BRAIN_VAULT_SYNC.deltaPull(ctx.workspace.id, { projectId: pidOf(ctx), collections, known: Array.isArray(known) ? known : [] });
        return { title: 'Brain vault sync', state: 'ok', manifest, files: files.map((f) => ({ path: f.path, sha256: f.sha256, content: f.content })), deleted, unchanged_count };
      }
      const { manifest } = await BRAIN_VAULT.materializeVault(ctx.workspace.id, { projectId: pidOf(ctx), collections });
      return { title: 'Brain vault materialized', state: 'ok', manifest, location: `brain-vault/${Number(ctx.workspace.id)}/${pidOf(ctx)}` };
    }
    return { title: 'Brain vault', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown brain-vault action '${action}'. Use manifest, pull, sync, push, materialize, conflicts or resolve-conflict.` };
  } catch (e) {
    return errShape('Brain vault', e);
  }
}

if ((process.env.HARNESS_BRAIN === '1' || exportConfig.harness?.brain) && exportConfig.brainVaultSync) {
  registerTool('harness/brain-vault', brainVaultTool);
}

// Drafting is distinct from acting. Only the dispatcher's claimed
// owner decision can activate an immutable version.
import * as CT8 from '../harness/custom-tools.js';
import * as PKG8 from '../harness/packaging-io.js'; // Harness Wave 8d (rides HARNESS_CUSTOM_TOOLS)
import * as RUN8 from '../harness/custom-tools-run.js'; // Phase 6.2: the draft test-run executor
import * as GB from '../harness/gate-bundles.js'; // Phase 6.3: gate bundles + the activation loop

const ctErr = (title, e) => {
  if (!/^[a-z_]+$/.test(e.code || '')) return {title,state:'error',statusCode:500,message:'Custom tool operation failed.'};
  const statusCode = e.code === 'not_found' ? 404
    : e.code === 'self_approval_refused' || e.code === 'authoring_not_granted' ? 403
    : ['slug_taken', 'already_active', 'not_active', 'not_paused', 'no_active_version'].includes(e.code) ? 409 : 422;
  return { title, state: 'error', statusCode, code: e.code || 'custom_tool_failed', message: e.message, ...(e.errors ? { errors: e.errors } : {}) };
};

async function customToolsTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['validate', 'package-export', 'package-preview', 'bundles'], '');
  if (refusal) return { ...refusal, title: 'Custom tools' };
  const field = (k) => body[k] ?? query[k];
  const toolId = Number(field('tool_id') || 0) || null;
  const versionId = Number(field('version_id') || 0) || null;
  const isKey = ctx.req?.auth?.kind === 'api-key';
  const ownerAdmin = !isKey && isOwnerRole(ctx);
  // Phase 6.2: `via` rides the author so every version records the transport
  // it was authored through (migration 928's created_via) — from the
  // server-side auth, never from a request field.
  const author = { user_id: isKey ? null : ctx.user?.id ?? null, api_key_id: ctx.req?.auth?.apiKeyId ?? null, via: ctx.req?.auth?.via ?? null };
  if (!ownerAdmin && ['pause','resume','rollback','kill','kill-all','grant','revoke-grant','set-secret'].includes(action)) {
    return {state:'error',statusCode:403,code:'owner_only',message:'A direct owner session is required.'};
  }
  const defFromFields = () => ({
    kind: field('kind') === 'code' ? 'code' : 'endpoint',
    slug: field('slug'), title: field('title'), description: field('description'),
    endpoint: parseMaybeJson(field('endpoint')), code: parseMaybeJson(field('code')), input_schema: parseMaybeJson(field('input_schema')),
    flags: parseMaybeJson(field('flags')), declared_class: field('declared_class'),
    timeout_ms: field('timeout_ms') != null && field('timeout_ms') !== '' ? Number(field('timeout_ms')) : null,
  });
  try {
    if (!action) {
      if (toolId) {
        const tool = await CT8.getTool(ctx.workspace.id, toolId);
        if (!tool) return { title: 'Custom tool', state: 'empty', statusCode: 404, message: 'No such custom tool in this workspace.' };
        return { title: 'Custom tool', state: 'ok', tool };
      }
      const tools = await CT8.listTools(ctx.workspace.id);
      return {
        title: 'Custom tools', state: 'ok', tools,
        ...(ownerAdmin ? { authoring_grants: await CT8.listGrants(ctx.workspace.id), secret_refs: (await CT8.listSecretNames(ctx.workspace.id)).map((s) => s.name) } : {}),
      };
    }
    if (action === 'validate') {
      const { errors } = CT8.validateDefinition(defFromFields());
      return { title: 'Custom tool validation', state: errors.length ? 'error' : 'ok', statusCode: errors.length ? 422 : 200, valid: !errors.length, errors };
    }
    // ---- Harness Wave 8d: packaging hooks. Export/preview are reads in the
    // same shape as the list read above (definitions carry secret references,
    // never values); import is an authoring-class write whose products are
    // inert drafts — activation stays the Tier 3 path below.
    if (action === 'package-export' || action === 'package-preview') {
      const opts = {
        toolIds: parseMaybeJson(field('tool_ids')) || null,
        includeSeats: !(field('include_seats') === '0' || field('include_seats') === 0 || field('include_seats') === false),
      };
      if (action === 'package-export') {
        const bundle = await PKG8.buildExport(ctx.workspace.id, opts);
        return { title: 'Harness package export', state: 'ok', bundle };
      }
      const preview = await PKG8.previewExport(ctx.workspace.id, opts);
      return { title: 'Harness package preview', state: 'ok', preview };
    }
    if (action === 'package-import') {
      const allowed = isKey || await CT8.canAuthor(ctx.workspace.id, { user: ctx.user });
      if (!allowed) {
        return { title: 'Harness package import', state: 'error', statusCode: 403, code: 'authoring_not_granted', message: 'Importing a package drafts tools in this workspace — that is authoring work (owner/admin, or a member with a per-seat authoring grant). Imported tools land as drafts; activation is the real gate.' };
      }
      const bundleIn = parseMaybeJson(field('bundle'));
      if (!bundleIn) return { title: 'Harness package import', state: 'error', statusCode: 400, code: 'bundle_required', message: 'package-import needs params.bundle (the package JSON from package-export)' };
      const imported = await PKG8.importPackage(ctx.workspace.id, bundleIn, { ...author, kind: ctx.req?.auth?.kind || null });
      return { title: 'Harness package imported', state: 'ok', imported };
    }
    if (action === 'define' || action === 'update') {
      const allowed = isKey || await CT8.canAuthor(ctx.workspace.id, { user: ctx.user });
      if (!allowed) {
        return { title: 'Custom tools', state: 'error', statusCode: 403, code: 'authoring_not_granted', message: 'Authoring custom tools is owner/admin work, or a member\u2019s with a per-seat authoring grant. Drafts are inert either way — activation is the real gate.' };
      }
      if (action === 'define') {
        const tool = await CT8.createTool(ctx.workspace.id, defFromFields(), author);
        return { title: 'Custom tool drafted', state: 'ok', tool };
      }
      if (!toolId) return { title: 'Custom tools', state: 'error', statusCode: 400, code: 'tool_id_required', message: 'update needs params.tool_id' };
      const { tool, version, unchanged } = await CT8.createVersion(ctx.workspace.id, toolId, defFromFields(), author);
      return { title: 'Custom tool version drafted', state: 'ok', tool, version, unchanged };
    }
    // ---- Phase 6.2: sandbox draft test-runs. A DRAFT version executes on
    // fixture input inside THIS call's project (the dispatcher has already
    // resolved — and, for a confined key, confined — the project), and the
    // outcome records on the version. Drafts only: an approved version is
    // called through its own tool, never re-tested here; a non-draft target
    // refuses before anything executes and records nothing. The executor
    // reserves no spend, writes no usage/health rows and cannot activate
    // anything — the test_runs row written here is its only trace.
    if (action === 'test-run') {
      const allowed = isKey || await CT8.canAuthor(ctx.workspace.id, { user: ctx.user });
      if (!allowed) {
        return { title: 'Custom tool test run', state: 'error', statusCode: 403, code: 'authoring_not_granted', message: 'Test-running a draft is authoring work (owner/admin, or a member with a per-seat authoring grant).' };
      }
      if (!toolId) return { title: 'Custom tool test run', state: 'error', statusCode: 400, code: 'tool_id_required', message: 'test-run needs params.tool_id' };
      const target = await CT8.getVersionRow(ctx.workspace.id, toolId, versionId);
      if (!target) return { title: 'Custom tool test run', state: 'empty', statusCode: 404, message: 'No such custom tool version in this workspace.' };
      if (target.version.status !== 'draft') {
        return { title: 'Custom tool test run', state: 'error', statusCode: 409, code: 'not_a_draft', message: `version ${target.version.version_num} of custom/${target.tool.slug} is ${target.version.status} — test-run executes draft versions only; an approved version is called as its own tool.` };
      }
      const input = parseMaybeJson(field('input'));
      if (input != null && (typeof input !== 'object' || Array.isArray(input))) {
        return { title: 'Custom tool test run', state: 'error', statusCode: 400, code: 'invalid_args', message: 'test-run params.input must be a JSON object of fixture arguments' };
      }
      const outcome = await RUN8.executeDraftTestRun({
        workspaceId: ctx.workspace.id, projectId: ctx.project?.id ?? null,
        tool: target.tool, version: target.version, args: input || {},
        actor: { user_id: ctx.user?.id ?? null, api_key_id: ctx.req?.auth?.apiKeyId ?? null },
      });
      const record = await CT8.recordTestRun(ctx.workspace.id, {
        projectId: ctx.project?.id ?? null, toolId: target.tool.id, versionId: target.version.id,
        actorUserId: isKey ? null : ctx.user?.id ?? null, actorApiKeyId: ctx.req?.auth?.apiKeyId ?? null,
        via: ctx.req?.auth?.via ?? null, sessionLabel: field('session') || field('session_label') || null,
        input: input || {}, state: outcome.state, code: outcome.code || null,
        output: outcome.result ?? null, logs: Array.isArray(outcome.logs) ? outcome.logs.join('\n') : outcome.logs || null,
        durationMs: outcome.duration_ms ?? null,
      });
      return {
        title: 'Custom tool test run', state: outcome.state, statusCode: outcome.statusCode || (outcome.state === 'ok' ? 200 : 422),
        ...(outcome.code ? { code: outcome.code } : {}), ...(outcome.message ? { message: outcome.message } : {}),
        test_run: { ...record, result: outcome.result ?? null },
      };
    }
    // ---- Phase 6.3: gate bundles + the activation loop. `bundle` assembles
    // the evidence object for a DRAFT version (validate output + the
    // version's recorded test-runs + a diff), attached to a factory work
    // item; queueing the activation auto-attaches the newest open bundle
    // to the approval, and `bundle-attach` is the explicit pairing (the
    // pairing is validated — a bundle never rides another tool's gate).
    // `file-outcome` closes the loop after activation: the smoke outcome
    // is read from the work log, not taken on the filer's word. None of
    // these activates, decides or spends — they are Tier 2 evidence work,
    // gated like authoring (a key, or a session with authoring rights).
    if (action === 'bundle' || action === 'bundle-attach' || action === 'file-outcome') {
      const allowed = isKey || await CT8.canAuthor(ctx.workspace.id, { user: ctx.user });
      if (!allowed) {
        return { title: 'Gate bundle', state: 'error', statusCode: 403, code: 'authoring_not_granted', message: 'Gate bundles are authoring work (owner/admin, or a member with a per-seat authoring grant).' };
      }
      const gbErr = (e) => {
        const statusCode = e.code === 'not_found' || e.code === 'work_item_not_found' ? 404
          : ['not_a_draft', 'bundle_approval_mismatch', 'bundle_already_attached', 'approval_not_pending', 'bundle_not_attached', 'not_activated', 'version_not_active'].includes(e.code) ? 409
          : e.code === 'factory_store_unavailable' ? 503 : 422;
        return { title: 'Gate bundle', state: 'error', statusCode, code: e.code || 'gate_bundle_failed', message: e.message };
      };
      const gbActor = {
        user_id: isKey ? null : ctx.user?.id ?? null, api_key_id: ctx.req?.auth?.apiKeyId ?? null,
        via: ctx.req?.auth?.via ?? null, session_label: field('session') || field('session_label') || null,
      };
      try {
        if (action === 'bundle') {
          if (!toolId) return { title: 'Gate bundle', state: 'error', statusCode: 400, code: 'tool_id_required', message: 'bundle needs params.tool_id' };
          const bundle = await GB.buildBundle(ctx.workspace.id, {
            projectId: ctx.project?.id ?? null, toolId, versionId,
            itemId: Number(field('item_id') || 0) || null, actor: gbActor,
          });
          return { title: 'Gate bundle assembled', state: 'ok', bundle };
        }
        const bundleId = Number(field('bundle_id') || 0) || null;
        if (!bundleId) return { title: 'Gate bundle', state: 'error', statusCode: 400, code: 'bundle_id_required', message: `${action} needs params.bundle_id` };
        if (action === 'bundle-attach') {
          const attachTo = Number(field('approval_id') || 0) || null;
          if (!attachTo) return { title: 'Gate bundle', state: 'error', statusCode: 400, code: 'approval_id_required', message: 'bundle-attach needs params.approval_id' };
          const bundle = await GB.attachBundle(ctx.workspace.id, bundleId, attachTo);
          return { title: 'Gate bundle attached', state: 'ok', bundle };
        }
        const bundle = await GB.fileOutcome(ctx.workspace.id, bundleId, { actor: gbActor, note: field('note') || null });
        return { title: 'Activation outcome filed', state: 'ok', bundle };
      } catch (e) {
        return gbErr(e);
      }
    }
    if (action === 'bundles') {
      const bundleId = Number(field('bundle_id') || 0) || null;
      if (bundleId) {
        const bundle = await GB.getBundle(ctx.workspace.id, bundleId);
        if (!bundle) return { title: 'Gate bundle', state: 'empty', statusCode: 404, message: 'No such gate bundle in this workspace.' };
        return { title: 'Gate bundle', state: 'ok', bundle };
      }
      const bundles = await GB.listBundles(ctx.workspace.id, {
        projectId: ctx.project?.id ?? null, toolId,
        versionId, approvalId: Number(field('approval_id') || 0) || null,
        itemId: Number(field('item_id') || 0) || null,
      });
      return { title: 'Gate bundles', state: 'ok', bundles };
    }
    if (action === 'set-secret') {
      if (!ownerAdmin) return { title: 'Custom tools', state: 'error', statusCode: 403, code: 'owner_only', message: 'Sealing an endpoint secret is owner work; the value is never read back.' };
      const stored = await CT8.setSecret(ctx.workspace.id, field('name'), field('value'), { byUserId: ctx.user?.id ?? null });
      return { title: 'Custom tool secret sealed', state: 'ok', secret: stored };
    }
    if (action === 'grant' || action === 'revoke-grant') {
      if (!ownerAdmin) return { title: 'Custom tools', state: 'error', statusCode: 403, code: 'owner_only', message: 'Authoring grants require an owner.' };
      const userId = Number(field('user_id') || 0) || null;
      if (!userId) return { title: 'Custom tools', state: 'error', statusCode: 400, code: 'user_id_required', message: `${action} needs params.user_id` };
      const out = action === 'grant'
        ? await CT8.grantAuthoring(ctx.workspace.id, userId, { grantedBy: ctx.user?.id ?? null })
        : await CT8.revokeAuthoring(ctx.workspace.id, userId);
      return { title: 'Custom tool authoring grant', state: 'ok', grant: out };
    }
    if (action === 'activate') {
      if (!toolId) return { title: 'Custom tools', state: 'error', statusCode: 400, code: 'tool_id_required', message: 'activate needs params.tool_id' };
      const marker = ctx.req?.auth?.harnessApproval;
      if (marker) {
        const tool = await CT8.activateVersion(ctx.workspace.id, toolId, versionId, {
          approvalId: marker.id, decidedBy: marker.decided_by,
        });
        return { title: 'Custom tool activated', state: 'ok', tool };
      }
      return {state:'error',statusCode:403,code:'approval_required',message:'Queue activation through the harness dispatcher.'};
    }
    if (action === 'rollback') {
      if (!toolId || !versionId) return { title: 'Custom tools', state: 'error', statusCode: 400, code: 'version_id_required', message: 'rollback needs params.tool_id and params.version_id' };
      const tool = await CT8.rollbackToVersion(ctx.workspace.id, toolId, versionId);
      return { title: 'Custom tool rolled back', state: 'ok', tool };
    }
    if (action === 'pause' || action === 'resume' || action === 'kill') {
      if (!toolId) return { title: 'Custom tools', state: 'error', statusCode: 400, code: 'tool_id_required', message: `${action} needs params.tool_id` };
      const tool = action === 'pause' ? await CT8.pauseTool(ctx.workspace.id, toolId)
        : action === 'resume' ? await CT8.resumeTool(ctx.workspace.id, toolId)
        : await CT8.killTool(ctx.workspace.id, toolId);
      return { title: `Custom tool ${action === 'kill' ? 'retired' : action + 'd'}`, state: 'ok', tool };
    }
    if (action === 'kill-all') {
      if (!ownerAdmin) return { title: 'Custom tools', state: 'error', statusCode: 403, code: 'owner_only', message: 'Only the owner may pause all custom tools.' };
      const out = await CT8.killAllTools(ctx.workspace.id);
      return { title: 'All custom tools paused', state: 'ok', ...out };
    }
    return { title: 'Custom tools', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown custom-tools action '${action}'.` };
  } catch (e) {
    return ctErr('Custom tools', e);
  }
}

if (process.env.HARNESS_CUSTOM_TOOLS === '1' || exportConfig.harness?.customTools) {
  registerTool('harness/custom-tools', customToolsTool);
}

// ---- Harness Wave 8c handlers (flag HARNESS_SEATS) ----
// harness/seats: the seat profile store's tool face. Read lists the
// workspace's seats with their profiles and bound keys. Writes ride actions:
// save (a profile upsert — the store enforces who may edit whom and the
// narrow-only ceiling; a widening attempt is refused there and logged) and
// bind-key / unbind-key (owner/admin; the binding rides the key's scopes
// JSON through the one key store). Permission truth lives in
// src/harness/seats.js — this handler only shapes the call.
import * as SEATS from '../harness/seats.js';

const seatErr = (title, e) => {
  const statusCode = e.code === 'not_found' ? 404
    : ['seat_forbidden', 'seats_disabled'].includes(e.code) ? 403 : 422;
  return { title, state: 'error', statusCode, code: e.code || 'harness_wave8c_failed', message: e.message };
};

async function seatsTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['list'], '');
  if (refusal) return { ...refusal, title: 'Seat profiles' };
  const field = (k) => body[k] ?? query[k];
  const actor = { user_id: ctx.user?.id ?? null, kind: ctx.req?.auth?.kind || null };
  try {
    if (!action || action === 'list') {
      const seats = await SEATS.listSeats(ctx.workspace.id);
      const mine = await SEATS.seatForAuth(ctx.workspace.id, ctx.req?.auth || {});
      return { title: 'Seat profiles', state: 'ok', seats, mine: mine ? { user_id: mine.user_id, profile: mine.profile } : null };
    }
    if (action === 'save') {
      const target = Number(field('user_id') || 0) || Number(ctx.user?.id || 0);
      if (!target) return { title: 'Seat profiles', state: 'error', statusCode: 400, code: 'user_id_required', message: 'save needs params.user_id (or a session user).' };
      const patch = {
        note: field('note'), profile_name: field('profile_name'),
        default_project_id: field('default_project_id') != null && field('default_project_id') !== '' ? Number(field('default_project_id')) : undefined,
        default_role_id: field('default_role_id'),
        posture: parseMaybeJson(field('posture')), posture_ceiling: parseMaybeJson(field('posture_ceiling')),
        brain_collections: parseMaybeJson(field('brain_collections')), sop_collections: parseMaybeJson(field('sop_collections')),
        theme: parseMaybeJson(field('theme')), landing: parseMaybeJson(field('landing')),
      };
      for (const k of Object.keys(patch)) {
        if (patch[k] === undefined) delete patch[k];
        else if (patch[k] === '' && k !== 'note') patch[k] = null; // an empty field clears a JSON column; note '' is its own clear
      }
      const profile = await SEATS.saveSeatProfile(ctx.workspace.id, target, patch, actor);
      return { title: 'Seat profile saved', state: 'ok', profile };
    }
    if (action === 'bind-key' || action === 'unbind-key') {
      const keyId = Number(field('key_id') || 0) || null;
      if (!keyId) return { title: 'Seat profiles', state: 'error', statusCode: 400, code: 'key_id_required', message: `${action} needs params.key_id` };
      const out = await SEATS.bindKeyToSeat(ctx.workspace.id, keyId, action === 'bind-key' ? Number(field('user_id') || 0) || null : null, actor);
      return { title: action === 'bind-key' ? 'Key bound to seat' : 'Key unbound', state: 'ok', ...out };
    }
    return { title: 'Seat profiles', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown seats action '${action}'.` };
  } catch (e) {
    return seatErr('Seat profiles', e);
  }
}

// ---- Harness Stage 6 handlers (flag HARNESS_FIELD_CAPTURE) — field capture sync ----
// harness/field-capture: an offline crew device syncs a batch of captures
// (photos / notes / SMS lead threads), each with a device-minted client_uuid;
// the ledger in src/harness/field-capture.js makes every uuid exactly-once.
// action=sync applies the batch; action=list reads recent captures.
import * as FIELD_CAPTURE from '../harness/field-capture.js';

async function fieldCaptureTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['list'], 'list');
  if (refusal) return { ...refusal, title: 'Field capture' };
  const field = (k) => body[k] ?? query[k];
  try {
    if (action === 'sync') {
      let items = field('items');
      if (typeof items === 'string') { try { items = JSON.parse(items); } catch { items = null; } }
      const out = await FIELD_CAPTURE.syncCaptures(ctx.workspace.id, ctx.project.id, {
        userId: ctx.user?.id ?? null, lang: String(field('lang') || 'en'), items: Array.isArray(items) ? items : [],
      });
      return { title: 'Field capture sync', state: 'ok', ...out };
    }
    if (action === 'list') {
      const captures = await FIELD_CAPTURE.listCaptures(ctx.workspace.id, ctx.project.id, { limit: Number(field('limit') || 50) });
      return { title: 'Field captures', state: 'ok', captures };
    }
    return { title: 'Field capture', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown field-capture action '${action}'.` };
  } catch (e) {
    const statusCode = e.code === 'not_found' ? 404 : e.code === 'field_capture_disabled' ? 404 : 422;
    return { title: 'Field capture', state: 'error', statusCode, code: e.code || 'field_capture_failed', message: e.message };
  }
}

if (process.env.HARNESS_FIELD_CAPTURE === '1' || exportConfig.harness?.fieldCapture) {
  registerTool('harness/field-capture', fieldCaptureTool);
}


// ---- Harness Stage 7 handlers (flags HARNESS_MONEY_OUT / HARNESS_DETECTORS) ----
// harness/payouts: money-out instructions (V74). Create is Tier 3 by
// classification; the handler lands an instruction approved_ready only when
// the call carries owner authority (an owner session, or an approval
// execution re-entry) — any other create lands a draft. Execute always
// refuses in v1: no rail is connected and no money moves.
// harness/detectors: the named detector suite (V76) — reads that report
// findings with one-tap fix descriptors; they never fix anything.
import * as MONEY_OUT from '../harness/money-out.js';
import * as DETECTORS from '../harness/detectors.js';

async function payoutsTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['list', 'calendar'], 'list');
  if (refusal) return { ...refusal, title: 'Payouts' };
  const field = (k) => body[k] ?? query[k];
  try {
    if (action === 'create') {
      const ownerAuthority = isOwnerRole(ctx) || !!ctx.req?.auth?.harnessApproval;
      const created = await MONEY_OUT.createInstruction(ctx.workspace.id, ctx.project.id, {
        userId: ctx.user?.id ?? null,
        payee: field('payee'), amount_cents: Number(field('amount_cents') || 0),
        method: field('method') || 'ach', due_date: field('due_date') || null,
        job_id: field('job_id') ? Number(field('job_id')) : null, memo: field('memo') || '',
      }, { ownerAuthority, approvalId: ctx.req?.auth?.harnessApproval?.id ?? null });
      return { title: 'Payout instruction', state: 'ok', instruction: created };
    }
    if (action === 'list') {
      const instructions = await MONEY_OUT.listInstructions(ctx.workspace.id, ctx.project.id, { status: field('status') || null });
      return { title: 'Payout instructions', state: 'ok', instructions };
    }
    if (action === 'calendar') {
      const calendar = await MONEY_OUT.moneyOutCalendar(ctx.workspace.id, ctx.project.id, { days: Number(field('days') || 56) });
      return { title: 'Money-out calendar', state: 'ok', calendar };
    }
    const id = Number(field('instruction_id') || field('id') || 0) || null;
    if (!id) return { title: 'Payouts', state: 'error', statusCode: 400, code: 'instruction_id_required', message: `${action} needs params.instruction_id` };
    if (action === 'cancel') {
      const canceled = await MONEY_OUT.cancelInstruction(ctx.workspace.id, ctx.project.id, id, { userId: ctx.user?.id ?? null });
      return { title: 'Payout canceled', state: 'ok', instruction: canceled };
    }
    if (action === 'execute') {
      await MONEY_OUT.executeInstruction(ctx.workspace.id, id);
      return { title: 'Payout executed', state: 'ok' };
    }
    return { title: 'Payouts', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown payouts action '${action}'.` };
  } catch (e) {
    const statusCode = e.code === 'not_found' ? 404 : e.code === 'money_out_disabled' ? 404 : e.code === 'rail_not_connected' ? 409 : 422;
    return { title: 'Payouts', state: 'error', statusCode, code: e.code || 'payout_failed', message: e.message };
  }
}

async function detectorsTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['run'], 'run');
  if (refusal) return { ...refusal, title: 'Detectors' };
  try {
    if (action === 'run') {
      const out = await DETECTORS.runDetectors(ctx.workspace.id, {
        projectId: ctx.project.id,
        log: ctx.req?.method === 'POST' && (body.log === true || body.log === 'true' || body.log === '1' || query.log === 'true' || query.log === '1'),
        actor: { user_id: ctx.user?.id ?? null, kind: ctx.req?.auth?.kind || 'session', api_key_id: ctx.req?.auth?.apiKeyId ?? null },
      });
      return { title: 'Detector run', state: 'ok', ...out };
    }
    return { title: 'Detectors', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown detectors action '${action}'.` };
  } catch (e) {
    const statusCode = e.code === 'detectors_disabled' ? 404 : 422;
    return { title: 'Detectors', state: 'error', statusCode, code: e.code || 'detectors_failed', message: e.message };
  }
}

if (process.env.HARNESS_MONEY_OUT === '1' || exportConfig.harness?.moneyOut) {
  registerTool('harness/payouts', payoutsTool);
}
if (process.env.HARNESS_DETECTORS === '1' || exportConfig.harness?.detectors) {
  registerTool('harness/detectors', detectorsTool);
}

if (process.env.HARNESS_SEATS === '1' || exportConfig.harness?.seats) {
  registerTool('harness/seats', seatsTool);
  registerTool('harness/rehearsal', rehearsalTool);
}

if (process.env.HARNESS_VERTICAL_PACKS === '1' || exportConfig.harness?.verticalPacks) {
  registerTool('harness/vertical-pack', verticalPackTool);
}

// ---- Harness Stage 9 handler (flag HARNESS_VERTICAL_PACKS) — vertical packs ----
// harness/vertical-pack: list reads the pack registry; apply (owner session
// only, API keys refused — same authority as harness/rehearsal) installs a
// pack's structure into the caller's own workspace/project or into a Stage 4
// rehearsal tenant the caller created. The module enforces target authority,
// the owner-blank rule and already-applied idempotency.
import * as VERTICAL_PACKS from '../agents/vertical-packs.js';

async function verticalPackTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['list'], 'list');
  if (refusal) return { ...refusal, title: 'Vertical packs' };
  const field = (k) => body[k] ?? query[k];
  try {
    if (action === 'list') {
      return { title: 'Vertical packs', state: 'ok', packs: VERTICAL_PACKS.listVerticalPacks() };
    }
    if (action === 'apply') {
      if (ctx.req?.auth?.kind === 'api-key' || !isOwnerRole(ctx)) {
        return { ...ownerRefusal('Vertical pack'), state: 'error', code: 'owner_only' };
      }
      const actor = { user_id: ctx.user?.id ?? null, workspace_id: ctx.workspace.id, role: ctx.user?.role || null, kind: ctx.req?.auth?.kind || 'session' };
      const report = await VERTICAL_PACKS.applyVerticalPack(field('pack_slug') || 'realty-vertical-v1', {
        actor,
        workspaceId: Number(field('workspace_id') || 0) || ctx.workspace.id,
        projectId: Number(field('project_id') || 0) || ctx.project.id,
      });
      return { title: 'Vertical pack applied', state: 'ok', application: report };
    }
    return { title: 'Vertical packs', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown vertical-pack action '${action}'.` };
  } catch (e) {
    const statusCode = e.code === 'not_found' ? 404 : e.code === 'owner_only' ? 403 : e.code === 'vertical_packs_disabled' ? 404 : 422;
    return { title: 'Vertical packs', state: 'error', statusCode, code: e.code || 'vertical_pack_failed', message: e.message };
  }
}

// ---- Harness Stage 4 handlers (flag HARNESS_SEATS) — tenant dress rehearsal ----
// harness/rehearsal: create/status/teardown for rehearsal tenants (V140/V292).
// Every action is an owner-session act: create and teardown change tenant
// state, and status discloses another tenant's shape, so API keys are refused
// outright; the module enforces creator-only visibility on top.
import * as REHEARSAL from '../harness/rehearsal.js';

async function rehearsalTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['status'], 'status');
  if (refusal) return { ...refusal, title: 'Tenant rehearsal' };
  const field = (k) => body[k] ?? query[k];
  if (ctx.req?.auth?.kind === 'api-key' || !isOwnerRole(ctx)) {
    return { ...ownerRefusal('Tenant rehearsal'), state: 'error', code: 'owner_only' };
  }
  const actor = { user_id: ctx.user?.id ?? null, workspace_id: ctx.workspace.id };
  try {
    if (action === 'create') {
      const created = await REHEARSAL.createRehearsalWorkspace({
        actor, name: field('name') || null, plan: field('plan') || 'agency', templateSlug: field('template_slug') || null,
      });
      return { title: 'Rehearsal tenant created', state: 'ok', rehearsal: created };
    }
    const target = Number(field('workspace_id') || 0) || null;
    if (!target) return { title: 'Tenant rehearsal', state: 'error', statusCode: 400, code: 'workspace_id_required', message: `${action} needs params.workspace_id` };
    if (action === 'status') {
      const status = await REHEARSAL.rehearsalStatus(target, { actor });
      return { title: 'Rehearsal status', state: 'ok', rehearsal: status };
    }
    if (action === 'teardown') {
      const closed = await REHEARSAL.teardownRehearsal(target, { actor });
      return { title: 'Rehearsal tenant closed', state: 'ok', rehearsal: closed };
    }
    return { title: 'Tenant rehearsal', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown rehearsal action '${action}'.` };
  } catch (e) {
    const statusCode = e.code === 'not_found' ? 404 : ['seat_forbidden', 'seats_disabled'].includes(e.code) ? 403 : 422;
    return { title: 'Tenant rehearsal', state: 'error', statusCode, code: e.code || 'rehearsal_failed', message: e.message };
  }
}

// ---- Standing Routines Inbox & Preflight (flag FLOWS_ROUTINES) ----
import * as ROUTINES_INBOX from '../harness/routines-inbox.js';

async function routinesTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['list', 'inbox', 'preflight'], '');
  if (refusal) return { ...refusal, title: 'Routines inbox' };
  const field = (k) => body[k] ?? query[k];
  const actor = actorOf(ctx);
  try {
    if (!action || action === 'list' || action === 'inbox') {
      const inbox = await ROUTINES_INBOX.listRoutinesInbox(ctx.workspace.id, pidOf(ctx), {
        status: field('status') || null,
        routineKey: field('routine_key') || null,
        limit: Number(field('limit')) || 100,
      });
      const preflight = await ROUTINES_INBOX.preflightAllRoutines(ctx.workspace.id, pidOf(ctx));
      return { title: 'Routines inbox', state: 'ok', ...inbox, preflight };
    }
    if (action === 'preflight') {
      const rk = field('routine_key');
      const report = rk
        ? await ROUTINES_INBOX.preflightRoutine(ctx.workspace.id, pidOf(ctx), String(rk))
        : await ROUTINES_INBOX.preflightAllRoutines(ctx.workspace.id, pidOf(ctx));
      return { title: 'Routine preflight', state: 'ok', preflight: report };
    }
    if (action === 'scan') {
      const out = await ROUTINES_INBOX.runProjectRoutineSweep(ctx.workspace.id, pidOf(ctx), {
        routineKey: field('routine_key') ? String(field('routine_key')) : null,
        cadence: field('cadence') ? String(field('cadence')) : null,
        actor,
      });
      return { title: 'Routine scan sweep completed', state: 'ok', ...out };
    }
    if (['ack', 'done', 'reopen'].includes(action)) {
      const status = action === 'reopen' ? 'open' : action;
      const finding = await ROUTINES_INBOX.ackFinding(ctx.workspace.id, pidOf(ctx), Number(field('finding_id')), {
        userId: ctx.user?.id ?? null, status, actor,
      });
      return { title: `Routine finding marked ${status}`, state: 'ok', finding };
    }
    if (action === 'reply-task' || action === 'reply_task') {
      const out = await ROUTINES_INBOX.replyFindingToTask(ctx.workspace.id, pidOf(ctx), Number(field('finding_id')), {
        replyText: field('reply_text') ?? field('reply'),
        dueDate: field('due_date') || null,
        priority: field('priority') || 'normal',
        userId: ctx.user?.id ?? null,
        assigneeId: field('assignee_id') ? Number(field('assignee_id')) : null,
        markStatus: field('mark_status') || 'done',
        actor,
      });
      return { title: 'Routine finding converted to CRM task', state: 'ok', ...out };
    }
    return { title: 'Routines inbox', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown routines action '${action}'.` };
  } catch (e) {
    const statusCode = e.statusCode || (e.code === 'not_found' ? 404 : 422);
    return { title: 'Routines inbox', state: 'error', statusCode, code: e.code || 'routines_failed', message: e.message };
  }
}

if (process.env.FLOWS_ROUTINES === '1' || exportConfig.flows?.routinesEnabled) {
  registerTool('harness/routines', routinesTool);
}

// ---- Portable Agent Bridge & BYO-AI Connection Kit (rides HARNESS_BRIEF) ----
import * as AGENT_BRIDGE from '../harness/agent-bridge.js';

async function agentBridgeTool(ctx) {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const { action, refusal } = readOrPostAction(ctx, ['client-kit', 'readiness', 'preview', 'export'], 'client-kit');
  if (refusal) return { ...refusal, title: 'Portable Agent Bridge' };
  const field = (k) => body[k] ?? query[k];
  const pid = pidOf(ctx);
  const ws = ctx.workspace.id;
  const parseBundle = () => {
    const rawBundle = parseMaybeJson(field('bundle'));
    if (rawBundle && typeof rawBundle === 'object') return rawBundle;
    return {
      files: parseMaybeJson(field('files')),
      soul_md: field('soul_md'),
      identity_md: field('identity_md'),
      user_md: field('user_md'),
      memory_md: field('memory_md'),
      heartbeat_md: field('heartbeat_md'),
      agents_md: field('agents_md'),
      hermes_config: field('hermes_config'),
      skills: parseMaybeJson(field('skills')),
      skill_slug: field('skill_slug'),
      skill_content: field('skill_content'),
    };
  };
  try {
    if (action === 'readiness') {
      const readiness = await AGENT_BRIDGE.verifyClientReadiness(ws, pid, { auth: ctx.req?.auth });
      return { title: 'BYO-AI client readiness', state: 'ok', readiness };
    }
    if (action === 'client-kit') {
      const kit = AGENT_BRIDGE.buildClientConnectionKit({
        baseUrl: field('base_url') || exportConfig.publicUrl || 'https://ops.example.com',
        projectId: pid,
        projectName: ctx.project?.name || `Project ${pid}`,
        roleSlug: field('role_slug') || null,
      });
      const readiness = await AGENT_BRIDGE.verifyClientReadiness(ws, pid, { auth: ctx.req?.auth });
      return { title: 'BYO-AI connection kit', state: 'ok', client_kit: kit, readiness };
    }
    if (action === 'preview') {
      const preview = await AGENT_BRIDGE.previewAgentImport(ws, pid, parseBundle());
      return { title: 'Portable agent import preview', state: 'ok', preview };
    }
    if (action === 'export') {
      const bundle = await AGENT_BRIDGE.exportAgentBundle(ws, pid, { userId: ctx.user?.id ?? null });
      return { title: 'Portable agent export', state: 'ok', bundle };
    }
    if (action === 'apply') {
      if (ctx.req?.method !== 'POST') return { title: 'Portable agent import', state: 'error', statusCode: 400, code: 'run_required', message: 'Import requires run=true.' };
      const imported = await AGENT_BRIDGE.applyAgentImport(ws, pid, parseBundle(), {
        userId: ctx.user?.id ?? null,
        auth: ctx.req?.auth,
        createDraftPackage: field('create_draft_package') !== false && field('create_draft_package') !== '0',
      });
      return { title: 'Portable agent imported', state: 'ok', imported };
    }
    if (action === 'apply-constitution') {
      if (ctx.req?.method !== 'POST') return { title: 'Portable agent constitution apply', state: 'error', statusCode: 400, code: 'run_required' };
      const marker = ctx.req?.auth?.harnessApproval;
      const sessionOwner = ctx.req?.auth?.kind !== 'api-key' && isOwnerRole(ctx);
      if (!marker && !sessionOwner) {
        return { title: 'Portable agent constitution apply', state: 'error', statusCode: 403, code: 'owner_approval_required', message: 'Constitution changes require direct owner approval.' };
      }
      const record = parseMaybeJson(field('record') ?? body.params?.record);
      if (!record || typeof record !== 'object') return { title: 'Portable agent constitution apply', state: 'error', statusCode: 400, code: 'record_required' };
      const saved = await AGENT_BRIDGE.applyConstitutionFromBridge(ws, pid, record, {
        userId: marker?.decided_by?.user_id ?? ctx.user?.id ?? null,
      });
      return { title: 'Constitution updated from Portable Agent Bridge', state: 'ok', constitution_version: saved.version };
    }
    return { title: 'Portable Agent Bridge', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown agent-bridge action '${action}'.` };
  } catch (e) {
    const statusCode = e.statusCode || (e.code === 'not_found' ? 404 : 422);
    return { title: 'Portable Agent Bridge', state: 'error', statusCode, code: e.code || 'agent_bridge_failed', message: e.message, ...(e.violations ? { violations: e.violations } : {}) };
  }
}

if (process.env.HARNESS_BRIEF === '1' || exportConfig.harness?.brief) {
  registerTool('harness/agent-bridge', agentBridgeTool);
}


