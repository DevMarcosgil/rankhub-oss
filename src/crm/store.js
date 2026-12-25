// Native CRM data layer (ported from the ghl-clone starter's SQLite tools to MySQL).
// Every function takes a scope { workspaceId, projectId, userId } resolved by the caller from the
// signed-in session and an owned project. No function accepts a tenant id from request input.
import { termsFlag } from './workflow-filters.js'; // W4.1 D-A3-044
import crypto from 'node:crypto';
import {queuePropertyEvent} from '../pm/subscriptions.js';
import { q, one, getPool, withAdvisoryLock } from '../db.js';
import { emitEvent } from './events.js';
import { checkPhone } from './phone-check.js'; // wave 2 lane 9: Number Validation trigger
import { earn } from './engagement.js'; // wave 2 lane 9: engagement score
import { retryTx } from '../field/store.js';
import { journeyPipelineIn, afterDealMove, stageStatusIn, stageKindIn } from '../journey-sync.js'; // journey (140): the default pipeline is the Customer journey
import { parseCsv, formulaSafe } from '../util/csv.js';
import { notify, notifyMentions } from './notifications.js';
import { alertNewLead } from './staff-alerts.js'; // 262: new inbound lead -> owners/admins (off until switched on)
import { NOTE_TYPES } from './comm-rules.js';
import { cleanExtraEmails, cleanExtraPhones, birthdayOf } from './contact-config.js'; // W1.1: other emails, other phones and birthday in the CSV
import { classifyEmail, isPlaceholderReason, recordPlaceholderIfNeeded, withoutPlaceholderEmails } from './placeholder-email.js';
import { recordStageMove } from './stage-moves.js'; // GHL parity lane D GHL-375: stage-move log (CRM_STAGE_MOVE_LOG only)
import { deniedPipelineIds, deniedStageSql, requireLevel, assertSingleDeal, pipelineLevels } from './pipeline-access.js'; // W1.3 GHL-103, D-A1-067
import { ensureCompanyFor } from './auto-company.js'; // W1.4 D-A1-006: a work email finds or makes the company (off until switched on)
import { visibleJobIds, contactOwnSql, dealOwnSql, crmOwnerOnly, requireContactOwn, requireDealOwn } from '../field/job-access.js'; // r11-crm: assigned-only roles (tasks and deals tied to jobs)
import { activeSteps, answerMatches, bucketOf, routeOf, stepOf, validateBuckets, validateRules } from './form-logic.js'; // 274/275: skip rules + quiz buckets
import { NEW_TYPES, CHOICE_TYPES, OTHER_PREFIX, availability, categoryScores, cleanShowIf, computeCalcs, conditionHolds, effectiveFields, parseSettings, validDate, validDateTime, validTime, validTimeZone, validateFormula, validateSettings, whenOf, winningCategory } from './form-rules-w51.js'; // W5.1

export class CrmError extends Error {
  constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.crm = true; }
}
export const fail = (status, message) => { throw new CrmError(status, message); };

// One connection, one transaction. Handlers never await a provider inside it.
// db.after(cb) registers work that must run only once the transaction has committed (e.g. queueing a job that
// reads what this transaction wrote). A failing after-commit callback is logged, never turned into a request error.
export async function tx(fn) {
  const c = await getPool().getConnection();
  const after = [];
  const db = {
    all: async (sql, p = []) => (await c.query(sql, p))[0],
    get: async (sql, p = []) => (await c.query(sql, p))[0][0] || null,
    run: async (sql, p = []) => (await c.query(sql, p))[0],
    after: (cb) => { after.push(cb); },
  };
  let out;
  try { await c.beginTransaction(); out = await fn(db); await c.commit(); }
  catch (e) { await c.rollback().catch(() => {}); throw e; }
  finally { c.release(); }
  for (const cb of after) { try { await cb(); } catch (e) { console.error('crm after-commit callback failed:', e.message); } }
  return out;
}
// tx(fn), restarted when the server asks for it: a deadlock (1213), a lock wait timeout (1205) or, on MariaDB 11.8 with
// innodb_snapshot_isolation=ON (production), ER_CHECKREAD 1020 "Record has changed since last read ... try restarting
// transaction": a locking read or write of a row (a sequence or counter row) that another transaction committed after this
// one's first read. MySQL silently uses the newer row there; MariaDB refuses, and restarting with a fresh snapshot is the
// fix. fn must do nothing it cannot repeat (database writes roll back; db.after callbacks run only after the commit).
// Each retry waits a short random time so racers do not collide again in lockstep.
const RETRY_ERRNOS = new Set([1213, 1205, 1020]);
export async function txRetry(fn, tries = 8) {
  for (let i = 1; ; i++) {
    try { return await tx(fn); } catch (e) {
      if (!(i < tries && RETRY_ERRNOS.has(e.errno))) throw e;
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 20 * i) + 5));
    }
  }
}
const reader = { all: q, get: one, run: q };

// ---------- validation helpers ----------
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function str(v, { max = 160, min = 0, label = 'Value' } = {}) {
  if (v == null) v = '';
  if (typeof v !== 'string' && typeof v !== 'number') fail(400, `${label} must be text`);
  const s = String(v).trim();
  if (s.length < min) fail(400, `${label} is required`);
  if (s.length > max) fail(400, `${label} is too long`);
  return s;
}
export function idOf(v, label = 'Record') {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) fail(400, `${label} is invalid`);
  return n;
}
export function emailOf(v) {
  const s = str(v, { max: 254, label: 'Email' }).toLowerCase();
  if (s && !EMAIL.test(s)) fail(400, 'Enter a valid email');
  return s || null;
}
const bool = v => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
export function dueOf(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const d = new Date(`${s}T09:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) fail(400, 'Use a valid date');
    return d;
  }
  const d = new Date(s);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(s) || Number.isNaN(d.getTime())) fail(400, 'Use a valid date');
  return d;
}

export async function activity(db, scope, action, entityId, detail) {
  const saved=await db.run('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, scope.userId ?? null, action, entityId ?? null, String(detail || '').slice(0, 500)]);
  if(typeof action==='string'&&action.startsWith('pm.')) await queuePropertyEvent(db,scope,action,entityId,saved?.insertId);
}

export async function owned(db, table, scope, id, label) {
  const allowed = ['crm_contacts', 'crm_opportunities', 'crm_tasks', 'crm_forms', 'crm_pipelines', 'crm_import_batches'];
  if (!allowed.includes(table)) throw new Error('Invalid lookup');
  const row = await db.get(`SELECT * FROM ${table} WHERE id=? AND workspace_id=? AND project_id=?${table === 'crm_contacts' ? ' AND deleted_at IS NULL' : ''}`, [idOf(id, label), scope.workspaceId, scope.projectId]); // r12-crm: soft-deleted contacts are gone
  if (!row) fail(404, `${label || 'Record'} not found`);
  if (table === 'crm_contacts') await requireContactOwn(scope, row.id, db, `${label || 'Record'} not found`); // W1.7 D-A1-129: only-my-records logins
  else if (table === 'crm_opportunities') await requireDealOwn(scope, row.id, db, `${label || 'Record'} not found`);
  return row;
}
export async function ownedStage(db, scope, id) {
  const row = await db.get('SELECT s.* FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id WHERE s.id=? AND s.workspace_id=? AND p.project_id=?', [idOf(id, 'Stage'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Stage not found');
  return row;
}
async function assignable(db, scope, userId) {
  if (userId == null || userId === '') return null;
  const id = idOf(userId, 'Assignee');
  if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [id, scope.workspaceId])) fail(400, 'Assignee must belong to this workspace');
  return id;
}

// ---------- assigned-only visibility (r11-crm, P1 follow-up to BUG-002) ----------
// A login whose field role carries 'jobs.assigned_only' sees only the jobs assigned to it or its group. CRM rows tied
// to a job follow the same rule: a task on a job it may not see (or a subtask under one) and a deal whose won job it may
// not see are left out of every list (page, JSON, CSV, REST). Rows with no job stay. Unrestricted logins get ''.
// A task assigned to the login but on a job it is not assigned to stays hidden too: the job (customer, address) is
// the thing being protected, so the owner assigns the job, not just the task.
function inIds(col, list) { return list.length ? `${col} IN (${list.map(() => '?').join(',')})` : '1=0'; }
export async function taskVisibilitySql(scope, alias = 't', parentAlias = null) {
  const ids = await visibleJobIds(scope);
  if (!ids) return { sql: '', args: [] };
  const list = [...ids];
  let sql = ` AND (${alias}.job_id IS NULL OR ${inIds(`${alias}.job_id`, list)})`;
  const args = [...list];
  if (parentAlias) { sql += ` AND (${parentAlias}.id IS NULL OR ${parentAlias}.job_id IS NULL OR ${inIds(`${parentAlias}.job_id`, list)})`; args.push(...list); }
  return { sql, args };
}
export async function dealVisibilitySql(scope, alias = 'o') {
  const ids = await visibleJobIds(scope);
  // W1.3 GHL-103: a deal in a pipeline this login has no access to is hidden from every list, search, export and deal page.
  const denied = await deniedPipelineIds(scope);
  const own = await dealOwnSql(scope, alias); // W1.7 D-A1-129: a login limited to its own deals sees only those (and deals on contacts it owns)
  const deniedSql = denied.length ? ` AND ${alias}.stage_id NOT IN (SELECT ds.id FROM crm_stages ds WHERE ds.workspace_id=${alias}.workspace_id AND ds.pipeline_id IN (${denied.map(() => '?').join(',')}))` : '';
  if (!ids) return { sql: deniedSql + own.sql, args: [...denied, ...own.args] };
  const list = [...ids];
  return { sql: ` AND NOT EXISTS (SELECT 1 FROM field_jobs vj WHERE vj.opportunity_id=${alias}.id AND vj.project_id=${alias}.project_id${list.length ? ` AND vj.id NOT IN (${list.map(() => '?').join(',')})` : ''})${deniedSql}${own.sql}`, args: [...list, ...denied, ...own.args] };
}

// ---------- deal activity (BUG-028, migration 124) ----------
// A deal's updated_at/last_activity_at move on a stage move or edit (in the UPDATE itself) and on anything that happens
// to its contact: a note, a task added or completed, a message. Only the contact's open, unarchived deals are touched.
export async function touchDeal(db, dealId) {
  await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3) WHERE id=?', [dealId]);
}
export async function touchContactDeals(db, scope, contactId) {
  if (!contactId) return;
  await db.run("UPDATE crm_opportunities SET last_activity_at=CURRENT_TIMESTAMP(3) WHERE workspace_id=? AND contact_id=? AND archived_at IS NULL AND (status IS NULL OR status='open')", [scope.workspaceId, contactId]);
}

// ---------- pipelines ----------
export const DEFAULT_STAGES = [['New lead', 'open'], ['Contacted', 'open'], ['Proposal sent', 'open'], ['Won', 'won'], ['Lost', 'lost']];

// Every project gets one default pipeline, the "Customer journey" (migration 140), the first time its CRM is opened.
// Serialized per project. Older pipelines (imported or made before 140) stay; they are listed after it.
export async function ensurePipeline(scope) {
  const existing = await one('SELECT id FROM crm_pipelines WHERE workspace_id=? AND project_id=? AND is_default=1 ORDER BY id LIMIT 1', [scope.workspaceId, scope.projectId]);
  if (existing) return existing.id;
  const lock = await withAdvisoryLock(`crm-pipeline:${scope.projectId}`, async () => tx(async db => (await journeyPipelineIn(db, scope)).id));
  if (!lock.acquired) fail(503, 'Pipeline setup is busy; reload the page');
  return lock.value;
}
async function createPipelineRows(db, scope, name, stages) {
  const r = await db.run('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, name]);
  for (const [i, [stage, kind]] of stages.entries()) await db.run('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,?)', [scope.workspaceId, r.insertId, stage, i, kind]);
  return r.insertId;
}
export async function listPipelines(scope) {
  const rows = await q('SELECT id, name, created_at, is_default, book, sort_order, share_mode, default_level, stage_display, dashboard_visible FROM crm_pipelines WHERE workspace_id=? AND project_id=? ORDER BY is_default DESC, sort_order, id', [scope.workspaceId, scope.projectId]);
  const denied = new Set(await deniedPipelineIds(scope)); // W1.3 GHL-103: a pipeline this login has no access to is not listed
  return denied.size ? rows.filter(r => !denied.has(Number(r.id))) : rows;
}
export async function createPipeline(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Pipeline name' });
  return tx(async db => {
    const id = await createPipelineRows(db, scope, name, [['New lead', 'open'], ['Contacted', 'open'], ['Won', 'won'], ['Lost', 'lost']]);
    await activity(db, scope, 'pipeline.created', id, name);
    return { id };
  });
}
const KINDS = ['open', 'won', 'lost'];
export async function createStage(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Stage name' });
  const kind = KINDS.includes(input.kind) ? input.kind : 'open';
  return tx(async db => {
    const p = await owned(db, 'crm_pipelines', scope, input.pipeline_id, 'Pipeline');
    await requireLevel(db, scope, p.id, 'edit'); // W1.3 GHL-103
    const pos = (await db.get('SELECT COALESCE(MAX(position),-1)+1 AS n FROM crm_stages WHERE workspace_id=? AND pipeline_id=?', [scope.workspaceId, p.id])).n;
    const r = await db.run('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,?)', [scope.workspaceId, p.id, name, pos, kind]);
    await activity(db, scope, 'stage.created', r.insertId, name);
    return { id: r.insertId };
  });
}
export async function updateStage(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Stage name' });
  const kind = KINDS.includes(input.kind) ? input.kind : 'open';
  const position = Number(input.position ?? 0);
  if (!Number.isInteger(position) || position < 0 || position > 1000) fail(400, 'Position is invalid');
  return tx(async db => {
    const s = await ownedStage(db, scope, input.stage_id);
    await requireLevel(db, scope, s.pipeline_id, 'edit'); // W1.3 GHL-103
    await db.run('UPDATE crm_stages SET name=?, kind=?, position=? WHERE id=? AND workspace_id=?', [name, kind, position, s.id, scope.workspaceId]);
    await activity(db, scope, 'stage.updated', s.id, name);
    return { id: s.id };
  });
}
export async function deleteStage(scope, input) {
  return tx(async db => {
    const s = await ownedStage(db, scope, input.stage_id);
    await requireLevel(db, scope, s.pipeline_id, 'edit'); // W1.3 GHL-103
    if (await db.get('SELECT 1 AS x FROM crm_opportunities WHERE workspace_id=? AND stage_id=? LIMIT 1', [scope.workspaceId, s.id])
      || await db.get('SELECT 1 AS x FROM crm_forms WHERE workspace_id=? AND stage_id=? LIMIT 1', [scope.workspaceId, s.id])) fail(409, 'Move deals and form destinations before deleting this stage');
    if ((await db.get('SELECT COUNT(*) AS n FROM crm_stages WHERE workspace_id=? AND pipeline_id=?', [scope.workspaceId, s.pipeline_id])).n < 2) fail(409, 'Keep at least one stage');
    await db.run('DELETE FROM crm_stages WHERE id=? AND workspace_id=?', [s.id, scope.workspaceId]);
    await activity(db, scope, 'stage.deleted', s.id, s.name);
    return { deleted: true };
  });
}
// BUG-028: sort = created (newest first, default) | activity (most recent activity first) | stale (least recent first)
// | updated; stale_days = only deals with no activity for at least that many days (the weekly stale review).
export const DEAL_SORTS = { created: 'o.created_at DESC, o.id DESC', activity: 'COALESCE(o.last_activity_at, o.created_at) DESC, o.id DESC', stale: 'COALESCE(o.last_activity_at, o.created_at) ASC, o.id ASC', updated: 'COALESCE(o.updated_at, o.created_at) DESC, o.id DESC' };
// source = 'lsa' (lsa-leads-2026-10-06): only deals made from a Google Local Services lead (crm_lsa_leads).
// owner = 'none' (no owner) or a user id: only that owner's deals (the board and list owner filter, GHLD-10).
export async function readPipeline(scope, { pipeline_id, search = '', offset = 0, sort = 'created', stale_days = '', source = '', owner = '', archived = false, extra = null } = {}) {
  const defaultId = await ensurePipeline(scope);
  const pipelines = await listPipelines(scope);
  let pipelineId = pipeline_id ? (await owned(reader, 'crm_pipelines', scope, pipeline_id, 'Pipeline')).id : defaultId;
  if (!pipeline_id && (await pipelineLevels(scope)).get(Number(defaultId)) === 'none') { // W1.3 GHL-103: no access to the main pipeline: the first one this login may use
    if (!pipelines.length) fail(404, 'No pipeline you can use');
    pipelineId = pipelines[0].id;
  }
  await requireLevel(null, scope, pipelineId, 'view');
  const stages = await q('SELECT id, name, position, kind, journey_step, color, win_probability FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [scope.workspaceId, pipelineId]);
  const like = `%${String(search).slice(0, 160)}%`;
  const vis = await dealVisibilitySql(scope, 'o'); // r11-crm: assigned-only
  const base = `FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id
    LEFT JOIN pm_properties p ON p.id=o.property_id AND p.workspace_id=o.workspace_id AND p.project_id=o.project_id
    LEFT JOIN users ou ON ou.id=o.assignee_id AND ou.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND s.pipeline_id=? AND o.archived_at IS ${archived ? 'NOT ' : ''}NULL AND (o.title LIKE ? OR c.name LIKE ?)${vis.sql}`;
  const args = [scope.workspaceId, scope.projectId, pipelineId, like, like, ...vis.args];
  const staleDays = Number(stale_days);
  let where = '';
  if (Number.isInteger(staleDays) && staleDays > 0 && staleDays <= 3650) { where = ' AND COALESCE(o.last_activity_at, o.created_at) < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)'; args.push(staleDays); }
  const ownerKey = String(owner) === 'none' ? 'none' : /^\d{1,12}$/.test(String(owner)) ? String(Number(owner)) : '';
  if (ownerKey === 'none') where += ' AND o.assignee_id IS NULL';
  else if (ownerKey) { where += ' AND o.assignee_id=?'; args.push(Number(ownerKey)); }
  if (extra && extra.where) { where += extra.where; args.push(...extra.args); } // W1.2: stage-change date, custom field and follower filters (deals-w12.js)
  if (source === 'lsa') where += ' AND EXISTS (SELECT 1 FROM crm_lsa_leads l WHERE l.workspace_id=o.workspace_id AND l.project_id=o.project_id AND l.opportunity_id=o.id)';
  const sortKey = Object.hasOwn(DEAL_SORTS, sort) ? sort : 'created';
  const items = await q(`SELECT o.*, COALESCE(o.updated_at, o.created_at) AS updated_at, COALESCE(o.last_activity_at, o.created_at) AS last_activity_at, COALESCE(o.stage_changed_at, o.created_at) AS stage_changed_at, c.name AS contact_name, c.phone AS contact_phone, c.source AS contact_source, ou.name AS assignee_name, p.name AS property_name, p.address_line1 AS property_address, p.city AS property_city, p.state AS property_state, EXISTS (SELECT 1 FROM crm_lsa_leads l WHERE l.workspace_id=o.workspace_id AND l.project_id=o.project_id AND l.opportunity_id=o.id) AS from_lsa, s.name AS stage_name, s.kind ${base}${where} ORDER BY ${DEAL_SORTS[sortKey]} LIMIT 100 OFFSET ?`, [...args, Number(offset) || 0]);
  const total = Number((await one(`SELECT COUNT(*) AS n ${base}${where}`, args)).n);
  // Pipelines rebuild 2026-12-20: stage totals must cover EVERY record in the pipeline, not the 100-card page
  // above (the board showed Customer Journey open value $6,600 against a true $19,677). Server-side aggregate
  // over the same base+where, grouped by stage and status so callers can fold hidden journey stages into Won/Lost.
  const aggregates = (await q(`SELECT o.stage_id, o.status, s.kind, COUNT(*) AS n, COALESCE(SUM(o.amount_cents),0) AS cents ${base}${where} GROUP BY o.stage_id, o.status, s.kind`, args))
    .map(r => ({ stage_id: Number(r.stage_id), status: r.status || 'open', kind: r.kind, count: Number(r.n), cents: Number(r.cents) }));
  const book = (pipelines.find(p => p.id === pipelineId) || {}).book || 'roofing';
  return { pipeline_id: pipelineId, pipelines, stages, items, total, aggregates, limit: 100, sort: sortKey, stale_days: Number.isInteger(staleDays) && staleDays > 0 && staleDays <= 3650 ? staleDays : null, source: source === 'lsa' ? 'lsa' : '', owner: ownerKey, book };
}

// ---------- contacts ----------
export async function createContact(db, scope, input) {
  const name = str(input.name, { max: 160, min: 1, label: 'Name' });
  const email = emailOf(input.email);
  const phone = str(input.phone, { max: 40, label: 'Phone' });
  const company = str(input.company, { max: 160, label: 'Company' });
  if (email && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=?', [scope.projectId, email])) fail(409, 'A contact already uses that email in this project');
  const me = await crmOwnerOnly(scope, db); // W1.7 D-A1-129: a login limited to its own contacts owns what it adds, so it can see it
  const r = await db.run('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company, source, owner_id) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, name, email, phone, company, input.source || 'manual', me]);
  await activity(db, scope, 'contact.created', r.insertId, name);
  await emitEvent(db, scope, 'contact_created', r.insertId, { source: input.source || 'manual' });
  await checkPhone(db, scope, r.insertId, phone);
  let created = await db.get('SELECT * FROM crm_contacts WHERE id=?', [r.insertId]);
  if (email && await ensureCompanyFor(db, scope, created, { force: input.auto_company })) created = await db.get('SELECT * FROM crm_contacts WHERE id=?', [r.insertId]); // W1.4
  await alertNewLead(db, scope, created);
  // KW Wave 2 F5: lead routing (pool / round-robin) enrolls the new lead when the project
  // has it turned on; mode 'direct' (the default) is a no-op. Routing never loses a lead:
  // a failure here is swallowed so intake keeps working exactly as before.
  try {
    const routed = await (await import('./lead-pool.js')).enrollOnCreate(db, scope, created, input.source || 'manual');
    if (routed?.assignee) created = { ...created, owner_id: routed.assignee };
  } catch { /* routing is dark by default and must never break intake */ }
  return created;
}
export async function tagsFor(ids) {
  if (!ids.length) return new Map();
  const rows = await q(`SELECT contact_id, tag FROM crm_contact_tags WHERE contact_id IN (${ids.map(() => '?').join(',')}) ORDER BY tag`, ids);
  const m = new Map();
  for (const r of rows) { if (!m.has(r.contact_id)) m.set(r.contact_id, []); m.get(r.contact_id).push(r.tag); }
  return m;
}
export async function listContacts(scope, input = {}) {
  let where = 'c.workspace_id=? AND c.project_id=? AND c.merged_into_id IS NULL AND c.deleted_at IS NULL'; // r12-crm
  const args = [scope.workspaceId, scope.projectId];
  where += bool(input.archived) ? ' AND c.archived_at IS NOT NULL' : ' AND c.archived_at IS NULL';
  if (input.search) { where += ' AND (c.name LIKE ? OR c.email LIKE ? OR c.phone LIKE ? OR c.company LIKE ?)'; const s = `%${String(input.search).slice(0, 160)}%`; args.push(s, s, s, s); }
  if (input.tag) { where += ' AND EXISTS (SELECT 1 FROM crm_contact_tags t WHERE t.contact_id=c.id AND t.workspace_id=c.workspace_id AND t.tag=?)'; args.push(String(input.tag).trim().toLowerCase().slice(0, 50)); }
  const mine = await contactOwnSql(scope, 'c'); where += mine.sql; args.push(...mine.args); // W1.7 D-A1-129
  const limit = Math.min(100, Math.max(1, Number(input.limit) || 100));
  const offset = Math.max(0, Number(input.offset) || 0);
  const total = Number((await one(`SELECT COUNT(*) AS n FROM crm_contacts c WHERE ${where}`, args)).n);
  const items = await q(`SELECT c.* FROM crm_contacts c WHERE ${where} ORDER BY c.created_at DESC, c.id DESC LIMIT ? OFFSET ?`, [...args, limit, offset]);
  const tags = await tagsFor(items.map(x => x.id));
  return { items: items.map(x => ({ ...x, tags: tags.get(x.id) || [] })), total, limit, offset };
}
export async function readContact(scope, id) {
  const c = await owned(reader, 'crm_contacts', scope, id, 'Contact');
  return { ...c, tags: (await tagsFor([c.id])).get(c.id) || [] };
}
export async function createContactTx(scope, input) { return tx(db => createContact(db, scope, input)); }
export async function updateContact(scope, input) {
  return tx(async db => {
    const row = await owned(db, 'crm_contacts', scope, input.contact_id, 'Contact');
    const revision = Number(input.revision);
    if (row.revision !== revision) fail(409, 'This contact changed. Refresh before saving.');
    const name = str(input.name, { max: 160, min: 1, label: 'Name' });
    let email;
    let classified = null;
    if (input.email === undefined) email = row.email;
    else {
      classified = classifyEmail(input.email);
      if (classified.reason === 'invalid') fail(400, 'Enter a valid email');
      email = classified.email;
    }
    if (email && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND id<>?', [scope.projectId, email, row.id])) fail(409, 'Another contact uses that email');
    const phone = input.phone === undefined ? row.phone : str(input.phone, { max: 40, label: 'Phone' });
    const company = input.company === undefined ? row.company : str(input.company, { max: 160, label: 'Company' });
    await db.run('UPDATE crm_contacts SET name=?, email=?, phone=?, company=?, revision=revision+1 WHERE id=? AND workspace_id=?', [name, email, phone, company, row.id, scope.workspaceId]);
    if (classified) await recordPlaceholderIfNeeded(db, scope, row.id, classified, input.email);
    await activity(db, scope, 'contact.updated', row.id, name);
    await emitEvent(db, scope, 'contact_changed', row.id, {});
    if (phone !== row.phone) await checkPhone(db, scope, row.id, phone);
    if (email && email !== row.email) await ensureCompanyFor(db, scope, { ...row, email }); // W1.4: a new work email on a contact with no company
    return db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=?', [row.id, scope.workspaceId]);
  });
}
export async function archiveContact(scope, input) {
  return tx(async db => {
    const row = await owned(db, 'crm_contacts', scope, input.contact_id, 'Contact');
    const on = bool(input.archived);
    await db.run('UPDATE crm_contacts SET archived_at=?, revision=revision+1 WHERE id=? AND workspace_id=?', [on ? new Date() : null, row.id, scope.workspaceId]);
    await activity(db, scope, on ? 'contact.archived' : 'contact.restored', row.id, row.name);
    return { id: row.id };
  });
}
export async function setTags(scope, input) {
  const raw = (Array.isArray(input.tags) ? input.tags : [input.tags || '']).flatMap(t => String(t).split(',')); // W1.1: checkboxes and a comma box share the name
  const tags = [...new Set(raw.map(t => String(t).trim().toLowerCase()).filter(Boolean))];
  if (tags.length > 30 || tags.some(t => t.length > 50)) fail(400, 'Use up to 30 tags of 50 characters');
  return tx(async db => {
    const row = await owned(db, 'crm_contacts', scope, input.contact_id, 'Contact');
    const before = (await db.all('SELECT tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [row.id, scope.workspaceId])).map(r => r.tag);
    await db.run('DELETE FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [row.id, scope.workspaceId]);
    for (const t of tags) await db.run('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, row.id, t]);
    await activity(db, scope, 'contact.tagged', row.id, tags.join(', '));
    for (const t of tags.filter(x => !before.includes(x))) await emitEvent(db, scope, 'contact_tag', row.id, { tag: t, change: 'added' });
    for (const t of before.filter(x => !tags.includes(x))) await emitEvent(db, scope, 'contact_tag', row.id, { tag: t, change: 'removed' });
    return { tags };
  });
}
// jn107: a private note is shown only to its author and to owner/admin (scope.role). Notes carry a type.
export async function listNotes(scope, contactId) {
  const c = await owned(reader, 'crm_contacts', scope, contactId, 'Contact');
  const admin = ['owner', 'admin'].includes(scope.role);
  return q(`SELECT n.id, n.body, n.created_at, n.note_type, n.is_private, n.actor_id, u.name AS author FROM crm_notes n LEFT JOIN users u ON u.id=n.actor_id AND u.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND n.contact_id=?${admin ? '' : ' AND (n.is_private=0 OR n.actor_id=?)'} ORDER BY n.id DESC LIMIT 100`, admin ? [scope.workspaceId, c.id] : [scope.workspaceId, c.id, scope.userId ?? 0]);
}
export async function addNote(scope, input) {
  const body = str(input.body, { max: 5000, min: 1, label: 'Note' });
  return tx(async db => {
    const c = await owned(db, 'crm_contacts', scope, input.contact_id, 'Contact');
    return insertNote(db, scope, c.id, body, { note_type: input.note_type, is_private: input.is_private, contactName: c.name });
  });
}
// Edit an existing note (wave 2 lane 9, GHL-428). The author or an owner/admin may; a private note stays private. The old text
// is not kept anywhere else, so the activity row names who edited which note. Raises note_changed for workflows.
export async function updateNote(scope, input) {
  const body = str(input.body, { max: 5000, min: 1, label: 'Note' });
  return tx(async db => {
    const n = await db.get('SELECT n.id, n.contact_id, n.body, n.actor_id, n.is_private, c.name FROM crm_notes n JOIN crm_contacts c ON c.id=n.contact_id AND c.workspace_id=n.workspace_id WHERE n.id=? AND n.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL FOR UPDATE', [idOf(input.note_id, 'Note'), scope.workspaceId, scope.projectId]);
    if (!n) fail(404, 'Note not found');
    const manager = ['owner', 'admin'].includes(scope.role);
    if (!manager && n.actor_id !== (scope.userId ?? -1)) fail(403, 'Only the author or an admin can edit this note');
    if (n.body === body) return { id: n.id, changed: false };
    await db.run('UPDATE crm_notes SET body=?, edited_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [body, n.id, scope.workspaceId]);
    await activity(db, scope, 'note.updated', n.contact_id, `Note #${n.id} edited`);
    await emitEvent(db, scope, 'note_changed', n.contact_id, { note_id: n.id, private: n.is_private ? 'yes' : 'no' });
    return { id: n.id, changed: true };
  });
}
// db-level note insert (caller owns the transaction and has checked the contact belongs to scope).
// @mentions in a shared note notify the mentioned users; a private note notifies nobody (they could not open it).
export async function insertNote(db, scope, contactId, body, opts = {}) {
  const type = NOTE_TYPES.includes(opts.note_type) ? opts.note_type : 'general';
  const priv = bool(opts.is_private) ? 1 : 0;
  const r = await db.run('INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id, note_type, is_private) VALUES (?,?,?,?,?,?)', [scope.workspaceId, contactId, body, scope.userId ?? null, type, priv]);
  await activity(db, scope, 'note.created', contactId, priv ? 'Private contact note added' : 'Contact note added');
  await touchContactDeals(db, scope, contactId); // BUG-028
  await (await import('./records-w16.js')).applyActivityRules(db, scope, 'note', r.insertId, contactId); // W1.6 D-A1-019
  await emitEvent(db, scope, 'note_added', contactId, { note_id: r.insertId });
  if (!priv && scope.projectId) await notifyMentions(db, scope, body, { title: `Mentioned in a note on ${opts.contactName || 'a contact'}`, url: `/crm/contacts?project=${scope.projectId}&contact=${contactId}` });
  return { id: r.insertId };
}

// CSV import: preview changes nothing; apply runs once and replays its saved result.
export function parseContactCsv(csv) {
  if (typeof csv !== 'string') fail(400, 'Paste CSV text');
  if (Buffer.byteLength(csv, 'utf8') > 512000) fail(400, 'Import must be smaller than 500 KB');
  let rows;
  try { rows = parseCsv(csv, { maxBytes: 512000, strictQuotes: true }); } catch (e) { fail(e.statusCode || 400, e.message); }
  if (rows.length < 2 || rows.length > 1001) fail(400, 'Provide a header and 1-1000 contact rows');
  const headers = rows.shift().map(x => x.replace(/^﻿/, '').trim().toLowerCase());
  if (new Set(headers).size !== headers.length || !headers.includes('name') || headers.some(h => !['name', 'email', 'phone', 'company', 'extra_emails', 'extra_phones', 'birthday'].includes(h))) fail(400, 'Use unique columns named name, email, phone and company (and optionally extra_emails, extra_phones and birthday)');
  return rows.map((cells, index) => {
    const value = Object.fromEntries(headers.map((h, i) => [h, (cells[i] || '').trim()]));
    let error = cells.length !== headers.length ? 'Column count differs from the header' : !value.name || value.name.length > 160 ? 'Name is required, up to 160 characters' : null;
    const classified = classifyEmail(value.email);
    if (value.email && classified.reason === 'invalid') error = 'Invalid email';
    else if (isPlaceholderReason(classified.reason)) {
      value.email_placeholder_reason = classified.reason;
      value.email_placeholder_raw = value.email;
      value.email = '';
    } else if (classified.email) value.email = classified.email;
    if (value.phone?.length > 40) error = 'Phone is too long';
    // W1.1: other emails and phones are separated by ; inside the cell; the birthday is YYYY-MM-DD.
    if (!error) {
      try {
        if (value.extra_emails) value.extra_emails = withoutPlaceholderEmails(cleanExtraEmails(value.extra_emails.replace(/;/g, ' '), value.email || null)).join(';');
        if (value.extra_phones) value.extra_phones = cleanExtraPhones(value.extra_phones.split(';'), value.phone || '').map(x => x.value).join(';');
        if (value.birthday) value.birthday = birthdayOf(value.birthday);
      } catch (e) { error = e.message; }
    }
    return { row: index + 2, value, error };
  });
}
async function previewRows(db, scope, rows) {
  const seen = new Set(); const out = [];
  for (const r of rows) {
    if (r.error) { out.push({ ...r, disposition: 'rejected' }); continue; }
    const email = r.value.email;
    if (email && (seen.has(email) || await db.get('SELECT 1 AS x FROM crm_contacts WHERE project_id=? AND email=?', [scope.projectId, email]) || await db.get('SELECT 1 AS x FROM crm_contacts WHERE project_id=? AND workspace_id=? AND extra_emails LIKE ? AND deleted_at IS NULL AND merged_into_id IS NULL', [scope.projectId, scope.workspaceId, `%"${email.replace(/[\\%_]/g, '\\$&')}"%`]))) { out.push({ ...r, disposition: 'duplicate', error: 'Email already exists; the original record is kept' }); continue; }
    if (email) seen.add(email);
    out.push({ ...r, disposition: 'create' });
  }
  return out;
}
const countsOf = rows => Object.fromEntries(['create', 'duplicate', 'rejected'].map(k => [k, rows.filter(x => x.disposition === k).length]));
export async function previewImport(scope, input) {
  const rows = parseContactCsv(input.csv);
  const preview = await previewRows(reader, scope, rows);
  const r = await q('INSERT INTO crm_import_batches (workspace_id, project_id, created_by, rows_json) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId ?? 0, JSON.stringify(rows)]);
  return { id: r.insertId, rows: preview, counts: countsOf(preview) };
}
export async function applyImport(scope, input) {
  if (!bool(input.confirm)) fail(400, 'Confirm the import');
  return tx(async db => {
    const batch = await db.get('SELECT * FROM crm_import_batches WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.batch_id, 'Import'), scope.workspaceId, scope.projectId]);
    if (!batch || !Array.isArray(JSON.parse(batch.rows_json))) fail(404, 'Import not found'); // W1.3: a company import batch is applied by company-import-apply
    if (batch.status === 'applied') return JSON.parse(batch.result_json);
    if (batch.status !== 'preview') fail(409, 'Import is no longer available');
    const rows = await previewRows(db, scope, JSON.parse(batch.rows_json));
    const result = { created: 0, duplicate: 0, rejected: 0 };
    for (const r of rows) {
      if (r.disposition !== 'create') { result[r.disposition]++; continue; }
      const c = await createContact(db, scope, { name: r.value.name, email: r.value.email, phone: r.value.phone, company: r.value.company, source: 'import' });
      const v = r.value;
      if (v.email_placeholder_reason) await recordPlaceholderIfNeeded(db, scope, c.id, { email: null, reason: v.email_placeholder_reason }, v.email_placeholder_raw);
      if (v.extra_emails || v.extra_phones || v.birthday) { // W1.1
        const emails = v.extra_emails ? v.extra_emails.split(';') : []; const phones = v.extra_phones ? v.extra_phones.split(';').map(value => ({ value })) : [];
        await db.run('UPDATE crm_contacts SET extra_emails=?, extra_phones=?, birthday=? WHERE id=? AND workspace_id=?', [emails.length ? JSON.stringify(emails) : null, phones.length ? JSON.stringify(phones) : null, v.birthday || null, c.id, scope.workspaceId]);
      }
      result.created++;
    }
    await db.run("UPDATE crm_import_batches SET status='applied', result_json=? WHERE id=?", [JSON.stringify(result), batch.id]);
    await activity(db, scope, 'contacts.imported', batch.id, `${result.created} created; ${result.duplicate} duplicates; ${result.rejected} rejected`);
    return result;
  });
}
function csvCell(v) {
  const s = formulaSafe(String(v ?? '')); // spreadsheet formula injection guard (src/util/csv.js, BUG-004)
  return `"${s.replaceAll('"', '""')}"`;
}
// BUG-030: the export carries a status column (active | archived | merged) and defaults to active contacts only;
// ?status=archived|merged|all widens it. It walks the whole project in id order, 1,000 rows per query (keyset), with
// no row cap; the route streams the chunks. Every cell keeps the formula guard (csvCell).
export const CONTACT_EXPORT_STATUSES = ['active', 'archived', 'merged', 'all'];
const CONTACT_STATUS_SQL = {
  active: ' AND merged_into_id IS NULL AND archived_at IS NULL',
  archived: ' AND merged_into_id IS NULL AND archived_at IS NOT NULL',
  merged: ' AND merged_into_id IS NOT NULL',
  all: '',
};
const contactStatus = r => (r.merged_into_id ? 'merged' : r.archived_at ? 'archived' : 'active');
// W1.1: extra=true adds birthday, extra_emails and extra_phones (; between values), the same columns the import reads. The default header is unchanged.
const csvDay = v => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : '');
const csvList = raw => { try { const a = JSON.parse(raw || '[]'); return (Array.isArray(a) ? a : []).map(x => (typeof x === 'string' ? x : x?.value || '')).filter(Boolean).join(';'); } catch { return ''; } };
export async function* contactCsvChunks(scope, { status = 'active', batch = 1000, extra = false } = {}) {
  const which = CONTACT_EXPORT_STATUSES.includes(status) ? status : 'active';
  yield extra ? 'name,email,phone,company,created_at,status,birthday,extra_emails,extra_phones' : 'name,email,phone,company,created_at,status';
  let last = 0;
  const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129: an export holds only the contacts this login may see
  for (;;) {
    const rows = await q(`SELECT c.id, c.name, c.email, c.phone, c.company, c.created_at, c.archived_at, c.merged_into_id, c.birthday, c.extra_emails, c.extra_phones FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.id>? AND c.deleted_at IS NULL${CONTACT_STATUS_SQL[which].replace(/(archived_at|merged_into_id)/g, 'c.$1')}${mine.sql} ORDER BY c.id LIMIT ?`, [scope.workspaceId, scope.projectId, last, ...mine.args, batch]);
    if (!rows.length) return;
    yield `\r\n${rows.map(r => [r.name, r.email, r.phone, r.company, r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at, contactStatus(r), ...(extra ? [csvDay(r.birthday), csvList(r.extra_emails), csvList(r.extra_phones)] : [])].map(csvCell).join(',')).join('\r\n')}`;
    last = rows[rows.length - 1].id;
    if (rows.length < batch) return;
  }
}
export async function exportContacts(scope, input = {}) {
  const status = CONTACT_EXPORT_STATUSES.includes(input?.status) ? input.status : 'active';
  let csv = ''; for await (const chunk of contactCsvChunks(scope, { status, extra: ['1', 'true', true, 1].includes(input?.extra) })) csv += chunk;
  return { filename: 'contacts.csv', csv, count: csv.split('\r\n').length - 1, status };
}

// ---------- opportunities ----------
export async function createOpportunity(db, scope, input) {
  const contact = await owned(db, 'crm_contacts', scope, input.contact_id, 'Contact');
  const stage = await ownedStage(db, scope, input.stage_id);
  await requireLevel(db, scope, stage.pipeline_id, 'view'); // W1.3 GHL-103
  const title = str(input.title, { max: 160, min: 1, label: 'Title' });
  const amount = input.amount_cents == null || input.amount_cents === '' ? 0 : Number(input.amount_cents);
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 100000000000) fail(400, 'Amount is invalid');
  // Review 3: a deal made directly in a won or lost stage (board, GHL create, form, the job sync) starts won or lost,
  // judged as a move would be (src/journey-sync.js stageKindIn: the journey step outranks the stage kind).
  const status = await stageKindIn(db, stage);
  const r = await db.run('INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status, updated_at, last_activity_at, stage_changed_at) VALUES (?,?,?,?,?,?,?,CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3),CURRENT_TIMESTAMP(3))', [scope.workspaceId, scope.projectId, contact.id, stage.id, title, amount, status]);
  const me = await crmOwnerOnly(scope, db); // W1.7 D-A1-129: a login limited to its own deals is the owner of the deal it adds
  if (me != null) await db.run('UPDATE crm_opportunities SET assignee_id=? WHERE id=? AND workspace_id=?', [me, r.insertId, scope.workspaceId]);
  await activity(db, scope, 'opportunity.created', r.insertId, title);
  await emitEvent(db, scope, 'opportunity_created', contact.id, { opportunity_id: r.insertId, stage_id: stage.id, pipeline_id: stage.pipeline_id });
  return { id: r.insertId };
}
// By hand (the board, the API): the project's "several opportunities per contact" switch applies here only (D-A1-067).
export async function createOpportunityTx(scope, input) {
  return tx(async db => { await assertSingleDeal(db, scope, idOf(input.contact_id, 'Contact'), idOf(input.stage_id, 'Stage')); return createOpportunity(db, scope, input); });
}
// Ruling 16: a deal move now also locks the job (afterDealMove) while a job move locks the deal (afterJobChange), so
// two boards moving one record at once can deadlock; retryTx re-runs the whole transaction (the 409 check included).
export async function moveOpportunity(scope, input) {
  return retryTx(db => moveOpportunityIn(db, scope, input));
}
// The same move inside a caller's transaction (journey: the Today home's Lost step adds its reason in the same commit).
// opts.lostReasonId (code only, already checked by the caller, e.g. stepDeal): the reason stored with a move into Lost.
export async function moveOpportunityIn(db, scope, input, opts = {}) {
  const deal = await db.get('SELECT * FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.opportunity_id, 'Deal'), scope.workspaceId, scope.projectId]);
  if (!deal) fail(404, 'Deal not found');
  await requireDealOwn(scope, deal.id, db, 'Deal not found'); // W1.7 D-A1-129
  const to = await ownedStage(db, scope, input.stage_id);
  const from = await ownedStage(db, scope, deal.stage_id);
  if (to.pipeline_id !== from.pipeline_id) fail(400, 'Choose a stage in the same pipeline');
  await requireLevel(db, scope, to.pipeline_id, 'view'); // W1.3 GHL-103
  if (deal.stage_id !== idOf(input.expected_stage_id, 'Expected stage')) fail(409, 'Stage changed. Refresh before moving this deal.');
  await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), stage_changed_at=CURRENT_TIMESTAMP(3), stage_id=? WHERE id=?', [to.id, deal.id]);
  await activity(db, scope, 'opportunity.moved', deal.id, `${deal.title}: ${from.name} → ${to.name}`);
  await recordStageMove(db, scope, { dealId: deal.id, from: from.id, to: to.id, source: 'board' }); // GHL-375, a no-op with the flag off
  await stageStatusIn(db, scope, deal.id, to, { lostReasonId: opts.lostReasonId }); // ruling 32: the stage kind sets the status
  // A won deal becomes a field job (Sold) and a journey stage moves its job, in this transaction (src/journey-sync.js).
  await afterDealMove(db, scope, deal, to);
  await emitEvent(db, scope, 'pipeline_stage_changed', deal.contact_id, { opportunity_id: deal.id, stage_id: to.id, pipeline_id: to.pipeline_id, from_stage_id: from.id });
  return { id: deal.id, stage_id: to.id };
}
// GHL-464 Opportunity Changed for one field (title, amount, assignee) of a deal, inside the caller's transaction.
export async function emitDealChange(db, scope, deal, field, from, to) {
  const stage = await ownedStage(db, scope, deal.stage_id);
  await emitEvent(db, scope, 'opportunity_changed', deal.contact_id, { opportunity_id: deal.id, field, from, to, stage_id: String(deal.stage_id), pipeline_id: String(stage.pipeline_id) });
}
export async function updateOpportunity(scope, input) {
  return tx(async db => {
    const deal = await owned(db, 'crm_opportunities', scope, input.opportunity_id, 'Deal');
    await requireLevel(db, scope, (await ownedStage(db, scope, deal.stage_id)).pipeline_id, 'view'); // W1.3 GHL-103
    const title = str(input.title, { max: 160, min: 1, label: 'Title' });
    const amount = Number(input.amount_cents ?? deal.amount_cents);
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > 100000000000) fail(400, 'Amount is invalid');
    const assignee = input.assignee_id === undefined ? deal.assignee_id : await assignable(db, scope, input.assignee_id); // GHLD-10: an update that does not name an owner keeps it
    await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), title=?, amount_cents=?, assignee_id=?, archived_at=? WHERE id=?', [title, amount, assignee, bool(input.archived) ? new Date() : null, deal.id]);
    await activity(db, scope, 'opportunity.updated', deal.id, title);
    // GHL-464 Opportunity Changed: one event per field that really changed, so a workflow can listen for "value" or "owner" alone.
    const changes = [['title', deal.title, title], ['amount', Number(deal.amount_cents), amount], ['assignee', deal.assignee_id == null ? null : Number(deal.assignee_id), assignee == null ? null : Number(assignee)]]
      .filter(([, from, to]) => from !== to);
    if (changes.length) {
      const stage = await ownedStage(db, scope, deal.stage_id);
      for (const [field, from, to] of changes) await emitEvent(db, scope, 'opportunity_changed', deal.contact_id, { opportunity_id: deal.id, field, from, to, stage_id: String(deal.stage_id), pipeline_id: String(stage.pipeline_id) });
    }
    return { id: deal.id };
  });
}

// ---------- tasks (follow-ups) ----------
export async function createTask(db, scope, input) {
  const contact = await owned(db, 'crm_contacts', scope, input.contact_id, 'Contact');
  const title = str(input.title, { max: 160, min: 1, label: 'Title' });
  const due = dueOf(input.due_date ?? input.due_at);
  const assignee = await assignable(db, scope, input.assignee_id);
  const r = await db.run('INSERT INTO crm_tasks (workspace_id, project_id, contact_id, title, due_at, assignee_id, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, contact.id, title, due, assignee, scope.userId ?? null]); // r12-crm: created_by (132)
  await activity(db, scope, 'task.created', r.insertId, title);
  await touchContactDeals(db, scope, contact.id); // BUG-028
  await (await import('./records-w16.js')).applyActivityRules(db, scope, 'task', r.insertId, contact.id); // W1.6 D-A1-019
  if (assignee && assignee !== scope.userId) await notify(scope, [assignee], { kind: 'task_assigned', title: `Task assigned: ${title}`, body: contact.name, url: `/crm/tasks?project=${scope.projectId}` }, { db }); // jn107
  await emitEvent(db, scope, 'task_added', contact.id, { task_id: r.insertId });
  return { id: r.insertId, due_at: due };
}
export async function createTaskTx(scope, input) { return tx(db => createTask(db, scope, input)); }
export async function listTasks(scope, { status = 'open' } = {}) {
  const filter = status === 'done' ? 'AND t.completed_at IS NOT NULL' : status === 'all' ? '' : 'AND t.completed_at IS NULL';
  const vis = await taskVisibilitySql(scope, 't'); // r11-crm: assigned-only
  return q(`SELECT t.*, c.name AS contact_name, u.name AS assignee_name FROM crm_tasks t
    JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id
    LEFT JOIN users u ON u.id=t.assignee_id AND u.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND t.project_id=? ${filter}${vis.sql}
    ORDER BY t.completed_at IS NOT NULL, t.due_at IS NULL, t.due_at, t.created_at DESC LIMIT 200`, [scope.workspaceId, scope.projectId, ...vis.args]);
}
export async function completeTask(scope, input) {
  return tx(async db => {
    const t = await owned(db, 'crm_tasks', scope, input.task_id, 'Follow-up');
    const done = bool(input.completed);
    await db.run('UPDATE crm_tasks SET completed_at=? WHERE id=?', [done ? new Date() : null, t.id]);
    await activity(db, scope, done ? 'task.completed' : 'task.reopened', t.id, t.title);
    await touchContactDeals(db, scope, t.contact_id); // BUG-028
    if (done && !t.completed_at) await emitEvent(db, scope, 'task_completed', t.contact_id, { task_id: t.id });
    return { id: t.id };
  });
}
export async function updateTask(scope, input) {
  return tx(async db => {
    const t = await owned(db, 'crm_tasks', scope, input.task_id, 'Follow-up');
    const title = str(input.title, { max: 160, min: 1, label: 'Title' });
    const due = dueOf(input.due_date ?? input.due_at);
    const assignee = await assignable(db, scope, input.assignee_id);
    const changed = String(due?.getTime() ?? '') !== String(t.due_at?.getTime?.() ?? '');
    await db.run(`UPDATE crm_tasks SET title=?, due_at=?, assignee_id=?${changed ? ', reminded_at=NULL' : ''} WHERE id=?`, [title, due, assignee, t.id]);
    await activity(db, scope, 'task.updated', t.id, title);
    if (assignee && assignee !== t.assignee_id && assignee !== scope.userId) await notify(scope, [assignee], { kind: 'task_assigned', title: `Task assigned: ${title}`, url: `/crm/tasks?project=${scope.projectId}` }, { db }); // jn107
    return { id: t.id, due_at: due, dueChanged: changed };
  });
}

// ---------- forms ----------
const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select', 'checkbox', 'email', 'phone', 'hidden', ...NEW_TYPES]; // W5.1 adds radio, multiselect, rating, time, datetime, timezone, calculation, consent, address, signature
// A question may fill a contact field: the phone, or a contact custom field (cf:<field key>).
const MAPS_TO = /^(contact\.phone|cf:[a-z][a-z0-9_]{0,39})$/;
const PHONE_RE = /^[+()\-.\s\d]{7,25}$/;
const RESERVED = ['name', 'email', 'phone', 'website', 'request_key', 'answers', 'constructor', 'prototype', '__proto__', '_csrf'];
export function formFields(form) {
  const f = form.fields;
  if (!f) return [];
  return typeof f === 'string' ? JSON.parse(f) : f;
}
export async function listForms(scope) {
  return q(`SELECT f.*, s.name AS stage_name, (SELECT COUNT(*) FROM crm_submissions x WHERE x.form_id=f.id) AS submissions
    FROM crm_forms f LEFT JOIN crm_stages s ON s.id=f.stage_id AND s.workspace_id=f.workspace_id
    WHERE f.workspace_id=? AND f.project_id=? ORDER BY f.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
}
async function ownedForm(db, scope, id) { return owned(db, 'crm_forms', scope, id, 'Form'); }
export async function createForm(scope, input) {
  const title = str(input.title, { max: 160, min: 1, label: 'Title' });
  const formType = ['survey', 'quiz'].includes(input.form_type) ? input.form_type : 'form';
  return tx(async db => {
    const stage = await ownedStage(db, scope, input.stage_id);
    // The public identifier is opaque; the business behind it is resolved on the server only.
    const token = crypto.randomBytes(32).toString('hex');
    const r = await db.run('INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields, form_type, create_opportunity) VALUES (?,?,?,?,?,?,?,?)', [token, scope.workspaceId, scope.projectId, title, stage.id, '[]', formType, formType === 'form' ? 1 : 0]);
    await activity(db, scope, 'form.created', r.insertId, title);
    return { id: r.insertId, token, path: `/f/${token}` };
  });
}
export async function setFormActive(scope, input) {
  return tx(async db => {
    const f = await ownedForm(db, scope, input.form_id);
    const on = bool(input.active);
    await db.run('UPDATE crm_forms SET active=? WHERE id=?', [on ? 1 : 0, f.id]);
    await activity(db, scope, on ? 'form.activated' : 'form.paused', f.id, f.title);
    return { id: f.id };
  });
}
export function validateFieldDefs(fields) {
  if (typeof fields === 'string') { try { fields = JSON.parse(fields || '[]'); } catch { fail(400, 'Questions must be valid JSON'); } }
  if (!Array.isArray(fields) || fields.length > 30) fail(400, 'Use up to 30 questions');
  const keys = new Set();
  return fields.map(f => {
    if (!f || typeof f !== 'object') fail(400, 'Each question needs a key, label and type');
    const key = String(f.key || '');
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || keys.has(key) || RESERVED.includes(key)) fail(400, 'Each question needs its own unique identifier');
    const earlier = new Set(keys); // a condition or formula may look only at questions above this one
    keys.add(key);
    if (!FIELD_TYPES.includes(f.type)) fail(400, 'Unsupported question type');
    const label = str(f.label, { max: 120, min: 1, label: 'Question label' });
    const choice = CHOICE_TYPES.includes(f.type);
    // Choices may carry survey points as "Label|5".
    let points;
    const options = choice ? (Array.isArray(f.options) ? [...new Set(f.options.map(o => {
      const raw = str(o, { max: 130, min: 1, label: 'Choice' });
      const m = /^(.*?)\|\s*(-?\d{1,4})$/.exec(raw);
      if (m) { points = points || {}; points[m[1].trim()] = Number(m[2]); return str(m[1], { max: 120, min: 1, label: 'Choice' }); }
      return raw.slice(0, 120);
    }))] : []) : undefined;
    if (choice && (!options.length || options.length > 30)) fail(400, 'Choice questions need 1-30 choices');
    if (choice && f.points && typeof f.points === 'object') { points = points || {}; for (const [k, v] of Object.entries(f.points)) if (options?.includes(k) && Number.isInteger(Number(v))) points[k] = Number(v); }
    // W5.1 D-A4-082: category points per choice, { "Choice": { category_key: points } }
    let cats;
    if (choice && f.cats && typeof f.cats === 'object') {
      for (const [label2, m] of Object.entries(f.cats)) {
        if (!options.includes(label2) || !m || typeof m !== 'object') continue;
        const row = {};
        for (const [ck, v] of Object.entries(m)) if (/^[a-z][a-z0-9_]{0,39}$/.test(ck) && Number.isInteger(Number(v)) && Math.abs(Number(v)) <= 1000 && Object.keys(row).length < 8) row[ck] = Number(v);
        if (Object.keys(row).length) { cats = cats || {}; cats[label2] = row; }
      }
    }
    // GHL-700: a message shown when a visitor picks that choice
    let messages;
    if (choice && f.messages && typeof f.messages === 'object') for (const [k, v] of Object.entries(f.messages)) if (options.includes(k) && String(v ?? '').trim()) { messages = messages || {}; messages[k] = String(v).trim().slice(0, 200); }
    const allowOther = choice && (f.allow_other === true || f.allow_other === 'true' || f.allow_other === '1' || f.allow_other === 'on'); // D-A4-078
    const step = f.step == null || f.step === '' ? 1 : Number(f.step);
    if (!Number.isInteger(step) || step < 1 || step > 30) fail(400, 'Survey steps are numbered 1 to 30');
    const hidden = f.type === 'hidden';
    const calc = f.type === 'calculation';
    let showIf;
    if (!hidden && !calc && f.show_if && (f.show_if.key || f.show_if.expr)) showIf = cleanShowIf(f.show_if, earlier, key, fail);
    const dflt = hidden ? String(f.default ?? '').trim().slice(0, 200) : '';
    let mapsTo;
    if (f.maps_to) {
      if (!MAPS_TO.test(String(f.maps_to))) fail(400, 'A question can fill the contact phone or a contact custom field (cf:key)');
      mapsTo = String(f.maps_to);
    }
    // D-A4-070 / GHL-711: bounds and ratings
    let min; let max;
    if (['number', 'date', 'time', 'datetime'].includes(f.type)) {
      const ok = { number: (v) => /^-?\d{1,12}(\.\d{1,6})?$/.test(v), date: validDate, time: validTime, datetime: validDateTime }[f.type];
      for (const [name, raw] of [['min', f.min], ['max', f.max]]) {
        const v = raw == null ? '' : String(raw).trim();
        if (!v) continue;
        if (!ok(v)) fail(400, `${label}: the ${name} value is not valid for a ${f.type} question`);
        if (name === 'min') min = f.type === 'number' ? Number(v) : v; else max = f.type === 'number' ? Number(v) : v;
      }
      if (min !== undefined && max !== undefined && min > max) fail(400, `${label}: the minimum is after the maximum`);
    }
    if (f.type === 'rating') {
      max = f.max == null || f.max === '' ? 5 : Number(f.max);
      if (!Number.isInteger(max) || max < 3 || max > 10) fail(400, 'A rating runs from 1 to a top of 3 to 10');
    }
    const formula = calc ? validateFormula(f.formula, earlier, fail) : undefined;
    const scored = (f.type === 'rating' || calc) && (f.score === true || f.score === 'true' || f.score === '1' || f.score === 'on');
    return { key, label, type: f.type, required: hidden || calc ? false : f.required === true, ...(options ? { options } : {}), ...(points ? { points } : {}), ...(cats ? { cats } : {}), ...(messages ? { messages } : {}), ...(allowOther ? { allow_other: true } : {}), ...(step > 1 ? { step } : {}), ...(showIf ? { show_if: showIf } : {}), ...(hidden && dflt ? { default: dflt } : {}), ...(mapsTo ? { maps_to: mapsTo } : {}), ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}), ...(formula ? { formula } : {}), ...(scored ? { score: true } : {}) };
  });
}
// A conditional question counts only when its condition is met ("Yes" for a checkbox means checked). W5.1: operators and formulas too.
export function fieldVisible(field, answers, fields = []) {
  return conditionHolds(field.show_if, fields, answers);
}
const jsonCol = (v) => { if (v == null || v === '') return []; try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return []; } };
export const rulesOf = (form) => jsonCol(form.logic);
// Editing questions must not be blocked by an old rule that points at a question or step that no longer exists.
function pruneRules(rules, fields) {
  const steps = new Set(fields.map(stepOf));
  return rules.filter(r => {
    const q = fields.find(f => f.key === r.key);
    return q && steps.has(r.from) && stepOf(q) <= r.from && (r.goto === 'end' || r.goto === 'disqualify' || (steps.has(r.goto) && r.goto > r.from));
  });
}
export const bucketsOf = (form) => jsonCol(form.result_buckets);
// Quiz result for a set of (already validated) answers: the score, never null for a quiz, and the matching range.
// W5.1 D-A4-082: with categories, "highest" / "lowest" mode picks the personality result from the per-category totals.
export function quizResult(form, answers) {
  if (form.form_type !== 'quiz') return null;
  const st = parseSettings(form.settings);
  const score = scoreOf(form, answers) ?? 0;
  const cats = Array.isArray(st.categories) ? st.categories : [];
  const category_scores = cats.length ? categoryScores(formFields(form), answers, cats) : null;
  if (cats.length && (st.result_mode === 'highest' || st.result_mode === 'lowest')) {
    const w = winningCategory(cats, category_scores, st.result_mode);
    return { score, title: w.title, message: w.message || null, category: w.key, category_scores };
  }
  const b = bucketOf(bucketsOf(form), score);
  return { score, title: b?.title ?? null, message: b?.message ?? null, ...(category_scores ? { category_scores } : {}) };
}
export function scoreOf(form, answers) {
  let total = null;
  const add = (n) => { total = (total || 0) + n; };
  for (const f of formFields(form)) {
    const a = answers[f.key];
    if (a === undefined) continue;
    if ((f.type === 'rating' || f.type === 'calculation') && f.score && Number.isFinite(Number(a))) { add(Number(a)); continue; } // GHL-701: a rating or a computed value can count toward the score
    if (!f.points) continue;
    if (Array.isArray(a)) { for (const x of a) if (f.points[x] !== undefined) add(f.points[x]); continue; }
    if (typeof a === 'string' && f.points[a] !== undefined) add(f.points[a]);
  }
  return total;
}
const SETTING_PATCH_KEYS = ['theme', 'primary', 'button_style', 'progress_bar', 'one_per_slide', 'image_url', 'image_layout', 'css', 'css_mobile', 'sticky_contact', 'capture_timezone', 'save_progress', 'message_before', 'message_after', 'result_mode', 'categories', 'result_map', 'notify_emails', 'autoreply_on', 'autoreply_subject', 'autoreply_body'];
const lastOf = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
// The settings the caller sent, whether as input.settings (API / MCP) or as flat page-form keys. Checkbox pairs ("0" then "1") send the last one.
export function settingsPatchOf(input) {
  let base = input.settings;
  if (typeof base === 'string') { try { base = JSON.parse(base || '{}'); } catch { fail(400, 'Settings must be valid JSON'); } }
  const patch = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
  for (const k of SETTING_PATCH_KEYS) if (input[k] !== undefined) patch[k] = lastOf(input[k]);
  return patch;
}
export async function updateForm(scope, input) {
  const title = str(input.title, { max: 160, min: 1, label: 'Title' });
  const thankYou = str(input.thank_you, { max: 500, min: 1, label: 'Confirmation message' });
  const locale = ['en', 'es'].includes(input.locale) ? input.locale : 'en';
  const fields = validateFieldDefs(input.fields ?? []);
  let redirect = '';
  if (input.redirect_url) {
    try { const u = new URL(String(input.redirect_url)); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); redirect = u.toString().slice(0, 500); } catch { fail(400, 'Redirect must be a full http(s) address'); }
  }
  const settingsPatch = settingsPatchOf(input);
  return tx(async db => {
    const f = await ownedForm(db, scope, input.form_id);
    const stage = await ownedStage(db, scope, input.stage_id);
    const co = Array.isArray(input.create_opportunity) ? input.create_opportunity[input.create_opportunity.length - 1] : input.create_opportunity;
    const createOpp = co === undefined ? f.create_opportunity : (['1', 'true', 'on', true, 1].includes(co) ? 1 : 0);
    // W5.1: settings (theme, CSS, availability copy, quiz categories...) are kept unless sent; the open and close dates are their own columns.
    const settings = validateSettings(settingsPatch, f.settings, fail);
    const opens = input.opens_at === undefined ? f.opens_at : whenOf(lastOf(input.opens_at), fail, 'Opens at');
    const closes = input.closes_at === undefined ? f.closes_at : whenOf(lastOf(input.closes_at), fail, 'Closes at');
    if (opens && closes && new Date(opens) >= new Date(closes)) fail(400, 'The form must open before it closes');
    // 274/275: skip rules and quiz ranges are kept unless the caller sends them; either is re-checked against the new questions.
    // With one question per slide the rules count slides, so they are checked against the slide numbering.
    const laid = effectiveFields(fields, settings);
    const rules = validateRules(input.logic === undefined ? pruneRules(rulesOf(f), laid) : input.logic, laid, fail);
    const buckets = validateBuckets(input.result_buckets === undefined ? bucketsOf(f) : input.result_buckets, fail);
    await db.run('UPDATE crm_forms SET title=?, stage_id=?, locale=?, thank_you=?, fields=?, create_opportunity=?, redirect_url=?, logic=?, result_buckets=?, settings=?, opens_at=?, closes_at=? WHERE id=? AND workspace_id=?', [title, stage.id, locale, thankYou, JSON.stringify(fields), createOpp, redirect, JSON.stringify(rules), JSON.stringify(buckets), (f.settings == null && !Object.keys(settings).length) ? null : JSON.stringify(settings), opens ?? null, closes ?? null, f.id, scope.workspaceId]);
    await activity(db, scope, 'form.updated', f.id, title);
    return { id: f.id };
  });
}
// W5.2 GHL-707: optional filters (contact_id, from, to, form_type) and paging; with none it is the same newest-100 list as before.
export async function listSubmissions(scope, formId, opts = {}) {
  const { submissionFilter } = await import('./forms-w52.js');
  const { where, args } = await submissionFilter(scope, { ...opts, form_id: formId || opts.form_id });
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const rows = await q(`SELECT s.id, s.form_id, s.contact_id, s.opportunity_id, s.created_at, s.answers, s.score, s.result_title, s.timezone, s.outcome, s.category_scores, f.title, f.form_type, c.name, c.email
    FROM crm_submissions s JOIN crm_forms f ON f.id=s.form_id AND f.workspace_id=s.workspace_id
    JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=?${where} ORDER BY s.id DESC LIMIT ${limit} OFFSET ${offset}`, args);
  return rows.map(r => ({ ...r, answers: typeof r.answers === 'string' ? JSON.parse(r.answers) : r.answers || {} }));
}
const ADDRESS_KEYS = ['street', 'city', 'state', 'zip'];
export function validateAnswers(form, answers = {}) {
  if (answers == null) answers = {};
  if (typeof answers !== 'object' || Array.isArray(answers)) fail(400, 'Answers are invalid');
  const base = formFields(form); const known = new Map(base.map(f => [f.key, f]));
  for (const key of Object.keys(answers)) if (!known.has(key)) fail(400, 'The form changed. Refresh it before submitting.');
  const fields = effectiveFields(base, form.settings); // W5.1 GHL-708: one question per slide
  // GHL-701: a calculation is never taken from the visitor; the server works it out from the answers (authoritative).
  const given = computeCalcs(fields, Object.fromEntries(Object.entries(answers).filter(([k]) => known.get(k).type !== 'calculation')));
  const active = activeSteps(fields, rulesOf(form), given); // 274: steps the visitor's skip rules never reach are not asked
  const asked = (f) => active.has(stepOf(f)) && fieldVisible(f, given, fields);
  for (const f of fields) {
    if (!asked(f) || f.type === 'calculation') continue; // skipped or hidden by its condition: never required, value dropped below
    const v = given[f.key];
    const empty = v === undefined || v === '' || (Array.isArray(v) && !v.length);
    if (f.required && (empty || ((f.type === 'checkbox' || f.type === 'consent') && v !== true))) fail(400, `${f.label} is required`);
    if (empty) continue;
    if ((f.type === 'checkbox' || f.type === 'consent') && typeof v !== 'boolean') fail(400, `${f.label} must be yes or no`);
    if (f.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(400, `${f.label} must be a number`);
      if (f.min !== undefined && v < f.min) fail(400, `${f.label} must be at least ${f.min}`);
      if (f.max !== undefined && v > f.max) fail(400, `${f.label} must be at most ${f.max}`);
    }
    if (f.type === 'rating' && !(Number.isInteger(v) && v >= 1 && v <= (f.max || 5))) fail(400, `${f.label} must be a rating from 1 to ${f.max || 5}`);
    if (f.type === 'address') {
      if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !ADDRESS_KEYS.includes(k) || typeof v[k] !== 'string' || v[k].length > 120)) fail(400, `${f.label} must be an address`);
      if (f.required && !(v.street?.trim() && v.city?.trim() && v.zip?.trim())) fail(400, `${f.label} needs a street, city and zip code`);
    }
    if (f.type === 'multiselect') {
      if (!Array.isArray(v) || v.length > 31 || new Set(v).size !== v.length) fail(400, `Choose from the available ${f.label}`);
      for (const x of v) if (typeof x !== 'string' || !(f.options.includes(x) || (f.allow_other && x.startsWith(OTHER_PREFIX) && x.length > OTHER_PREFIX.length && x.length <= OTHER_PREFIX.length + 120))) fail(400, `Choose an available ${f.label}`);
    }
    if (!['checkbox', 'consent', 'number', 'rating', 'address', 'multiselect'].includes(f.type) && (typeof v !== 'string' || v.length > 4000)) fail(400, `${f.label} must be text`);
    if ((f.type === 'select' || f.type === 'radio') && !(f.options.includes(v) || (f.allow_other && v.startsWith(OTHER_PREFIX) && v.length > OTHER_PREFIX.length && v.length <= OTHER_PREFIX.length + 120))) fail(400, `Choose an available ${f.label}`);
    if (f.type === 'email' && !/^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/.test(v)) fail(400, `${f.label} must be an email address`);
    if (f.type === 'phone' && (!PHONE_RE.test(v) || v.replace(/\D/g, '').length < 7 || v.replace(/\D/g, '').length > 15)) fail(400, `${f.label} must be a phone number`);
    if (f.type === 'hidden' && v.length > 200) fail(400, 'A hidden value is too long');
    if (f.type === 'signature' && (v.trim().length < 2 || v.length > 120)) fail(400, `${f.label} needs your full name typed as a signature`);
    if (f.type === 'timezone' && !validTimeZone(v)) fail(400, `${f.label} must be a time zone like America/New_York`);
    const stamp = { date: validDate, time: validTime, datetime: validDateTime }[f.type];
    if (stamp) {
      if (!stamp(v)) fail(400, `${f.label} must be a valid ${f.type === 'datetime' ? 'date and time' : f.type}`);
      if (f.min !== undefined && v < f.min) fail(400, `${f.label} must be on or after ${f.min}`);
      if (f.max !== undefined && v > f.max) fail(400, `${f.label} must be on or before ${f.max}`);
    }
  }
  return Object.fromEntries(fields.filter(f => asked(f) && given[f.key] !== undefined && given[f.key] !== '' && !(Array.isArray(given[f.key]) && !given[f.key].length)).map(f => [f.key, given[f.key]]));
}
// What route the visitor's answers took: the steps asked and a disqualifying rule, if one fired (GHL-700). Same walk as validateAnswers.
export function answerRoute(form, answers) {
  const fields = effectiveFields(formFields(form), form.settings);
  return routeOf(fields, rulesOf(form), computeCalcs(fields, answers || {}));
}
export async function publicForm(token) {
  if (!/^[a-f0-9]{64}$/.test(String(token))) return null;
  const f = await one('SELECT id, token, workspace_id, project_id, title, stage_id, fields, locale, thank_you, form_type, redirect_url, logic, result_buckets, partial_capture FROM crm_forms WHERE token=? AND active=1', [token]);
  if (!f) return null;
  // W5.1: settings and the open / close dates, read by the row's own workspace and project
  const w = await one('SELECT settings, opens_at, closes_at FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [f.id, f.workspace_id, f.project_id]);
  return { ...f, settings: w?.settings ?? null, opens_at: w?.opens_at ?? null, closes_at: w?.closes_at ?? null };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// UTM values and the referring host the public page saw. Cleaned, lower-cased, length-capped; never required.
export function attributionOf(a) {
  const clean = (v, n) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9 ._\-+/]/g, '').slice(0, n);
  let host = '';
  try { if (a?.referrer) host = new URL(String(a.referrer)).hostname.toLowerCase().replace(/^www\./, '').slice(0, 190); } catch { host = ''; }
  return { utm_source: clean(a?.utm_source, 100), utm_medium: clean(a?.utm_medium, 100), utm_campaign: clean(a?.utm_campaign, 150), referrer_host: host };
}
// Realty field RF2 (src/pm/requests.js afterCapture): a submission of a project's maintenance request form also files a
// pm_requests row in the same transaction. Lazy: src/pm/requests.js imports this file.
const pmIntake = () => import('../pm/requests.js');
// 274: answers to questions mapped to a contact custom field (cf:<key>) fill that field. An existing contact's value is
// never overwritten (a stranger who knows an email must not edit that contact); a field that is gone or a value the field
// refuses is skipped, because a visitor's submission must not fail over the owner's field setup.
// A list or address answer reads as one line when it fills a single contact field.
export const flatAnswer = (v) => (Array.isArray(v) ? v.join(', ') : v && typeof v === 'object' ? ['street', 'city', 'state', 'zip'].map(k => v[k]).filter(Boolean).join(', ') : v);
async function applyMappedFields(db, scope, contact, fields, answers) {
  const want = {};
  for (const f of fields) if (String(f.maps_to || '').startsWith('cf:') && answers[f.key] !== undefined) want[f.maps_to.slice(3)] = flatAnswer(answers[f.key]);
  const keys = Object.keys(want);
  if (!keys.length) return;
  const have = await db.all(`SELECT f.field_key FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id
    WHERE v.workspace_id=? AND v.project_id=? AND v.record_id=? AND f.object_type='contact'`, [scope.workspaceId, scope.projectId, contact.id]);
  const taken = new Set(have.map(r => r.field_key));
  const { saveValuesTx } = await import('./depth.js');
  for (const k of keys) {
    if (taken.has(k)) continue;
    try { await saveValuesTx(db, scope, 'contact', contact.id, { [k]: want[k] }); } catch (e) { if (!(e instanceof CrmError)) throw e; }
  }
}
// Public lead capture: receipt + contact match/create + deal + follow-up + activity in ONE transaction.
// Replaying the same (form, request_key, payload) is a no-op; a changed payload on a used key is 409.
// Returns only { received: true } and never reveals whether the contact existed.
export async function capture(token, input) {
  if (!input || typeof input !== 'object') fail(400, 'Invalid submission');
  for (const k of Object.keys(input)) if (!['name', 'email', 'phone', 'website', 'request_key', 'answers', '_csrf', 'attribution', 'timezone', 'resume_token'].includes(k)) fail(400, 'Unexpected field');
  const at = attributionOf(input.attribution);
  if (!UUID.test(String(input.request_key || ''))) fail(400, 'Missing submission key');
  const run = () => tx(async db => {
    const form = await db.get('SELECT * FROM crm_forms WHERE token=? AND active=1', [String(token)]);
    if (!form) fail(404, 'Form is unavailable');
    if (input.website) return { received: true }; // honeypot: silently accept, store nothing
    const open = availability(form); // W5.1 D-A4-075: enforced here, on the server, whatever the page showed
    if (!open.open) fail(403, open.message);
    const answers = validateAnswers(form, input.answers);
    const settings = parseSettings(form.settings);
    const dq = answerRoute(form, answers).disqualified; // GHL-700: a disqualify rule keeps the contact but opens no opportunity
    const timezone = settings.capture_timezone || formFields(form).some(f => f.type === 'timezone') ? (validTimeZone(String(input.timezone || '')) ? String(input.timezone) : null) : null; // D-A4-073
    const mapped = (key) => formFields(form).find(f => f.maps_to === key && answers[f.key] !== undefined);
    const phoneIn = str(input.phone, { max: 40, label: 'Phone' }) || (mapped('contact.phone') ? String(answers[mapped('contact.phone').key]).slice(0, 40) : '');
    const classified = classifyEmail(input.email);
    if (classified.reason === 'invalid') fail(400, 'Enter a valid email');
    const normalized = { name: str(input.name, { max: 160, min: 1, label: 'Name' }), email: classified.email, phone: phoneIn, answers };
    if (!normalized.email && !isPlaceholderReason(classified.reason)) fail(400, 'Email is required');
    const hash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
    const prior = await db.get('SELECT payload_hash FROM crm_submissions WHERE form_id=? AND request_key=? FOR UPDATE', [form.id, input.request_key]);
    const result = quizResult(form, answers);
    const dqOut = dq ? { disqualified: { message: dq.message || form.thank_you } } : {};
    if (prior) { if (prior.payload_hash !== hash) fail(409, 'This submission key was already used'); return { received: true, ...(result ? { result } : {}), ...dqOut }; }
    const scope = { workspaceId: form.workspace_id, projectId: form.project_id, userId: null };
    // Exact email match inside this project only. Existing fields are never overwritten; consent is never inferred.
    let isNewContact = false;
    const contact = (normalized.email ? await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND email=? FOR UPDATE', [scope.projectId, normalized.email]) : null)
      || (isNewContact = true, await createContact(db, scope, { ...normalized, source: 'form' }));
    if (isPlaceholderReason(classified.reason)) await recordPlaceholderIfNeeded(db, scope, contact.id, classified, input.email);
    // BUG-013: a repeat submission (new request_key) from a contact who already has an OPEN deal from this same form
    // reuses that deal and adds a note to the contact, instead of a second deal and a second follow-up task.
    const reuse = form.create_opportunity === 0 || dq ? null : await db.get(`SELECT o.id, o.title FROM crm_submissions sub
      JOIN crm_opportunities o ON o.id=sub.opportunity_id AND o.workspace_id=sub.workspace_id
      JOIN crm_stages st ON st.id=o.stage_id AND st.workspace_id=o.workspace_id
      WHERE sub.form_id=? AND sub.contact_id=? AND o.archived_at IS NULL AND (o.status IS NULL OR o.status='open') AND st.kind='open'
      ORDER BY o.id DESC LIMIT 1 FOR UPDATE`, [form.id, contact.id]);
    let deal = null; let task = null;
    if (reuse) {
      deal = { id: reuse.id };
      await insertNote(db, scope, contact.id, `Submitted "${form.title}" again; kept the open deal "${reuse.title}" (no new deal or follow-up).`.slice(0, 4000), { note_type: 'general', contactName: contact.name });
      await touchDeal(db, reuse.id);
    } else {
      deal = form.create_opportunity === 0 || dq ? null : await createOpportunity(db, scope, { contact_id: contact.id, stage_id: form.stage_id, title: `${form.title}: ${normalized.name}`.slice(0, 160) });
      task = await createTask(db, scope, { contact_id: contact.id, title: `Follow up: ${normalized.name}`.slice(0, 160), due_at: new Date(Date.now() + 86400000).toISOString() });
    }
    const score = result ? result.score : scoreOf(form, answers);
    const r = await db.run('INSERT INTO crm_submissions (form_id, workspace_id, project_id, request_key, payload_hash, contact_id, opportunity_id, answers, score, result_title, utm_source, utm_medium, utm_campaign, referrer_host, timezone, category_scores, outcome) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [form.id, scope.workspaceId, scope.projectId, input.request_key, hash, contact.id, deal?.id ?? null, JSON.stringify(answers), score, result?.title ?? null, at.utm_source, at.utm_medium, at.utm_campaign, at.referrer_host, timezone, result?.category_scores ? JSON.stringify(result.category_scores) : null, dq ? 'disqualified' : null]);
    await applyMappedFields(db, scope, contact, formFields(form), answers);
    const w51 = await import('./forms-w51.js');
    await w51.afterCapture(db, scope, form, contact, { result, score, resumeToken: input.resume_token, isNewContact }); // W5.1: quiz result -> contact fields, finished draft removed
    await (await import('./forms-w52.js')).afterCapture(db, scope, form, { submissionId: r.insertId, name: normalized.name, email: normalized.email, answers }); // W5.2 GHLD-17: notification and auto-reply drafts (nothing is sent)
    // A quiz is a scored survey: it raises the existing survey_submitted trigger (no new trigger kind) with its result.
    const isForm = (form.form_type || 'form') === 'form';
    await activity(db, scope, isForm ? 'form.submitted' : 'survey.submitted', r.insertId, form.title);
    await emitEvent(db, scope, isForm ? 'form_submitted' : 'survey_submitted', contact.id, { form_id: form.id, submission_id: r.insertId, opportunity_id: deal?.id ?? null, score, terms_accepted: termsFlag(formFields(form), answers), ...(result ? { form_type: 'quiz', result_title: result.title } : {}) });
    if (result) await emitEvent(db, scope, 'quiz_submitted', contact.id, { form_id: form.id, submission_id: r.insertId, score, result_title: result.title, terms_accepted: termsFlag(formFields(form), answers) }); // wave 2 lane 9: the Quiz Submitted trigger
    await earn(db, scope, contact.id, 'form');
    await (await pmIntake()).afterCapture(db, scope, form, r.insertId, contact, answers); // realty field RF2: no-op for every other form
    await (await import('./affiliates.js')).afterCapture(db, scope, contact, at); // GHL lane 12 (297): a form opened from an affiliate link makes the visitor that affiliate's lead
    const sticky = settings.sticky_contact ? await w51.stickyIssue(db, scope, contact.id, { name: normalized.name, email: normalized.email, phone: phoneIn }) : null; // D-A4-072: the visitor's own cookie, tied to the form they just submitted
    const out = { received: true, ...(result ? { result } : {}), ...dqOut, ...(sticky ? { _sticky: sticky } : {}) };
    return task ? { ...out, _task: { id: task.id, due_at: task.due_at, workspaceId: scope.workspaceId, projectId: scope.projectId } } : { ...out, reused_deal: true };
  });
  try { return await run(); }
  catch (e) {
    // Two concurrent identical submissions: the loser re-reads the winner's receipt.
    if (e.code === 'ER_DUP_ENTRY') return run();
    throw e;
  }
}

export async function dashboard(scope) {
  const mine = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129: the same numbers, counted over what this login may see
  const dealOwn = await dealOwnSql(scope, 'o');
  const me = await crmOwnerOnly(scope);
  const n = async (sql) => Number((await one(sql, [scope.workspaceId, scope.projectId])).n);
  const denied = await deniedStageSql(scope, 'o.stage_id');
  return {
    contacts: Number((await one(`SELECT COUNT(*) AS n FROM crm_contacts c WHERE c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL AND c.deleted_at IS NULL${mine.sql}`, [scope.workspaceId, scope.projectId, ...mine.args])).n),
    // Live fix 2026-10-12: shown as "Open deals", so only open ones (the CRM dashboard's Open pipeline counts the same rows).
    opportunities: Number((await one(`SELECT COUNT(*) AS n FROM crm_opportunities o WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.status='open'${denied.sql}${dealOwn.sql}`, [scope.workspaceId, scope.projectId, ...denied.args, ...dealOwn.args])).n), // W1.3 GHL-103
    openTasks: me == null ? await n('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND completed_at IS NULL')
      : Number((await one('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND completed_at IS NULL AND assignee_id=?', [scope.workspaceId, scope.projectId, me])).n),
    forms: await n('SELECT COUNT(*) AS n FROM crm_forms WHERE workspace_id=? AND project_id=? AND active=1'),
    activity: me == null ? await q('SELECT action, detail, created_at FROM crm_activity WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 20', [scope.workspaceId, scope.projectId])
      : await q('SELECT action, detail, created_at FROM crm_activity WHERE workspace_id=? AND project_id=? AND actor_id=? ORDER BY id DESC LIMIT 20', [scope.workspaceId, scope.projectId, me]),
  };
}

// ---- r12-crm ----
// BUG-057: deletes. Owner/admin delete (a task also its assignee or creator; the route decides `manager`). Every delete
// needs confirm=1, runs in one transaction and writes an activity row naming who deleted what. A contact is soft-deleted
// (deleted_at, migration 132) so its history survives; every other record is removed. Refusals are 409 with the reason.
export function confirmDelete(input) {
  if (!bool(input?.confirm)) fail(400, 'Confirm the delete (send confirm=1). It cannot be undone.');
}
// "Olive Owner (#12)": the actor named in the activity row (an API key acts as its user).
export async function deleterName(db, scope) {
  const u = scope.userId ? await db.get('SELECT name, email FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]) : null;
  return u ? `${u.name || u.email} (#${scope.userId})` : 'the system';
}
export async function deletedActivity(db, scope, action, entityId, what) {
  await activity(db, scope, action, entityId, `Deleted by ${await deleterName(db, scope)}: ${what}`);
}
export const quoted = (s) => `"${String(s ?? '').slice(0, 120)}"`;

// A task and its subtasks. Assigned-only roles never reach a task on a job they may not see (404, as in the lists).
export async function deleteTask(scope, input, { manager = false } = {}) {
  confirmDelete(input);
  const vis = await taskVisibilitySql(scope, 't', 'p');
  return tx(async db => {
    const t = await db.get(`SELECT t.* FROM crm_tasks t LEFT JOIN crm_tasks p ON p.id=t.parent_task_id WHERE t.id=? AND t.workspace_id=? AND t.project_id=?${vis.sql} FOR UPDATE`, [idOf(input.task_id, 'Task'), scope.workspaceId, scope.projectId, ...vis.args]);
    if (!t) fail(404, 'Task not found');
    const me = scope.userId ?? -1;
    if (!manager && t.assignee_id !== me && t.created_by !== me) fail(403, 'Only an owner or admin, or the person the task is assigned to or who created it, can delete it.');
    const subs = await db.all('SELECT id FROM crm_tasks WHERE parent_task_id=? AND workspace_id=?', [t.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_tasks WHERE workspace_id=? AND (id=? OR parent_task_id=?)', [scope.workspaceId, t.id, t.id]);
    await deletedActivity(db, scope, 'task.deleted', t.id, `task ${quoted(t.title)}${subs.length ? ` and ${subs.length} subtask${subs.length === 1 ? '' : 's'}` : ''}`);
    return { deleted: true, id: t.id, subtasks: subs.length };
  });
}

// A deal. One that became a field job (won) or carries an invoice or a signed estimate is history: refused, archive it.
export async function deleteOpportunity(scope, input) {
  confirmDelete(input);
  return tx(async db => {
    const d = await db.get('SELECT * FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.opportunity_id, 'Deal'), scope.workspaceId, scope.projectId]);
    if (!d) fail(404, 'Deal not found');
    await requireDealOwn(scope, d.id, db, 'Deal not found'); // W1.7 D-A1-129
    const job = await db.get('SELECT job_code FROM field_jobs WHERE opportunity_id=? AND workspace_id=? LIMIT 1', [d.id, scope.workspaceId]);
    if (job) fail(409, `This opportunity became job ${job.job_code}, so it stays on file. Archive it instead.`);
    const doc = await db.get("SELECT kind, number FROM crm_documents WHERE opportunity_id=? AND workspace_id=? AND (kind<>'estimate' OR paid_cents<>0 OR status IN ('accepted','invoiced')) LIMIT 1", [d.id, scope.workspaceId]);
    if (doc) fail(409, `This opportunity has ${doc.kind} ${doc.number || '(draft)'} on it, so it stays on file. Archive it instead.`);
    await db.run('UPDATE crm_submissions SET opportunity_id=NULL WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    await db.run('UPDATE crm_documents SET opportunity_id=NULL WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    await db.run("DELETE v FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE v.record_id=? AND v.workspace_id=? AND f.object_type='opportunity'", [d.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_opportunity_contacts WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId]); // W1.3 D-A1-077
    await db.run('DELETE FROM crm_opportunity_files WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId]); // W1.3 D-A1-076
    await db.run('DELETE FROM crm_opportunities WHERE id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    await deletedActivity(db, scope, 'opportunity.deleted', d.id, `opportunity ${quoted(d.title)}`);
    return { deleted: true, id: d.id };
  });
}

// A contact note. The note text is not copied into the activity log (a private note stays private).
export async function deleteNote(scope, input) {
  confirmDelete(input);
  return tx(async db => {
    const n = await db.get('SELECT n.id, n.contact_id, c.name FROM crm_notes n JOIN crm_contacts c ON c.id=n.contact_id AND c.workspace_id=n.workspace_id WHERE n.id=? AND n.workspace_id=? AND c.project_id=? AND c.deleted_at IS NULL FOR UPDATE', [idOf(input.note_id, 'Note'), scope.workspaceId, scope.projectId]);
    if (!n) fail(404, 'Note not found');
    await db.run('DELETE FROM crm_notes WHERE id=? AND workspace_id=?', [n.id, scope.workspaceId]);
    await deletedActivity(db, scope, 'note.deleted', n.contact_id, `note #${n.id} on ${quoted(n.name)}`);
    return { deleted: true, id: n.id };
  });
}

// Why a contact must stay (a job, an invoice or credit, a recorded payment, a signed estimate); [] when it may go.
export async function contactDeleteBlockers(db, scope, contactId) {
  const W = scope.workspaceId; const out = [];
  const job = await db.get('SELECT job_code FROM field_jobs WHERE contact_id=? AND workspace_id=? LIMIT 1', [contactId, W]);
  if (job) out.push(`it has job ${job.job_code}`);
  const inv = await db.get("SELECT kind, number FROM crm_documents WHERE contact_id=? AND workspace_id=? AND kind<>'estimate' LIMIT 1", [contactId, W]);
  if (inv) out.push(`it has ${inv.kind} ${inv.number || '(draft)'}`);
  const paid = await db.get('SELECT p.id FROM crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id WHERE d.contact_id=? AND p.workspace_id=? LIMIT 1', [contactId, W]);
  if (paid) out.push('it has a recorded payment');
  const signed = await db.get("SELECT number FROM crm_documents WHERE contact_id=? AND workspace_id=? AND kind='estimate' AND status IN ('accepted','invoiced') LIMIT 1", [contactId, W]);
  if (signed) out.push(`it has signed estimate ${signed.number || ''}`.trim());
  return out;
}
// Soft delete: the row stays (activity, notes and messages keep their contact) with deleted_at + archived_at set and its
// email released. Its tasks and unsigned estimates go, its deals are archived, active workflow runs are cancelled, its
// conversations closed and upcoming appointments cancelled, so nothing points staff at a contact that is gone.
export async function deleteContact(scope, input) {
  confirmDelete(input);
  return tx(db => deleteContactRow(db, scope, input.contact_id));
}
// The deletion itself, inside a caller's transaction (the workflow Delete Contact step uses it too).
export async function deleteContactRow(db, scope, contactId) {
  const c = await db.get('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL FOR UPDATE', [idOf(contactId, 'Contact'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  const blockers = await contactDeleteBlockers(db, scope, c.id);
  if (blockers.length) fail(409, `This contact can't be deleted: ${blockers.join('; ')}. Archive it instead.`);
  const W = scope.workspaceId;
  await db.run('UPDATE crm_contacts SET deleted_at=CURRENT_TIMESTAMP(3), deleted_by=?, archived_at=COALESCE(archived_at, NOW()), email=NULL, revision=revision+1 WHERE id=?', [scope.userId ?? null, c.id]);
  await db.run('DELETE FROM crm_tasks WHERE contact_id=? AND workspace_id=?', [c.id, W]);
  await db.run('DELETE l FROM crm_document_lines l JOIN crm_documents d ON d.id=l.document_id AND d.workspace_id=l.workspace_id WHERE d.contact_id=? AND d.workspace_id=?', [c.id, W]);
  await db.run('DELETE FROM crm_documents WHERE contact_id=? AND workspace_id=?', [c.id, W]); // only unsigned estimates remain here: everything else blocked above
  await db.run('UPDATE crm_opportunities SET archived_at=NOW(), updated_at=CURRENT_TIMESTAMP(3) WHERE contact_id=? AND workspace_id=? AND archived_at IS NULL', [c.id, W]);
  await db.run("UPDATE crm_workflow_runs SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE contact_id=? AND workspace_id=? AND status IN ('active','waiting')", [c.id, W]);
  await db.run("UPDATE crm_conversations SET status='closed' WHERE contact_id=? AND workspace_id=?", [c.id, W]);
  await db.run("UPDATE crm_appointments SET status='cancelled' WHERE contact_id=? AND workspace_id=? AND status<>'cancelled' AND start_ms>=?", [c.id, W, Date.now()]);
  await deletedActivity(db, scope, 'contact.deleted', c.id, `contact ${quoted(c.name)}`);
  return { deleted: true, id: c.id, soft: true };
}
