// Named dashboards, their permissions, elements and per-widget settings (GHL parity W7.1: GHL-019/020/022, F-129,
// D-A1-078/080/081/093/094/096/097/099). It EXTENDS the Dashboard of src/crm/dashboard-widgets.js (the per-user layout of
// migration 276 stays "My dashboard", dashboard id 0); it does not replace it. Pure rules live in dashboard-rules.js.
// Every read and write is scoped by workspace and project; a dashboard the login may not open answers 404 like a missing one.
import { q, one } from '../db.js';
import { tx, fail, activity } from './store.js';
import * as dw from './dashboard-widgets.js';
import * as cw from './custom-widgets.js';
import * as R from './dashboard-rules.js';
import { widgetIdOfKey } from './object-rules.js';
import { config } from '../config.js';
import { chartsAllowed } from './dash-extras-rules.js'; // GHL parity lane D GHL-013 (CRM_DASH_FILTER_BUILDER): column and line charts

// Lane D D-A1-080 (CRM_DASH_CUSTOM_THEMES): the project's own theme keys are valid theme choices; [] with the flag off.
const customThemeKeys = async (scope) => (config.crm.dashCustomThemes ? (await import('./dash-extras.js')).themeKeys(scope) : []);

const parse = (v, fallback) => R.parseJson(v, fallback);
const asId = (v, label = 'Dashboard') => { const id = Number(v); if (!Number.isSafeInteger(id) || id < 0) fail(400, `${label} not found`); return id; };

// ---------- people ----------
export async function userRow(scope, userId) {
  if (!userId) return null;
  const u = await one('SELECT id, name, email, role FROM users WHERE id=? AND workspace_id=?', [Number(userId), scope.workspaceId]);
  return u ? { id: Number(u.id), name: u.name || '', email: u.email || '', role: u.role } : null;
}
// Values for {{user.*}}, {{location.name}} and {{custom.key}} in widget conditions and embed addresses.
export async function tokenContext(scope, user, project) {
  const vals = await q('SELECT value_key, value_text FROM crm_custom_values WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return {
    user: { id: user?.id ?? '', name: user?.name || '', email: user?.email || '' },
    location: { name: project?.name || '' },
    custom: Object.fromEntries(vals.map((v) => [String(v.value_key).toLowerCase(), String(v.value_text ?? '').slice(0, 200)])),
  };
}

// ---------- named dashboards ----------
async function liveKeys(scope, dashId, widgets) {
  let out = widgets;
  if (out.some((k) => widgetIdOfKey(k))) {
    const rows = await q('SELECT id FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    const live = new Set(rows.map((r) => `cw_${Number(r.id)}`));
    out = out.filter((k) => !widgetIdOfKey(k) || live.has(k));
  }
  if (out.some((k) => R.elementIdOfKey(k))) {
    const rows = await q('SELECT id FROM crm_dashboard_elements WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=0', [scope.workspaceId, scope.projectId, dashId]);
    const live = new Set(rows.map((r) => R.elementKey(r.id)));
    out = out.filter((k) => !R.elementIdOfKey(k) || live.has(k));
  }
  return out;
}
const present = (r, perms, user) => {
  const access = R.effectiveAccess({ role: user?.role, isCreator: user?.id != null && Number(r.created_by) === Number(user.id), perms });
  return { id: Number(r.id), name: r.name, createdBy: r.created_by == null ? null : Number(r.created_by), named: true, access, perms };
};
async function permsOf(scope, ids) {
  if (!ids.length) return new Map();
  const rows = await q(`SELECT dashboard_id, role, level, can_export FROM crm_dashboard_perms WHERE workspace_id=? AND dashboard_id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]);
  const m = new Map();
  for (const r of rows) { const k = Number(r.dashboard_id); if (!m.has(k)) m.set(k, []); m.get(k).push({ role: r.role, level: r.level, can_export: Number(r.can_export) }); }
  return m;
}
export const MY_DASHBOARD = { id: 0, name: 'My dashboard', named: false, access: { level: 'full', canExport: true }, perms: [] };

// The dashboards this login may open (never one at level none), "My dashboard" first.
export async function listDashboards(scope, user) {
  const rows = await q('SELECT id, name, created_by FROM crm_dashboards WHERE workspace_id=? AND project_id=? ORDER BY name, id', [scope.workspaceId, scope.projectId]);
  const perms = await permsOf(scope, rows.map((r) => Number(r.id)));
  const named = rows.map((r) => present(r, perms.get(Number(r.id)) || [], user)).filter((d) => d.access.level !== 'none');
  return [MY_DASHBOARD, ...named];
}
// One dashboard with its widget list. id 0 = My dashboard (the caller reads its layout from dashboard-widgets.js).
export async function openDashboard(scope, user, id) {
  const dashId = asId(id);
  if (!dashId) return MY_DASHBOARD;
  const r = await one('SELECT id, name, widgets, created_by FROM crm_dashboards WHERE id=? AND workspace_id=? AND project_id=?', [dashId, scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Dashboard not found');
  const perms = (await permsOf(scope, [dashId])).get(dashId) || [];
  const d = present(r, perms, user);
  if (d.access.level === 'none') fail(404, 'Dashboard not found');
  d.widgets = await liveKeys(scope, dashId, dw.normalizeWidgets(r.widgets));
  return d;
}
const needLevel = (d, level, message) => { if (!R.levelAtLeast(d.access.level, level)) fail(403, message); };
export const canEdit = (d) => R.levelAtLeast(d.access.level, 'edit');

export async function createDashboard(scope, user, input) {
  const name = String(input.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (name.length < 1) fail(400, 'Name the dashboard');
  return tx(async (db) => {
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_dashboards WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= R.MAX_DASHBOARDS) fail(409, `Use up to ${R.MAX_DASHBOARDS} dashboards`);
    if (await db.get('SELECT id FROM crm_dashboards WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, name])) fail(409, 'A dashboard with that name already exists');
    const r = await db.run('INSERT INTO crm_dashboards (workspace_id, project_id, name, widgets, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, JSON.stringify(['key_numbers']), user?.id ?? null]);
    await activity(db, scope, 'dashboard.created', r.insertId, name);
    return { id: Number(r.insertId), name };
  });
}
export async function renameDashboard(scope, user, id, nameIn) {
  const d = await openDashboard(scope, user, id);
  if (!d.named) fail(400, 'My dashboard keeps its name');
  needLevel(d, 'full', 'You need full access to rename this dashboard.');
  const name = String(nameIn ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) fail(400, 'Name the dashboard');
  if (await one('SELECT id FROM crm_dashboards WHERE workspace_id=? AND project_id=? AND name=? AND id<>?', [scope.workspaceId, scope.projectId, name, d.id])) fail(409, 'A dashboard with that name already exists');
  await q('UPDATE crm_dashboards SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, d.id, scope.workspaceId, scope.projectId]);
  return { id: d.id, name };
}
export async function deleteDashboard(scope, user, id) {
  const d = await openDashboard(scope, user, id);
  if (!d.named) fail(400, 'My dashboard cannot be deleted');
  needLevel(d, 'full', 'You need full access to delete this dashboard.');
  await tx(async (db) => {
    await db.run('DELETE FROM crm_dashboards WHERE id=? AND workspace_id=? AND project_id=?', [d.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_dashboard_perms WHERE dashboard_id=? AND workspace_id=?', [d.id, scope.workspaceId]);
    await db.run('DELETE FROM crm_dashboard_elements WHERE dashboard_id=? AND workspace_id=? AND project_id=?', [d.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_dashboard_settings WHERE dashboard_id=? AND workspace_id=? AND project_id=?', [d.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'dashboard.deleted', d.id, d.name);
  });
  return { deleted: true };
}
// GHL-020: who sees, edits and exports a dashboard, by account role. Only full access (the creator, an owner or an admin) sets it.
export async function savePerms(scope, user, id, input) {
  const d = await openDashboard(scope, user, id);
  if (!d.named) fail(400, 'My dashboard is only yours');
  needLevel(d, 'full', 'You need full access to change who can use this dashboard.');
  const rows = R.normalizePerms(input);
  await tx(async (db) => {
    for (const p of rows) {
      await db.run('INSERT INTO crm_dashboard_perms (workspace_id, dashboard_id, role, level, can_export) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE level=VALUES(level), can_export=VALUES(can_export)', [scope.workspaceId, d.id, p.role, p.level, p.can_export]);
    }
    await activity(db, scope, 'dashboard.shared', d.id, rows.map((p) => `${p.role}:${p.level}${p.can_export ? '+export' : ''}`).join(' '));
  });
  return { perms: rows };
}

// ---------- the widget list ----------
export function editList(current, action, key, { allowEmpty = false } = {}) {
  if (action === 'remove' && allowEmpty) { const list = dw.normalizeWidgets(current); return list.filter((k) => k !== key); }
  return dw.editWidgets(current, action, key);
}
export async function saveNamedWidgets(scope, user, id, widgets) {
  const d = await openDashboard(scope, user, id);
  if (!d.named) fail(400, 'Use the layout of My dashboard');
  needLevel(d, 'edit', 'You can view this dashboard but not change it.');
  const list = dw.normalizeWidgets(widgets).slice(0, R.MAX_WIDGETS_PER_DASHBOARD);
  await q('UPDATE crm_dashboards SET widgets=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(list), d.id, scope.workspaceId, scope.projectId]);
  return { widgets: list };
}
// Drag and drop: the posted order must hold exactly the widgets already on the dashboard, so a drag can reorder and nothing else.
export async function reorder(scope, user, id, order) {
  const d = await openDashboard(scope, user, id);
  const current = d.named ? d.widgets : (await dw.getLayout({ ...scope, userId: user.id })).widgets;
  if (d.named) needLevel(d, 'edit', 'You can view this dashboard but not change it.');
  const next = dw.normalizeWidgets(order);
  if (next.length !== current.length || next.some((k) => !current.includes(k))) fail(400, 'The order must hold the same widgets as the dashboard.');
  if (d.named) return saveNamedWidgets(scope, user, id, next);
  const l = await dw.getLayout({ ...scope, userId: user.id });
  return dw.saveLayout({ ...scope, userId: user.id }, { widgets: next, range: l.range, pipelineId: l.pipelineId });
}

// ---------- settings (per widget key, and '*' for the dashboard) ----------
const ownerOf = (d, user) => (d.id === 0 ? Number(user?.id || 0) : 0);
export async function loadSettings(scope, d, user) {
  const rows = await q('SELECT widget_key, settings FROM crm_dashboard_settings WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=?', [scope.workspaceId, scope.projectId, d.id, ownerOf(d, user)]);
  const widgets = new Map(); let dash = {};
  for (const r of rows) { const v = parse(r.settings, {}); if (r.widget_key === '*') dash = v; else widgets.set(r.widget_key, v); }
  return { widgets, dash };
}
async function putSettings(scope, d, user, key, value) {
  if (!Object.keys(value).length) { await q('DELETE FROM crm_dashboard_settings WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=? AND widget_key=?', [scope.workspaceId, scope.projectId, d.id, ownerOf(d, user), key]); return; }
  await q(`INSERT INTO crm_dashboard_settings (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, settings) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE settings=VALUES(settings), updated_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, d.id, ownerOf(d, user), key, JSON.stringify(value)]);
}
async function widgetsOn(scope, d, user) {
  return d.named ? d.widgets : (await dw.getLayout({ ...scope, userId: user.id })).widgets;
}
// The look and filter of one widget on one dashboard.
export async function saveWidgetSettings(scope, user, id, key, input) {
  const d = await openDashboard(scope, user, id);
  if (d.named) needLevel(d, 'edit', 'You can view this dashboard but not change it.');
  const k = String(key ?? '');
  if (!(await widgetsOn(scope, d, user)).includes(k)) fail(404, 'That widget is not on this dashboard.');
  const cur = (await loadSettings(scope, d, user)).widgets.get(k) || {};
  let source = null; let fields = [];
  const cwId = widgetIdOfKey(k);
  if (cwId && input.filter !== undefined) {
    const w = await cw.readWidget(scope, cwId);
    if (w.kind === 'formula' && input.filter) fail(400, 'A formula widget has no filter of its own. Put the filter on the saved metrics it is made of.');
    source = w.config.source; fields = (await cw.sourceOptions(scope, source)).fields;
  }
  if (R.elementIdOfKey(k) && (input.filter !== undefined || input.chart !== undefined || input.trend_good !== undefined)) fail(400, 'An element only has a theme and a size.');
  const next = R.normalizeWidgetSettings(input, cur, { source, fields, charts: chartsAllowed(config.crm.dashFilterBuilder), themes: input.theme !== undefined ? await customThemeKeys(scope) : [] });
  await putSettings(scope, d, user, k, next);
  return { settings: next };
}
export async function saveDashboardSettings(scope, user, id, input) {
  const d = await openDashboard(scope, user, id);
  if (d.named) needLevel(d, 'edit', 'You can view this dashboard but not change it.');
  const cur = (await loadSettings(scope, d, user)).dash;
  const next = R.normalizeDashboardSettings(input, cur, { themes: input.theme !== undefined ? await customThemeKeys(scope) : [] });
  await putSettings(scope, d, user, '*', next);
  return { settings: next };
}

// ---------- elements ----------
export async function listElements(scope, d, user) {
  const rows = await q('SELECT id, kind, config FROM crm_dashboard_elements WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=? ORDER BY id', [scope.workspaceId, scope.projectId, d.id, ownerOf(d, user)]);
  return new Map(rows.map((r) => [R.elementKey(r.id), { id: Number(r.id), kind: r.kind, config: parse(r.config, {}) }]));
}
export async function addElement(scope, user, id, input) {
  const d = await openDashboard(scope, user, id);
  if (d.named) needLevel(d, 'edit', 'You can view this dashboard but not change it.');
  const kind = String(input.kind ?? '');
  const config = R.normalizeElement(kind, input);
  return tx(async (db) => {
    const owner = ownerOf(d, user);
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_dashboard_elements WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=?', [scope.workspaceId, scope.projectId, d.id, owner])).n) >= R.MAX_ELEMENTS) fail(409, `Use up to ${R.MAX_ELEMENTS} elements`);
    const r = await db.run('INSERT INTO crm_dashboard_elements (workspace_id, project_id, dashboard_id, owner_user_id, kind, config, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, d.id, owner, kind, JSON.stringify(config), user?.id ?? null]);
    const key = R.elementKey(r.insertId);
    if (d.named) {
      const list = [...dw.normalizeWidgets(d.widgets), key].slice(0, R.MAX_WIDGETS_PER_DASHBOARD);
      await db.run('UPDATE crm_dashboards SET widgets=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(list), d.id, scope.workspaceId, scope.projectId]);
    } else {
      const l = await dw.getLayout({ ...scope, userId: user.id });
      const list = [...l.widgets, key];
      await db.run(`INSERT INTO crm_dashboard_layouts (workspace_id, project_id, user_id, widgets, range_key, pipeline_id) VALUES (?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE widgets=VALUES(widgets), updated_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, user.id, JSON.stringify(list), l.range, l.pipelineId]);
    }
    await activity(db, scope, 'dashboard_element.created', r.insertId, kind);
    return { id: Number(r.insertId), key, kind };
  });
}
async function readElement(scope, d, user, key) {
  const eid = R.elementIdOfKey(key);
  if (!eid) fail(404, 'Element not found');
  const r = await one('SELECT id, kind, config FROM crm_dashboard_elements WHERE id=? AND workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=?', [eid, scope.workspaceId, scope.projectId, d.id, ownerOf(d, user)]);
  if (!r) fail(404, 'Element not found');
  return { id: Number(r.id), kind: r.kind, config: parse(r.config, {}) };
}
export async function updateElement(scope, user, id, key, input) {
  const d = await openDashboard(scope, user, id);
  if (d.named) needLevel(d, 'edit', 'You can view this dashboard but not change it.');
  const el = await readElement(scope, d, user, key);
  const given = Object.fromEntries(Object.entries(input).filter(([k, v]) => ['text', 'color', 'size', 'url', 'alt', 'title', 'height'].includes(k) && v !== '' && v != null)); // a blank box keeps what is stored
  const config = R.normalizeElement(el.kind, { ...el.config, ...given });
  await q('UPDATE crm_dashboard_elements SET config=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(config), el.id, scope.workspaceId, scope.projectId]);
  return { id: el.id, kind: el.kind };
}
export async function deleteElement(scope, user, id, key) {
  const d = await openDashboard(scope, user, id);
  if (d.named) needLevel(d, 'edit', 'You can view this dashboard but not change it.');
  const el = await readElement(scope, d, user, key);
  await tx(async (db) => {
    await db.run('DELETE FROM crm_dashboard_elements WHERE id=? AND workspace_id=? AND project_id=?', [el.id, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_dashboard_settings WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=? AND widget_key=?', [scope.workspaceId, scope.projectId, d.id, ownerOf(d, user), R.elementKey(el.id)]);
    if (d.named) await db.run('UPDATE crm_dashboards SET widgets=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(d.widgets.filter((k) => k !== R.elementKey(el.id))), d.id, scope.workspaceId, scope.projectId]);
    else {
      const l = await dw.getLayout({ ...scope, userId: user.id });
      const next = l.widgets.filter((k) => k !== R.elementKey(el.id));
      if (next.length) await db.run('UPDATE crm_dashboard_layouts SET widgets=? WHERE workspace_id=? AND project_id=? AND user_id=?', [JSON.stringify(next), scope.workspaceId, scope.projectId, user.id]);
    }
  });
  return { deleted: true };
}

// ---------- export permission (D-A1-099) ----------
// A named dashboard: its export flag. My dashboard: owner, admin and members (a viewer reads but does not download).
export function mayExport(d, role) {
  if (role === 'owner' || role === 'admin') return true;
  if (!d.named) return role === 'member';
  return !!d.access.canExport;
}
