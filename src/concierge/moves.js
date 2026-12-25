// src/concierge/moves.js — Concierge Plan A (2026-10-07): the move, the referral record the TrnKey parity map hangs on.
// Spec: docs/superpowers/specs/2026-10-07-concierge-app-design.md (Decisions 3-4, Data model 160, Flow 1, Permissions).
// Every read of a move goes through this file. A caller sees a move from one of its two projects only:
//   provider  the move's to_project: jobs.view, and an assigned-only role only once the move's job is assigned to it
//   referrer  the move's from_project: the login that referred it, or an owner/admin of the workspace
// The referrer's shape is a whitelist (REFERRER_*): no job, contact, catalog, quantity, proposal, invoice or price
// column leaves here for that side. Plan A is same-workspace only: the provider is another project of the caller's
// own workspace (a second workspace arrives with Plan C and a concierge_partners row). Nothing here sends anything.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, createContact, createOpportunity } from '../crm/store.js';
import { journeyPipelineIn } from '../journey-sync.js';
import { emitEvent } from '../crm/events.js';
import { branding } from '../field/settings.js';
import { dateOf, fmtDate, writeLog } from '../field/store.js';
import { isOpenWorkOrder } from '../field/roofr-work-order-lifecycle.js';
import * as team from '../field/team.js';

export const STAGES = ['pre_listing', 'post_inspection', 'before_closing', 'after_moving'];
export const STAGE_LABELS = { pre_listing: 'Pre-listing', post_inspection: 'Post-inspection', before_closing: 'Before closing', after_moving: 'After moving' };
export const MOVE_STATUSES = ['open', 'completed', 'cancelled'];
export const CLIENT_ROLES = ['buyer', 'seller', 'renter'];
export const DATE_FIELDS = ['inspection_date', 'under_contract_date', 'closing_date', 'possession_date'];
export const DATE_LABELS = { inspection_date: 'Inspection', under_contract_date: 'Under contract', closing_date: 'Closing', possession_date: 'Possession' };
export const LOG_KINDS = ['created', 'stage', 'dates', 'request', 'item', 'work_order', 'invoice', 'itinerary', 'escalation', 'portal', 'cancel'];
// The referring deal's realty journey step sets the default stage (spec Flow 1; the steps are src/journey.js realty).
export const STAGE_OF_STEP = { consult: 'pre_listing', listed_or_showing: 'pre_listing', under_contract: 'post_inspection' };

const nn = (v) => (v == null ? null : Number(v));
function pick(v, list, label) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!list.includes(s)) fail(400, `${label} must be one of: ${list.join(', ')}`);
  return s;
}
function stateOf(v) {
  const s = str(v, { max: 40, label: 'State' }).toUpperCase();
  if (s && !/^[A-Z]{2}$/.test(s)) fail(400, 'State is two letters, like KY');
  return s;
}
function zipOf(v) {
  const s = str(v, { max: 10, label: 'ZIP' });
  if (s && !/^\d{5}(-\d{4})?$/.test(s)) fail(400, 'ZIP is 5 digits (or ZIP+4)');
  return s;
}
// Only the dates the input names; '' clears one.
function datesOf(input) {
  const out = {};
  for (const k of DATE_FIELDS) if (input[k] !== undefined) out[k] = dateOf(input[k], DATE_LABELS[k]);
  return out;
}

// ---------- row shapes ----------
export function moveRow(m) {
  const out = { ...m };
  delete out.portal_token; // the client portal is Plan B: no page shows the link yet
  delete out.portal_token_hash; // hashed tokens (migration 253): a move starts with no portal link; Plan B mints one (shown once)
  for (const k of ['id', 'from_workspace_id', 'from_project_id', 'to_workspace_id', 'to_project_id', 'contact_id', 'provider_contact_id', 'revision']) out[k] = Number(m[k]);
  for (const k of ['referrer_user_id', 'assignee_user_id', 'job_id', 'provider_opportunity_id', 'itinerary_document_id', 'created_by']) out[k] = nn(m[k]);
  for (const k of DATE_FIELDS) out[k] = fmtDate(m[k]);
  out.itinerary_rendered_for = fmtDate(m.itinerary_rendered_for);
  out.stage_label = STAGE_LABELS[m.stage] || m.stage;
  return out;
}
// Live fix 2026-10-12: only the columns the query selected are converted. A short select (homeData) used to come back
// with workspace_id/project_id NaN (JSON null) and created_by etc. null, which read as real values over the API.
export function reqRow(r) {
  const out = { ...r };
  for (const k of ['id', 'move_id', 'workspace_id', 'project_id']) if (k in r) out[k] = Number(r[k]);
  for (const k of ['document_id', 'parent_request_id', 'proposal_id', 'invoice_document_id', 'created_by']) if (k in r) out[k] = nn(r[k]);
  return out;
}
export function itemRow(i) {
  return {
    ...i, id: Number(i.id), request_id: Number(i.request_id), seq: Number(i.seq), catalog_id: nn(i.catalog_id), qty: i.qty == null ? null : Number(i.qty),
    vendor_id: nn(i.vendor_id), work_order_id: nn(i.work_order_id), warranty_until: fmtDate(i.warranty_until),
  };
}
export const REFERRER_MOVE = ['id', 'client_role', 'address', 'city', 'state', 'zip', ...DATE_FIELDS, 'stage', 'stage_label', 'status', 'cobrand_name', 'escalated_at', 'escalated_reason', 'revision', 'created_at', 'updated_at', 'cancelled_at'];
export const REFERRER_REQUEST = ['id', 'kind', 'title', 'urgency', 'status', 'submitted_by', 'created_at'];
export const REFERRER_ITEM = ['id', 'request_id', 'seq', 'text', 'trade', 'status'];
const only = (row, keys) => Object.fromEntries(keys.map((k) => [k, row[k] ?? null]));

// ---------- log, sides, locks ----------
export async function logMove(db, moveId, scope, kind, text) {
  if (!LOG_KINDS.includes(kind)) throw new Error(`Unknown move log kind ${kind}`);
  await db.run('INSERT INTO concierge_move_log (move_id, actor_workspace_id, actor_user_id, kind, text) VALUES (?,?,?,?,?)', [moveId, scope.workspaceId, scope.userId ?? null, kind, String(text || '').slice(0, 500)]);
}
async function isManager(scope) {
  if (!scope.userId) return false;
  const u = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  return !!u && (u.role === 'owner' || u.role === 'admin');
}
// Which side the caller sees `move` from, or null (the caller answers 404, so ids are not probed).
export async function sideOf(scope, move) {
  if (!move || !scope?.userId) return null;
  const ws = Number(scope.workspaceId); const pid = Number(scope.projectId);
  if (Number(move.to_workspace_id) === ws && Number(move.to_project_id) === pid) {
    if (!(await team.can(scope, 'jobs.view'))) return null;
    if (await team.isAssignedOnly(scope)) return move.job_id && (await team.canSeeJob(scope, move.job_id)) ? 'provider' : null;
    return 'provider';
  }
  if (Number(move.from_workspace_id) === ws && Number(move.from_project_id) === pid) {
    if (Number(move.referrer_user_id) === Number(scope.userId) || (await isManager(scope))) return 'referrer';
  }
  return null;
}
export async function lockMove(db, scope, id, sides = ['provider', 'referrer']) {
  const move = await db.get('SELECT * FROM concierge_moves WHERE id=? FOR UPDATE', [idOf(id, 'Move')]);
  const side = await sideOf(scope, move);
  if (!side) fail(404, 'Move not found');
  if (!sides.includes(side)) fail(403, side === 'referrer' ? 'Only the business doing the work changes this.' : 'Only the referring business changes this.');
  // sideOf grants the provider side on jobs.view (reads); every write on that side also needs jobs.edit. lockMove is
  // only called by writes, so this holds for routes, MCP and REST callers alike.
  if (side === 'provider' && !(await team.can(scope, 'jobs.edit'))) fail(403, 'Your role can view jobs but not change them.');
  return { move, side };
}
function checkRev(move, input) {
  if (Number(input.revision) !== Number(move.revision)) fail(409, 'This move changed since the page loaded. Reload it and try again.');
}
export function isOpen(move) {
  if (move.status !== 'open') fail(409, `This move is ${move.status}.`);
}

// ---------- Refer ----------
// The client in the provider project: matched by email (crm_contacts is UNIQUE on project + email); a merged match
// leads to its survivor; a deleted match refuses (createContact would 409 on the same email). No email: a new contact.
async function providerContactIn(db, ps, client, fromName) {
  const email = String(client.email || '').trim().toLowerCase();
  if (email) {
    const hit = await db.get('SELECT id, deleted_at, merged_into_id FROM crm_contacts WHERE project_id=? AND email=? LIMIT 1', [ps.projectId, email]);
    if (hit && !hit.deleted_at && !hit.merged_into_id) return { id: Number(hit.id), created: false };
    if (hit && hit.merged_into_id) {
      const into = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [hit.merged_into_id, ps.workspaceId, ps.projectId]);
      if (into) return { id: Number(into.id), created: false };
    }
    if (hit) fail(409, "The client's email belongs to a deleted contact in the business doing the work. Restore that contact there first (CRM › Contacts), then refer again.");
  }
  const c = await createContact(db, ps, { name: client.name, email: email || null, phone: client.phone || '', source: `concierge: ${fromName}`.slice(0, 40) });
  return { id: Number(c.id), created: true };
}
// The referring project's brand at Refer time: its brand profile name, else the project name. Logo and colour come
// from the workspace branding until the platform spec adds them per project (pr_brand_profiles, its PR 1).
export const COBRAND_LOGO_MAX = 65535;
async function cobrandOf(db, scope, from) {
  const profile = await db.get('SELECT name FROM pr_brand_profiles WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const ws = await branding(scope.workspaceId);
  // concierge_moves.cobrand_logo is TEXT (64 KB); a workspace logo may be a data URL up to about 270 KB (MEDIUMTEXT,
  // migration 113). A logo too big for the column is not copied; a page falls back to the live workspace branding.
  const logo = ws.logo && Buffer.byteLength(ws.logo, 'utf8') <= COBRAND_LOGO_MAX ? ws.logo : null;
  return { name: String(profile?.name || from?.name || '').slice(0, 160), logo, color: ws.color || '' };
}

export async function referMove(scope, input) {
  const clientId = idOf(input.contact_id, 'Client');
  const toProjectId = idOf(input.to_project_id, 'Business doing the work');
  if (toProjectId === Number(scope.projectId)) fail(400, 'Pick the business that does the work, not the one that refers the move.');
  const role = pick(input.client_role || 'buyer', CLIENT_ROLES, 'Client role');
  const address = str(input.address, { max: 255, min: 1, label: 'Address' }); // 255: the job's Address column takes a copy
  const city = str(input.city, { max: 80, label: 'City' });
  const state = stateOf(input.state);
  const zip = zipOf(input.zip);
  const dates = datesOf(input);
  const asked = input.stage == null || String(input.stage).trim() === '' ? null : pick(input.stage, STAGES, 'Stage');
  const dealId = input.opportunity_id == null || input.opportunity_id === '' ? null : idOf(input.opportunity_id, 'Deal');
  return tx(async (db) => {
    const client = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [clientId, scope.workspaceId, scope.projectId]);
    if (!client) fail(404, 'Client not found');
    const from = await db.get('SELECT id, name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    const provider = await db.get('SELECT id, name FROM projects WHERE id=? AND workspace_id=?', [toProjectId, scope.workspaceId]);
    if (!provider) fail(404, 'Business not found. Moves go between the businesses of this workspace for now.');
    const ps = { workspaceId: scope.workspaceId, projectId: Number(provider.id), userId: scope.userId ?? null };
    const pc = await providerContactIn(db, ps, client, from.name);
    // The stage: the one picked, else the referring deal's realty step. Resolved after the provider contact on purpose:
    // a refusal here rolls the whole Refer back (test/concierge.moves.test.js "one transaction").
    let stage = asked;
    if (dealId) {
      const deal = await db.get('SELECT o.id, s.journey_step FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.id=? AND o.workspace_id=? AND o.project_id=? AND o.contact_id=?', [dealId, scope.workspaceId, scope.projectId, client.id]);
      if (!deal) fail(404, 'Deal not found for this client');
      stage = stage || STAGE_OF_STEP[deal.journey_step] || null;
    }
    if (!stage) fail(400, 'Pick a stage (or refer from a deal at Consult, Listed / showing or Under contract).');
    const pipe = await journeyPipelineIn(db, ps);
    const first = await db.get('SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id LIMIT 1', [ps.workspaceId, pipe.id]);
    const deal = await createOpportunity(db, ps, { contact_id: pc.id, stage_id: first.id, title: `Move: ${address}`.slice(0, 160), amount_cents: 0 });
    const cob = await cobrandOf(db, scope, from);
    const row = {
      from_workspace_id: scope.workspaceId, from_project_id: scope.projectId, referrer_user_id: scope.userId ?? null, contact_id: client.id,
      to_workspace_id: scope.workspaceId, to_project_id: ps.projectId, provider_contact_id: pc.id, provider_opportunity_id: deal.id,
      client_role: role, address, city, state, zip,
      inspection_date: dates.inspection_date ?? null, under_contract_date: dates.under_contract_date ?? null, closing_date: dates.closing_date ?? null, possession_date: dates.possession_date ?? null,
      stage, cobrand_name: cob.name, cobrand_logo: cob.logo, cobrand_color: cob.color, portal_token: null, created_by: scope.userId ?? null,
    };
    const cols = Object.keys(row);
    const r = await db.run(`INSERT INTO concierge_moves (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`, cols.map((c) => row[c]));
    await logMove(db, r.insertId, scope, 'created', `${from.name} referred this move to ${provider.name} (${STAGE_LABELS[stage]}).`);
    await activity(db, scope, 'concierge.move.created', r.insertId, address);
    await emitEvent(db, ps, 'concierge.move_created', pc.id, { move_id: r.insertId, from_project_id: Number(scope.projectId) });
    return { id: Number(r.insertId), provider_contact_id: pc.id, provider_opportunity_id: Number(deal.id), stage };
  });
}

// What the Refer page offers: this project's clients, the other businesses of the workspace, and the open deals of
// the client the page was opened for ("Refer this move" on a contact or a deal).
export async function referForm(scope, { contact_id, opportunity_id } = {}) {
  const contacts = await q('SELECT id, name, email FROM crm_contacts WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL AND archived_at IS NULL ORDER BY name, id LIMIT 500', [scope.workspaceId, scope.projectId]);
  const providers = await q('SELECT id, name FROM projects WHERE workspace_id=? AND id<>? ORDER BY name, id', [scope.workspaceId, scope.projectId]);
  const cid = Number(contact_id) || null;
  const deals = cid ? await q("SELECT o.id, o.title, s.name AS stage_name FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? AND o.status='open' ORDER BY o.id DESC LIMIT 50", [scope.workspaceId, scope.projectId, cid]) : [];
  return {
    contacts, providers, deals, contact_id: cid, opportunity_id: Number(opportunity_id) || null,
    stages: STAGES.map((k) => ({ key: k, label: STAGE_LABELS[k] })), roles: CLIENT_ROLES, date_labels: DATE_LABELS,
  };
}

// ---------- reads ----------
export async function readMove(scope, id) {
  const m = await one('SELECT * FROM concierge_moves WHERE id=?', [idOf(id, 'Move')]);
  const side = await sideOf(scope, m);
  if (!side) fail(404, 'Move not found');
  const requests = (await q('SELECT * FROM concierge_requests WHERE move_id=? ORDER BY id', [m.id])).map(reqRow);
  const items = requests.length ? (await q('SELECT * FROM concierge_request_items WHERE request_id IN (?) ORDER BY request_id, seq, id', [requests.map((r) => r.id)])).map(itemRow) : [];
  const log = await q('SELECT kind, text, created_at FROM concierge_move_log WHERE move_id=? ORDER BY id DESC LIMIT 200', [m.id]);
  const names = new Map((await q('SELECT id, name FROM projects WHERE id IN (?)', [[m.from_project_id, m.to_project_id]])).map((p) => [Number(p.id), p.name]));
  const common = { side, log, from_project: names.get(Number(m.from_project_id)) || '', to_project: names.get(Number(m.to_project_id)) || '' };
  if (side === 'referrer') return { ...common, move: only(moveRow(m), REFERRER_MOVE), requests: requests.map((r) => only(r, REFERRER_REQUEST)), items: items.map((i) => only(i, REFERRER_ITEM)) };
  return { ...common, move: moveRow(m), requests, items };
}

// received: moves referred TO this project (provider side). referred: moves this project referred (referrer side).
export async function listMoves(scope, { status = 'open', stage = '' } = {}) {
  const st = status === 'all' ? null : pick(status || 'open', MOVE_STATUSES, 'Status');
  const sg = stage ? pick(stage, STAGES, 'Stage') : null;
  const filt = `${st ? ' AND m.status=?' : ''}${sg ? ' AND m.stage=?' : ''}`;
  const fargs = [...(st ? [st] : []), ...(sg ? [sg] : [])];
  let received = [];
  if (scope.userId && (await team.can(scope, 'jobs.view'))) {
    const vis = await team.visibleJobIds(scope);
    const jobSql = vis ? (vis.size ? ` AND m.job_id IN (${[...vis].map(() => '?').join(',')})` : ' AND 1=0') : '';
    received = await q(`SELECT m.*, p.name AS from_name FROM concierge_moves m JOIN projects p ON p.id=m.from_project_id WHERE m.to_workspace_id=? AND m.to_project_id=?${filt}${jobSql} ORDER BY m.id DESC LIMIT 500`,
      [scope.workspaceId, scope.projectId, ...fargs, ...(vis ? [...vis] : [])]);
  }
  const mine = (await isManager(scope)) ? '' : ' AND m.referrer_user_id=?';
  const referred = await q(`SELECT m.*, p.name AS to_name FROM concierge_moves m JOIN projects p ON p.id=m.to_project_id WHERE m.from_workspace_id=? AND m.from_project_id=?${filt}${mine} ORDER BY m.id DESC LIMIT 500`,
    [scope.workspaceId, scope.projectId, ...fargs, ...(mine ? [scope.userId ?? 0] : [])]);
  return {
    received: received.map((m) => ({ ...moveRow(m), cobrand_logo: undefined, from_name: m.from_name })),
    referred: referred.map((m) => ({ ...only(moveRow(m), REFERRER_MOVE), to_name: m.to_name })),
  };
}

export async function homeData(scope) {
  const { received, referred } = await listMoves(scope, { status: 'open' });
  const ids = received.map((m) => m.id);
  let newRequests = []; let unrouted = 0;
  if (ids.length) {
    newRequests = (await q("SELECT id, move_id, kind, title, urgency, status, created_at FROM concierge_requests WHERE move_id IN (?) AND status IN ('new','reviewed') ORDER BY urgency='emergency' DESC, id LIMIT 50", [ids])).map(reqRow);
    unrouted = Number((await one("SELECT COUNT(*) AS n FROM concierge_request_items i JOIN concierge_requests r ON r.id=i.request_id WHERE r.move_id IN (?) AND i.status='proposed' AND r.status IN ('accepted','in_progress')", [ids])).n);
  }
  return { received, referred, new_requests: newRequests, unrouted, escalated: received.filter((m) => m.escalated_at) };
}

// ---------- writes (revision-checked) ----------
export async function setStage(scope, input) {
  const stage = pick(input.stage, STAGES, 'Stage');
  return tx(async (db) => {
    const { move } = await lockMove(db, scope, input.move_id, ['provider']);
    checkRev(move, input); isOpen(move);
    if (move.stage === stage) return { id: Number(move.id), stage, revision: Number(move.revision) };
    await db.run('UPDATE concierge_moves SET stage=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [stage, move.id]);
    await logMove(db, move.id, scope, 'stage', `Stage: ${STAGE_LABELS[move.stage]} → ${STAGE_LABELS[stage]}`);
    return { id: Number(move.id), stage, revision: Number(move.revision) + 1 };
  });
}

// Plan A changes the dates only; the itinerary and work-order shift preview (spec Flow 6) arrive with Plan B.
export async function setDates(scope, input) {
  const next = datesOf(input);
  return tx(async (db) => {
    const { move } = await lockMove(db, scope, input.move_id);
    checkRev(move, input); isOpen(move);
    const changes = Object.entries(next).filter(([k, v]) => (fmtDate(move[k]) || null) !== (v || null));
    if (!changes.length) return { id: Number(move.id), revision: Number(move.revision), changed: [] };
    await db.run(`UPDATE concierge_moves SET ${changes.map(([k]) => `${k}=?`).join(', ')}, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?`, [...changes.map(([, v]) => v), move.id]);
    await logMove(db, move.id, scope, 'dates', changes.map(([k, v]) => `${DATE_LABELS[k]}: ${fmtDate(move[k]) || '(none)'} → ${v || '(none)'}`).join('; '));
    return { id: Number(move.id), revision: Number(move.revision) + 1, changed: changes.map(([k]) => k) };
  });
}

export async function escalate(scope, input) {
  const clear = input.clear === '1' || input.clear === true;
  const reason = clear ? '' : str(input.reason, { max: 300, min: 1, label: 'Reason' });
  return tx(async (db) => {
    const { move, side } = await lockMove(db, scope, input.move_id);
    checkRev(move, input); isOpen(move);
    if (clear && side !== 'provider') fail(403, 'Only the business doing the work clears an escalation.');
    await db.run('UPDATE concierge_moves SET escalated_at=?, escalated_reason=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [clear ? null : new Date(), reason, move.id]);
    await logMove(db, move.id, scope, 'escalation', clear ? 'Escalation cleared.' : `Escalated by the ${side}: ${reason}`);
    return { id: Number(move.id), escalated: !clear, revision: Number(move.revision) + 1 };
  });
}

export async function assign(scope, input) {
  const uid = input.assignee_user_id == null || input.assignee_user_id === '' ? null : idOf(input.assignee_user_id, 'Assignee');
  return tx(async (db) => {
    const { move } = await lockMove(db, scope, input.move_id, ['provider']);
    checkRev(move, input);
    if (uid && !(await db.get('SELECT id FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [uid, move.to_workspace_id]))) fail(400, 'The assignee must be an active member of this workspace');
    await db.run('UPDATE concierge_moves SET assignee_user_id=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [uid, move.id]);
    await activity(db, scope, 'concierge.move.assigned', move.id, uid ? `user ${uid}` : 'unassigned');
    return { id: Number(move.id), assignee_user_id: uid, revision: Number(move.revision) + 1 };
  });
}

// Cancel (spec Flow 6, without the documents half): the referrer may cancel until the provider has a job; the provider
// cancels any time. Draft work orders of the move are cancelled; dispatched, viewed, accepted and in-progress ones are named and
// kept for the office to call off by hand. Requests not yet accepted are cancelled; waiting repairs are declined.
export async function cancelMove(scope, input) {
  const reason = str(input.reason, { max: 300, label: 'Reason' });
  return tx(async (db) => {
    const { move, side } = await lockMove(db, scope, input.move_id);
    checkRev(move, input); isOpen(move);
    if (side === 'referrer' && move.job_id) fail(409, 'The provider has started work on this move. Ask them to cancel it.');
    const ps = { workspaceId: Number(move.to_workspace_id), projectId: Number(move.to_project_id), userId: scope.userId ?? null };
    const wos = move.job_id ? await db.all('SELECT wo.id, wo.title, wo.status FROM field_work_orders wo JOIN concierge_request_items i ON i.work_order_id=wo.id JOIN concierge_requests r ON r.id=i.request_id WHERE r.move_id=? AND wo.workspace_id=? AND wo.project_id=? FOR UPDATE', [move.id, ps.workspaceId, ps.projectId]) : [];
    const drafts = wos.filter((w) => w.status === 'draft');
    const kept = wos.filter((w) => w.status !== 'draft' && isOpenWorkOrder(w.status)).map((w) => ({ id: Number(w.id), title: w.title, status: w.status }));
    for (const w of drafts) {
      await db.run("UPDATE field_work_orders SET status='canceled', status_note='move cancelled', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [w.id]);
      await writeLog(db, ps, move.job_id, 'work_order', `Work order #${w.id} "${w.title}": Draft -> Canceled (Concierge move #${move.id} cancelled)`, { source: 'app' });
    }
    if (drafts.length) await db.run("UPDATE concierge_request_items SET status='declined', route='declined', updated_at=CURRENT_TIMESTAMP(3) WHERE work_order_id IN (?)", [drafts.map((w) => w.id)]);
    await db.run("UPDATE concierge_request_items i JOIN concierge_requests r ON r.id=i.request_id SET i.status='declined', i.route='declined', i.updated_at=CURRENT_TIMESTAMP(3) WHERE r.move_id=? AND i.status='proposed'", [move.id]);
    await db.run("UPDATE concierge_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE move_id=? AND status IN ('new','reviewed')", [move.id]);
    await db.run("UPDATE concierge_moves SET status='cancelled', cancelled_at=CURRENT_TIMESTAMP(3), revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [move.id]);
    await logMove(db, move.id, scope, 'cancel', `Cancelled by the ${side}${reason ? `: ${reason}` : ''}.${drafts.length ? ` ${drafts.length} draft work order(s) cancelled.` : ''}${kept.length ? ` Still open: ${kept.map((w) => `#${w.id} ${w.title}`).join(', ')}.` : ''}`);
    return { id: Number(move.id), status: 'cancelled', canceled_work_orders: drafts.map((w) => Number(w.id)), kept };
  });
}
