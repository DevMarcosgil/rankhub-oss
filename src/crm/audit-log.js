// r13-crm GHL #85: the workspace audit log (owner/admin only; the tool checks the role). One list across every project
// of the workspace, newest first:
//   - CRM activity (crm_activity): records, campaigns, workflows, contracts, deletes and restores;
//   - members and roles (crm_activity field.member.* / field.role.* / field.group.*) and settings (email.switch and the
//     other settings rows), shown as their own types;
//   - the Job Log (field_log). Its lines carry no user; commission lines pass through log-privacy redactLogRows (and
//     the text search runs AFTER the redaction, so a search for an amount cannot find a hidden line).
// Filters: user, type, project, date range, text. CSV goes through the shared formula-safe writer (src/util/csv.js).
import { q, one } from '../db.js';
import { redactLogRows } from '../field/log-privacy.js';
import * as team from '../field/team.js';

export const TYPES = ['crm', 'members', 'settings', 'automation', 'jobs', 'books', 'email'];
export const TYPE_LABELS = { crm: 'CRM records', members: 'Members and roles', settings: 'Settings', automation: 'Workflows', jobs: 'Job Log', books: 'Books', email: 'Email preferences' };
export function typeOf(action) {
  const a = String(action || '');
  if (/^books\./.test(a)) return 'books'; // Books ledger: posts, reversals, closing date, overrides, chart, back-fill
  if (/^consent\./.test(a)) return 'email'; // W1.6 D-A1-158: unsubscribes, bounces, complaints and consent changes
  if (/^(field\.(member|role|group)|security)\./.test(a)) return 'members'; // W1.6: login-as, ownership, support access are members events
  if (/^(email\.switch|settings\.|field\.settings|field\.commission_plan|.*\.settings)/.test(a)) return 'settings';
  if (/^(workflow|manual_action)\./.test(a)) return 'automation';
  return 'crm';
}
const SQL_FOR = {
  members: "(a.action LIKE 'field.member.%' OR a.action LIKE 'field.role.%' OR a.action LIKE 'field.group.%' OR a.action LIKE 'security.%')",
  email: "(a.action LIKE 'consent.%')",
  settings: "((a.action='email.switch' OR a.action LIKE 'settings.%' OR a.action LIKE 'field.settings%' OR a.action LIKE 'field.commission_plan.%' OR a.action LIKE '%.settings') AND a.action NOT LIKE 'books.%')", // books.settings is Books (typeOf checks books first)
  automation: "(a.action LIKE 'workflow.%' OR a.action LIKE 'manual_action.%')",
  books: "(a.action LIKE 'books.%')",
};
const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '');

export function normalizeFilters(input = {}) {
  return {
    type: TYPES.includes(input.type) ? input.type : '',
    user: /^\d+$/.test(String(input.user || '')) ? Number(input.user) : null,
    project: /^\d+$/.test(String(input.project_filter || '')) ? Number(input.project_filter) : null,
    from: day(input.from), to: day(input.to),
    search: String(input.search || '').trim().slice(0, 120),
  };
}

// scope: { workspaceId, userId, role } (the viewer: commission redaction is per viewer). Returns { rows, total, truncated }.
export async function listAudit(scope, filters = {}, { limit = 500 } = {}) {
  const f = normalizeFilters(filters);
  const cap = Math.max(1, Math.min(5000, Number(limit) || 500));
  const out = [];
  const range = (col, args) => {
    let s = '';
    if (f.from) { s += ` AND ${col} >= ?`; args.push(`${f.from} 00:00:00`); }
    if (f.to) { s += ` AND ${col} < DATE_ADD(?, INTERVAL 1 DAY)`; args.push(`${f.to} 00:00:00`); }
    return s;
  };
  if (f.type !== 'jobs') {
    const args = [scope.workspaceId];
    let where = 'a.workspace_id=?';
    if (f.project) { where += ' AND a.project_id=?'; args.push(f.project); }
    if (f.user) { where += ' AND a.actor_id=?'; args.push(f.user); }
    if (f.type === 'crm') where += ` AND NOT ${SQL_FOR.members} AND NOT ${SQL_FOR.settings} AND NOT ${SQL_FOR.automation} AND NOT ${SQL_FOR.books} AND NOT ${SQL_FOR.email}`;
    else if (f.type) where += ` AND ${SQL_FOR[f.type]}`;
    where += range('a.created_at', args);
    const rows = await q(`SELECT a.id, a.project_id, a.actor_id, a.action, a.entity_id, a.detail, a.created_at, u.name AS actor_name, u.email AS actor_email, p.name AS project_name
      FROM crm_activity a LEFT JOIN users u ON u.id=a.actor_id AND u.workspace_id=a.workspace_id LEFT JOIN projects p ON p.id=a.project_id AND p.workspace_id=a.workspace_id
      WHERE ${where} ORDER BY a.id DESC LIMIT ?`, [...args, cap * 2]);
    for (const r of rows) out.push({ source: 'activity', id: Number(r.id), at: r.created_at, type: typeOf(r.action), action: r.action, detail: r.detail, user_id: r.actor_id == null ? null : Number(r.actor_id), user: r.actor_name || r.actor_email || (r.actor_id == null ? 'System' : `User ${r.actor_id}`), project: r.project_name || '', project_id: Number(r.project_id), entity_id: r.entity_id == null ? null : Number(r.entity_id) });
  }
  if ((!f.type || f.type === 'jobs') && !f.user) {
    const args = [scope.workspaceId];
    let where = 'l.workspace_id=?';
    if (f.project) { where += ' AND l.project_id=?'; args.push(f.project); }
    where += range('l.created_at', args);
    const rows = await q(`SELECT l.id, l.project_id, l.job_id, l.kind, l.said, l.subject_worker_id, l.source, l.created_at, j.job_code, p.name AS project_name
      FROM field_log l LEFT JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id LEFT JOIN projects p ON p.id=l.project_id AND p.workspace_id=l.workspace_id
      WHERE ${where} ORDER BY l.id DESC LIMIT ?`, [...args, cap * 2]);
    await redactLogRows(scope, rows);
    const hideMoney = scope.projectId ? !(await team.can(scope, 'money.view')) : false;
    for (const r of rows) out.push({ source: 'job_log', id: Number(r.id), at: r.created_at, type: 'jobs', action: `job.${r.kind}`, detail: `${r.job_code ? `${r.job_code}: ` : ''}${hideMoney ? team.maskMoneyText(r.said) : r.said}`, user_id: null, user: r.source === 'app' ? '(not recorded)' : r.source, project: r.project_name || '', project_id: Number(r.project_id), entity_id: r.job_id == null ? null : Number(r.job_id) });
  }
  const needle = f.search.toLowerCase();
  const filtered = needle ? out.filter(r => `${r.action} ${r.detail} ${r.user} ${r.project}`.toLowerCase().includes(needle)) : out;
  filtered.sort((a, b) => new Date(b.at) - new Date(a.at) || b.id - a.id);
  return { rows: filtered.slice(0, cap), total: filtered.length, truncated: filtered.length > cap, filters: f };
}
export async function members(scope) {
  return q('SELECT id, name, email, role FROM users WHERE workspace_id=? ORDER BY name, id LIMIT 500', [scope.workspaceId]);
}

// ---------------------------------------------------------------- W1.6 D-A1-158 export history
// Every CSV export of the audit log is recorded (who, when, the filters, the row count). The FILE is not stored: a download runs the same filters again
// for the person who is downloading, so each viewer's own redactions (money, commissions) apply to what they get, never those of whoever exported first.
// Owner and admin only, checked here for every path.
import { toCsv } from '../util/csv.js';
import { assertManager } from './access-w15.js';
export const AUDIT_COLUMNS = [{ key: 'at', label: 'When (UTC)' }, { key: 'user', label: 'User' }, { key: 'type', label: 'Type' }, { key: 'action', label: 'Action' }, { key: 'detail', label: 'Detail' }, { key: 'project', label: 'Project' }];
export const auditRowsOf = (res) => res.rows.map((r) => ({ at: new Date(r.at).toISOString(), user: r.user, type: TYPE_LABELS[r.type] || r.type, action: r.action, detail: r.detail, project: r.project }));
export async function saveExport(scope, filters, rowCount) {
  await assertManager(scope, 'export the audit log');
  const f = normalizeFilters(filters);
  const kept = Object.fromEntries(Object.entries(f).filter(([, v]) => v !== '' && v != null));
  const name = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
  const r = await q("INSERT INTO audit_exports (workspace_id, created_by, filters, row_count, filename, csv) VALUES (?,?,?,?,?,'')", [scope.workspaceId, scope.userId ?? null, JSON.stringify(kept).slice(0, 480), rowCount, name]);
  await q('DELETE FROM audit_exports WHERE workspace_id=? AND created_at < DATE_SUB(NOW(), INTERVAL 90 DAY)', [scope.workspaceId]);
  return { id: Number(r.insertId), filename: name, rows: rowCount };
}
export async function listExports(scope) {
  await assertManager(scope, 'see the audit log exports');
  return (await q(`SELECT e.id, e.filters, e.row_count, e.filename, e.created_at, u.email AS by_email FROM audit_exports e LEFT JOIN users u ON u.id=e.created_by
    WHERE e.workspace_id=? ORDER BY e.id DESC LIMIT 100`, [scope.workspaceId])).map((r) => ({ ...r, id: Number(r.id), row_count: Number(r.row_count) }));
}
// Re-runs the saved filters for THIS viewer. A viewer's scope needs a project so money in Job Log lines is masked the way it is on the page.
export async function readExport(scope, id) {
  await assertManager(scope, 'download an audit log export');
  const n = Number(id);
  const r = Number.isSafeInteger(n) ? await one('SELECT filename, filters FROM audit_exports WHERE id=? AND workspace_id=?', [n, scope.workspaceId]) : null;
  if (!r) { const e = new Error('Export not found'); e.crm = true; e.statusCode = 404; throw e; }
  let filters = {}; try { filters = JSON.parse(r.filters || '{}'); } catch { filters = {}; }
  const projectId = scope.projectId || Number((await one('SELECT id FROM projects WHERE workspace_id=? ORDER BY id LIMIT 1', [scope.workspaceId]))?.id) || null;
  const res = await listAudit({ ...scope, projectId }, filters, { limit: 5000 });
  return { filename: r.filename, csv: toCsv(AUDIT_COLUMNS, auditRowsOf(res)) };
}
