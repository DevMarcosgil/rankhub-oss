// Read-only Classic overview. Only pass the current workspace's resolved project here.
import { one } from '../db.js';
import { OPEN_INVOICE_STATUSES } from '../books/open-ar-shared.js';
import { can } from '../security.js';
import { permissionsFor, myJobIds } from '../field/team.js';
import { contactOwnSql, jobFilterSql } from '../field/job-access.js';
import { taskVisibilitySql } from '../crm/store.js';
import { propertyFilterSql } from '../pm/access.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { validZone, zonedAt } from '../crm/comm-rules.js';
import { gateDecision, rosContext } from './roles.js';

export function todayClock(now, zone, lang) {
  const timeZone = validZone(zone) ? zone : 'UTC';
  return {
    day: now.toLocaleDateString('sv-SE', { timeZone }),
    date: now.toLocaleDateString(lang === 'es' ? 'es-US' : 'en-US', { timeZone, weekday: 'long', month: 'long', day: 'numeric' }),
    start: zonedAt(now, timeZone, 0, 0), end: zonedAt(now, timeZone, 1, 0)
  };
}

export function todayPolicy(apps, grants, ros, write) {
  const allowed = (area, method = 'GET') => !ros || gateDecision({ level: ros.access?.[area], method }) === 'allow';
  const assigned = !!ros && ros.role?.jobScope !== 'all';
  const money = allowed('money') && (!ros || ros.role?.costData === true) && grants.has('money.view') &&
    !assigned && !grants.has('jobs.assigned_only') && !grants.has('crm.assigned_only') && !grants.has('properties.assigned_only');
  const jobs = apps.has('field') && grants.has('jobs.view') && allowed('jobs');
  return {
    assigned, jobs,
    newJob: jobs && write && grants.has('jobs.edit') && allowed('jobs', 'POST'),
    calendar: jobs && allowed('schedule'),
    tasks: apps.has('crm') && allowed('calls'),
    contacts: apps.has('crm') && allowed('customers'),
    invoices: money && grants.has('documents.view') && (jobs || apps.has('crm')) && areaDecision(grants, 'transactions') !== false,
    books: money && apps.has('books') && grants.has('books.view'),
    properties: apps.has('pm') && allowed('customers') && grants.has('properties.view'),
    moves: apps.has('concierge') && allowed('jobs'),
    seo: apps.has('seo') && allowed('grow')
  };
}

const metrics = {
  tasks: ['My tasks due', 'tasks', '/crm/tasks', 'Review tasks', 'Nothing due through today'],
  jobs: ['Active jobs', 'jobs', '/field/board', 'Open jobs board', 'No active jobs'],
  invoices: ['Open invoices', 'billing', '/crm/payments', 'Review invoices', 'No unpaid invoices'],
  receivables: ['Open receivables', 'billing', '/field/receivables', 'Review balances', 'No outstanding balances'],
  bank: ['Bank lines to review', 'money', '/books/bank-review', 'Review transactions', 'No lines waiting'],
  properties: ['Active properties', 'home', '/pm/properties', 'Review properties', 'No active properties'],
  actions: ['Open actions', 'tasks', '/actions', 'Plan next steps', 'No open actions']
};

export function todayCard(key, project, row) {
  const [label, icon, route, action, empty] = metrics[key];
  const value = row?.n == null ? null : Number(row.n);
  const late = Number(row?.late || 0);
  const starts = Number(row?.starts || 0);
  const detail = value === null ? 'Count unavailable' : !value ? empty : late ? 'overdue' : starts ? 'starting today' : action;
  return { key, label, icon, value, late, starts, detail, href: route + '?project=' + project + (key === 'tasks' ? '&mine=1' : '') };
}

export async function classicToday(req, project, openActions) {
  const { auth, apps } = req;
  if (!project || !apps || auth.kind !== 'session' || auth.internal || auth.impersonator || auth.support || !can(auth, 'read')) return null;
  const scope = { workspaceId: auth.workspace.id, projectId: project.id, userId: auth.user.id, role: auth.user.role };
  const W = [scope.workspaceId, scope.projectId];
  const ros = req.ros || await rosContext(auth, { optionalAssignment: req.uiLibraryMode !== 'preview' });
  const show = todayPolicy(apps, await permissionsFor(scope), ros, can(auth, 'write'));
  const clock = todayClock(new Date(), auth.workspace.timezone, req.lang);
  let assignments;
  // A restricted ROS seat can narrow the set of jobs allowed by its Field role.
  async function seatFilter(columns, nullable = false) {
    if (!show.assigned && show.jobs) return { sql: '', args: [] };
    const ids = show.jobs ? [...await (assignments ??= myJobIds(scope))] : [];
    const args = [];
    const sql = columns.map(col => {
      args.push(...ids);
      const match = ids.length ? col + ' IN (' + ids.map(() => '?').join(',') + ')' : '1=0';
      return nullable ? ' AND (' + col + ' IS NULL OR ' + match + ')' : ' AND ' + match;
    }).join('');
    return { sql, args };
  }
  const pending = [];
  function add(key, load) {
    pending.push(load().catch(() => {
      req.log.warn({ key }, 'Overview count unavailable');
      return null;
    }).then(row => todayCard(key, project.id, row)));
  }
  if (show.tasks) add('tasks', async () => {
    const own = await contactOwnSql(scope, 'c');
    const vis = await taskVisibilitySql(scope, 't', 'p');
    const seat = await seatFilter(['t.job_id', 'p.job_id'], true);
    return one(`SELECT COUNT(*) n, SUM(t.due_at < ?) late FROM crm_tasks t
      LEFT JOIN crm_tasks p ON p.id=t.parent_task_id AND p.workspace_id=t.workspace_id AND p.project_id=t.project_id
      LEFT JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id AND c.project_id=t.project_id
      WHERE t.workspace_id=? AND t.project_id=? AND t.assignee_id=? AND t.completed_at IS NULL
      AND t.due_at < ?${seat.sql}${own.sql}${vis.sql}`, [clock.start, ...W, scope.userId, clock.end, ...seat.args, ...own.args, ...vis.args]);
  });
  if (show.jobs) add('jobs', async () => {
    const vis = await jobFilterSql(scope);
    const seat = await seatFilter(['j.id']);
    return one(`SELECT COUNT(*) n, SUM(j.date_build_start=?) starts FROM field_jobs j
      WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL
      AND LOWER(TRIM(COALESCE(j.status,''))) NOT IN ('completed','invoiced','paid','canceled','cancelled')${vis.sql}${seat.sql}`,
    [clock.day, ...W, ...vis.args, ...seat.args]);
  });
  if (show.invoices) {
    // Field receivables also include imported job balances. Aggregate dates only, never add currencies.
    const field = show.jobs ? ` UNION ALL SELECT a.due_date FROM field_ar a
      JOIN field_jobs j ON j.id=a.job_id AND j.workspace_id=a.workspace_id AND j.project_id=a.project_id AND j.deleted_at IS NULL
      WHERE a.workspace_id=? AND a.project_id=? AND a.amount_cents>a.paid_cents` : '';
    add(show.jobs ? 'receivables' : 'invoices', () => one(`SELECT COUNT(*) n, SUM(due_date < ?) late FROM (
      SELECT due_date FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice'
      AND status IN (${OPEN_INVOICE_STATUSES.map(() => '?').join(',')}) AND total_cents>paid_cents+COALESCE(credited_cents,0)${field}) balances`,
    [clock.day, ...W, ...OPEN_INVOICE_STATUSES, ...(show.jobs ? W : [])]));
  }
  if (show.books) add('bank', () => one("SELECT COUNT(*) n FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND status='new'", W));
  if (pending.length < 4 && show.properties) add('properties', async () => {
    const vis = await propertyFilterSql(scope);
    return one(`SELECT COUNT(*) n FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
      AND p.archived_at IS NULL${vis.sql}`, [...W, ...vis.args]);
  });
  if (pending.length < 4 && openActions != null) add('actions', async () => ({ n: openActions }));
  const links = [];
  function link(label, icon, path, suffix = '') {
    links.push({ label, icon, href: path + '?project=' + project.id + suffix });
  }
  if (show.contacts) link('Contacts', 'users', '/crm/contacts');
  if (show.newJob) link('New job', 'plus', '/field/board', '&new=1#new-job');
  if (show.calendar) link('Calendar', 'calendar', '/field/calendar');
  if (show.properties) link('Property management', 'home', '/pm/home');
  if (show.moves) link('Moves', 'jobs', '/concierge/moves');
  if (show.books) link('Books', 'money', '/books/home');
  if (show.seo) link('SEO dashboard', 'ranks', '/seo/dashboard');
  return { ...clock, cards: await Promise.all(pending), links };
}
