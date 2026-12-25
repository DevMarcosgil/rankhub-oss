// src/field/reports.js
// Saved reports (migration 108): definitions in field_reports, the presets seeded per project, running a report
// with pages / aggregates / groups, bulk edits from a result set, scheduled exports and threshold alerts (one
// worker job, `field_report_schedule`), and the per-user dashboard widgets. The SQL itself comes from
// src/field/report-builder.js; this file only owns rows and the worker. Money is cents; nothing is sent when
// SMTP is not configured, and that outcome is recorded on the schedule row like any other.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { tx, fail, str, idOf, emailOf, activity } from '../crm/store.js';
import { config } from '../config.js';
import * as mail from '../integrations/mail.js';
import { toCsv } from '../util/csv.js';
import { xlsxBuffer } from '../util/xlsx.js';
import * as store from './store.js';
import * as rb from './report-builder.js';
import * as team from './team.js';
import { visibleJobIds } from './job-access.js'; // r11: assigned-only roles
import { queuePush } from '../crm/push.js'; // push notifications (127): report alerts reach the recipients' devices
import { seesAllCommissions } from './budget-commissions.js'; // r11 BUG-014

// r11: what limits a login's report rows: assigned-only jobs, and its own commissions when it lacks money.edit/admin.
export async function rowLimits(scope) {
  const vis = await visibleJobIds(scope);
  const ownerUserId = (await seesAllCommissions(scope)) ? null : Number(scope.userId);
  // Books PR 6a: an assigned-only login is its own driver; it reports only its own mileage trips (src/books/mileage.js).
  // Books PR 6a: Books record types (mileage) need books.view, as their Books pages do (src/tools/books.js gate).
  const booksView = scope.userId ? await team.can(scope, 'books.view') : true;
  return { jobIds: vis ? [...vis] : null, ownerUserId, driverUserId: vis ? Number(scope.userId) : null, booksView };
}
// r12 BUG-014: does this login see fewer rows of this record type than the whole project? Own commissions only
// narrows a type with an owner column (commissions); assigned-only narrows a type over jobs. No type: either one.
export function isLimited(l, recordType) {
  if (!l) return false;
  const type = recordType ? rb.RECORD_TYPES[recordType] : null;
  if (!type) return l.ownerUserId != null || l.jobIds != null || l.driverUserId != null;
  // r12 log privacy: the Job Log type hides other reps' commission amounts from the same logins (ownerUserId set).
  return (!!(type.owner || type.logPrivacy) && l.ownerUserId != null) || (!!type.jobs && l.jobIds != null) || (!!type.driver && l.driverUserId != null);
}

export const deps = { mail: undefined, now: () => new Date() };
export const CADENCES = ['daily', 'weekly', 'monthly'];
export const FORMATS = ['csv', 'xlsx'];
export const COMPARATORS = ['gt', 'gte', 'lt', 'lte', 'eq'];
export const COMPARATOR_LABELS = { gt: 'is above', gte: 'is at least', lt: 'is below', lte: 'is at most', eq: 'equals' };
export const WIDGET_KINDS = ['count', 'sum', 'top10'];
export const MAX_WIDGETS = 6;
export const MAX_EXPORT_ROWS = 5000;
export const SCHEDULE_JOB = 'field_report_schedule';
export const SCHEDULE_JOB_KEY = 'field-report-schedules';
export const SCHEDULE_INTERVAL_MINUTES = 15;
const bool = v => v === true || v === 1 || v === '1' || v === 'true' || v === 'on';

// ---- schema capabilities, checked once per process from information_schema: peer batches may add
// field_jobs.status_changed_at, field_jobs.deleted_at (095 trash), field_job_labels/_label_links and
// field_job_custom_fields/_custom_values (095), or crm_notifications. Main may have none of them.
let capsPromise = null;
export async function schemaCaps() {
  if (!capsPromise) {
    capsPromise = (async () => {
      const cols = await q("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND ((table_name = 'field_jobs' AND column_name IN ('status_changed_at','deleted_at')) OR table_name IN ('crm_notifications','crm_notification_prefs','field_job_labels','field_job_label_links','field_job_custom_fields','field_job_custom_values'))");
      const has = (t, c) => cols.some(r => (r.t || r.TABLE_NAME) === t && (!c || (r.c || r.COLUMN_NAME) === c));
      const notif = new Set(cols.filter(r => (r.t || r.TABLE_NAME) === 'crm_notifications').map(r => r.c || r.COLUMN_NAME));
      return {
        status_changed_at: has('field_jobs', 'status_changed_at'), deleted_at: has('field_jobs', 'deleted_at'),
        labels: has('field_job_labels') && has('field_job_label_links'), custom_fields: has('field_job_custom_fields') && has('field_job_custom_values'),
        notifications: notif.size ? notif : null, notification_prefs: has('crm_notification_prefs'),
      };
    })().catch(e => { capsPromise = null; throw e; });
  }
  return capsPromise;
}
// Schema caps plus this project's optional job fields (labels, live custom fields) for the builder's whitelist.
export async function caps(scope) {
  const c = await schemaCaps();
  if (!scope || (!c.labels && !c.custom_fields)) return c;
  const customFields = c.custom_fields ? await q('SELECT id, name, kind FROM field_job_custom_fields WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY position, id LIMIT 50', [scope.workspaceId, scope.projectId]) : [];
  return { ...c, extra: { jobs: rb.jobExtras({ labels: c.labels, customFields }) } };
}
export const resetCaps = () => { capsPromise = null; };

// ---- saved reports ----
const parseDef = (row, c = {}) => ({ ...row, definition: rb.normalizeDefinition(typeof row.definition === 'string' ? JSON.parse(row.definition) : row.definition, c), shared: !!Number(row.shared) });
const VISIBLE = '(r.shared=1 OR r.owner_id<=>?)';
export async function listReports(scope, input = {}) {
  let where = `r.workspace_id=? AND r.project_id=? AND ${VISIBLE}`;
  const args = [scope.workspaceId, scope.projectId, scope.userId ?? null];
  if (input.folder) { where += ' AND r.folder=?'; args.push(str(input.folder, { max: 80, label: 'Folder' })); }
  const rows = await q(`SELECT r.*, u.name AS owner_name,
      (SELECT COUNT(*) FROM field_report_schedules s WHERE s.report_id=r.id AND s.enabled=1) AS schedules,
      (SELECT COUNT(*) FROM field_report_alerts a WHERE a.report_id=r.id AND a.enabled=1) AS alerts
    FROM field_reports r LEFT JOIN users u ON u.id=r.owner_id WHERE ${where} ORDER BY r.folder, r.name, r.id LIMIT 500`, args);
  const c = await caps(scope);
  return rows.map(r => { let def; try { def = parseDef(r, c).definition; } catch { def = null; } return { ...r, shared: !!Number(r.shared), definition: def, record_label: rb.RECORD_TYPES[r.record_type]?.label || r.record_type, mine: r.owner_id === scope.userId }; });
}
export async function readReport(scope, id) {
  const row = await one(`SELECT r.* FROM field_reports r WHERE r.id=? AND r.workspace_id=? AND r.project_id=? AND ${VISIBLE}`, [idOf(id, 'Report'), scope.workspaceId, scope.projectId, scope.userId ?? null]);
  if (!row) fail(404, 'Report not found');
  return parseDef(row, await caps(scope));
}
async function lockReport(db, scope, id, { own = false } = {}) {
  const row = await db.get('SELECT * FROM field_reports WHERE id=? AND workspace_id=? AND project_id=? AND (shared=1 OR owner_id<=>?) FOR UPDATE', [idOf(id, 'Report'), scope.workspaceId, scope.projectId, scope.userId ?? null]);
  if (!row) fail(404, 'Report not found');
  // A shared report can be run by anyone who sees it; changing or deleting it is for its owner (or an unowned preset).
  if (own && row.owner_id != null && row.owner_id !== scope.userId) fail(403, 'Only the owner can change this report');
  return row;
}
function reportFields(input, base = {}) {
  return {
    name: input.name === undefined ? base.name : str(input.name, { max: 120, min: 1, label: 'Name' }),
    folder: input.folder === undefined ? (base.folder ?? '') : str(input.folder, { max: 80, label: 'Folder' }),
    // The page sends shared_set=1 with its checkbox, so an unticked box (no shared field at all) means private.
    shared: input.shared === undefined && !input.shared_set ? (base.shared == null ? 1 : Number(base.shared)) : (bool(input.shared) ? 1 : 0),
  };
}
export async function createReport(scope, input) {
  const def = rb.normalizeDefinition(input.definition ?? input, await caps(scope));
  const f = reportFields(input);
  if (!f.name) fail(400, 'Name is required');
  return tx(async db => {
    const r = await db.run('INSERT INTO field_reports (workspace_id, project_id, owner_id, name, record_type, definition, shared, folder) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, scope.userId ?? null, f.name, def.record_type, JSON.stringify(def), f.shared, f.folder]);
    await activity(db, scope, 'field.report.created', r.insertId, f.name);
    return { id: r.insertId, definition: def };
  });
}
export async function updateReport(scope, input) {
  const c = await caps(scope);
  return tx(async db => {
    const row = await lockReport(db, scope, input.report_id, { own: true });
    const def = input.definition !== undefined || input.record_type !== undefined ? rb.normalizeDefinition(input.definition ?? input, c) : parseDef(row, c).definition;
    const f = reportFields(input, row);
    await db.run('UPDATE field_reports SET name=?, record_type=?, definition=?, shared=?, folder=? WHERE id=?', [f.name, def.record_type, JSON.stringify(def), f.shared, f.folder, row.id]);
    await activity(db, scope, 'field.report.updated', row.id, f.name);
    return { id: row.id, definition: def };
  });
}
export async function deleteReport(scope, input) {
  return tx(async db => {
    const row = await lockReport(db, scope, input.report_id, { own: true });
    for (const t of ['field_report_schedules', 'field_report_alerts', 'field_dashboard_widgets']) await db.run(`DELETE FROM ${t} WHERE report_id=?`, [row.id]);
    await db.run('DELETE FROM field_reports WHERE id=?', [row.id]);
    await activity(db, scope, 'field.report.deleted', row.id, row.name);
    return { id: row.id };
  });
}

// ---- presets: seeded once per project (UNIQUE (project_id, preset)); a user may edit or delete their copy like any report ----
export const PRESETS = [
  {
    preset: 'inbound_email_activity', name: 'Inbound email activity', folder: 'Team',
    def: { record_type: 'activity', columns: ['created_at', 'user', 'detail', 'entity_id'], filters: [{ field: 'inbound_email', op: 'eq', value: true }], sort: { field: 'created_at', dir: 'desc' } },
  },
  {
    preset: 'job_lead_source_revenue', name: 'Revenue by job lead source', folder: 'Sales',
    def: {
      record_type: 'jobs', columns: ['lead_source', 'job_code', 'customer', 'price_cents', 'received_cents'],
      filters: [{ field: 'sold', op: 'eq', value: true }], sort: { field: 'price_cents', dir: 'desc' },
      group_by: { field: 'lead_source' }, aggregates: { price_cents: 'sum', received_cents: 'sum' },
    },
  },
  {
    preset: 'completed_by_crew', name: 'Completed jobs by crew (last 30 days)', folder: 'Production',
    def: {
      record_type: 'jobs', columns: ['job_code', 'crew', 'location', 'date_completed', 'date_build_start', 'date_build_end', 'build_days'],
      filters: [{ field: 'date_completed', op: 'range', value: 'last_30' }], sort: { field: 'date_completed', dir: 'desc' },
      group_by: { field: 'crew' }, aggregates: { build_days: 'avg' },
    },
  },
  { preset: 'unpaid_invoices', name: 'Unpaid Invoices', folder: 'Money', def: { record_type: 'ar', columns: ['job_code', 'customer', 'invoice_no', 'invoice_date', 'due_date', 'amount_cents', 'paid_cents', 'balance_cents', 'days_past_due', 'aging'], filters: [{ field: 'balance_cents', op: 'gt', value: 0 }], sort: { field: 'due_date', dir: 'asc' }, aggregates: { balance_cents: 'sum', amount_cents: 'sum' } } },
  { preset: 'user_activity', name: 'User Activity (last 30 days)', folder: 'Team', def: { record_type: 'activity', columns: ['created_at', 'user', 'action', 'detail'], filters: [{ field: 'created_at', op: 'range', value: 'last_30' }], sort: { field: 'created_at', dir: 'desc' }, group_by: { field: 'user' } } },
  { preset: 'sold_jobs', name: 'Sold Jobs (this month)', folder: 'Sales', def: { record_type: 'jobs', columns: ['job_code', 'customer', 'status', 'type', 'sales_rep', 'lead_source', 'date_sales', 'price_cents', 'received_cents'], filters: [{ field: 'sold', op: 'eq', value: true }, { field: 'date_sales', op: 'range', value: 'this_month' }], sort: { field: 'date_sales', dir: 'desc' }, aggregates: { price_cents: 'sum', received_cents: 'sum', job_code: 'count' } } },
  { preset: 'days_in_lead_status', name: 'Days in Lead Status', folder: 'Sales', def: { record_type: 'jobs', columns: ['job_code', 'customer', 'status', 'sales_rep', 'lead_source', 'date_received', 'days_in_status', 'price_cents'], filters: [{ field: 'status', op: 'in', value: store.QUOTE_STATUSES }], sort: { field: 'days_in_status', dir: 'desc' }, aggregates: { days_in_status: 'avg', job_code: 'count' } } },
  { preset: 'ar_aging', name: 'A/R Aging', folder: 'Money', def: { record_type: 'ar', columns: ['aging', 'job_code', 'customer', 'invoice_no', 'due_date', 'days_past_due', 'balance_cents'], filters: [{ field: 'balance_cents', op: 'gt', value: 0 }], sort: { field: 'days_past_due', dir: 'desc' }, group_by: { field: 'aging' }, aggregates: { balance_cents: 'sum' } } },
  { preset: 'yoy_sold_revenue', name: 'Sold revenue by month (year over year)', folder: 'Sales', def: { record_type: 'jobs', columns: ['job_code', 'customer', 'date_sales', 'price_cents', 'received_cents'], filters: [{ field: 'sold', op: 'eq', value: true }, { field: 'date_sales', op: 'range', value: 'last_24_months' }], sort: { field: 'date_sales', dir: 'desc' }, group_by: { field: 'date_sales', bucket: 'month' }, aggregates: { price_cents: 'sum', received_cents: 'sum' } } },
  { preset: 'lead_source_revenue', name: 'Revenue by lead source', folder: 'Sales', def: { record_type: 'jobs', columns: ['contact_source', 'lead_source', 'job_code', 'customer', 'status', 'price_cents', 'received_cents'], filters: [{ field: 'sold', op: 'eq', value: true }], sort: { field: 'price_cents', dir: 'desc' }, group_by: { field: 'contact_source' }, aggregates: { price_cents: 'sum', received_cents: 'sum', job_code: 'count' } } },
  { preset: 'commissions', name: 'Commissions', folder: 'Team', def: { record_type: 'commissions', columns: ['job_code', 'rep', 'plan', 'basis_cents', 'computed_cents', 'status', 'paid_at'], filters: [], sort: { field: 'created_at', dir: 'desc' }, group_by: { field: 'rep' }, aggregates: { computed_cents: 'sum', job_code: 'count' } } },
];
export async function seedPresets(scope) {
  let added = 0;
  for (const p of PRESETS) {
    const def = rb.normalizeDefinition(p.def);
    const r = await q('INSERT IGNORE INTO field_reports (workspace_id, project_id, owner_id, name, record_type, definition, shared, folder, preset) VALUES (?,?,NULL,?,?,?,1,?,?)',
      [scope.workspaceId, scope.projectId, p.name, def.record_type, JSON.stringify(def), p.folder, p.preset]);
    if (r.affectedRows) added++;
  }
  return { added, total: PRESETS.length };
}

// ---- running ----
const num = v => (v == null ? null : Number(v));
// Rows come back with every hidden field (id, revision, job_id) so links and bulk edits work; pages carry columns for the view and CSV.
export async function runReport(scope, def, input = {}) {
  const c = await caps(scope);
  const type = rb.recordType(def.record_type, c);
  const now = deps.now();
  const limits = await rowLimits(scope); // r11: assigned-only roles + BUG-014 own commissions
  const b = rb.buildQuery(scope, def, { offset: input.offset, limit: input.limit, caps: c, now, ...limits });
  const [rows, count, summary, groups] = await Promise.all([q(b.rows.sql, b.rows.args), one(b.count.sql, b.count.args), one(b.summary.sql, b.summary.args), b.groups ? q(b.groups.sql, b.groups.args) : null]);
  const columns = rb.columnsOf(type, def.columns);
  for (const r of rows) {
    for (const col of columns) if (col.kind === 'money' || col.kind === 'number') r[col.key] = num(r[col.key]); else if (col.kind === 'bool') r[col.key] = !!Number(r[col.key]); else if (col.kind === 'date') r[col.key] = store.fmtDate(r[col.key]);
    r._link = type.link(r) ? `${type.link(r)}` : '';
    if (type.bulk) r._guard = def.record_type === 'jobs' ? `${r.id}:${r.revision}` : `${r.id}:${Number(r.done) ? 'done' : 'open'}`;
  }
  const agg = o => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, num(v)]));
  let groupRows = groups ? groups.map(g => ({ key: g.group_key == null ? '(blank)' : String(g.group_key), ...agg(g) })) : null;
  // Month buckets get the same month a year earlier beside them, which is what "year over year" means on one table.
  if (groupRows && def.group_by?.bucket === 'month') {
    const byKey = new Map(groupRows.map(g => [g.key, g]));
    for (const g of groupRows) { const prior = byKey.get(`${Number(g.key.slice(0, 4)) - 1}${g.key.slice(4)}`); g.prior_year = prior ? Object.fromEntries(Object.entries(prior).filter(([k]) => k.includes('__'))) : null; }
  }
  const total = Number(count.n);
  return {
    record_type: def.record_type, record_label: type.label, columns, rows, total, offset: b.offset, limit: b.limit,
    page: Math.floor(b.offset / b.limit) + 1, pages: Math.max(1, Math.ceil(total / b.limit)), summary: agg(summary), groups: groupRows,
    aggregate_labels: Object.entries(def.aggregates).map(([k, fn]) => ({ key: `${fn}__${k}`, label: `${fn} of ${type.fields[k].label}`, kind: fn === 'count' ? 'number' : type.fields[k].type })),
    bulk: !!type.bulk, fetched_at: now.toISOString(),
  };
}
// Every row (paged underneath) for a CSV / xlsx export, capped at MAX_EXPORT_ROWS.
export async function exportRows(scope, def, max = MAX_EXPORT_ROWS) {
  const out = []; let page = null;
  for (let offset = 0; offset < max; offset += 500) {
    page = await runReport(scope, def, { offset, limit: Math.min(500, max - offset) });
    out.push(...page.rows);
    if (page.rows.length < 500 || out.length >= page.total) break;
  }
  return { columns: page.columns, rows: out, total: page.total, truncated: out.length < page.total };
}
export const exportCsv = r => toCsv(r.columns, r.rows);
export const exportXlsx = (name, r) => xlsxBuffer([{ name, columns: r.columns, rows: r.rows }]);

// ---- bulk edit from a result set ----
// items: ['<id>:<revision>', ...] (jobs) or ['<id>:open|done', ...] (tasks) — the guard the page saw. A row whose
// guard moved is reported as a conflict and left alone; everything else is updated one transaction per row.
function itemsOf(input) {
  const raw = Array.isArray(input.items) ? input.items : String(input.items || '').split(/[,\s]+/);
  const items = raw.map(s => String(s).trim()).filter(Boolean).map(s => { const [id, guard] = s.split(':'); return { id: idOf(id, 'Record'), guard: String(guard ?? '') }; });
  if (!items.length) fail(400, 'Pick at least one row');
  if (items.length > 200) fail(400, 'At most 200 rows per bulk edit');
  return items;
}
export const JOB_BULK_FIELDS = ['status', 'sales_rep', 'crew', 'type'];
export async function bulkEditJobs(scope, input) {
  const items = itemsOf(input);
  const set = {};
  for (const k of JOB_BULK_FIELDS) if (input[k] !== undefined && input[k] !== '') set[k] = input[k];
  if (!Object.keys(set).length) fail(400, `Choose something to change: ${JOB_BULK_FIELDS.join(', ')}`);
  const out = { updated: 0, unchanged: 0, conflicts: [], errors: [] };
  for (const it of items) {
    try {
      const before = await one('SELECT revision, job_code, sales_rep, crew, type FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [it.id, scope.workspaceId, scope.projectId]);
      if (!before) { out.errors.push({ id: it.id, error: 'Job not found' }); continue; }
      if (String(before.revision) !== it.guard) { out.conflicts.push({ id: it.id, job_code: before.job_code }); continue; }
      // A status change gets its own 'status' line from updateJob, so the bulk note names only the other fields that change;
      // with none left (a status-only edit) no note is passed and the job gets the one status line.
      const rest = Object.entries(set).filter(([k, v]) => k !== 'status' && String(before[k] ?? '').trim().toLowerCase() !== String(v).trim().toLowerCase());
      const said = rest.length ? `Bulk edit from a report: ${rest.map(([k, v]) => `${store.LABELS[k] || k} → ${v}`).join('; ')}` : undefined;
      const row = await store.updateJob(scope, { job_id: it.id, revision: before.revision, ...set, ...(said ? { said } : {}) });
      if (Number(row.revision) === Number(before.revision)) out.unchanged++; else out.updated++;
    } catch (e) { if (!e.crm) throw e; (e.statusCode === 409 ? out.conflicts : out.errors).push({ id: it.id, error: e.message }); }
  }
  await tx(db => store.writeLog(db, scope, null, 'bulk', `Bulk edit of ${items.length} job${items.length === 1 ? '' : 's'}: ${out.updated} updated, ${out.conflicts.length} skipped (changed meanwhile), ${out.errors.length} refused`));
  return out;
}
export async function bulkEditTasks(scope, input) {
  const items = itemsOf(input);
  const hasAssignee = input.assignee_id !== undefined && input.assignee_id !== '';
  const hasComplete = input.complete !== undefined && input.complete !== '';
  if (!hasAssignee && !hasComplete) fail(400, 'Choose something to change: assignee, complete');
  let assignee = null;
  if (hasAssignee) {
    assignee = input.assignee_id === 'none' ? null : idOf(input.assignee_id, 'Assignee');
    if (assignee && !(await one('SELECT id FROM users WHERE id=? AND workspace_id=?', [assignee, scope.workspaceId]))) fail(400, 'Assignee must belong to this workspace');
  }
  const complete = hasComplete ? bool(input.complete) : null;
  const out = { updated: 0, unchanged: 0, conflicts: [], errors: [] };
  for (const it of items) {
    await tx(async db => {
      const t = await db.get('SELECT * FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [it.id, scope.workspaceId, scope.projectId]);
      if (!t) { out.errors.push({ id: it.id, error: 'Task not found' }); return; }
      if ((t.completed_at ? 'done' : 'open') !== it.guard) { out.conflicts.push({ id: it.id, title: t.title }); return; }
      const sets = []; const args = [];
      if (hasAssignee && (t.assignee_id ?? null) !== assignee) { sets.push('assignee_id=?'); args.push(assignee); }
      if (hasComplete && !!t.completed_at !== complete) { sets.push('completed_at=?'); args.push(complete ? new Date() : null); }
      if (!sets.length) { out.unchanged++; return; }
      await db.run(`UPDATE crm_tasks SET ${sets.join(', ')} WHERE id=?`, [...args, t.id]);
      await activity(db, scope, 'task.updated', t.id, `Bulk edit: ${t.title}`);
      out.updated++;
    });
  }
  await tx(db => store.writeLog(db, scope, null, 'bulk', `Bulk edit of ${items.length} task${items.length === 1 ? '' : 's'}: ${out.updated} updated, ${out.conflicts.length} skipped (changed meanwhile), ${out.errors.length} refused`));
  return out;
}

// ---- schedules ----
export async function listSchedules(scope, reportId) {
  return q('SELECT * FROM field_report_schedules WHERE report_id=? AND workspace_id=? ORDER BY id', [idOf(reportId, 'Report'), scope.workspaceId]);
}
export async function addSchedule(scope, input) {
  const cadence = String(input.cadence || '');
  if (!CADENCES.includes(cadence)) fail(400, `Cadence must be one of: ${CADENCES.join(', ')}`);
  // file_format, not format: `format` is the response format (json / csv) for every tool request.
  const format = String(input.file_format || 'csv');
  if (!FORMATS.includes(format)) fail(400, `Format must be one of: ${FORMATS.join(', ')}`);
  const recipients = String(input.recipients || '').split(/[,;\s]+/).filter(Boolean).map(e => emailOf(e));
  if (!recipients.length) fail(400, 'Add at least one recipient email');
  if (recipients.length > 10) fail(400, 'At most 10 recipients');
  return tx(async db => {
    const r = await lockReport(db, scope, input.report_id);
    const ins = await db.run('INSERT INTO field_report_schedules (workspace_id, project_id, report_id, cadence, recipients, format, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.id, cadence, recipients.join(','), format, scope.userId ?? null]);
    db.after(ensureScheduleJob);
    return { id: ins.insertId, report_id: r.id, cadence, format, recipients };
  });
}
export async function removeSchedule(scope, input) {
  const r = await q('DELETE FROM field_report_schedules WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.schedule_id, 'Schedule'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Schedule not found');
  return { id: Number(input.schedule_id) };
}
// Due when the last run is before the start of the current period (Eastern day / week from Monday / month).
export function scheduleDue(row, now = new Date()) {
  if (!Number(row.enabled)) return false;
  if (!row.last_run_at) return true;
  const last = rb.easternDate(new Date(row.last_run_at));
  const start = rb.relativeRange(row.cadence === 'daily' ? 'today' : row.cadence === 'weekly' ? 'this_week' : 'this_month', now).from;
  return last < start;
}
// #90: a schedule mails money out under its creator's authority, so every send re-checks that creator. A creator
// who is gone, deactivated or no longer holds money.view pauses the schedule (enabled=0, the reason on the row and
// one Job Log line) instead of sending; an admin re-adds it under someone who still may see the numbers.
export async function scheduleCreatorBlock(row) {
  if (row.created_by == null) return 'no creator on record';
  const u = await one('SELECT id, deactivated_at FROM users WHERE id=? AND workspace_id=?', [row.created_by, row.workspace_id]);
  if (!u) return 'its creator is no longer in the workspace';
  if (u.deactivated_at) return 'its creator was deactivated';
  if (!(await team.can({ workspaceId: row.workspace_id, projectId: row.project_id, userId: u.id }, 'money.view'))) return 'its creator no longer has money.view';
  return null;
}
export async function pauseSchedule(row, reason) {
  const result = { sent: false, paused: true, reason: `paused: ${reason}` };
  await tx(async db => {
    await db.run('UPDATE field_report_schedules SET enabled=0, last_result=? WHERE id=?', [JSON.stringify(result).slice(0, 500), row.id]);
    await store.writeLog(db, { workspaceId: row.workspace_id, projectId: row.project_id, userId: null }, null, 'alert', `Report schedule ${row.id} paused: ${reason}`, { source: 'app' });
  });
  return result;
}
export async function sendSchedule(row) {
  // r11 BUG-014: the export runs under its creator's row limits (assigned-only jobs, own commissions), never wider.
  const scope = { workspaceId: row.workspace_id, projectId: row.project_id, userId: row.created_by == null ? null : Number(row.created_by) };
  const blocked = await scheduleCreatorBlock(row);
  if (blocked) return pauseSchedule(row, blocked);
  const report = await one('SELECT * FROM field_reports WHERE id=?', [row.report_id]);
  if (!report) return { sent: false, reason: 'report was deleted' };
  const sender = deps.mail || mail;
  let result;
  if (!sender.isConfigured()) result = { sent: false, reason: 'needs SMTP_HOST, SMTP_USER, SMTP_PASS' };
  else {
    const def = parseDef(report, await caps(scope)).definition;
    const data = await exportRows(scope, def);
    const stamp = rb.easternDate(deps.now());
    const file = row.format === 'xlsx'
      ? { filename: `${report.name.replace(/[^\w.-]+/g, '_')}-${stamp}.xlsx`, content: exportXlsx(report.name, data), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
      : { filename: `${report.name.replace(/[^\w.-]+/g, '_')}-${stamp}.csv`, content: exportCsv(data), contentType: 'text/csv; charset=utf-8' };
    result = await sender.sendMail({
      to: row.recipients.split(','), subject: `${report.name} - ${config.appName} ${row.cadence} report`,
      text: `${report.name}: ${data.total} row${data.total === 1 ? '' : 's'}${data.truncated ? ` (first ${data.rows.length} attached)` : ''}, as of ${stamp}. Open it: ${config.appUrl}/field/report-builder?project=${row.project_id}&report=${report.id}`,
      attachments: [file],
    });
    result = { sent: !!result.sent, reason: result.reason, rows: data.rows.length };
  }
  // Recorded either way: an unsent run (no SMTP) still counts as this period's run, so the row shows why and does not retry every tick.
  await q('UPDATE field_report_schedules SET last_run_at=NOW(), last_result=? WHERE id=?', [JSON.stringify(result).slice(0, 500), row.id]);
  return result;
}
export const sendScheduleNow = async (scope, input) => sendSchedule(await lockedSchedule(scope, input.schedule_id));
async function lockedSchedule(scope, id) {
  const row = await one('SELECT * FROM field_report_schedules WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Schedule'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Schedule not found');
  return row;
}

// ---- alerts ----
export async function listAlerts(scope, reportId) {
  const rows = await q('SELECT * FROM field_report_alerts WHERE report_id=? AND workspace_id=? ORDER BY id', [idOf(reportId, 'Report'), scope.workspaceId]);
  // r12 BUG-014: an alert's last value was read under its creator's limits. A limited login (own commissions only, or
  // assigned-only jobs) sees the value only on its own alerts; another login's value could be wider than its own rows.
  const rt = rows.length ? (await one('SELECT record_type FROM field_reports WHERE id=?', [rows[0].report_id]))?.record_type : null;
  if (rows.length && scope.userId && isLimited(await rowLimits(scope), rt)) {
    for (const a of rows) if (Number(a.created_by) !== Number(scope.userId)) { a.last_seen_value = null; a.value_hidden = true; }
  }
  return rows;
}
export async function addAlert(scope, input) {
  const comparator = String(input.comparator || '');
  const c = await caps(scope);
  if (!COMPARATORS.includes(comparator)) fail(400, `Comparator must be one of: ${COMPARATORS.join(', ')}`);
  return tx(async db => {
    const r = await lockReport(db, scope, input.report_id);
    const def = parseDef(r, c).definition;
    const type = rb.recordType(def.record_type, c);
    const metric = String(input.metric || 'count');
    let threshold;
    if (metric === 'count') { threshold = Number(input.threshold); if (!Number.isInteger(threshold) || threshold < 0) fail(400, 'Threshold must be a whole number of rows'); }
    else {
      const f = rb.fieldOf(type, metric, 'Metric');
      if (f.type !== 'money' && f.type !== 'number') fail(400, `${f.label} cannot be summed`);
      threshold = f.type === 'money' ? store.centsOf(input.threshold, 'Threshold') : Number(input.threshold);
      if (threshold == null || !Number.isFinite(threshold)) fail(400, 'Threshold is required');
    }
    const ins = await db.run('INSERT INTO field_report_alerts (workspace_id, project_id, report_id, metric, aggregate, comparator, threshold, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, r.id, metric, metric === 'count' ? 'count' : 'sum', comparator, threshold, scope.userId ?? null]);
    db.after(ensureScheduleJob);
    return { id: ins.insertId, report_id: r.id, metric, comparator, threshold };
  });
}
export async function removeAlert(scope, input) {
  const r = await q('DELETE FROM field_report_alerts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.alert_id, 'Alert'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Alert not found');
  return { id: Number(input.alert_id) };
}
const compare = (c, v, t) => (c === 'gt' ? v > t : c === 'gte' ? v >= t : c === 'lt' ? v < t : c === 'lte' ? v <= t : v === t);
export function alertText(alert, report, value) {
  const type = rb.RECORD_TYPES[report.record_type];
  const f = alert.metric !== 'count' ? type?.fields[alert.metric] : null;
  const show = v => (f?.type === 'money' ? store.money(v) : String(v));
  return `Report alert: ${report.name} — ${f ? `sum of ${f.label}` : 'row count'} ${COMPARATOR_LABELS[alert.comparator]} ${show(alert.threshold)} (now ${show(value)})`;
}
// r12 BUG-014: the same notice without the threshold or the value, for places every member of the project reads.
export function alertTextNoValue(alert, report) {
  const type = rb.RECORD_TYPES[report.record_type];
  const f = alert.metric !== 'count' ? type?.fields[alert.metric] : null;
  return `Report alert: ${report.name} — ${f ? `sum of ${f.label}` : 'row count'} crossed its threshold (open the report to see the value)`;
}
// One internal notification per alert firing. Three shapes, picked from information_schema (cached in caps):
//  - jn107's crm_notifications (#92): per user (user_id INT NOT NULL, title, body, url). An alert can carry money,
//    so a row goes only to users who hold money.view: the alert's creator when they are active and still allowed,
//    else every active member with money.view (owners/admins first, at most 200). A user whose jn107 pref for
//    'report_alert' has in_app=0 gets no row. Nobody allowed, or the insert fails: the Job Log line below.
//  - an older shared shape without user_id (workspace_id, project_id, kind, title [, body, href]): one row.
//  - no table: a Job Log entry (kind 'alert') the project sees in /field/report-builder and the log export.
// A record type that names a permission (mileage: books.view) reaches only logins holding it.
const seesType = async (scope, recordType) => { const p = rb.RECORD_TYPES[recordType]?.perm; return !p || team.can(scope, p); };
export async function alertRecipients(alert) {
  const scopeFor = uid => ({ workspaceId: alert.workspace_id, projectId: alert.project_id, userId: uid });
  if (alert.created_by != null) {
    const u = await one('SELECT id FROM users WHERE id=? AND workspace_id=? AND deactivated_at IS NULL', [alert.created_by, alert.workspace_id]);
    if (u && (await team.can(scopeFor(u.id), 'money.view')) && (await seesType(scopeFor(u.id), alert.record_type))) return [Number(u.id)];
  }
  const users = await q("SELECT id FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY (role IN ('owner','admin')) DESC, id LIMIT 200", [alert.workspace_id]);
  const out = [];
  // r12 BUG-014: a fallback recipient must see every row the value could cover: money.view and no row limits (not
  // assigned-only, and every rep's commissions). A limited member never gets a value read for someone else.
  for (const u of users) if ((await team.can(scopeFor(u.id), 'money.view')) && (await seesType(scopeFor(u.id), alert.record_type)) && !isLimited(await rowLimits(scopeFor(u.id)), alert.record_type)) out.push(Number(u.id));
  return out;
}
async function notify(db, scope, text, href, c, alert = {}, sharedText = text) {
  const n = c.notifications;
  // r12 BUG-014: the Job Log and the older shared notification shape are read by the whole project, so they carry
  // sharedText (no value when the value is per-login or per-rep); per-user rows carry the full text.
  const logIt = async (why = '') => { await store.writeLog(db, scope, null, 'alert', why ? `${sharedText} (${why})` : sharedText, { next_action: href.slice(0, 255), source: 'app' }); return 'field_log'; };
  if (n && n.has('user_id') && ['workspace_id', 'kind', 'title'].every(k => n.has(k))) {
    let ids = await alertRecipients({ ...alert, workspace_id: scope.workspaceId, project_id: scope.projectId });
    if (ids.length && c.notification_prefs) {
      const off = new Set((await q(`SELECT user_id FROM crm_notification_prefs WHERE workspace_id=? AND kind='report_alert' AND in_app=0 AND user_id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]).catch(() => [])).map(r => Number(r.user_id)));
      ids = ids.filter(id => !off.has(id));
    }
    if (!ids.length) return logIt('nobody with money.view gets report alerts in the app');
    const cols = ['workspace_id', 'user_id', 'kind', 'title'];
    if (n.has('project_id')) cols.push('project_id');
    if (n.has('body')) cols.push('body');
    if (n.has('url')) cols.push('url'); else if (n.has('href')) cols.push('href');
    const row = uid => cols.map(k => ({ workspace_id: scope.workspaceId, user_id: uid, kind: 'report_alert', title: text.slice(0, 160), project_id: scope.projectId ?? null, body: text.slice(0, 1000), url: href.slice(0, 500), href: href.slice(0, 255) }[k]));
    try {
      const rowIds = [];
      for (const uid of ids) rowIds.push((await db.run(`INSERT INTO crm_notifications (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`, row(uid))).insertId);
      if (db.after) db.after(() => queuePush(scope.workspaceId, rowIds)); // push notifications (127), after commit
      return 'crm_notifications';
    } catch (e) { return logIt(`notification not stored: ${e.code || e.message}`); }
  }
  if (n && !n.has('user_id') && ['workspace_id', 'project_id', 'kind', 'title'].every(k => n.has(k))) {
    const cols = ['workspace_id', 'project_id', 'kind', 'title']; const vals = [scope.workspaceId, scope.projectId, 'report_alert', sharedText.slice(0, 160)];
    if (n.has('body')) { cols.push('body'); vals.push(sharedText.slice(0, 2000)); }
    if (n.has('href')) { cols.push('href'); vals.push(href.slice(0, 255)); }
    try { await db.run(`INSERT INTO crm_notifications (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')})`, vals); return 'crm_notifications'; }
    catch (e) { return logIt(`notification not stored: ${e.code || e.message}`); }
  }
  return logIt();
}
export async function checkAlerts({ now = deps.now(), log = () => {} } = {}) {
  const out = { checked: 0, fired: 0, errors: 0 };
  const rows = await q('SELECT a.*, r.name, r.record_type, r.definition FROM field_report_alerts a JOIN field_reports r ON r.id=a.report_id WHERE a.enabled=1 ORDER BY a.id');
  for (const a of rows) {
    out.checked++;
    try {
      const scope = { workspaceId: a.workspace_id, projectId: a.project_id, userId: null };
      const c = await caps(scope);
      const def = rb.normalizeDefinition(JSON.parse(a.definition), c);
      // r12 BUG-014: the value is read under the alert creator's row limits (own commissions, assigned-only jobs), the
      // same rows the creator sees in the report, never the whole project's. No creator (older rows): every row.
      const limits = a.created_by == null ? {} : await rowLimits({ ...scope, userId: Number(a.created_by) });
      const m = rb.metricQuery(scope, def, a.metric, c, now, limits);
      const value = Number((await one(m.sql, m.args))?.[m.key] || 0);
      const hit = compare(a.comparator, value, Number(a.threshold));
      // Fires once per Eastern day while the condition holds, so a standing breach is one notice a day, not one per tick.
      const firedToday = a.last_fired_at && rb.easternDate(new Date(a.last_fired_at)) === rb.easternDate(now);
      if (hit && !firedToday) {
        await tx(async db => {
          // commissions: per-rep money; r12 log privacy: the Job Log type too (its text carries per-rep commission lines)
          const perRep = isLimited(limits, a.record_type) || !!rb.RECORD_TYPES[a.record_type]?.owner || !!rb.RECORD_TYPES[a.record_type]?.logPrivacy;
          const where = await notify(db, scope, alertText(a, a, value), `/field/report-builder?project=${a.project_id}&report=${a.report_id}`, c, a, perRep ? alertTextNoValue(a, a) : alertText(a, a, value));
          await db.run('UPDATE field_report_alerts SET last_seen_value=?, last_checked_at=NOW(), last_fired_at=NOW() WHERE id=?', [value, a.id]);
          log('info', `report alert ${a.id} fired (${where})`);
        });
        out.fired++;
      } else await q('UPDATE field_report_alerts SET last_seen_value=?, last_checked_at=NOW() WHERE id=?', [value, a.id]);
    } catch (e) { out.errors++; log('error', `report alert ${a.id}: ${e.message}`); }
  }
  return out;
}

// ---- the worker job: due schedules + alerts every SCHEDULE_INTERVAL_MINUTES; one dedupe-keyed series row ----
export async function runSchedules({ now = deps.now(), log = () => {} } = {}) {
  const out = { checked: 0, sent: 0, unsent: 0, paused: 0, errors: 0 };
  const rows = await q('SELECT * FROM field_report_schedules WHERE enabled=1 ORDER BY id');
  for (const s of rows) {
    if (!scheduleDue(s, now)) continue;
    out.checked++;
    try {
      const r = await sendSchedule(s);
      if (r.paused) { out.paused++; log('warn', `report schedule ${s.id} ${r.reason}`); } else if (r.sent) out.sent++; else out.unsent++;
    }
    catch (e) { out.errors++; log('error', `report schedule ${s.id}: ${e.message}`); await q('UPDATE field_report_schedules SET last_run_at=NOW(), last_result=? WHERE id=?', [JSON.stringify({ sent: false, reason: e.message }).slice(0, 500), s.id]).catch(() => {}); }
  }
  return out;
}
export async function ensureScheduleJob() {
  try { return await enqueue(SCHEDULE_JOB, { key: SCHEDULE_JOB_KEY }, { workspaceId: null, dedupe: true }); }
  catch { return null; }
}
// For the worker's 60-second scheduler: starts the series only when something is enabled, so an idle install
// never accumulates done rows.
export async function ensureScheduleJobIfNeeded() {
  const live = await one('SELECT (SELECT COUNT(*) FROM field_report_schedules WHERE enabled=1) + (SELECT COUNT(*) FROM field_report_alerts WHERE enabled=1) AS n').catch(() => null);
  return Number(live?.n) ? ensureScheduleJob() : null;
}
export function nextRun(now = new Date()) {
  const ms = SCHEDULE_INTERVAL_MINUTES * 60000;
  return new Date(Math.floor(now.getTime() / ms) * ms + ms);
}
registerJob(SCHEDULE_JOB, async (job, { log = () => {} } = {}) => {
  const schedules = await runSchedules({ log });
  const alerts = await checkAlerts({ log });
  const live = await one('SELECT (SELECT COUNT(*) FROM field_report_schedules WHERE enabled=1) + (SELECT COUNT(*) FROM field_report_alerts WHERE enabled=1) AS n');
  const result = { schedules, alerts };
  // Nothing left to run: the series ends and restarts on the next schedule or alert write (ensureScheduleJob).
  if (!Number(live?.n)) return { done: true, result: { ...result, ended: 'no enabled schedules or alerts' } };
  return { done: false, next: nextRun(), payload: { ...job.payload, last: result } };
});

// ---- per-user dashboard widgets ----
export async function listWidgets(scope) {
  return q('SELECT w.*, r.name AS report_name, r.record_type, r.definition FROM field_dashboard_widgets w JOIN field_reports r ON r.id=w.report_id WHERE w.workspace_id=? AND w.project_id=? AND w.user_id=? ORDER BY w.position, w.id', [scope.workspaceId, scope.projectId, scope.userId]);
}
export async function addWidget(scope, input) {
  const kind = String(input.kind || 'count');
  const c = await caps(scope);
  if (!WIDGET_KINDS.includes(kind)) fail(400, `Widget must be one of: ${WIDGET_KINDS.join(', ')}`);
  return tx(async db => {
    const r = await lockReport(db, scope, input.report_id);
    const n = Number((await db.get('SELECT COUNT(*) AS n, COALESCE(MAX(position),0) AS p FROM field_dashboard_widgets WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId]))?.n);
    if (n >= MAX_WIDGETS) fail(400, `A dashboard holds at most ${MAX_WIDGETS} widgets; remove one first`);
    let metric = '';
    if (kind === 'sum') {
      const type = rb.recordType(r.record_type, c);
      const f = rb.fieldOf(type, String(input.metric || ''), 'Metric');
      if (f.type !== 'money' && f.type !== 'number') fail(400, `${f.label} cannot be summed`);
      metric = String(input.metric);
    }
    const ins = await db.run('INSERT INTO field_dashboard_widgets (workspace_id, project_id, user_id, report_id, kind, metric, position) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId, r.id, kind, metric, n + 1]);
    return { id: ins.insertId, kind, metric };
  });
}
export async function removeWidget(scope, input) {
  const r = await q('DELETE FROM field_dashboard_widgets WHERE id=? AND workspace_id=? AND project_id=? AND user_id=?', [idOf(input.widget_id, 'Widget'), scope.workspaceId, scope.projectId, scope.userId]);
  if (!r.affectedRows) fail(404, 'Widget not found');
  return { id: Number(input.widget_id) };
}
export async function moveWidget(scope, input) {
  const dir = input.dir === 'up' ? -1 : 1;
  return tx(async db => {
    const rows = await db.all('SELECT id FROM field_dashboard_widgets WHERE workspace_id=? AND project_id=? AND user_id=? ORDER BY position, id FOR UPDATE', [scope.workspaceId, scope.projectId, scope.userId]);
    const i = rows.findIndex(w => w.id === idOf(input.widget_id, 'Widget'));
    if (i < 0) fail(404, 'Widget not found');
    const j = i + dir;
    if (j >= 0 && j < rows.length) [rows[i], rows[j]] = [rows[j], rows[i]];
    for (let k = 0; k < rows.length; k++) await db.run('UPDATE field_dashboard_widgets SET position=? WHERE id=?', [k + 1, rows[k].id]);
    return { id: Number(input.widget_id) };
  });
}
// Runs every widget: count and sum tiles through metricQuery, top10 through the report's first page.
export async function renderWidgets(scope) {
  const widgets = await listWidgets(scope);
  const c = await caps(scope); const now = deps.now();
  const out = [];
  for (const w of widgets) {
    const r = { ...w, state: 'ok' };
    try {
      const def = rb.normalizeDefinition(JSON.parse(w.definition), c);
      const type = rb.recordType(def.record_type, c);
      if (w.kind === 'top10') { const page = await runReport(scope, def, { limit: 10 }); Object.assign(r, { columns: page.columns, rows: page.rows, total: page.total }); }
      else {
        const m = rb.metricQuery(scope, def, w.kind === 'sum' ? w.metric : 'count', c, now, await rowLimits(scope)); // r11: same rows as the report
        r.value = Number((await one(m.sql, m.args))?.[m.key] || 0);
        r.kind_label = w.kind === 'sum' ? `Sum of ${type.fields[w.metric].label}` : 'Rows';
        r.money = w.kind === 'sum' && type.fields[w.metric].type === 'money';
      }
    } catch (e) { if (!e.crm) throw e; r.state = 'error'; r.message = e.message; }
    out.push(r);
  }
  return out;
}
