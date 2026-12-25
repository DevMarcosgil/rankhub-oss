// src/field/job-access.js — "assigned jobs only" (BUG-002 / BUG-003, 2026-10-05).
// A field role (field_roles.permissions) may carry the restriction key 'jobs.assigned_only'. A login holding such a
// role sees and acts only on jobs assigned to them directly or through a group they are in (field_job_assignments,
// migration 096): the board, the job page, Camera and photos, timers, checklists, Field Chat, search, map, calendar
// and the REST/MCP views all go through the helpers below. Owner and admin are never restricted (team.permissionsFor
// gives them every grant and no restriction); a member without a field role keeps WORKSPACE_FALLBACK (no restriction).
// A scope without a userId (workers, public token pages, system jobs) is never restricted.
//
// A job the login may not see answers exactly like a job that does not exist (404 "Job not found"), so ids are not
// probed. The answer is memoised per scope object: scopes are built per request, so a role change applies on the
// next request.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';

export const ASSIGNED_ONLY = 'jobs.assigned_only';
const memo = new WeakMap();

function parseList(value) {
  let list = value;
  if (typeof value === 'string') { try { list = JSON.parse(value); } catch { list = value.split(/[\s,]+/); } }
  return Array.isArray(list) ? list.map(String) : [];
}

// true when this login holds a field role with the assigned-only restriction (never for owner/admin).
// db: a transaction handle, so a caller inside a transaction does not take a second pooled connection.
async function holdsRestriction(scope, key, db = null) {
  if (!scope || !scope.userId || !scope.workspaceId) return false;
  const get = db ? (sql, args) => db.get(sql, args) : one;
  const user = await get('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!user || user.role === 'owner' || user.role === 'admin') return false;
  const held = await get('SELECT r.permissions FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.workspace_id=? AND ur.user_id=?', [scope.workspaceId, scope.userId]);
  return !!held && parseList(held.permissions).includes(key);
}
export async function isAssignedOnly(scope, db = null) { return holdsRestriction(scope, ASSIGNED_ONLY, db); }

// ---------- W1.7 D-A1-129: "only my contacts and deals" ----------
// A field role carrying 'crm.assigned_only' sees, in the CRM, only the contacts it owns (crm_contacts.owner_id) or has a deal
// assigned on, and only the deals assigned to it (crm_opportunities.assignee_id) or sitting on a contact it owns. Lists, search,
// the contact and deal pages, exports, bulk actions, the dashboard and its widgets all use these helpers; a record outside the
// login's set answers exactly like a record that does not exist (404). Owner and admin are never restricted; a scope with no userId
// (workers, public pages, system jobs) is never restricted. Independent of 'jobs.assigned_only' (both can apply at once).
export const CRM_ASSIGNED_ONLY = 'crm.assigned_only';
const crmMemo = new WeakMap();
// The login's user id when it is restricted, else null.
// The memo holds the promise. A caller inside a transaction awaits it before that transaction ends, so a later call
// only reads the settled answer and never touches the old handle; a failed read is dropped from the memo.
export async function crmOwnerOnly(scope, db = null) {
  if (!scope || typeof scope !== 'object' || !scope.userId || !scope.workspaceId) return null;
  if (scope.forceCrmOwn === true) return Number(scope.userId); // W7.1 GHL-023: the dashboard's "only my records" switch narrows any login to its own records
  if (!crmMemo.has(scope)) crmMemo.set(scope, holdsRestriction(scope, CRM_ASSIGNED_ONLY, db));
  try { return (await crmMemo.get(scope)) ? Number(scope.userId) : null; } catch (e) { crmMemo.delete(scope); throw e; }
}
// ' AND (...)' limiting a crm_contacts alias to the login's contacts; '' when unrestricted.
// db: a transaction handle, passed on to crmOwnerOnly so the role read does not take a second pooled connection.
export async function contactOwnSql(scope, alias = 'c', db = null) {
  const me = await crmOwnerOnly(scope, db);
  if (me == null) return { sql: '', args: [] };
  return { sql: ` AND (${alias}.owner_id=? OR EXISTS (SELECT 1 FROM crm_opportunities cox WHERE cox.contact_id=${alias}.id AND cox.workspace_id=${alias}.workspace_id AND cox.assignee_id=?))`, args: [me, me] };
}
// ' AND (...)' limiting a crm_opportunities alias to the login's deals; '' when unrestricted.
export async function dealOwnSql(scope, alias = 'o', db = null) {
  const me = await crmOwnerOnly(scope, db);
  if (me == null) return { sql: '', args: [] };
  return { sql: ` AND (${alias}.assignee_id=? OR EXISTS (SELECT 1 FROM crm_contacts dox WHERE dox.id=${alias}.contact_id AND dox.workspace_id=${alias}.workspace_id AND dox.owner_id=?))`, args: [me, me] };
}
// 404 for a contact (or deal) id outside the login's set. `db` is anything with get(sql, args); the role check reads through it too.
export async function requireContactOwn(scope, contactId, db = { get: one }, message = 'Contact not found') {
  const own = await contactOwnSql(scope, 'c', db);
  if (!own.sql) return;
  if (!await db.get(`SELECT c.id FROM crm_contacts c WHERE c.id=? AND c.workspace_id=?${own.sql}`, [Number(contactId), scope.workspaceId, ...own.args])) fail(404, message);
}
export async function requireDealOwn(scope, dealId, db = { get: one }, message = 'Opportunity not found') {
  const own = await dealOwnSql(scope, 'o', db);
  if (!own.sql) return;
  if (!await db.get(`SELECT o.id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=?${own.sql}`, [Number(dealId), scope.workspaceId, ...own.args])) fail(404, message);
}

// null = every job; else the Set of job ids this login may see (assigned to them or to a group they belong to).
// db: a transaction handle, so a caller inside a transaction does not take a second pooled connection. The memo holds
// the promise, as crmOwnerOnly does: the caller awaits it before its transaction ends, so a later call only reads the
// settled answer and never touches the old handle; a failed read is dropped from the memo.
export async function visibleJobIds(scope, db = null) {
  if (!scope || typeof scope !== 'object' || !scope.userId || !scope.workspaceId) return null;
  if (memo.has(scope)) return memo.get(scope);
  const all = db ? (sql, args) => db.all(sql, args) : q;
  const p = (async () => {
    if (!(await isAssignedOnly(scope, db))) return null;
    const rows = await all(`SELECT DISTINCT a.job_id FROM field_job_assignments a WHERE a.workspace_id=? AND (a.user_id=? OR a.group_id IN (SELECT m.group_id FROM field_user_group_members m WHERE m.user_id=?))`,
      [scope.workspaceId, scope.userId, scope.userId]);
    // R5a (Roofr #95): every login listed as a person on the job (sales rep, crew, subcontractor: field_job_people, migration 260) sees it too.
    const people = await all('SELECT DISTINCT job_id FROM field_job_people WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
    return new Set([...rows, ...people].map(r => Number(r.job_id)));
  })();
  memo.set(scope, p);
  try { return await p; } catch (e) { memo.delete(scope); throw e; }
}

export async function canSeeJob(scope, jobId, db = null) {
  const ids = await visibleJobIds(scope, db);
  return !ids || ids.has(Number(jobId));
}

// The gate for one job id. Same 404 as a missing job. db: the caller's transaction handle, if any.
export async function requireJobAccess(scope, jobId, message = 'Job not found', db = null) {
  if (jobId === undefined || jobId === null || jobId === '') return;
  if (!(await canSeeJob(scope, jobId, db))) fail(404, message);
}

// ' AND <col> IN (...)' (or ' AND 1=0') for SQL lists; '' when unrestricted. `nullable` keeps rows with no job.
export async function jobFilterSql(scope, col = 'j.id', { nullable = false } = {}) {
  const ids = await visibleJobIds(scope);
  if (!ids) return { sql: '', args: [] };
  const list = [...ids];
  const inList = list.length ? `${col} IN (${list.map(() => '?').join(',')})` : '1=0';
  return { sql: nullable ? ` AND (${col} IS NULL OR ${inList})` : ` AND ${inList}`, args: list };
}

// Keeps the rows whose job (row[key]) this login may see. Rows with no job stay when keepNull.
export async function filterByJob(scope, rows, key = 'id', { keepNull = false } = {}) {
  const ids = await visibleJobIds(scope);
  if (!ids || !Array.isArray(rows)) return rows;
  return rows.filter(r => (r?.[key] == null ? keepNull : ids.has(Number(r[key]))));
}

// Request-level gate for the Jobs tool pages and REST/MCP (src/app.js toolPage, src/api/tools.js runTool): every
// parameter that names a job by id must be one this login may see. Returns null or a 404 view model.
export const JOB_PARAMS = ['job', 'job_id', 'merge_job_id', 'into_job_id', 'target_job_id'];
export async function jobParamGate(scope, query = {}) {
  if (!query || typeof query !== 'object') return null;
  const ids = await visibleJobIds(scope);
  if (!ids) return null;
  for (const k of JOB_PARAMS) {
    for (const v of [].concat(query[k] ?? [])) {
      const s = String(v ?? '').trim();
      if (/^\d+$/.test(s) && !ids.has(Number(s))) {
        return { state: 'empty', statusCode: 404, error: 'Job not found', flash: 'Job not found', message: 'Job not found. Your role shows only the jobs assigned to you or your group.' };
      }
    }
  }
  return null;
}

// Photos: a photo on a job this login may not see is a 404 like a missing photo. Unfiled photos (no job) stay
// visible to an assigned-only login only when they took them.
export async function requirePhotoAccess(scope, photoId) {
  const ids = await visibleJobIds(scope);
  if (!ids) return;
  const n = Number(photoId);
  if (!Number.isInteger(n) || n <= 0) return; // the store's own idOf check answers a bad id
  const row = await one('SELECT job_id, created_by FROM field_photos WHERE id=? AND workspace_id=?', [n, scope.workspaceId]);
  if (!row) return;
  if (row.job_id == null ? Number(row.created_by) !== Number(scope.userId) : !ids.has(Number(row.job_id))) fail(404, 'Photo not found');
}
// SQL for photo lists: photos on visible jobs, plus this login's own unfiled photos.
export async function photoFilterSql(scope, alias = 'p') {
  const ids = await visibleJobIds(scope);
  if (!ids) return { sql: '', args: [] };
  const list = [...ids];
  const inList = list.length ? `${alias}.job_id IN (${list.map(() => '?').join(',')})` : '1=0';
  return { sql: ` AND ((${alias}.job_id IS NULL AND ${alias}.created_by=?) OR ${inList})`, args: [scope.userId, ...list] };
}
