// GoHighLevel-compatible CRM endpoints over the NATIVE CRM (api-parity batch 3, 2026-10-02).
// Paths and JSON shapes follow GHL API v2 (services.leadconnectorhq.com) under /api/v1/ghl, so an agent or script
// written for GHL can point at RankHub. Nothing here calls GoHighLevel: every read and write is the native CRM
// (src/crm/store.js, plus src/crm/depth.js when it exists). A GHL "location" is a RankHub project (locationId =
// project id, which must belong to the key's workspace).
//   reads   GET, and POST .../search: scope read
//   writes  POST/PUT/DELETE: scope write (security.permissionFor), CSRF-exempt only for Bearer keys (sessions still
//           need the CSRF token), audited as crm_activity action api.ghl.<op> with the key id, never with PII
//   send    POST /conversations/messages is disabled (403 send_disabled): GoHighLevel keeps all sending.
// New CRM modules slot in through OPTIONAL below: when src/crm/depth.js (companies, custom fields, tags, lost
// reasons, deal status) lands on main, the matching endpoints start serving it with no change here.
import * as crm from '../crm/store.js';
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded } from '../crm/placeholder-email.js';
import * as cx from '../crm/contacts-extra.js'; // W1.1: birthday, owner, other emails and phones
import { readExtraList } from '../crm/contact-config.js';
import { q, one } from '../db.js';
import * as team from '../field/team.js';
import { contactOwnSql } from '../field/job-access.js'; // W1.7 D-A1-129
import { makeSitesRoutes } from './ghl-sites.js'; // lane 11: funnels and blogs
import * as brand from '../crm/brand-boards.js'; // GHL lane 12 (296): Brand Boards design kits
import { workflowRoutes, workflowApiOn } from './workflow-w48.js'; // W4.8 lane H (CRM_WORKFLOW_API)

// Optional CRM modules owned by the CRM agent (branches ghl-b1-* / ghl-batch-*). Loaded once; absent on main today.
let OPTIONAL = null;
async function optional() {
  if (OPTIONAL) return OPTIONAL;
  OPTIONAL = { depth: await import('../crm/depth.js').catch(() => null) };
  return OPTIONAL;
}

class GhlError extends Error {
  constructor(status, error, message) { super(message); this.status = status; this.error = error; }
}
const fail = (status, error, message) => { throw new GhlError(status, error, message); };

const iso = (d) => (d instanceof Date ? d.toISOString() : d ? new Date(d).toISOString() : null);
const splitName = (name = '') => {
  const parts = String(name).trim().split(/\s+/);
  return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') };
};
const joinName = (b) => String(b.name || [b.firstName, b.lastName].filter(Boolean).join(' ') || b.contactName || '').trim();

export function contactOut(c, locationId) {
  const { firstName, lastName } = splitName(c.name);
  return {
    id: String(c.id), locationId: String(locationId), contactName: c.name, name: c.name, firstName, lastName,
    email: c.email || null, phone: c.phone || null, companyName: c.company || null, source: c.source || null,
    tags: c.tags || [], dateAdded: iso(c.created_at), archived: !!c.archived_at, type: 'lead',
    customFields: c.customFields || [],
    // W1.1: the contact's birthday, its own owner (not the deal owner) and its other emails and phone numbers
    dateOfBirth: c.birthday instanceof Date ? c.birthday.toISOString().slice(0, 10) : c.birthday ? String(c.birthday).slice(0, 10) : null,
    assignedTo: c.owner_id ? String(c.owner_id) : null,
    additionalEmails: readExtraList(c.extra_emails).map((x) => x.value), additionalPhones: readExtraList(c.extra_phones).map((x) => x.value),
  };
}
// PR #142 review 2, blocker 2: deal amounts are job prices since the journey. A caller (a session, or an API key acting
// as its user) without money.view gets monetaryValue null, the same masking as the CRM board.
function opportunityOut(o, locationId, pipelineId, { hideMoney = false } = {}) {
  return {
    id: String(o.id), name: o.title, monetaryValue: hideMoney ? null : Number(o.amount_cents || 0) / 100, pipelineId: String(pipelineId ?? o.pipeline_id ?? ''),
    pipelineStageId: String(o.stage_id), status: o.status || (o.kind === 'won' ? 'won' : o.kind === 'lost' ? 'lost' : 'open'),
    contactId: String(o.contact_id), contact: o.contact_name ? { id: String(o.contact_id), name: o.contact_name } : undefined,
    assignedTo: o.assignee_id ? String(o.assignee_id) : null, assignedToName: o.assignee_id ? (o.assignee_name || null) : null, locationId: String(locationId), createdAt: iso(o.created_at), archived: !!o.archived_at,
  };
}
function taskOut(t) {
  return { id: String(t.id), title: t.title, body: null, contactId: String(t.contact_id), dueDate: iso(t.due_at), completed: !!t.completed_at, assignedTo: t.assignee_id ? String(t.assignee_id) : null, dateAdded: iso(t.created_at) };
}

// ---------------------------------------------------------------- scope + audit
async function scopeFor(req, locationId) {
  const ws = req.auth.workspace;
  let id = locationId;
  if (id == null || id === '' || id === '_') {
    const first = await one('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 1', [ws.id]);
    if (!first) fail(404, 'unknown_location', 'This workspace has no project (GHL location). Create one first.');
    id = first.id;
  }
  const p = await one('SELECT id, name, domain, location_name, created_at FROM projects WHERE id = ? AND workspace_id = ?', [Number(id), ws.id]);
  if (!p) fail(404, 'unknown_location', `Location ${locationId} is not a project in this workspace (locationId = RankHub project id).`);
  return { scope: { workspaceId: ws.id, projectId: p.id, userId: req.auth.user.id, role: req.auth.user.role }, project: p };
}
async function hidesMoney(req, scope) {
  if (!req.auth?.user?.id) return true;
  return !(await team.can({ workspaceId: scope.workspaceId, projectId: scope.projectId, userId: req.auth.user.id }, 'money.view'));
}
// Finds the project of a record id (contacts/opportunities/tasks carry project_id) inside the key's workspace.
async function scopeOfRecord(req, table, id) {
  const allowed = { contact: 'crm_contacts', opportunity: 'crm_opportunities', task: 'crm_tasks' };
  const row = await one(`SELECT project_id FROM ${allowed[table]} WHERE id = ? AND workspace_id = ?`, [Number(id) || 0, req.auth.workspace.id]);
  if (!row) fail(404, 'not_found', `No such ${table} in this workspace.`);
  return scopeFor(req, row.project_id);
}
async function audit(req, scope, op, entityId) {
  const via = req.auth.apiKey ? `key #${req.auth.apiKey.id}` : 'session';
  await crm.activity({ run: q }, scope, `api.ghl.${op}`.slice(0, 40), entityId ?? null, `${via} ${req.method} ${req.url.split('?')[0]}`.slice(0, 500));
}

const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
const loc = (req) => body(req).locationId ?? body(req).location_id ?? req.query.locationId ?? req.query.location_id;

// ---------------------------------------------------------------- contacts
async function searchContacts(req) {
  const b = { ...req.query, ...body(req) };
  const { scope } = await scopeFor(req, loc(req));
  const limit = Math.min(100, Math.max(1, Number(b.pageLimit ?? b.limit) || 20));
  const page = Math.max(1, Number(b.page) || 1);
  const tag = b.tag || (Array.isArray(b.filters) ? b.filters.find((f) => f.field === 'tags' && f.value)?.value : undefined);
  const r = await crm.listContacts(scope, { search: b.query ?? b.q ?? '', tag: Array.isArray(tag) ? tag[0] : tag, limit, offset: b.startAfter ? Number(b.startAfter) : (page - 1) * limit });
  return { contacts: r.items.map((c) => contactOut(c, scope.projectId)), total: r.total, meta: { total: r.total, page, pageLimit: limit } };
}
async function readContactOut(scope, id) {
  const c = await crm.readContact(scope, id);
  const { depth } = await optional();
  if (depth?.fieldValues) {
    const vals = await depth.fieldValues(scope, 'contact', [c.id]).catch(() => null);
    const v = vals?.get ? vals.get(c.id) : vals?.[c.id];
    if (v) c.customFields = Object.entries(v).map(([id, value]) => ({ id: String(id), value }));
  }
  return contactOut(c, scope.projectId);
}
// W1.1: dateOfBirth (YYYY-MM-DD, '' clears), assignedTo (a user of the workspace, '' or null clears), additionalEmails and additionalPhones
// (replace the lists). Anything not sent stays as it was.
async function applyExtras(scope, id, b) {
  const has = (k) => Object.hasOwn(b, k);
  if (!['dateOfBirth', 'assignedTo', 'additionalEmails', 'additionalPhones'].some(has)) return;
  const cur = await crm.readContact(scope, id);
  const input = { contact_id: cur.id, revision: cur.revision };
  if (has('dateOfBirth')) input.birthday = b.dateOfBirth ?? '';
  if (has('assignedTo')) input.owner_id = b.assignedTo ?? '';
  if (has('additionalEmails')) input.extra_emails = b.additionalEmails ?? [];
  if (has('additionalPhones')) input.extra_phones = b.additionalPhones ?? [];
  await cx.updateContactFull(scope, input);
}
async function createContact(req) {
  const b = body(req);
  const { scope } = await scopeFor(req, loc(req));
  const classified = classifyEmail(b.email);
  const created = await crm.createContactTx(scope, { name: joinName(b), email: classified.email, phone: b.phone, company: b.companyName ?? b.company, source: String(b.source || 'api').slice(0, 40) });
  if (isPlaceholderReason(classified.reason)) await crm.tx((db) => recordPlaceholderIfNeeded(db, scope, created.id, classified, b.email));
  if (Array.isArray(b.tags) && b.tags.length) await crm.setTags(scope, { contact_id: created.id, tags: b.tags });
  await applyExtras(scope, created.id, b);
  await audit(req, scope, 'contact.create', created.id);
  return { contact: await readContactOut(scope, created.id) };
}
async function updateContact(req, id) {
  const b = body(req);
  const { scope } = await scopeOfRecord(req, 'contact', id);
  const cur = await crm.readContact(scope, id);
  const name = joinName(b) || cur.name;
  // GHL has no revision field: the API write is last-write-wins on the current revision.
  await crm.updateContact(scope, { contact_id: cur.id, revision: cur.revision, name, email: b.email, phone: b.phone, company: b.companyName ?? b.company });
  if (Array.isArray(b.tags)) await crm.setTags(scope, { contact_id: cur.id, tags: b.tags });
  await applyExtras(scope, cur.id, b);
  await audit(req, scope, 'contact.update', cur.id);
  return { succeded: true, contact: await readContactOut(scope, cur.id) };
}
async function upsertContact(req) {
  const b = body(req);
  const { scope } = await scopeFor(req, loc(req));
  const email = String(b.email || '').trim().toLowerCase();
  const existing = email ? await one('SELECT id FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND email = ?', [scope.workspaceId, scope.projectId, email]) : null;
  if (!existing) return { new: true, ...(await createContact(req)) };
  const r = await updateContact(req, existing.id);
  return { new: false, contact: r.contact };
}
async function changeTags(req, id, mode) {
  const b = body(req);
  const list = [].concat(b.tags || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  if (!list.length) fail(400, 'bad_request', 'Send { "tags": ["tag"] }.');
  const { scope } = await scopeOfRecord(req, 'contact', id);
  const cur = await crm.readContact(scope, id);
  const next = mode === 'add' ? [...new Set([...cur.tags, ...list])] : cur.tags.filter((t) => !list.includes(t));
  const r = await crm.setTags(scope, { contact_id: cur.id, tags: next });
  await audit(req, scope, `contact.tags.${mode}`, cur.id);
  return { tags: r.tags };
}

// ---------------------------------------------------------------- opportunities
async function pipelinesOf(scope) {
  await crm.ensurePipeline(scope);
  const pipelines = await crm.listPipelines(scope);
  const stages = await q('SELECT id, pipeline_id, name, position, kind FROM crm_stages WHERE workspace_id = ? ORDER BY position, id', [scope.workspaceId]);
  return pipelines.map((p) => ({ id: String(p.id), name: p.name, locationId: String(scope.projectId), stages: stages.filter((s) => s.pipeline_id === p.id).map((s) => ({ id: String(s.id), name: s.name, position: s.position, kind: s.kind })) }));
}
const OPP_SQL = `SELECT o.*, c.name AS contact_name, s.name AS stage_name, s.kind, s.pipeline_id, ou.name AS assignee_name FROM crm_opportunities o
  JOIN crm_stages s ON s.id = o.stage_id AND s.workspace_id = o.workspace_id
  JOIN crm_contacts c ON c.id = o.contact_id AND c.workspace_id = o.workspace_id
  LEFT JOIN users ou ON ou.id = o.assignee_id AND ou.workspace_id = o.workspace_id`;
async function searchOpportunities(req) {
  const b = { ...req.query, ...body(req) };
  const { scope } = await scopeFor(req, loc(req));
  await crm.ensurePipeline(scope);
  const where = ['o.workspace_id = ?', 'o.project_id = ?'];
  const args = [scope.workspaceId, scope.projectId];
  if (!['true', true, '1'].includes(b.archived)) where.push('o.archived_at IS NULL');
  if (b.pipeline_id || b.pipelineId) { where.push('s.pipeline_id = ?'); args.push(Number(b.pipeline_id || b.pipelineId)); }
  if (b.pipeline_stage_id || b.pipelineStageId) { where.push('o.stage_id = ?'); args.push(Number(b.pipeline_stage_id || b.pipelineStageId)); }
  if (b.contact_id || b.contactId) { where.push('o.contact_id = ?'); args.push(Number(b.contact_id || b.contactId)); }
  if (b.status && b.status !== 'all') { where.push('o.status = ?'); args.push(String(b.status)); }
  const owner = b.assigned_to ?? b.assignedTo; // the owner: a user id, or 'unassigned' for deals with none
  if (owner === 'unassigned' || owner === 'none') where.push('o.assignee_id IS NULL');
  else if (owner !== undefined && owner !== null && owner !== '') { where.push('o.assignee_id = ?'); args.push(Number(owner) || 0); }
  const vis = await crm.dealVisibilitySql(scope, 'o'); // W1.3 GHL-103: and assigned-only: no deal of a pipeline or job this login may not see
  if (vis.sql) { where.push(vis.sql.replace(/^ AND /, '')); args.push(...vis.args); }
  if (b.q || b.query) { where.push('(o.title LIKE ? OR c.name LIKE ?)'); const s = `%${String(b.q || b.query).slice(0, 160)}%`; args.push(s, s); }
  const limit = Math.min(100, Math.max(1, Number(b.limit) || 20));
  const page = Math.max(1, Number(b.page) || 1);
  const total = Number((await one(`SELECT COUNT(*) AS n FROM (${OPP_SQL} WHERE ${where.join(' AND ')}) x`, args)).n);
  const rows = await q(`${OPP_SQL} WHERE ${where.join(' AND ')} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`, [...args, limit, (page - 1) * limit]);
  const hideMoney = await hidesMoney(req, scope);
  return { opportunities: rows.map((o) => opportunityOut(o, scope.projectId, undefined, { hideMoney })), meta: { total, currentPage: page, limit } };
}
async function getOpportunity(req, id) {
  const { scope } = await scopeOfRecord(req, 'opportunity', id);
  const vis = await crm.dealVisibilitySql(scope, 'o');
  const o = await one(`${OPP_SQL} WHERE o.id = ? AND o.workspace_id = ? AND o.project_id = ?${vis.sql}`, [Number(id), scope.workspaceId, scope.projectId, ...vis.args]);
  if (!o) fail(404, 'not_found', 'No such opportunity in this workspace.');
  return { opportunity: opportunityOut(o, scope.projectId, undefined, { hideMoney: await hidesMoney(req, scope) }) };
}
async function createOpportunity(req) {
  const b = body(req);
  const { scope } = await scopeFor(req, loc(req));
  const stage = b.pipelineStageId || (await pipelinesOf(scope)).find((p) => !b.pipelineId || p.id === String(b.pipelineId))?.stages[0]?.id;
  const r = await crm.createOpportunityTx(scope, { contact_id: b.contactId, stage_id: stage, title: b.name || b.title, amount_cents: b.monetaryValue == null ? 0 : Math.round(Number(b.monetaryValue) * 100) });
  await audit(req, scope, 'opportunity.create', r.id);
  return getOpportunity(req, r.id);
}
async function setStatus(req, scope, id, status) {
  const { depth } = await optional();
  if (!['open', 'won', 'lost', 'abandoned'].includes(String(status))) fail(400, 'bad_request', 'status must be open, won, lost or abandoned.');
  if (depth?.setDealStatus) return depth.setDealStatus(scope, { opportunity_id: id, status, lost_reason_id: body(req).lostReasonId });
  // Without the deal-status module: the column exists (migration 052); write it directly, scoped and audited.
  const st = String(status);
  const r = await q(`UPDATE crm_opportunities SET closed_at=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at ELSE CURRENT_TIMESTAMP(3) END, closed_at_source=CASE WHEN ?='open' THEN NULL WHEN status=? THEN closed_at_source ELSE 'event' END, status = ? WHERE id = ? AND workspace_id = ? AND project_id = ?`, [st, st, st, st, st, Number(id), scope.workspaceId, scope.projectId]); // repair-09
  if (!r.affectedRows) fail(404, 'not_found', 'No such opportunity in this workspace.');
  await crm.activity({ run: q }, scope, 'opportunity.status', Number(id), String(status));
  return { id: Number(id), status };
}
async function updateOpportunity(req, id) {
  const b = body(req);
  const { scope } = await scopeOfRecord(req, 'opportunity', id);
  const cur = await one('SELECT * FROM crm_opportunities WHERE id = ? AND workspace_id = ?', [Number(id), scope.workspaceId]);
  // Amount/title first, then the stage move: a move into Won creates the field job from the deal as stored,
  // so it must already carry the new amount.
  if (b.name != null || b.monetaryValue != null || b.assignedTo !== undefined) {
    await crm.updateOpportunity(scope, { opportunity_id: cur.id, title: b.name ?? cur.title, amount_cents: b.monetaryValue == null ? cur.amount_cents : Math.round(Number(b.monetaryValue) * 100), assignee_id: b.assignedTo === undefined ? cur.assignee_id : b.assignedTo });
  }
  if (b.pipelineStageId && String(b.pipelineStageId) !== String(cur.stage_id)) {
    await crm.moveOpportunity(scope, { opportunity_id: cur.id, stage_id: b.pipelineStageId, expected_stage_id: cur.stage_id });
  }
  if (b.status) await setStatus(req, scope, cur.id, b.status);
  await audit(req, scope, 'opportunity.update', cur.id);
  return getOpportunity(req, cur.id);
}

// ---------------------------------------------------------------- tasks + notes
async function contactTasks(req, contactId) {
  const { scope } = await scopeOfRecord(req, 'contact', contactId);
  const rows = (await crm.listTasks(scope, { status: 'all' })).filter((t) => String(t.contact_id) === String(contactId));
  return { tasks: rows.map(taskOut) };
}
async function createTask(req, contactId) {
  const b = body(req);
  const { scope } = await scopeOfRecord(req, 'contact', contactId);
  const t = await crm.createTaskTx(scope, { contact_id: contactId, title: b.title, due_at: b.dueDate, assignee_id: b.assignedTo });
  // The follow-up reminder job is queued exactly as the page does it.
  const { scheduleFollowup } = await import('../crm/followups.js');
  await scheduleFollowup({ workspaceId: scope.workspaceId, taskId: t.id, dueAt: t.due_at }).catch(() => {});
  if (b.completed === true) await crm.completeTask(scope, { task_id: t.id, completed: true });
  await audit(req, scope, 'task.create', t.id);
  return { task: taskOut(await one('SELECT * FROM crm_tasks WHERE id = ?', [t.id])) };
}
async function updateTask(req, contactId, taskId, completedOnly) {
  const b = body(req);
  const { scope } = await scopeOfRecord(req, 'task', taskId);
  const cur = await one('SELECT * FROM crm_tasks WHERE id = ? AND workspace_id = ? AND contact_id = ?', [Number(taskId), scope.workspaceId, Number(contactId)]);
  if (!cur) fail(404, 'not_found', 'No such task for this contact.');
  if (!completedOnly && (b.title != null || b.dueDate !== undefined || b.assignedTo !== undefined)) {
    await crm.updateTask(scope, { task_id: cur.id, title: b.title ?? cur.title, due_at: b.dueDate === undefined ? cur.due_at?.toISOString?.() ?? cur.due_at : b.dueDate, assignee_id: b.assignedTo === undefined ? cur.assignee_id : b.assignedTo });
  }
  if (b.completed !== undefined) await crm.completeTask(scope, { task_id: cur.id, completed: b.completed === true || b.completed === 'true' });
  await audit(req, scope, completedOnly ? 'task.complete' : 'task.update', cur.id);
  return { task: taskOut(await one('SELECT * FROM crm_tasks WHERE id = ?', [cur.id])) };
}
async function contactNotes(req, contactId) {
  const { scope } = await scopeOfRecord(req, 'contact', contactId);
  const rows = await crm.listNotes(scope, contactId);
  return { notes: rows.map((n) => ({ id: String(n.id), body: n.body, contactId: String(contactId), dateAdded: iso(n.created_at), userName: n.author || null })) };
}
async function createNote(req, contactId) {
  const { scope } = await scopeOfRecord(req, 'contact', contactId);
  const r = await crm.addNote(scope, { contact_id: contactId, body: body(req).body });
  await audit(req, scope, 'note.create', Number(contactId));
  return { note: { id: String(r.id), body: String(body(req).body), contactId: String(contactId), dateAdded: new Date().toISOString() } };
}

// ---------------------------------------------------------------- locations, fields, tags
function locationOut(p) {
  return { id: String(p.id), name: p.name, website: p.domain ? `https://${p.domain}` : null, domain: p.domain, address: p.location_name || null, dateAdded: iso(p.created_at) };
}
const BUILTIN_FIELDS = [
  ['contact.name', 'Full name', 'TEXT'], ['contact.email', 'Email', 'EMAIL'], ['contact.phone', 'Phone', 'PHONE'],
  ['contact.company_name', 'Company', 'TEXT'], ['contact.source', 'Source', 'TEXT'], ['contact.tags', 'Tags', 'MULTIPLE_OPTIONS'],
];
async function customFields(req, locationId) {
  const { scope } = await scopeFor(req, locationId);
  const out = BUILTIN_FIELDS.map(([fieldKey, name, dataType]) => ({ id: fieldKey, name, fieldKey, dataType, model: 'contact', standard: true }));
  const { depth } = await optional();
  if (depth?.listFields) {
    for (const model of ['contact', 'opportunity', 'company']) {
      const rows = await depth.listFields(scope, model).catch(() => []);
      for (const f of rows || []) out.push({ id: String(f.id), name: f.label || f.name, fieldKey: `${model}.${f.key || f.field_key || f.id}`, dataType: String(f.type || 'text').toUpperCase(), model, standard: false, options: f.options || undefined });
    }
  }
  return { customFields: out, note: depth?.listFields ? undefined : 'Built-in fields only: custom fields arrive with the CRM custom-fields module.' };
}
async function locationTags(req, locationId) {
  const { scope } = await scopeFor(req, locationId);
  const { depth } = await optional();
  if (depth?.listTags) {
    const rows = await depth.listTags(scope).catch(() => null);
    if (rows) return { tags: rows.map((t) => ({ id: String(t.tag ?? t.name ?? t), name: String(t.tag ?? t.name ?? t), count: t.n ?? t.count })) };
  }
  const rows = await q('SELECT t.tag, COUNT(*) AS n FROM crm_contact_tags t JOIN crm_contacts c ON c.id = t.contact_id AND c.workspace_id = t.workspace_id WHERE t.workspace_id = ? AND c.project_id = ? GROUP BY t.tag ORDER BY t.tag', [scope.workspaceId, scope.projectId]);
  return { tags: rows.map((r) => ({ id: r.tag, name: r.tag, count: Number(r.n) })) };
}

// ---------------------------------------------------------------- calendars (follow-up due dates until native calendars land)
const FOLLOWUPS = 'rankhub-follow-ups';
async function calendars(req) {
  const { scope } = await scopeFor(req, loc(req));
  return { calendars: [{ id: FOLLOWUPS, name: 'Follow-ups (RankHub CRM tasks)', locationId: String(scope.projectId), calendarType: 'personal', description: 'Read-only: every follow-up with a due date. Native calendars are on the CRM roadmap.' }] };
}
async function calendarEvents(req) {
  const { scope } = await scopeFor(req, loc(req));
  const start = req.query.startTime ? new Date(Number(req.query.startTime) || req.query.startTime) : new Date(Date.now() - 30 * 86400000);
  const end = req.query.endTime ? new Date(Number(req.query.endTime) || req.query.endTime) : new Date(Date.now() + 90 * 86400000);
  if (req.query.calendarId && req.query.calendarId !== FOLLOWUPS) return { events: [] };
  const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129
  const rows = await q(`SELECT t.*, c.name AS contact_name FROM crm_tasks t JOIN crm_contacts c ON c.id = t.contact_id AND c.workspace_id = t.workspace_id
    WHERE t.workspace_id = ? AND t.project_id = ? AND t.due_at IS NOT NULL AND t.due_at BETWEEN ? AND ?${mine.sql} ORDER BY t.due_at LIMIT 500`, [scope.workspaceId, scope.projectId, start, end, ...mine.args]);
  return {
    events: rows.map((t) => ({ id: `task-${t.id}`, calendarId: FOLLOWUPS, locationId: String(scope.projectId), contactId: String(t.contact_id), title: t.title, startTime: iso(t.due_at), endTime: iso(new Date(new Date(t.due_at).getTime() + 30 * 60000)), appointmentStatus: t.completed_at ? 'showed' : 'confirmed', assignedUserId: t.assignee_id ? String(t.assignee_id) : null, source: 'crm_tasks' })),
  };
}

// ---------------------------------------------------------------- conversations (read only: notes + activity until the native inbox lands)
async function searchConversations(req) {
  const { scope } = await scopeFor(req, loc(req));
  const args = [scope.workspaceId, scope.projectId];
  let extra = '';
  if (req.query.contactId) { extra = ' AND c.id = ?'; args.push(Number(req.query.contactId)); }
  const mine = await contactOwnSql(scope, 'c'); extra += mine.sql; args.push(...mine.args); // W1.7 D-A1-129
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
  const rows = await q(`SELECT c.id AS contact_id, c.name, MAX(n.created_at) AS last_at, COUNT(n.id) AS n FROM crm_contacts c JOIN crm_notes n ON n.contact_id = c.id AND n.workspace_id = c.workspace_id
    WHERE c.workspace_id = ? AND c.project_id = ?${extra} GROUP BY c.id, c.name ORDER BY last_at DESC LIMIT ${limit}`, args);
  return { conversations: rows.map((r) => ({ id: `contact-${r.contact_id}`, contactId: String(r.contact_id), locationId: String(scope.projectId), fullName: r.name, lastMessageDate: iso(r.last_at), lastMessageType: 'TYPE_NOTE', type: 'TYPE_INTERNAL', unreadCount: 0, messageCount: Number(r.n) })), total: rows.length, note: 'Notes per contact. Messages sent through GoHighLevel are not here; sending stays in GHL.' };
}
async function conversationMessages(req, conversationId) {
  const m = /^contact-(\d+)$/.exec(String(conversationId));
  if (!m) fail(404, 'not_found', 'Conversation ids are contact-<contactId> (notes of that contact).');
  const notes = await contactNotes(req, m[1]);
  return { messages: { lastMessageId: notes.notes[0]?.id || null, nextPage: false, messages: notes.notes.map((n) => ({ id: n.id, conversationId, contactId: n.contactId, body: n.body, dateAdded: n.dateAdded, direction: 'internal', messageType: 'TYPE_NOTE', userName: n.userName })) } };
}

// ---------------------------------------------------------------- forms
async function forms(req, type = null) {
  const { scope } = await scopeFor(req, loc(req));
  const want = type || (['form', 'survey', 'quiz'].includes(req.query.type) ? req.query.type : null); // W5.2 GHL-712: surveys have their own paths; ?type= narrows the shared list
  const rows = (await crm.listForms(scope)).filter((f) => !want || (f.form_type || 'form') === want);
  return { [type ? 'surveys' : 'forms']: rows.map((f) => ({ id: String(f.id), name: f.title, type: f.form_type || 'form', locationId: String(scope.projectId), active: !!f.active })), total: rows.length };
}
// W5.2 GHL-707 / GHL-712: submissions of forms (or of surveys and quizzes) with filters: formId, contactId, startAt, endAt (dates or Unix times), q (name or email),
// limit (1 to 100) and page. A contact or form of another workspace or project never shows; a login limited to its own contacts sees only theirs.
async function formSubmissions(req, type = null) {
  const { scope } = await scopeFor(req, loc(req));
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 100);
  const page = Math.max(Number(req.query.page) || 1, 1);
  let rows;
  try {
    rows = await crm.listSubmissions(scope, req.query.formId || null, { contact_id: req.query.contactId, from: req.query.startAt, to: req.query.endAt, form_type: type || (['form', 'survey', 'quiz'].includes(req.query.type) ? req.query.type : undefined), limit: 500, offset: 0 });
  } catch (e) { if (e.crm) fail(e.statusCode, 'invalid_request', e.message); throw e; }
  const needle = String(req.query.q || '').trim().toLowerCase();
  if (needle) rows = rows.filter((x) => String(x.name || '').toLowerCase().includes(needle) || String(x.email || '').toLowerCase().includes(needle));
  const total = rows.length;
  const out = rows.slice((page - 1) * limit, page * limit).map((x) => ({ id: String(x.id), formId: String(x.form_id), contactId: String(x.contact_id), name: x.name, email: x.email, createdAt: iso(x.created_at), score: x.score ?? undefined, result: x.result_title ?? undefined, others: x.answers ?? undefined }));
  return { submissions: out, meta: { total, currentPage: page, nextPage: page * limit < total ? page + 1 : null, prevPage: page > 1 ? page - 1 : null } };
}

// ---------------------------------------------------------------- design kits (Brand Boards, GHL lane 12)
// A kit belongs to one project (location). Reads need the read scope, writes the write scope; DELETE removes the kit for good.
const kitOut = (k) => ({ id: String(k.id), title: k.title, status: k.status, isDefault: k.isDefault, logo: k.logo, colors: k.colors, fonts: k.fonts, buttonRadius: k.buttonRadius, createdAt: k.createdAt, updatedAt: k.updatedAt });
const kitInput = (b) => ({ title: b.title, status: b.status, logo_url: b.logo?.url ?? b.logo_url, logo_alt: b.logo?.alt ?? b.logo_alt, colors: b.colors, fonts: b.fonts, button_radius: b.buttonRadius ?? b.button_radius });
async function kitScope(req, id) {
  const row = await one('SELECT project_id FROM crm_brand_boards WHERE id = ? AND workspace_id = ?', [Number(id) || 0, req.auth.workspace.id]);
  if (!row) fail(404, 'not_found', 'No such design kit in this workspace.');
  return scopeFor(req, row.project_id);
}
async function listKits(req) {
  const { scope } = await scopeFor(req, loc(req));
  const kits = await brand.listBoards(scope);
  return { designKits: kits.map(kitOut), meta: { total: kits.length } };
}
async function getKit(req, id) { const { scope } = await kitScope(req, id); return { designKit: kitOut(await brand.readBoard(scope, id)) }; }
async function createKit(req) {
  const { scope } = await scopeFor(req, loc(req));
  const made = await brand.saveBoard(scope, kitInput(body(req)));
  await audit(req, scope, 'designkit.create', made.id);
  return { designKit: kitOut(await brand.readBoard(scope, made.id)) };
}
async function updateKit(req, id) {
  const { scope } = await kitScope(req, id);
  const cur = await brand.readBoard(scope, id);
  const b = body(req);
  // A missing field keeps what the kit has, so a PUT of one colour never blanks the rest.
  const merged = { title: b.title ?? cur.title, status: b.status ?? cur.status, logo_url: b.logo?.url ?? b.logo_url ?? cur.logo.url, logo_alt: b.logo?.alt ?? b.logo_alt ?? cur.logo.alt, colors: { ...cur.colors, ...(b.colors || {}) }, fonts: { ...cur.fonts, ...(b.fonts || {}) }, button_radius: b.buttonRadius ?? b.button_radius ?? cur.buttonRadius };
  await brand.saveBoard(scope, { ...merged, board_id: id });
  if (b.isDefault === true) await brand.setDefaultBoard(scope, { board_id: id });
  await audit(req, scope, 'designkit.update', Number(id));
  return { designKit: kitOut(await brand.readBoard(scope, id)) };
}
async function deleteKit(req, id) {
  const { scope } = await kitScope(req, id);
  await brand.deleteBoard(scope, { board_id: id, confirm: '1' });
  await audit(req, scope, 'designkit.delete', Number(id));
  return { succeded: true, deleted: true };
}

// ---------------------------------------------------------------- routes
export const GHL_ROUTES = [
  // [method, path, handler, class]
  ['POST', '/api/v1/ghl/contacts/search', (req) => searchContacts(req), 'read'],
  ['GET', '/api/v1/ghl/contacts/', (req) => searchContacts(req), 'read'],
  ['POST', '/api/v1/ghl/contacts/', (req) => createContact(req), 'write'],
  ['POST', '/api/v1/ghl/contacts/upsert', (req) => upsertContact(req), 'write'],
  ['GET', '/api/v1/ghl/contacts/:contactId', async (req) => { const { scope } = await scopeOfRecord(req, 'contact', req.params.contactId); return { contact: await readContactOut(scope, req.params.contactId) }; }, 'read'],
  ['PUT', '/api/v1/ghl/contacts/:contactId', (req) => updateContact(req, req.params.contactId), 'write'],
  ['DELETE', '/api/v1/ghl/contacts/:contactId', async (req) => { const { scope } = await scopeOfRecord(req, 'contact', req.params.contactId); await crm.archiveContact(scope, { contact_id: req.params.contactId, archived: true }); await audit(req, scope, 'contact.archive', Number(req.params.contactId)); return { succeded: true, archived: true, note: 'Archived (soft delete); restore from the Contacts page.' }; }, 'write'],
  ['POST', '/api/v1/ghl/contacts/:contactId/tags', (req) => changeTags(req, req.params.contactId, 'add'), 'write'],
  ['DELETE', '/api/v1/ghl/contacts/:contactId/tags', (req) => changeTags(req, req.params.contactId, 'remove'), 'write'],
  ['GET', '/api/v1/ghl/contacts/:contactId/notes', (req) => contactNotes(req, req.params.contactId), 'read'],
  ['POST', '/api/v1/ghl/contacts/:contactId/notes', (req) => createNote(req, req.params.contactId), 'write'],
  ['GET', '/api/v1/ghl/contacts/:contactId/tasks', (req) => contactTasks(req, req.params.contactId), 'read'],
  ['POST', '/api/v1/ghl/contacts/:contactId/tasks', (req) => createTask(req, req.params.contactId), 'write'],
  ['PUT', '/api/v1/ghl/contacts/:contactId/tasks/:taskId', (req) => updateTask(req, req.params.contactId, req.params.taskId, false), 'write'],
  ['PUT', '/api/v1/ghl/contacts/:contactId/tasks/:taskId/completed', (req) => updateTask(req, req.params.contactId, req.params.taskId, true), 'write'],
  ['GET', '/api/v1/ghl/opportunities/search', (req) => searchOpportunities(req), 'read'],
  ['POST', '/api/v1/ghl/opportunities/search', (req) => searchOpportunities(req), 'read'],
  ['GET', '/api/v1/ghl/opportunities/pipelines', async (req) => { const { scope } = await scopeFor(req, loc(req)); return { pipelines: await pipelinesOf(scope) }; }, 'read'],
  ['POST', '/api/v1/ghl/opportunities/', (req) => createOpportunity(req), 'write'],
  ['GET', '/api/v1/ghl/opportunities/:id', (req) => getOpportunity(req, req.params.id), 'read'],
  ['PUT', '/api/v1/ghl/opportunities/:id', (req) => updateOpportunity(req, req.params.id), 'write'],
  ['PUT', '/api/v1/ghl/opportunities/:id/status', async (req) => { const { scope } = await scopeOfRecord(req, 'opportunity', req.params.id); await setStatus(req, scope, req.params.id, body(req).status); await audit(req, scope, 'opportunity.status', Number(req.params.id)); return { succeded: true, ...(await getOpportunity(req, req.params.id)) }; }, 'write'],
  ['GET', '/api/v1/ghl/locations/search', async (req) => ({ locations: (await q('SELECT id, name, domain, location_name, created_at FROM projects WHERE workspace_id = ? ORDER BY id', [req.auth.workspace.id])).map(locationOut) }), 'read'],
  ['GET', '/api/v1/ghl/locations/:locationId', async (req) => ({ location: locationOut((await scopeFor(req, req.params.locationId)).project) }), 'read'],
  ['GET', '/api/v1/ghl/locations/:locationId/customFields', (req) => customFields(req, req.params.locationId), 'read'],
  ['GET', '/api/v1/ghl/locations/:locationId/tags', (req) => locationTags(req, req.params.locationId), 'read'],
  ['POST', '/api/v1/ghl/locations/:locationId/tasks/search', async (req) => { const { scope } = await scopeFor(req, req.params.locationId); const st = body(req).completed === true ? 'done' : body(req).completed === false ? 'open' : 'all'; return { tasks: (await crm.listTasks(scope, { status: st })).map(taskOut) }; }, 'read'],
  ['GET', '/api/v1/ghl/calendars/', (req) => calendars(req), 'read'],
  ['GET', '/api/v1/ghl/calendars/events', (req) => calendarEvents(req), 'read'],
  ['GET', '/api/v1/ghl/conversations/search', (req) => searchConversations(req), 'read'],
  ['GET', '/api/v1/ghl/conversations/:conversationId/messages', (req) => conversationMessages(req, req.params.conversationId), 'read'],
  ['POST', '/api/v1/ghl/conversations/messages', async () => fail(403, 'send_disabled', 'Sending is disabled in RankHub: GoHighLevel keeps all messaging (one sender per contact). Draft the message in a note instead.'), 'read'],
  ['GET', '/api/v1/ghl/forms/', (req) => forms(req), 'read'],
  ['GET', '/api/v1/ghl/forms/submissions', (req) => formSubmissions(req), 'read'],
  ['GET', '/api/v1/ghl/surveys/', (req) => forms(req, 'survey'), 'read'],
  ['GET', '/api/v1/ghl/surveys/submissions', (req) => formSubmissions(req, 'survey'), 'read'],
  ...makeSitesRoutes({ scopeFor, fail, body, loc }),
  ['GET', '/api/v1/ghl/design-kits/', (req) => listKits(req), 'read'],
  ['GET', '/api/v1/ghl/design-kits/:kitId', (req) => getKit(req, req.params.kitId), 'read'],
  ['POST', '/api/v1/ghl/design-kits/', (req) => createKit(req), 'write'],
  ['PUT', '/api/v1/ghl/design-kits/:kitId', (req) => updateKit(req, req.params.kitId), 'write'],
  ['DELETE', '/api/v1/ghl/design-kits/:kitId', (req) => deleteKit(req, req.params.kitId), 'write'],
];

/** True for the POST routes above that only read (search), so security.permissionFor can classify them. */
export function ghlIsRead(method, path) {
  if (method === 'GET' || method === 'HEAD') return true;
  return method === 'POST' && /^\/api\/v1\/ghl\/(contacts\/search|opportunities\/search|locations\/[^/]+\/tasks\/search|conversations\/messages)$/.test(path);
}

const W48_ROUTES = workflowRoutes({ scopeFor, scopeOfRecord, audit, fail, loc }); // GHL-418/419: answer 404 until CRM_WORKFLOW_API=1
export function ghlRoutes(app, { sendError }) {
  for (const [method, path, handler] of [...GHL_ROUTES, ...W48_ROUTES]) {
    for (const url of path.endsWith('/') ? [path, path.slice(0, -1)] : [path]) app.route({ method, url, handler: async (req, reply) => {
      try {
        return await handler(req);
      } catch (e) {
        if (e instanceof GhlError) return sendError(reply, e.status, e.error, e.message);
        if (e.crm) return sendError(reply, e.statusCode, e.statusCode === 404 ? 'not_found' : e.statusCode === 409 ? 'conflict' : 'bad_request', e.message);
        throw e;
      }
    } });
  }
  app.get('/api/v1/ghl', async () => ({
    compat: 'GoHighLevel API v2 shapes over the RankHub native CRM. locationId = RankHub project id. Sending is disabled.',
    routes: [...GHL_ROUTES, ...(workflowApiOn() ? W48_ROUTES : [])].map(([m, p, , cls]) => ({ method: m, path: p, class: cls })),
    map: 'docs/api-parity/ghl-map.tsv',
  }));
}
