// Copy a named dashboard (GHL parity lane D, D-A1-098; flag CRM_DASH_COPY): clone it in the same project, copy it to another
// project of the same workspace, and carry dashboards in agency snapshots (src/agency/snapshots.js, section "dashboards").
// A copy is a new dashboard with its own rows: widget list, per-widget and dashboard settings, notes, titles, text boxes, images
// and embeds, who-may-use-it by role, and (in another project) its own copies of the custom widgets it shows. Data is never
// copied: every widget is computed from the target project's own records. Settings that name something of the source project or
// workspace (a pipeline, a person) are dropped and the result says so. Nothing in the source changes.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, activity } from './store.js';
import * as dw from './dashboard-widgets.js';
import * as R from './dashboard-rules.js';
import { widgetIdOfKey, widgetKey, typeIdOfObjectType } from './object-rules.js';
import { copyName, portableSettings } from './dash-extras-rules.js';

const parse = (v, fallback) => R.parseJson(v, fallback);
const on = () => config.crm.dashCopy === true;

// Everything a dashboard is made of, as plain data. `db` reads (get/all); the scope names the source project.
export async function bundleOf(db, scope, dashId) {
  const d = await db.get('SELECT id, name, widgets FROM crm_dashboards WHERE id=? AND workspace_id=? AND project_id=?', [Number(dashId), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Dashboard not found');
  const widgets = dw.normalizeWidgets(d.widgets);
  const settingsRows = await db.all('SELECT widget_key, settings FROM crm_dashboard_settings WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=0', [scope.workspaceId, scope.projectId, d.id]);
  const elementRows = await db.all('SELECT id, kind, config FROM crm_dashboard_elements WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id=0 ORDER BY id', [scope.workspaceId, scope.projectId, d.id]);
  const perms = await db.all('SELECT role, level, can_export FROM crm_dashboard_perms WHERE workspace_id=? AND dashboard_id=?', [scope.workspaceId, d.id]);
  const cwIds = widgets.map((k) => widgetIdOfKey(k)).filter(Boolean);
  const customs = cwIds.length ? await db.all(`SELECT id, title, kind, config FROM crm_custom_widgets WHERE workspace_id=? AND project_id=? AND id IN (${cwIds.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...cwIds]) : [];
  const settings = { dash: {}, widgets: {} };
  for (const r of settingsRows) { const v = parse(r.settings, {}); if (r.widget_key === '*') settings.dash = v; else settings.widgets[r.widget_key] = v; }
  return {
    name: d.name, widgets, settings,
    elements: elementRows.map((e) => ({ key: R.elementKey(e.id), kind: e.kind, config: parse(e.config, {}) })),
    perms: perms.filter((p) => R.PERM_ROLES.includes(p.role) && R.LEVELS.includes(p.level)).map((p) => ({ role: p.role, level: p.level, can_export: Number(p.can_export) ? 1 : 0 })),
    customs: customs.map((c) => ({ key: widgetKey(c.id), title: c.title, kind: c.kind, config: parse(c.config, {}) })),
  };
}

// Custom-field helpers for a copy into another project. A key is a field_key; a column or filter names it as cf:<key>.
async function fieldKeysOf(db, W, P, objectType) {
  const rows = await db.all('SELECT field_key FROM crm_custom_fields WHERE workspace_id=? AND project_id=? AND object_type=? AND archived_at IS NULL', [W, P, objectType]);
  return new Set(rows.map((r) => r.field_key));
}
const BUILTIN_GROUPS = new Set(['source', 'status', 'utm_source', 'utm_medium', 'utm_campaign']);
// First custom field a filter group names that is not in `keys` (null when none); a group with a source we cannot check passes.
function filterField(group, keys) {
  if (!group || !Array.isArray(group.items)) return null;
  for (const it of group.items) {
    if (Array.isArray(it?.items)) { const m = filterField(it, keys); if (m) return m; continue; }
    const col = String(it?.col ?? '');
    if (col.startsWith('cf:') && !(keys && keys.has(col.slice(3)))) return col.slice(3);
  }
  return null;
}
// The first custom field a table or metric config names that the target does not have.
function missingField(cfg, keys) {
  if (!cfg || !keys) return null;
  const has = (k) => keys.has(k);
  if (cfg.field && cfg.field !== 'amount' && !has(cfg.field)) return cfg.field;
  if (cfg.group_by && !BUILTIN_GROUPS.has(cfg.group_by) && !has(cfg.group_by)) return cfg.group_by;
  for (const c of Array.isArray(cfg.columns) ? cfg.columns : []) if (String(c).startsWith('cf:') && !has(String(c).slice(3))) return String(c).slice(3);
  return filterField(cfg.filter, keys);
}
// 'contacts' | 'opportunities' for a custom widget, undefined for a built-in one, null when its source is not a plain object.
const widgetSource = (key, bundle) => { const c = (bundle.customs || []).find((x) => x.key === key); if (c) return c.config?.source ?? null; return key.startsWith('cw_') ? null : undefined; };

// Snapshots keep team notes in the workspace: sticky notes and text boxes, and the values typed into widget filters (an email,
// a name), are taken out of a bundle. A widget whose filter had to go is left out too, since without the filter it would show a
// different, wider figure under the same name; its name goes in bundle.left_out so the load can say so. Returns how many things
// were removed.
const hasFilter = (f) => !!f && (!Array.isArray(f.items) || f.items.length > 0);
export function stripTeamText(bundle) {
  let n = 0;
  const gone = new Set();
  const left = Array.isArray(bundle.left_out) ? bundle.left_out : [];
  bundle.elements = (bundle.elements || []).filter((e) => { if (e.kind === 'sticky' || e.kind === 'text') { gone.add(e.key); n++; return false; } return true; });
  const settings = bundle.settings || (bundle.settings = { dash: {}, widgets: {} });
  const titleOf = (k) => (bundle.customs || []).find((c) => c.key === k)?.title || dw.widgetTitle(k);
  const drop = (k) => { if (!gone.has(k)) { gone.add(k); left.push(String(titleOf(k))); } n++; };
  for (const [k, v] of Object.entries(settings.widgets || {})) {
    if (v && v.filter) { if (hasFilter(v.filter)) drop(k); const { filter: _f, ...rest } = v; settings.widgets[k] = rest; }
  }
  for (const c of bundle.customs || []) {
    if (c.config && c.config.filter) { if (hasFilter(c.config.filter)) drop(c.key); const { filter: _f, ...rest } = c.config; c.config = rest; }
  }
  if (gone.size) {
    bundle.widgets = (bundle.widgets || []).filter((k) => !gone.has(k));
    bundle.customs = (bundle.customs || []).filter((c) => !gone.has(c.key));
    for (const k of gone) delete settings.widgets?.[k];
  }
  if (left.length) bundle.left_out = [...new Set(left)];
  return n;
}

// Writes a bundle as a new dashboard of the target scope. `db` writes inside the caller's transaction (get/all/run).
// opts: { name (wanted name), sameProject, sameWorkspace, skipIfNameTaken (snapshots: additive), createdBy }.
// Returns { id, name, warnings } or { skipped: true } when skipIfNameTaken and the name exists.
export async function writeBundle(db, target, bundle, { name, sameProject = false, sameWorkspace = true, skipIfNameTaken = false, createdBy = null } = {}) {
  const W = target.workspaceId; const P = target.projectId;
  const warnings = [];
  const taken = (await db.all('SELECT name FROM crm_dashboards WHERE workspace_id=? AND project_id=?', [W, P])).map((r) => r.name);
  const want = String(name || bundle.name || 'Dashboard').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Dashboard';
  if (taken.includes(want) && skipIfNameTaken) return { skipped: true, name: want };
  if (taken.length >= R.MAX_DASHBOARDS) {
    if (skipIfNameTaken) return { skipped: true, full: true, name: want }; // a snapshot load adds what fits and says what did not
    fail(409, `Use up to ${R.MAX_DASHBOARDS} dashboards`);
  }
  const finalName = taken.includes(want) ? copyName(want, taken) : want;
  const keyMap = new Map(); // source key -> target key ('' = left out)
  // In another project the custom fields of the source do not exist: a widget or filter that names one would only say "removed".
  // Read with the load's own connection, so fields a snapshot adds in the same transaction count.
  const fieldKeys = sameProject ? null : {
    contacts: await fieldKeysOf(db, W, P, 'contact'),
    opportunities: await fieldKeysOf(db, W, P, 'opportunity'),
  };
  // custom widgets: the same rows in the same project; elsewhere a copy each (a custom record type or a formula names rows
  // of the source project, so those are left out and named)
  for (const c of bundle.customs || []) {
    if (sameProject) { keyMap.set(c.key, c.key); continue; }
    if (typeIdOfObjectType(c.config?.source) || c.kind === 'formula') { keyMap.set(c.key, ''); warnings.push(`"${c.title}" was left out: it reads ${c.kind === 'formula' ? 'saved metrics' : 'a custom record type'} of the other project.`); continue; }
    if (!['table', 'metric'].includes(c.kind)) { keyMap.set(c.key, ''); continue; }
    const missing = missingField(c.config, fieldKeys?.[c.config?.source]);
    if (missing) { keyMap.set(c.key, ''); warnings.push(`"${c.title}" was left out: it uses the custom field "${missing}", which this project does not have.`); continue; }
    const { metric_id: _drop, ...cfg } = c.config || {};
    const count = Number((await db.get('SELECT COUNT(*) AS n FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [W, P])).n);
    if (count >= 40) { keyMap.set(c.key, ''); warnings.push(`"${c.title}" was left out: the project already has 40 custom widgets.`); continue; }
    const r = await db.run('INSERT INTO crm_custom_widgets (workspace_id, project_id, title, kind, config, created_by) VALUES (?,?,?,?,?,?)', [W, P, String(c.title).slice(0, 80), c.kind, JSON.stringify(cfg), createdBy]);
    keyMap.set(c.key, widgetKey(r.insertId));
  }
  const settingsIn = { dash: bundle.settings?.dash || {}, widgets: { ...(bundle.settings?.widgets || {}) } };
  if (fieldKeys) { // a widget whose saved filter names a custom field of the other project is left out: without the filter it would show a wider figure under its name
    for (const [k, v] of Object.entries(settingsIn.widgets)) {
      if (keyMap.get(k) === '') continue; // already left out and named above
      const src = widgetSource(k, bundle);
      const keys = src === undefined ? new Set([...fieldKeys.contacts, ...fieldKeys.opportunities]) : fieldKeys[src]; // a built-in widget: either object's fields
      const bad = v?.filter && keys ? filterField(v.filter, keys) : null;
      if (bad) { keyMap.set(k, ''); delete settingsIn.widgets[k]; warnings.push(`"${(bundle.customs || []).find((c) => c.key === k)?.title || dw.widgetTitle(k)}" was left out: its filter uses the custom field "${bad}", which this project does not have.`); }
    }
  }
  const ins = await db.run('INSERT INTO crm_dashboards (workspace_id, project_id, name, widgets, created_by) VALUES (?,?,?,?,?)', [W, P, finalName, '[]', createdBy]);
  const dashId = Number(ins.insertId);
  for (const e of (bundle.elements || []).slice(0, R.MAX_ELEMENTS)) {
    if (!R.ELEMENT_KINDS.includes(e.kind)) { keyMap.set(e.key, ''); continue; }
    let cfg;
    try { cfg = R.normalizeElement(e.kind, e.config || {}); } catch (err) { if (!err.crm) throw err; keyMap.set(e.key, ''); warnings.push(`A ${R.ELEMENT_LABEL[e.kind] || 'element'} was left out: ${err.message}`); continue; }
    const r = await db.run('INSERT INTO crm_dashboard_elements (workspace_id, project_id, dashboard_id, owner_user_id, kind, config, created_by) VALUES (?,?,?,?,?,?,?)', [W, P, dashId, 0, e.kind, JSON.stringify(cfg), createdBy]);
    keyMap.set(e.key, R.elementKey(r.insertId));
  }
  const mapKey = (k) => (keyMap.has(k) ? keyMap.get(k) : (dw.WIDGET_KEYS.includes(k) ? k : ''));
  const widgets = (bundle.widgets || []).map(mapKey).filter(Boolean).slice(0, R.MAX_WIDGETS_PER_DASHBOARD);
  await db.run('UPDATE crm_dashboards SET widgets=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(widgets), dashId, W, P]);
  const port = portableSettings(settingsIn, { sameProject, sameWorkspace });
  for (const d of port.dropped) warnings.push(`Left out: ${d}.`);
  const putSetting = (key, value) => db.run('INSERT INTO crm_dashboard_settings (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, settings) VALUES (?,?,?,?,?,?)', [W, P, dashId, 0, key, JSON.stringify(value)]);
  if (Object.keys(port.dash).length) await putSetting('*', port.dash);
  for (const [k, v] of Object.entries(port.widgets)) { const nk = mapKey(k); if (nk && widgets.includes(nk) && Object.keys(v).length) await putSetting(nk, v); }
  for (const p of bundle.perms || []) {
    if (!R.PERM_ROLES.includes(p.role) || !R.LEVELS.includes(p.level)) continue;
    await db.run('INSERT INTO crm_dashboard_perms (workspace_id, dashboard_id, role, level, can_export) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE level=VALUES(level), can_export=VALUES(can_export)', [W, dashId, p.role, p.level, p.can_export ? 1 : 0]);
  }
  return { id: dashId, name: finalName, warnings: [...new Set(warnings)] };
}

// The dashboard as this login may see it: a named dashboard it can open (any level but none), checked by openDashboard.
async function sourceBundle(scope, user, id) {
  const D = await import('./dashboards.js');
  const d = await D.openDashboard(scope, user, id);
  if (!d.named) fail(400, 'Copy a named dashboard. Create one from My dashboard first.');
  // A copy is the copier's own (full access, export included), so copying is an export of the original: it needs export access.
  if (!d.access.canExport) fail(403, 'You need export access to this dashboard to copy it.');
  return { d, bundle: await bundleOf({ get: one, all: q }, scope, d.id) };
}
// D-A1-098: a copy in the same project, named "<name> (copy)". The copier becomes its creator (full access to the copy).
export async function cloneDashboard(scope, user, id) {
  if (!on()) fail(404, 'Copying dashboards is not switched on');
  const { d, bundle } = await sourceBundle(scope, user, id);
  return tx(async (db) => {
    const taken = (await db.all('SELECT name FROM crm_dashboards WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => r.name);
    const out = await writeBundle(db, scope, bundle, { name: copyName(d.name, taken), sameProject: true, sameWorkspace: true, createdBy: user?.id ?? null });
    await activity(db, scope, 'dashboard.copied', out.id, `${d.name} -> ${out.name}`);
    return out;
  });
}
// D-A1-098: a copy in another project of the same workspace. The caller checks the role (owner or admin: it creates custom
// widgets in the target project); the target must be a project of this workspace.
export async function copyToProject(scope, user, id, targetProjectId) {
  if (!on()) fail(404, 'Copying dashboards is not switched on');
  const pid = Number(targetProjectId);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === Number(scope.projectId)) fail(400, 'Choose another project');
  const proj = await one('SELECT id, name FROM projects WHERE id=? AND workspace_id=?', [pid, scope.workspaceId]);
  if (!proj) fail(404, 'Project not found');
  const { d, bundle } = await sourceBundle(scope, user, id);
  const target = { workspaceId: scope.workspaceId, projectId: pid, userId: scope.userId };
  return tx(async (db) => {
    const out = await writeBundle(db, target, bundle, { name: d.name, sameProject: false, sameWorkspace: true, createdBy: user?.id ?? null });
    await activity(db, target, 'dashboard.copied', out.id, `${d.name} from project ${scope.projectId}`);
    return { ...out, projectId: pid, projectName: proj.name };
  });
}
// Snapshots: every named dashboard of a project, as bundles (read with the snapshot's connection).
export async function snapshotBundles(conn, ws, project) {
  const db = { get: async (s, a) => (await conn.query(s, a))[0][0] || null, all: async (s, a) => (await conn.query(s, a))[0] };
  const ids = await db.all('SELECT id FROM crm_dashboards WHERE workspace_id=? AND project_id=? ORDER BY name, id LIMIT 50', [ws, project]);
  const out = [];
  for (const r of ids) out.push(await bundleOf(db, { workspaceId: ws, projectId: project }, r.id));
  return out;
}
// Snapshots: load bundles into a project inside the snapshot's transaction. Additive: a dashboard whose name exists is skipped.
export async function loadSnapshotBundles(conn, ws, project, bundles, { sameWorkspace = false } = {}) {
  const db = { get: async (s, a) => (await conn.query(s, a))[0][0] || null, all: async (s, a) => (await conn.query(s, a))[0], run: async (s, a) => (await conn.query(s, a))[0] };
  const res = { created: 0, skipped: 0, warnings: [] };
  for (const b of Array.isArray(bundles) ? bundles : []) {
    if (!b || typeof b !== 'object' || !b.name) continue;
    stripTeamText(b); // a snapshot stored before notes were kept out still loads without them
    const out = await writeBundle(db, { workspaceId: ws, projectId: project }, b, { name: b.name, sameProject: false, sameWorkspace, skipIfNameTaken: true });
    if (out.full) { res.skipped++; res.warnings.push(`Dashboard "${out.name}" was skipped: the project already has ${R.MAX_DASHBOARDS} dashboards.`); continue; }
    if (out.skipped) { res.skipped++; continue; }
    res.created++;
    for (const w of out.warnings) res.warnings.push(`Dashboard "${out.name}": ${w}`);
    for (const t of Array.isArray(b.left_out) ? b.left_out : []) res.warnings.push(`Dashboard "${out.name}": "${String(t).slice(0, 80)}" was left out: it was filtered by typed values that stay in the source workspace.`);
  }
  return res;
}
