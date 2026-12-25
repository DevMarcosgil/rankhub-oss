// Dashboards (GHL parity W7.1): additional named dashboards, who may open / edit / export each one, stickies, titles, text
// boxes, images and embeds, per-widget filters, charts, themes, trend direction and sizes, the dashboard time zone, quick
// filters and drag-and-drop order. The Dashboard page itself is crm/dashboard (src/tools/crm-reporting.js); every change
// from its Customize panel posts here and comes back to it. Rules: src/crm/dashboard-rules.js. Data: src/crm/dashboards.js.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as D from '../crm/dashboards.js';
import * as R from '../crm/dashboard-rules.js';
import * as G from '../crm/goals.js'; // KW Wave 2 F6: goal targets (migration 936)
import { config } from '../config.js'; // GHL parity lane D: custom themes (D-A1-080), copying dashboards (D-A1-098)
import { q } from '../db.js';

const DONE = {
  'create-dashboard': 'Dashboard created.', 'rename-dashboard': 'Dashboard renamed.', 'delete-dashboard': 'Dashboard deleted.', 'save-perms': 'Access saved.',
  'add-element': 'Added to the dashboard.', 'update-element': 'Saved.', 'delete-element': 'Removed.', 'save-widget-settings': 'Widget saved.',
  'save-dashboard-settings': 'Dashboard settings saved.', reorder: 'Order saved.',
  'set-goal': 'Goal saved. It is measured on the Dashboard Goals widget.', 'delete-goal': 'Goal deleted.',
  'create-theme': 'Theme saved. Pick it in a widget or dashboard theme.', 'delete-theme': 'Theme deleted.', 'clone-dashboard': 'Copy made.', 'copy-dashboard': 'Copied to the other project.',
};
// Lane D actions that need an owner or admin (they add project-wide rows: a theme, or custom widgets in another project).
const ADMIN_ACTIONS = new Set(['create-theme', 'delete-theme', 'copy-dashboard']);
const FILTER_ROWS = 6;

// The filter builder posts flat fields (filter_op, filter_col_1..6, filter_cop_1..6, filter_val_1..6); a JSON box overrides them.
export function filterFromForm(b) {
  const json = String(b.filter_json ?? '').trim();
  if (json) return json;
  if (b.filter_clear === '1' || b.filter_clear === 'on') return '';
  const items = [];
  for (let i = 1; i <= FILTER_ROWS; i++) {
    const col = String(b[`filter_col_${i}`] ?? '');
    if (!col) continue;
    items.push({ col, op: String(b[`filter_cop_${i}`] ?? ''), value: String(b[`filter_val_${i}`] ?? '') });
  }
  if (!items.length) return b.filter_rows === '1' && config.crm.dashFilterBuilder ? '' : undefined; // no filter fields posted: leave the stored filter alone (lane D GHL-013: the point-and-click rows were all emptied: clear it)
  return { op: b.filter_op === 'or' ? 'or' : 'and', items };
}

registerTool('crm/dashboards', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first.' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const user = await D.userRow(s, ctx.user.id);
  const vm = { state: 'ok', view: 'crm-dashboards', headStyle: 'crm', source: { name: 'RankHub CRM (own records)', fetchedAt: new Date().toISOString(), cost: 0 } };
  const back = (id, extra = {}) => `/crm/dashboard?${new URLSearchParams({ project: String(ctx.project.id), ...(Number(id) ? { d: String(id) } : {}), ...extra })}`;
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const id = b.d ?? 0;
    const widgetSettings = () => {
      const input = {};
      for (const k of ['chart', 'theme', 'trend_good', 'w', 'h', 'utm_group']) if (b[k] !== undefined && b[k] !== '') input[k] = b[k];
      const f = filterFromForm(b);
      if (f !== undefined) input.filter = f;
      return D.saveWidgetSettings(s, user, id, String(b.widget || ''), input);
    };
    const actions = {
      'create-dashboard': () => D.createDashboard(s, user, b),
      'rename-dashboard': () => D.renameDashboard(s, user, id, b.name),
      'delete-dashboard': () => D.deleteDashboard(s, user, id),
      'save-perms': () => D.savePerms(s, user, id, b),
      'add-element': () => D.addElement(s, user, id, b),
      'update-element': () => D.updateElement(s, user, id, String(b.widget || ''), b),
      'delete-element': () => D.deleteElement(s, user, id, String(b.widget || '')),
      'save-widget-settings': widgetSettings,
      'save-dashboard-settings': () => D.saveDashboardSettings(s, user, id, { ...(b.timezone !== undefined ? { timezone: b.timezone } : {}), ...(b.theme !== undefined ? { theme: b.theme } : {}) }),
      reorder: () => D.reorder(s, user, id, String(b.order || '').split(',').map((x) => x.trim()).filter(Boolean)),
      // GHL parity lane D, each only with its flag (otherwise "Unknown action" as before)
      ...(config.crm.dashCustomThemes ? {
        'create-theme': async () => (await import('../crm/dash-extras.js')).createTheme(s, b),
        'delete-theme': async () => (await import('../crm/dash-extras.js')).deleteTheme(s, b.theme_id),
      } : {}),
      ...(config.crm.dashCopy ? {
        'clone-dashboard': async () => (await import('../crm/dashboard-copy.js')).cloneDashboard(s, user, id),
        'copy-dashboard': async () => (await import('../crm/dashboard-copy.js')).copyToProject(s, user, id, b.target_project),
      } : {}),
      // KW Wave 2 F6: goal targets live with the dashboards they are measured on.
      // The form (and the API) give a won-value target in dollars; the engine stores cents.
      'set-goal': () => G.createGoal(s, { metric: b.metric, target: b.metric === 'won_value_cents' ? Math.round(Number(b.target) * 100) : b.target, period_type: b.period_type, starts_on: b.starts_on, ends_on: b.ends_on }),
      'delete-goal': () => G.deleteGoal(s, b.goal),
    };
    if (!actions[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (!can(req.auth, 'write')) { vm.statusCode = 403; vm.flash = vm.error = 'Your role can view dashboards but not change them.'; }
    else if (ADMIN_ACTIONS.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else {
      try {
        vm.result = await actions[action]();
        vm.flash = DONE[action];
        if (vm.result?.warnings?.length) vm.flash = `${vm.flash} ${vm.result.warnings.join(' ')}`; // lane D D-A1-098: what a copy left out
        const target = action === 'create-dashboard' || action === 'clone-dashboard' ? vm.result.id : action === 'delete-dashboard' ? 0 : id;
        // a copy that left something out answers with this page, so the flash naming what was left out is seen (no redirect)
        if (!vm.result?.warnings?.length) vm.redirect = action === 'create-dashboard' || action === 'delete-dashboard' || action === 'clone-dashboard' ? back(target, { saved: action }) : back(id, { saved: action });
      } catch (e) { if (!e.crm) throw e; vm.statusCode = e.statusCode || 400; vm.flash = vm.error = e.message; }
    }
  }
  const dashboards = await D.listDashboards(s, user);
  vm.kpis = [{ label: 'Dashboards', value: dashboards.length }];
  vm.head = { title: 'Dashboards', tabs: [{ label: 'Dashboard', href: back(0), active: false }, { label: 'Dashboards', href: `/crm/dashboards?project=${ctx.project.id}`, active: true }], actions: [] };
  const selected = dashboards.find((d) => d.id === Number(b.d)) || null;
  vm.extra = {
    dashboards: dashboards.map((d) => ({ id: d.id, name: d.name, named: d.named, level: d.access.level, canExport: d.access.canExport })),
    selected: selected ? { id: selected.id, name: selected.name, named: selected.named, level: selected.access.level, perms: selected.perms || [] } : null,
    canCreate: can(req.auth, 'write'), roles: R.PERM_ROLES, levels: R.LEVELS,
    saved: b.saved || '',
    goals: await G.listGoals(s).catch(() => []), goalMetrics: G.METRICS.map((m) => ({ key: m, label: G.METRIC_LABELS[m] })), // KW Wave 2 F6
  };
  if (config.crm.dashCopy) { // lane D D-A1-098: copy targets are the other projects of this workspace (owner or admin only)
    vm.extra.copyOn = true;
    vm.extra.canCopyOut = can(req.auth, 'admin');
    vm.extra.projects = vm.extra.canCopyOut ? (await q('SELECT id, name FROM projects WHERE workspace_id=? AND id<>? ORDER BY name, id LIMIT 200', [ctx.workspace.id, ctx.project.id])).map((p) => ({ id: Number(p.id), name: p.name })) : [];
  }
  return vm;
}, { cost: 'local' });
