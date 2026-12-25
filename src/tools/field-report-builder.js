// JobNimbus batch 3 (migration 108): Reports (custom builder, presets, schedules, alerts, bulk edit), My Dashboard,
// Commissions, Data Export, plus the Budget tab on the Job page and planned-vs-actual columns on Job Profit.
// Same request shape as src/tools/field.js: reads on GET, writes are POSTs with an `action` field, and
// ?format=json / REST / MCP get the same view model. Logic: src/field/reports.js, report-builder.js,
// budget-commissions.js. Loads after field.js (and its users-roles wrappers), so wrapTool sees the guarded handlers.
import { registerTool, getTool } from './registry.js';
import * as field from '../field/store.js';
import * as team from '../field/team.js';
import * as rb from '../field/report-builder.js';
import * as reports from '../field/reports.js';
import * as bc from '../field/budget-commissions.js';
import { q } from '../db.js';

const DONE = {
  'create': 'Report saved.', 'update': 'Report saved.', 'delete': 'Report deleted.', 'seed-presets': 'Preset reports added.',
  'bulk-jobs': 'Bulk edit applied.', 'bulk-tasks': 'Bulk edit applied.', 'add-schedule': 'Schedule added. It runs on the jobs worker; without SMTP the run is recorded as unsent.',
  'remove-schedule': 'Schedule removed.', 'send-now': 'Sent now (see the result on the schedule).', 'add-alert': 'Alert added. It is checked every 15 minutes on the jobs worker.', 'remove-alert': 'Alert removed.',
  'add-widget': 'Widget added.', 'remove-widget': 'Widget removed.', 'move-widget': 'Moved.',
  'create-plan': 'Plan created.', 'update-plan': 'Plan saved.', 'retire-plan': 'Plan retired.', 'restore-plan': 'Plan restored.', 'set-status': 'Commission status saved.', 'remove-commission': 'Commission removed.',
  'set-budget': 'Budget saved.', 'remove-budget': 'Budget removed.', 'compute-commission': 'Commission computed (pending).', 'set-commission-status': 'Commission status saved.',
};
const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const noProject = { state: 'empty', message: 'Create a project first. Reports belong to a project (one per brand or business).' };
const usd = c => (c == null ? '—' : field.money(c));
const source = name => ({ name, fetchedAt: new Date().toISOString(), cost: 0 });
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.'; if (back) vm.redirect = back; }
  return vm;
}
const backTo = (ctx, path, extra = {}) => `${path}?${new URLSearchParams({ project: String(ctx.project.id), ...extra, saved: String(ctx.req.query.action || '1') })}`;
const wrapTool = (key, fn) => { const prev = getTool(key)?.handler; registerTool(key, ctx => fn(ctx, prev), { cost: 'local' }); };
// #83 roles (Marcos 10/04): reports and their schedules/alerts and bulk edits change shared records (jobs.edit);
// budgets, commission plans and commission status change money (money.edit); My Dashboard widgets are the user's own.
const G = (permission, fn, what) => team.guard(permission, fn, what);
const asGet = (ctx, query) => ({ ...ctx, req: Object.create(ctx.req, { method: { value: 'GET' }, query: { value: query } }) });

// The builder form -> a definition. A JSON `definition` field (API, MCP) wins; else the page's own inputs:
// record_type, columns (repeated), f1_field/f1_op/f1_value .. f8_, sort_field/sort_dir, group_field/group_bucket, agg1_field/agg1_fn .. agg4_.
export function definitionFromQuery(qy, caps = {}) {
  if (qy.definition) return rb.normalizeDefinition(qy.definition, caps);
  const filters = [];
  for (let i = 1; i <= rb.MAX_FILTERS; i++) if (qy[`f${i}_field`] && qy[`f${i}_op`]) filters.push({ field: qy[`f${i}_field`], op: qy[`f${i}_op`], value: qy[`f${i}_value`] });
  const aggregates = {};
  // One aggregate per column (the definition is keyed by column): the first agg row naming a column wins.
  for (let i = 1; i <= 4; i++) if (qy[`agg${i}_field`] && qy[`agg${i}_fn`] && !(qy[`agg${i}_field`] in aggregates)) aggregates[qy[`agg${i}_field`]] = qy[`agg${i}_fn`];
  const columns = [].concat(qy.columns || []).flatMap(c => String(c).split(','));
  const columnOrder = key => {
    const position = Number(qy[`order_${key}`]);
    return Number.isSafeInteger(position) && position > 0 ? position : Number.MAX_SAFE_INTEGER;
  };
  columns.sort((a, b) => columnOrder(a) - columnOrder(b));
  return rb.normalizeDefinition({
    record_type: qy.record_type, columns, filters,
    sort: qy.sort_field ? { field: qy.sort_field, dir: qy.sort_dir } : undefined,
    group_by: qy.group_field ? { field: qy.group_field, bucket: qy.group_bucket || null } : null, aggregates,
  }, caps);
}
// What the builder page needs to draw one record type: its fields with types, enum values and the operators each allows.
export function typeMeta(key, caps = {}) {
  if (!rb.RECORD_TYPES[key]) return null;
  const t = rb.recordType(key, caps);
  return { key, label: t.label, bulk: !!t.bulk, fields: Object.entries(t.fields).filter(([, f]) => !f.hidden).map(([k, f]) => ({ key: k, label: f.label, type: f.type, values: f.values || null })), defaults: t.defaults };
}

registerTool('field/report-builder', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Reports');
  // Report rows carry prices, payments and costs in most record types, so the whole builder needs money.view.
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'Reports');
  const c = await reports.caps(s);
  const done = await perform(ctx, {
    'create': G('jobs.edit', (b, sc) => reports.createReport(sc, { ...b, definition: definitionFromQuery(b, c) }), 'Saving a report'),
    'update': G('jobs.edit', (b, sc) => reports.updateReport(sc, { ...b, definition: b.record_type || b.definition ? definitionFromQuery(b, c) : undefined }), 'Saving a report'),
    'delete': G('jobs.edit', (b, sc) => reports.deleteReport(sc, b), 'Deleting a report'),
    'seed-presets': G('jobs.edit', (b, sc) => reports.seedPresets(sc), 'Adding preset reports'),
    'bulk-jobs': G('jobs.edit', (b, sc) => reports.bulkEditJobs(sc, b), 'Bulk editing jobs'),
    'bulk-tasks': G('jobs.edit', (b, sc) => reports.bulkEditTasks(sc, b), 'Bulk editing tasks'),
    'add-schedule': G('jobs.edit', (b, sc) => reports.addSchedule(sc, b), 'Scheduling a report'), 'remove-schedule': G('jobs.edit', (b, sc) => reports.removeSchedule(sc, b), 'Removing a schedule'), 'send-now': G('jobs.edit', (b, sc) => reports.sendScheduleNow(sc, b), 'Sending a report'),
    'add-alert': G('jobs.edit', (b, sc) => reports.addAlert(sc, b), 'Adding an alert'), 'remove-alert': G('jobs.edit', (b, sc) => reports.removeAlert(sc, b), 'Removing an alert'),
  });
  const qy = ctx.req.query;
  // r11 BUG-048: a GET never writes. Presets are added by the explicit "Add preset reports" POST (seed-presets,
  // INSERT IGNORE keeps them from doubling); the page offers it while any preset is missing.
  const seeded = done.action === 'seed-presets' && !done.statusCode ? done.result : null;
  const list = await reports.listReports(s, {});
  const folders = [...new Set(list.map(r => r.folder))].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  let report = null; let def = null; let adhoc = false; let error = null;
  const reportId = Number(qy.report || qy.report_id || (['create', 'update'].includes(done.action) ? done.result?.id : 0) || 0) || null;
  try {
    if (reportId && !(done.action === 'delete' && !done.statusCode)) { report = await reports.readReport(s, reportId); def = report.definition; }
    else if (qy.record_type) { def = definitionFromQuery(qy, c); adhoc = true; }
  } catch (e) { if (!e.crm) throw e; error = e.message; }
  let run = null;
  if (def && !error) {
    const size = rb.PAGE_SIZES.includes(Number(qy.size)) ? Number(qy.size) : 50;
    try { run = await reports.runReport(s, def, { limit: size, offset: (Math.max(1, Number(qy.page) || 1) - 1) * size }); }
    catch (e) { if (!e.crm) throw e; error = e.message; }
  }
  const [schedules, alerts, members] = report ? await Promise.all([reports.listSchedules(s, report.id), reports.listAlerts(s, report.id), team.listMembers(s).catch(() => [])]) : [[], [], []];
  const meta = typeMeta(def?.record_type || qy.record_type || 'jobs', c);
  const canEdit = await team.can(s, 'jobs.edit');
  const vm = {
    state: 'ok', view: 'field-report-builder',
    kpis: run ? [
      { label: 'Rows', value: run.total, sub: run.record_label },
      ...run.aggregate_labels.slice(0, 3).map(a => ({ label: a.label, value: a.kind === 'money' ? usd(run.summary[a.key]) : String(run.summary[a.key] ?? '—') })),
      { label: 'Saved reports', value: list.length },
    ] : [{ label: 'Saved reports', value: list.length }, { label: 'Scheduled', value: list.reduce((a, r) => a + Number(r.schedules), 0) }, { label: 'Alerts', value: list.reduce((a, r) => a + Number(r.alerts), 0) }],
    source: source('RankHub records (own data)'),
    // ?format=csv&table=0 exports the current result set (every row, up to 5,000), not just the page shown.
    tables: run ? [{ title: report?.name || `${run.record_label} report`, columns: run.columns, rows: ctx.req.query.format === 'csv' ? (await reports.exportRows(s, def)).rows : run.rows, rowActions: false }] : [],
    extra: {
      reports: list, folders, report, definition: def, adhoc, run, error, schedules, alerts, seeded, meta, can_edit: canEdit,
      presets_missing: reports.PRESETS.filter(p => !list.some(r => r.preset === p.preset)).length,
      types: rb.RECORD_TYPE_KEYS.map(k => ({ key: k, label: rb.RECORD_TYPES[k].label })), ops: rb.OPS, op_labels: rb.OP_LABELS, ranges: rb.RANGES, range_labels: rb.RANGE_LABELS,
      buckets: rb.BUCKETS, aggregates: rb.AGGREGATES, page_sizes: rb.PAGE_SIZES, cadences: reports.CADENCES, formats: reports.FORMATS, comparators: reports.COMPARATORS, comparator_labels: reports.COMPARATOR_LABELS,
      statuses: field.STATUSES, job_types: field.TYPES, members: members.filter(m => m.status === 'active').map(m => ({ id: m.id ?? m.user_id, name: m.name || m.email })),
      bulk: done.action?.startsWith('bulk') && !done.statusCode ? done.result : null, max_filters: rb.MAX_FILTERS, max_export: reports.MAX_EXPORT_ROWS,
      note: 'Dates are Eastern (America/New_York). Money columns are cents in JSON and dollars on the page and in Excel. Jobs and tasks can be bulk-edited from the rows you tick; a row that changed since the page loaded is skipped and reported.',
    },
  };
  let back = null;
  if (done.action && !done.statusCode) {
    if (done.action === 'delete') back = backTo(ctx, '/field/report-builder');
    else if (['create', 'update'].includes(done.action)) back = backTo(ctx, '/field/report-builder', { report: String(done.result.id) });
    else if (done.action !== 'bulk-jobs' && done.action !== 'bulk-tasks' && done.action !== 'seed-presets') back = backTo(ctx, '/field/report-builder', reportId ? { report: String(reportId) } : {});
  }
  return finish(vm, done, back);
}, { cost: 'local' });

// My Dashboard: up to 6 widgets per user from saved reports (count tile, sum tile, top-10 table).
registerTool('field/dashboard-mine', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'My Dashboard');
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'My Dashboard');
  const done = await perform(ctx, { 'add-widget': (b, sc) => reports.addWidget(sc, b), 'remove-widget': (b, sc) => reports.removeWidget(sc, b), 'move-widget': (b, sc) => reports.moveWidget(sc, b) });
  // r11 BUG-048: no preset seeding on GET; an empty list links to Report Builder's "Add preset reports".
  const [widgets, list, c] = await Promise.all([reports.renderWidgets(s), reports.listReports(s, {}), reports.caps(s)]);
  const vm = {
    state: 'ok', view: 'field-dashboard-mine',
    kpis: widgets.filter(w => w.kind !== 'top10' && w.state === 'ok').map(w => ({ label: w.report_name, value: w.money ? usd(w.value) : String(w.value), sub: w.kind_label })),
    source: source('RankHub records (own data)'),
    extra: {
      widgets, reports: list, max: reports.MAX_WIDGETS, kinds: reports.WIDGET_KINDS, me: ctx.user.id,
      sum_fields: Object.fromEntries(list.map(r => [r.id, Object.entries(rb.RECORD_TYPES[r.record_type] ? rb.recordType(r.record_type, c).fields : {}).filter(([, f]) => !f.hidden && (f.type === 'money' || f.type === 'number')).map(([k, f]) => ({ key: k, label: f.label }))])),
    },
  };
  return finish(vm, done, done.action && !done.statusCode ? backTo(ctx, '/field/dashboard-mine') : null);
}, { cost: 'local' });

// Full data export: the zip itself streams from /x/field/export.zip (src/routes/field-report-builder.js); this page shows what goes in it.
export const EXPORT_TABLES = [
  ['contacts', 'crm_contacts', 'c'], ['jobs', 'field_jobs', 'j'], ['bids', 'field_bids', 'b'], ['costs', 'field_costs', 'k'], ['ap', 'field_ap', 'p'], ['ar', 'field_ar', 'r'],
  ['log', 'field_log', 'l'], ['tasks', 'crm_tasks', 't'], ['documents', 'crm_documents', 'd'], ['payments', 'crm_manual_payments', 'm'], ['time_entries', 'field_time_entries', 'e'], ['company_expenses', 'field_company_expenses', 'x'], ['budgets', 'field_budgets', 'g'], ['commissions', 'field_commissions', 'n'],
];
registerTool('field/export', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'admin'))) return team.denied('admin', 'Data export'); // every table, customers included
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'Data export'); // every table carries money (*_cents), like the zip
  const counts = [];
  for (const [name, table] of EXPORT_TABLES) counts.push({ name, table, rows: Number((await q(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id=? AND project_id=?`, [s.workspaceId, s.projectId]))[0].n) });
  return {
    state: 'ok', view: 'field-export',
    kpis: [{ label: 'Tables', value: counts.length }, { label: 'Rows', value: counts.reduce((a, c) => a + c.rows, 0) }],
    source: source('RankHub records (own data)'),
    extra: { counts, href: `/x/field/export.zip?project=${ctx.project.id}`, note: 'One CSV per table, every column as stored (money in cents, dates as stored, UTC timestamps). Streams as it is built. Photos and documents are not in this zip.' },
  };
}, { cost: 'local' });

// Commissions: plans and every computed commission with its status. Computing happens on the Job page (Budget tab).
registerTool('field/commissions', async (ctx) => {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'Commissions');
  const done = await perform(ctx, {
    'create-plan': G('money.edit', (b, sc) => bc.createPlan(sc, b), 'Creating a commission plan'), 'update-plan': G('money.edit', (b, sc) => bc.updatePlan(sc, b), 'Changing a commission plan'),
    'retire-plan': G('money.edit', (b, sc) => bc.updatePlan(sc, { plan_id: b.plan_id, active: '0' }), 'Retiring a commission plan'), 'restore-plan': G('money.edit', (b, sc) => bc.updatePlan(sc, { plan_id: b.plan_id, active: '1' }), 'Restoring a commission plan'),
    'set-status': G('money.edit', (b, sc) => bc.setCommissionStatus(sc, b), 'Changing a commission'), 'remove-commission': G('money.edit', (b, sc) => bc.removeCommission(sc, b), 'Removing a commission'),
  });
  const qy = ctx.req.query;
  // A POST carries the row's new status in `status`; the list filter rides along as status_filter.
  const filter = ctx.req.method === 'POST' ? String(qy.status_filter || '') : String(qy.status || '');
  let list;
  try { list = await bc.listCommissions(s, { status: filter }); }
  catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  const plans = await bc.listPlans(s, { all: true });
  const t = list.totals;
  const vm = {
    state: 'ok', view: 'field-commissions',
    kpis: [{ label: 'Commissions', value: t.count }, { label: 'Pending', value: usd(t.pending_cents) }, { label: 'Approved', value: usd(t.approved_cents) }, { label: 'Paid', value: usd(t.paid_cents) }],
    source: source('RankHub commissions (own records)'),
    tables: [{ title: 'Commissions', columns: [{ key: 'job_code', label: 'Job ID' }, { key: 'rep', label: 'Rep' }, { key: 'plan_name', label: 'Plan' }, { key: 'basis_cents', label: 'Basis (cents)' }, { key: 'computed_cents', label: 'Commission (cents)' }, { key: 'status', label: 'Status' }, { key: 'paid_at', label: 'Paid at' }], rows: list.rows, rowActions: false }],
    extra: { rows: list.rows, totals: t, plans, status: filter, own_only: !!list.own_only, can_edit: await team.can(s, 'money.edit'), paid_rule: bc.PAID_RULE, statuses: bc.COMMISSION_STATUSES, bases: bc.BASES, basis_labels: bc.BASIS_LABELS, note: 'Bookkeeping only: nothing here pays anyone. A commission is computed on the Job page (Budget tab) from the plan and the job\'s price, cost and payments at that moment; mark it approved and paid as you settle it outside the app.' },
  };
  return finish(vm, done, done.action && !done.statusCode ? backTo(ctx, '/field/commissions', filter ? { status: filter } : {}) : null);
}, { cost: 'local' });

// Budget tab on the Job page (tab key `budget`): planned vs actual per cost type, and the job's commissions.
const JOB_BUDGET_ACTIONS = {
  'set-budget': G('money.edit', (b, sc) => bc.setBudget(sc, b), 'Setting a budget'), 'remove-budget': G('money.edit', (b, sc) => bc.removeBudget(sc, b), 'Removing a budget'),
  'compute-commission': G('money.edit', (b, sc) => bc.computeForJob(sc, b), 'Computing a commission'), 'set-commission-status': G('money.edit', (b, sc) => bc.setCommissionStatus(sc, b), 'Changing a commission'), 'remove-commission': G('money.edit', (b, sc) => bc.removeCommission(sc, b), 'Removing a commission'),
};
wrapTool('field/job', async (ctx, prev) => {
  if (!ctx.project) return prev(ctx);
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const action = ctx.req.method === 'POST' ? String(qy.action || '') : '';
  let vm;
  if (JOB_BUDGET_ACTIONS[action]) {
    if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'Budgets and commissions');
    const done = await perform(ctx, JOB_BUDGET_ACTIONS);
    const jobId = Number(qy.job || qy.job_id || done.result?.job_id || 0) || null;
    vm = await prev(asGet(ctx, { ...qy, job: jobId ? String(jobId) : undefined, tab: 'budget' }));
    finish(vm, done, jobId && !done.statusCode ? backTo(ctx, '/field/job', { job: String(jobId), tab: 'budget' }) : null);
  } else vm = await prev(ctx);
  if (vm.state !== 'ok' || !vm.extra?.record) return vm;
  const money = vm.extra.perms ? vm.extra.perms.money_view : await team.can(s, 'money.view');
  vm.extra.has_budget_tab = money;
  if ((qy.tab === 'budget' || vm.extra.tab === 'budget') && money) {
    const jobId = vm.extra.record.job.id;
    vm.extra.tab = 'budget';
    const [budget, commissions, plans, workers] = await Promise.all([bc.budgetForJob(s, jobId), bc.commissionsForJob(s, jobId), bc.listPlans(s), field.listWorkers(s)]);
    Object.assign(vm.extra, { budget, commissions, plans, workers, cost_types: bc.COST_TYPES, cost_labels: bc.COST_LABELS, basis_labels: bc.BASIS_LABELS, commission_statuses: bc.COMMISSION_STATUSES });
  }
  return vm;
});

// Job Profit: planned total and variance beside the actual total cost on every job that has a budget.
wrapTool('field/profit', async (ctx, prev) => {
  const vm = await prev(ctx);
  if (!ctx.project || vm.state !== 'ok' || !vm.extra?.jobs) return vm;
  const budgets = await bc.budgetsByJob(scopeOf(ctx));
  let planned = 0; let actualOnBudgeted = 0; let n = 0;
  for (const j of vm.extra.jobs) {
    const b = budgets.get(Number(j.id));
    j.planned_cents = b ? b.planned_cents : null;
    // Variance = planned - actual total cost (Job Costing + A/P); positive is under budget.
    j.variance_cents = b ? b.planned_cents - j.total_cost_cents : null;
    j.budget_lines = b ? b.lines : 0;
    if (b) { planned += b.planned_cents; actualOnBudgeted += j.total_cost_cents; n++; }
  }
  vm.extra.has_budgets = n > 0;
  vm.extra.budget_totals = { jobs: n, planned_cents: planned, actual_cents: actualOnBudgeted, variance_cents: planned - actualOnBudgeted };
  return vm;
});
