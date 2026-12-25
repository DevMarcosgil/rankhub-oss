// Custom dashboard widgets and custom metrics (GHL parity wave 2, lane 18; GHL-014, GHL-015, GHL-016, GHL-377).
// A person builds a widget of their own on the Dashboard: a table of contacts, opportunities or custom-object records
// with any custom fields as columns, or a metric (count, sum, average, lowest, highest, optionally split by a dropdown).
// A widget is stored in crm_custom_widgets and shown through the Dashboard layout by the key cw_<id>
// (src/crm/dashboard-widgets.js). Everything is computed from this project's own rows; money is hidden from a role
// that cannot see money. Same contract as depth.js: every function takes a scope from the session.
import { contactOwnSql, dealOwnSql, crmOwnerOnly } from '../field/job-access.js'; // W1.7 D-A1-129
import { normalizeFilter, compileFilter, UTM_GROUPS } from './dashboard-rules.js'; // W7.1: widget filters (GHL-013) and UTM grouping (D-A1-083)
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { listFields, fieldValues } from './depth.js';
import { config } from '../config.js'; // GHL parity lane D D-A1-082 (CRM_DASH_FORMULA_METRICS): formula metrics, per-metric filters, comparison value
import {
  normalizeMetric, normalizeTable, computeMetric, widgetKey, widgetIdOfKey, widgetTitle, copyTitle, typeIdOfObjectType, fieldObjectType,
  TABLE_BUILTIN, builtinKind, AGG_LABEL,
} from './object-rules.js';

const MAX_WIDGETS = 40;
const flagFormula = () => config.crm.dashFormulaMetrics === true;
const MAX_METRICS = 40;
const MAX_ROWS = 50000;
const parse = (v, fallback = {}) => { try { return typeof v === 'string' ? JSON.parse(v) : (v || fallback); } catch { return fallback; } };

// ---------- sources ----------
// 'contacts' | 'opportunities' | 'o<type id>': the custom-field object_type of the source and a label for it.
export async function sourceInfo(scope, source) {
  if (source === 'contacts') return { source, objectType: 'contact', label: 'Contacts' };
  if (source === 'opportunities') return { source, objectType: 'opportunity', label: 'Opportunities' };
  const id = typeIdOfObjectType(source);
  if (!id) fail(400, 'Choose contacts, opportunities or a record type');
  const t = await one('SELECT id, plural, singular, name_label FROM crm_object_types WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Record type not found');
  return { source, objectType: fieldObjectType(t.id), label: t.plural, typeId: Number(t.id), nameLabel: t.name_label };
}
export async function listSources(scope) {
  const types = await q('SELECT id, plural FROM crm_object_types WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY plural', [scope.workspaceId, scope.projectId]);
  return [{ source: 'contacts', label: 'Contacts' }, { source: 'opportunities', label: 'Opportunities' }, ...types.map((t) => ({ source: fieldObjectType(t.id), label: t.plural }))];
}
// Everything the builder form needs for one source: its columns, number fields, dropdown fields.
export async function sourceOptions(scope, source) {
  const info = await sourceInfo(scope, source);
  const fields = await listFields(scope, info.objectType);
  const kind = builtinKind(source);
  const builtin = TABLE_BUILTIN[kind].map(([key, label]) => ({ key: kind === 'object' && key === 'name' ? 'name' : key, label: kind === 'object' && key === 'name' ? (info.nameLabel || label) : label }));
  return {
    ...info, fields, columns: [...builtin, ...fields.map((f) => ({ key: `cf:${f.field_key}`, label: f.label }))],
    numberFields: [...(source === 'opportunities' ? [{ key: 'amount', label: 'Opportunity value' }] : []), ...fields.filter((f) => ['number', 'currency'].includes(f.field_type)).map((f) => ({ key: f.field_key, label: f.label }))],
    groupFields: [...(source === 'contacts' ? [{ key: 'source', label: 'Source' }] : []), ...(source === 'opportunities' ? [{ key: 'status', label: 'Status' }] : []), ...fields.filter((f) => f.field_type === 'select').map((f) => ({ key: f.field_key, label: f.label }))],
  };
}

// ---------- widgets ----------
const present = (r) => ({ id: Number(r.id), key: widgetKey(r.id), title: r.title, kind: r.kind, config: parse(r.config), created_at: r.created_at });
export async function listWidgets(scope) {
  return (await q('SELECT * FROM crm_custom_widgets WHERE workspace_id=? AND project_id=? ORDER BY id', [scope.workspaceId, scope.projectId])).map(present);
}
export async function readWidget(scope, id, db = { get: one }) {
  const r = await db.get('SELECT * FROM crm_custom_widgets WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Widget'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Widget not found');
  return present(r);
}
// Keys (cw_<id>) of the widgets that exist in this project.
export async function existingKeys(scope) {
  return new Set((await q('SELECT id FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => widgetKey(r.id)));
}

async function configFor(scope, kind, input) {
  const source = String(input.source ?? '').trim();
  const info = await sourceInfo(scope, source);
  const fields = await listFields(scope, info.objectType);
  if (kind === 'table') return normalizeTable(input, { fields });
  if (kind === 'metric') {
    if (input.metric_id) {
      const m = await readMetric(scope, input.metric_id);
      return { ...m.config, metric_id: m.id };
    }
    return normalizeMetric(input, { fields });
  }
  return fail(400, 'Choose a table or a metric');
}
export async function createWidget(scope, input) {
  const kind = String(input.kind ?? '');
  const title = widgetTitle(input.title);
  if (flagFormula() && input.metric_id && kind === 'metric') { // lane D D-A1-082: a formula metric becomes a formula widget
    const m = await readMetric(scope, input.metric_id);
    if (m.config.kind === 'formula') return (await import('./dash-extras.js')).createFormulaWidget(scope, m, title);
  }
  if (input.metric_id && kind === 'metric') input = { ...input, source: (await readMetric(scope, input.metric_id)).config.source };
  const config = await configFor(scope, kind, input);
  return tx(async (db) => {
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= MAX_WIDGETS) fail(409, `Use up to ${MAX_WIDGETS} custom widgets`);
    const r = await db.run('INSERT INTO crm_custom_widgets (workspace_id, project_id, title, kind, config, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, title, kind, JSON.stringify(config), scope.userId ?? null]);
    await activity(db, scope, 'dashboard_widget.created', r.insertId, title);
    return { id: r.insertId, key: widgetKey(r.insertId) };
  });
}
// GHL-014: a copy to tweak without rebuilding. Same settings, a new title ("Sales (copy)"), never shared with the original.
export async function duplicateWidget(scope, input) {
  return tx(async (db) => {
    const w = await readWidget(scope, input.widget_id, db);
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= MAX_WIDGETS) fail(409, `Use up to ${MAX_WIDGETS} custom widgets`);
    const taken = (await db.all('SELECT title FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => r.title);
    const title = copyTitle(w.title, taken);
    const r = await db.run('INSERT INTO crm_custom_widgets (workspace_id, project_id, title, kind, config, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, title, w.kind, JSON.stringify(w.config), scope.userId ?? null]);
    await activity(db, scope, 'dashboard_widget.duplicated', r.insertId, `${w.title} -> ${title}`);
    return { id: r.insertId, key: widgetKey(r.insertId), title };
  });
}
export async function updateWidget(scope, input) {
  return tx(async (db) => {
    const w = await readWidget(scope, input.widget_id, db);
    const title = input.title === undefined ? w.title : widgetTitle(input.title);
    const hasConfig = ['columns', 'limit', 'sort', 'agg', 'field', 'group_by', 'status'].some((k) => input[k] !== undefined);
    let config = w.config;
    if (hasConfig) {
      const info = await sourceInfo(scope, w.config.source);
      const fields = await listFields(scope, info.objectType);
      config = w.kind === 'table' ? normalizeTable({ ...w.config, ...input, source: w.config.source }, { fields }) : normalizeMetric({ ...w.config, ...input, source: w.config.source }, { fields });
    }
    await db.run('UPDATE crm_custom_widgets SET title=?, config=? WHERE id=? AND workspace_id=?', [title, JSON.stringify(config), w.id, scope.workspaceId]);
    await activity(db, scope, 'dashboard_widget.updated', w.id, title);
    return { id: w.id };
  });
}
// Removes the widget and takes its key out of every saved Dashboard layout of the project.
export async function deleteWidget(scope, input) {
  return tx(async (db) => {
    const w = await readWidget(scope, input.widget_id, db);
    await db.run('DELETE FROM crm_custom_widgets WHERE id=? AND workspace_id=? AND project_id=?', [w.id, scope.workspaceId, scope.projectId]);
    for (const l of await db.all('SELECT id, widgets FROM crm_dashboard_layouts WHERE workspace_id=? AND project_id=? FOR UPDATE', [scope.workspaceId, scope.projectId])) {
      const list = parse(l.widgets, []);
      if (Array.isArray(list) && list.includes(w.key)) {
        const next = list.filter((k) => k !== w.key);
        if (next.length) await db.run('UPDATE crm_dashboard_layouts SET widgets=? WHERE id=? AND workspace_id=?', [JSON.stringify(next), l.id, scope.workspaceId]);
        else await db.run('DELETE FROM crm_dashboard_layouts WHERE id=? AND workspace_id=?', [l.id, scope.workspaceId]);
      }
    }
    await activity(db, scope, 'dashboard_widget.deleted', w.id, w.title);
    return { deleted: true };
  });
}

// ---------- saved metrics (GHL-377) ----------
export async function listMetrics(scope) {
  return (await q('SELECT * FROM crm_custom_metrics WHERE workspace_id=? AND project_id=? ORDER BY name', [scope.workspaceId, scope.projectId])).map((r) => ({ id: Number(r.id), name: r.name, config: parse(r.config) }));
}
export async function readMetric(scope, id) {
  const r = await one('SELECT * FROM crm_custom_metrics WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Metric'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Metric not found');
  return { id: Number(r.id), name: r.name, config: parse(r.config) };
}
export async function createMetric(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Metric name' });
  const info = await sourceInfo(scope, String(input.source ?? ''));
  const fields = await listFields(scope, info.objectType);
  const config = normalizeMetric(input, { fields });
  if (flagFormula()) Object.assign(config, (await import('./dash-extras.js')).metricExtras(input, info.source, fields)); // lane D D-A1-082: own filter and comparison value
  return tx(async (db) => {
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_custom_metrics WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= MAX_METRICS) fail(409, `Use up to ${MAX_METRICS} saved metrics`);
    if (await db.get('SELECT id FROM crm_custom_metrics WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, name])) fail(409, 'A metric with that name already exists');
    const r = await db.run('INSERT INTO crm_custom_metrics (workspace_id, project_id, name, config, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, JSON.stringify(config), scope.userId ?? null]);
    await activity(db, scope, 'dashboard_metric.created', r.insertId, name);
    return { id: r.insertId };
  });
}
export async function deleteMetric(scope, input) {
  return tx(async (db) => {
    const m = await db.get('SELECT id, name FROM crm_custom_metrics WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.metric_id, 'Metric'), scope.workspaceId, scope.projectId]);
    if (!m) fail(404, 'Metric not found');
    await db.run('DELETE FROM crm_custom_metrics WHERE id=? AND workspace_id=?', [m.id, scope.workspaceId]);
    await activity(db, scope, 'dashboard_metric.deleted', m.id, m.name);
    return { deleted: true };
  });
}

// ---------- computing a widget ----------
const fmtNum = (v) => (v == null ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const fmtMoney = (v) => (v == null ? '—' : `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

async function valueMap(scope, fieldId) {
  const rows = await q('SELECT record_id, value_text FROM crm_custom_field_values WHERE field_id=? AND workspace_id=? AND project_id=?', [fieldId, scope.workspaceId, scope.projectId]);
  return new Map(rows.map((r) => [Number(r.record_id), r.value_text]));
}
async function baseRows(scope, cfg, extra = { sql: '', args: [] }) {
  const W = scope.workspaceId; const P = scope.projectId;
  const cMine = await contactOwnSql(scope, 'crm_contacts'); const oMine = await dealOwnSql(scope, 'crm_opportunities'); // W1.7 D-A1-129: only-my-records logins
  if (cfg.source === 'contacts') return (await q(`SELECT id, source FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND archived_at IS NULL AND deleted_at IS NULL${cMine.sql}${extra.sql} ORDER BY id LIMIT ?`, [W, P, ...cMine.args, ...extra.args, MAX_ROWS])).map((r) => ({ id: Number(r.id), source: r.source }));
  if (cfg.source === 'opportunities') {
    const args = [W, P]; let st = '';
    if (cfg.status) { st = ' AND status=?'; args.push(cfg.status); }
    return (await q(`SELECT id, status, amount_cents FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL${st}${oMine.sql}${extra.sql} ORDER BY id LIMIT ${MAX_ROWS}`, [...args, ...oMine.args, ...extra.args])).map((r) => ({ id: Number(r.id), status: r.status || 'open', cents: Number(r.amount_cents || 0) }));
  }
  return (await q(`SELECT id FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? AND archived_at IS NULL${extra.sql} ORDER BY id LIMIT ?`, [W, P, typeIdOfObjectType(cfg.source), ...extra.args, MAX_ROWS])).map((r) => ({ id: Number(r.id) }));
}
export async function metricRows(scope, cfg, extra) {
  const info = await sourceInfo(scope, cfg.source);
  const fields = await listFields(scope, info.objectType);
  const byKey = new Map(fields.map((f) => [f.field_key, f]));
  const base = await baseRows(scope, cfg, extra);
  const valueF = cfg.field && cfg.field !== 'amount' ? byKey.get(cfg.field) : null;
  const isUtm = UTM_GROUPS.includes(cfg.group_by);
  const groupF = cfg.group_by && !['source', 'status'].includes(cfg.group_by) && !isUtm ? byKey.get(cfg.group_by) : null;
  if (cfg.field && cfg.field !== 'amount' && !valueF) fail(409, 'The number field of this widget was removed. Edit the widget.');
  if (cfg.group_by && !['source', 'status'].includes(cfg.group_by) && !isUtm && !groupF) fail(409, 'The grouping field of this widget was removed. Edit the widget.');
  const vals = valueF ? await valueMap(scope, valueF.id) : null;
  const grps = groupF ? await valueMap(scope, groupF.id) : null;
  // D-A1-083: the contact's first form submission names the campaign (UTM_GROUPS is the whitelist; the column never comes from input).
  const utm = isUtm ? new Map((await q(`SELECT s.contact_id, s.${cfg.group_by} AS v FROM crm_submissions s WHERE s.workspace_id=? AND s.project_id=? AND s.id IN (SELECT MIN(x.id) FROM crm_submissions x WHERE x.workspace_id=? AND x.project_id=? GROUP BY x.contact_id)`, [scope.workspaceId, scope.projectId, scope.workspaceId, scope.projectId])).map((r) => [Number(r.contact_id), r.v || '(none)'])) : null;
  const rows = base.map((r) => ({
    value: cfg.field === 'amount' ? (r.cents ?? 0) / 100 : vals ? (vals.has(r.id) ? Number(vals.get(r.id)) : null) : null,
    group: cfg.group_by === 'source' ? r.source : cfg.group_by === 'status' ? r.status : utm ? (utm.get(r.id) ?? '(none)') : grps ? (grps.get(r.id) ?? null) : null,
  }));
  return { rows, money: cfg.field === 'amount' || valueF?.field_type === 'currency', fieldLabel: cfg.field === 'amount' ? 'opportunity value' : valueF?.label || '', info };
}
async function metricSection(scope, w, { hide, extra }) {
  const cfg = w.config;
  const { rows, money, fieldLabel, info } = await metricRows(scope, cfg, extra);
  const res = computeMetric(rows, cfg);
  const fmt = (v) => (money ? fmtMoney(v) : fmtNum(v));
  const label = `${AGG_LABEL[cfg.agg]}${fieldLabel ? ` of ${fieldLabel}` : ` of ${info.label.toLowerCase()}`}`;
  if (hide && money) return { kpis: [{ label, value: 'Hidden', sub: 'your role cannot see money' }], tables: [] };
  const sub = `${res.rows} ${info.label.toLowerCase()}${cfg.status ? `, ${cfg.status}` : ''}${cfg.agg !== 'count' && res.value == null ? ', none has a value yet' : ''}${flagFormula() && cfg.filter ? ', with the metric\'s own filter' : ''}`;
  const target = flagFormula() && cfg.target != null ? (await import('./dash-extras.js')).targetKpi(res.value, cfg.target, { isMoney: money }) : null; // lane D D-A1-082
  const tables = res.groups.length ? [{ title: `By ${cfg.group_by === 'source' ? 'source' : cfg.group_by === 'status' ? 'status' : cfg.group_by.replace(/_/g, ' ')}`, columns: [{ key: 'group', label: 'Group' }, { key: 'rows', label: info.label, kind: 'int' }, { key: 'shown', label: AGG_LABEL[cfg.agg], align: 'right' }], rows: res.groups.map((g) => ({ group: g.group, rows: g.rows, shown: fmt(g.value) })) }] : [];
  return { kpis: [{ label, value: fmt(res.value), sub }, ...(target ? [target] : [])], tables };
}

async function tableSection(scope, w, { hide, extra = { sql: '', args: [] } }) {
  const cfg = w.config;
  const info = await sourceInfo(scope, cfg.source);
  const fields = await listFields(scope, info.objectType);
  const byKey = new Map(fields.map((f) => [f.field_key, f]));
  const kind = builtinKind(cfg.source);
  const order = cfg.sort === 'oldest' ? 'id ASC' : cfg.sort === 'name' ? `${kind === 'opportunities' ? 'title' : 'name'} ASC, id ASC` : 'id DESC';
  const W = scope.workspaceId; const P = scope.projectId;
  let rows;
  const cMine = await contactOwnSql(scope, 'crm_contacts'); const oMine = await dealOwnSql(scope, 'crm_opportunities'); // W1.7 D-A1-129
  if (kind === 'contacts') rows = await q(`SELECT id, name, email, phone, company, source, created_at FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND archived_at IS NULL AND deleted_at IS NULL${cMine.sql}${extra.sql} ORDER BY ${order} LIMIT ?`, [W, P, ...cMine.args, ...extra.args, cfg.limit]);
  else if (kind === 'opportunities') rows = await q(`SELECT id, title, status, amount_cents, created_at FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND archived_at IS NULL${oMine.sql}${extra.sql} ORDER BY ${order} LIMIT ?`, [W, P, ...oMine.args, ...extra.args, cfg.limit]);
  else rows = await q(`SELECT id, name, created_at FROM crm_object_records WHERE workspace_id=? AND project_id=? AND type_id=? AND archived_at IS NULL${extra.sql} ORDER BY ${order} LIMIT ?`, [W, P, info.typeId, ...extra.args, cfg.limit]);
  const objectType = info.objectType;
  const cfKeys = cfg.columns.filter((c) => c.startsWith('cf:')).map((c) => c.slice(3));
  const vals = cfKeys.length && rows.length ? await fieldValues(scope, objectType, rows.map((r) => Number(r.id))) : new Map();
  const builtinLabels = Object.fromEntries(TABLE_BUILTIN[kind]);
  const cols = [];
  for (const c of cfg.columns) {
    if (c.startsWith('cf:')) {
      const f = byKey.get(c.slice(3));
      if (!f) continue; // the field was archived: the column drops out instead of breaking the widget
      if (hide && f.field_type === 'currency') continue;
      cols.push({ key: `c_${f.field_key}`, label: f.label, field: f });
    } else {
      if (hide && c === 'amount') continue;
      cols.push({ key: c, label: kind === 'object' && c === 'name' ? (info.nameLabel || builtinLabels[c]) : builtinLabels[c] });
    }
  }
  const out = rows.map((r) => {
    const row = {};
    for (const c of cols) {
      if (c.field) { const v = vals.get(Number(r.id))?.[c.field.field_key]; row[c.key] = v == null ? '' : c.field.field_type === 'checkbox' ? (v === '1' ? 'Yes' : 'No') : v; }
      else if (c.key === 'amount') row[c.key] = fmtMoney(Number(r.amount_cents || 0) / 100);
      else if (c.key === 'created_at') row[c.key] = r.created_at ? new Date(r.created_at).toISOString().slice(0, 10) : '';
      else row[c.key] = r[c.key] ?? '';
    }
    return row;
  });
  return { kpis: [], tables: [{ title: info.label, columns: cols.map(({ key, label }) => ({ key, label })), rows: out, note: out.length ? undefined : `No ${info.label.toLowerCase()} yet.` }] };
}

// { key, title, kpis, tables } for one custom widget key, or null when it is gone.
export async function buildCustomSection(scope, key, { hide = false, filter = null, tokens = {} } = {}) {
  const id = widgetIdOfKey(key);
  if (!id) return null;
  const w = await one('SELECT * FROM crm_custom_widgets WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!w) return null;
  const widget = present(w);
  try {
    // W7.1 GHL-023: custom record types carry no owner, so a login limited to its own records cannot be shown them.
    if (typeIdOfObjectType(widget.config.source) && await crmOwnerOnly(scope) != null) return { key, title: widget.title, kpis: [], tables: [], note: 'These records are not assigned to anyone, so they are hidden for a login limited to its own records.' };
    let extra = { sql: '', args: [] };
    if (filter) { // GHL-013 / D-A1-081: the saved filter group, re-validated against today's fields, compiled with bound values
      const info = await sourceInfo(scope, widget.config.source); const fields = await listFields(scope, info.objectType);
      const group = normalizeFilter(filter, { source: widget.config.source, fields });
      extra = compileFilter(group, { source: widget.config.source, ids: new Map(fields.map((f) => [f.field_key, f.id])), tokens });
    }
    // A widget saved with CRM_DASH_FORMULA_METRICS on (a formula, or a metric with its own filter) is not shown as a different, wrong figure once the flag is off.
    if (!flagFormula() && (widget.kind === 'formula' || (widget.kind === 'metric' && widget.config.filter))) return { key, title: widget.title, ...(widget.kind === 'formula' ? { formula: true } : {}), kpis: [], tables: [], note: 'This metric uses formula metrics or a metric filter, which are switched off.' };
    if (flagFormula() && widget.kind === 'formula') return { key, title: widget.title, formula: true, ...(await (await import('./dash-extras.js')).formulaSection(scope, widget, { hide, tokens })) }; // lane D D-A1-082
    if (flagFormula() && widget.kind === 'metric' && widget.config.filter) extra = (await import('./dash-extras.js')).joinSql(extra, await (await import('./dash-extras.js')).metricFilterSql(scope, widget.config, tokens)); // the metric's own filter AND the dashboard's
    const sec = widget.kind === 'table' ? await tableSection(scope, widget, { hide, extra }) : await metricSection(scope, widget, { hide, extra });
    return { key, title: widget.title, ...sec };
  } catch (e) {
    if (!e.crm) throw e;
    return { key, title: widget.title, kpis: [], tables: [], note: e.message };
  }
}
