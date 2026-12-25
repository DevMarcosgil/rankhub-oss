// Dashboard widgets (GHL parity wave 2, lane 18; GHL-014/015/016/377): build a table or a metric of your own for the CRM
// Dashboard, copy a widget, and keep saved metrics. A widget is added to the Dashboard from its "Add a widget" list.
// Defining widgets and metrics is an owner/admin action (a widget is shared by the whole project).
import { registerTool } from './registry.js';
import { q } from '../db.js';
import { can } from '../security.js';
import * as cw from '../crm/custom-widgets.js';
import { AGGS, AGG_LABEL, OPP_STATUSES, MAX_TABLE_COLUMNS } from '../crm/object-rules.js';
import { config } from '../config.js'; // GHL parity lane D D-A1-082 (CRM_DASH_FORMULA_METRICS)
import { filterColumns } from '../crm/dashboard-rules.js';
import { FORMULA_VARS, FORMULA_FORMATS, FILTER_ROWS } from '../crm/dash-extras-rules.js';

const DONE = { 'save-formula': 'Formula metric saved. Show it as a widget from Saved metrics.', 'create-widget': 'Widget created. Add it to your dashboard from "Customize this dashboard".', 'duplicate-widget': 'Widget copied.', 'update-widget': 'Widget saved.', 'delete-widget': 'Widget deleted.', 'save-metric': 'Metric saved.', 'delete-metric': 'Metric deleted.' };
const link = (ctx, extra = {}) => `/crm/dashboard-widgets?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const list = (v) => (Array.isArray(v) ? v : v == null || v === '' ? [] : String(v).split(','));

registerTool('crm/dashboard-widgets', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const vm = { state: 'ok', view: 'crm-dashboard-widgets', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const manage = can(req.auth, 'admin');
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const actions = {
      'create-widget': () => cw.createWidget(s, { ...b, columns: list(b.columns) }),
      'duplicate-widget': () => cw.duplicateWidget(s, b),
      'update-widget': () => cw.updateWidget(s, { ...b, ...(b.columns !== undefined ? { columns: list(b.columns) } : {}) }),
      'delete-widget': () => cw.deleteWidget(s, b),
      'save-metric': () => cw.createMetric(s, b),
      'delete-metric': () => cw.deleteMetric(s, b),
      ...(config.crm.dashFormulaMetrics ? { 'save-formula': async () => (await import('../crm/dash-extras.js')).createFormulaMetric(s, b) } : {}), // lane D D-A1-082
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (!manage) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can build dashboard widgets.'; }
    else {
      try { vm.result = await actions[action](); vm.flash = DONE[action]; vm.redirect = link(ctx, { saved: action }); }
      catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
    }
  }
  const sources = await cw.listSources(s);
  const source = sources.find((x) => x.source === b.source)?.source || '';
  const extra = { canManage: manage, saved: b.saved || '', sources, source, widgets: await cw.listWidgets(s), metrics: await cw.listMetrics(s), aggs: AGGS.map((a) => ({ key: a, label: AGG_LABEL[a] })), statuses: OPP_STATUSES, maxColumns: MAX_TABLE_COLUMNS };
  if (source) extra.options = await cw.sourceOptions(s, source);
  if (config.crm.dashFormulaMetrics) { // lane D D-A1-082: per-metric filter rows, a comparison value, formula metrics over saved metrics
    extra.formulaOn = true; extra.formulaVars = FORMULA_VARS; extra.formulaFormats = FORMULA_FORMATS; extra.filterRowCount = FILTER_ROWS;
    extra.plainMetrics = extra.metrics.filter((m) => m.config.kind !== 'formula').map((m) => ({ id: m.id, name: m.name }));
    if (extra.options) extra.metricFilterCols = filterColumns(source, extra.options.fields).map(({ key, label, ops, type }) => ({ key, label, ops, type }));
    extra.users = (await q('SELECT u.id, u.name, u.email FROM users u WHERE u.workspace_id=? ORDER BY u.name, u.email LIMIT 200', [ctx.workspace.id])).map((u) => ({ id: Number(u.id), name: u.name || u.email })); // for a person filter
  }
  vm.kpis = [{ label: 'Custom widgets', value: extra.widgets.length }, { label: 'Saved metrics', value: extra.metrics.length }];
  vm.head = { title: 'Dashboard widgets', tabs: [{ label: 'Dashboard', href: `/crm/dashboard?project=${ctx.project.id}`, active: false }, { label: 'Widgets', href: link(ctx), active: true }], actions: [] };
  vm.extra = extra;
  return vm;
}, { cost: 'local' });
