// Dashboards and reporting lane (GHL parity lane D, 2026-11-13): the database side of src/crm/dash-extras-rules.js.
//   - D-A1-078 (CRM_DASH_KPI_HISTORY): record what an open-now or custom metric figure showed each day, and the trend against it
//   - D-A1-080 (CRM_DASH_CUSTOM_THEMES): a project's own dashboard themes
//   - D-A1-082 (CRM_DASH_FORMULA_METRICS): formula metrics over saved metrics, per-metric filters and a comparison value
//   - D-A1-088 (CRM_DASH_REFUNDS_COUPONS): refunds and coupons widgets
// Same contract as the other dashboard modules: every query is scoped by workspace and project, every figure comes from this
// project's own rows, money is hidden for a login without money.view, and assigned-only logins see only their own records.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { contactOwnSql, crmOwnerOnly } from '../field/job-access.js';
import { normalizeFilter, compileFilter } from './dashboard-rules.js';
import { widgetIdOfKey, widgetKey, typeIdOfObjectType } from './object-rules.js';
import * as X from './dash-extras-rules.js';

const n = (v) => Number(v || 0);
const NO_DATA = 'No data in this window.';
const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dollars = (v) => `$${Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtNum = (v) => Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });
const dayOf = (d) => new Date(d).toISOString().slice(0, 10);

// ---------- D-A1-078: recorded daily values ----------
// sections: the built dashboard sections ({ key, kpis }); look: Map key -> widget settings. `record` = this render may write
// today's values (a signed-in viewer on an unfiltered view that sees every record, every pipeline and money); the badge is shown
// on the same condition, since the recorded values are unfiltered ones. A later render the same day replaces the day's value, so
// a past day holds the last value the dashboard showed that day.
// A row belongs to one date range (the range is part of its key: a 6 month "New contacts" is not a 1 month one) and, on a named
// dashboard, a custom metric widget's rows belong to the viewer (its filter may read {{user.*}}); a figure that is the viewer's
// own (unread conversations) is never recorded. A custom date range is not recorded: its days do not say which days they were.
export async function applyKpiHistory(scope, { dashId, ownerUserId, sections, look, win, now = Date.now() }) {
  if (!config.crm.dashKpiHistory || win.custom) return;
  const today = dayOf(now);
  const eligible = sections.filter((s) => X.historyEligible(s.key, !!widgetIdOfKey(s.key)) && s.kpis?.length);
  if (!eligible.length) return;
  const tag = `@${Number(win.days) || 0}`;
  const keyOf = (s) => `${String(s.key).slice(0, 40 - tag.length)}${tag}`;
  const viewer = Number(scope.userId) || 0;
  const shared = Number(ownerUserId) || 0;
  const ownerOf = (s) => (widgetIdOfKey(s.key) && !shared ? viewer : shared); // eslint-disable-line no-nested-ternary
  const vals = [];
  for (const s of eligible) for (const v of X.historyValues(s.kpis)) vals.push([scope.workspaceId, scope.projectId, Number(dashId) || 0, ownerOf(s), keyOf(s), v.label, today, v.value]);
  if (vals.length) await q(`INSERT INTO crm_dashboard_kpi_history (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, label, day, value) VALUES ${vals.map(() => '(?,?,?,?,?,?,?,?)').join(',')} ON DUPLICATE KEY UPDATE value=VALUES(value)`, vals.flat());
  const wanted = eligible.filter((s) => { const g = look.get(s.key)?.trend_good; return g && g !== 'none'; });
  if (!wanted.length) return;
  const sinceDay = dayOf(win.from.getTime());
  const rows = await q(`SELECT widget_key, owner_user_id, label, DATE_FORMAT(day, '%Y-%m-%d') AS day, value FROM crm_dashboard_kpi_history
    WHERE workspace_id=? AND project_id=? AND dashboard_id=? AND owner_user_id IN (?,?) AND day>=? AND day<? AND widget_key IN (${wanted.map(() => '?').join(',')}) ORDER BY day LIMIT 20000`,
  [scope.workspaceId, scope.projectId, Number(dashId) || 0, shared, viewer, sinceDay, today, ...wanted.map(keyOf)]);
  for (const s of wanted) s.kpis = X.historyTrends(s.kpis, rows.filter((r) => r.widget_key === keyOf(s) && Number(r.owner_user_id) === ownerOf(s)), look.get(s.key).trend_good, { sinceDay, today });
}

// ---------- D-A1-080: custom themes ----------
export async function listThemes(scope) {
  if (!config.crm.dashCustomThemes) return [];
  const rows = await q('SELECT id, name, accent, soft FROM crm_dashboard_themes WHERE workspace_id=? AND project_id=? ORDER BY name, id LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.filter((r) => X.isHex(r.accent) && X.isHex(r.soft)).map((r) => ({ id: Number(r.id), key: X.themeKey(r.id), name: r.name, accent: r.accent, soft: r.soft }));
}
export async function themeKeys(scope) { return (await listThemes(scope)).map((t) => t.key); }
export async function createTheme(scope, input) {
  if (!config.crm.dashCustomThemes) fail(404, 'Custom themes are not switched on');
  const t = X.normalizeTheme(input);
  return tx(async (db) => {
    if (n((await db.get('SELECT COUNT(*) AS n FROM crm_dashboard_themes WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= X.MAX_THEMES) fail(409, `Use up to ${X.MAX_THEMES} themes`);
    if (await db.get('SELECT id FROM crm_dashboard_themes WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, t.name])) fail(409, 'A theme with that name already exists');
    const r = await db.run('INSERT INTO crm_dashboard_themes (workspace_id, project_id, name, accent, soft, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, t.name, t.accent, t.soft, scope.userId ?? null]);
    await activity(db, scope, 'dashboard_theme.created', r.insertId, t.name);
    return { id: Number(r.insertId), key: X.themeKey(r.insertId), ...t };
  });
}
// The theme row goes; a widget or dashboard that picked it simply shows without a theme (its setting is left as it is).
export async function deleteTheme(scope, id) {
  if (!config.crm.dashCustomThemes) fail(404, 'Custom themes are not switched on');
  const t = await one('SELECT id, name FROM crm_dashboard_themes WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Theme'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Theme not found');
  await tx(async (db) => {
    await db.run('DELETE FROM crm_dashboard_themes WHERE id=? AND workspace_id=? AND project_id=?', [t.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'dashboard_theme.deleted', t.id, t.name);
  });
  return { deleted: true };
}

// ---------- D-A1-082: per-metric filter, comparison value, formula metrics ----------
// The filter and comparison value a saved metric may carry, from the builder form (filter_op, filter_col_N, filter_cop_N,
// filter_val_N, or a filter_json box; target). fields: the source's custom fields.
export function metricExtras(input, source, fields) {
  const out = {};
  const json = String(input.filter_json ?? '').trim();
  let raw = json || null;
  if (!raw) {
    const items = [];
    for (let i = 1; i <= X.FILTER_ROWS; i++) {
      const col = String(input[`filter_col_${i}`] ?? '');
      if (col) items.push({ col, op: String(input[`filter_cop_${i}`] ?? ''), value: String(input[`filter_val_${i}`] ?? '') });
    }
    if (items.length) raw = { op: input.filter_op === 'or' ? 'or' : 'and', items };
  }
  const f = raw ? normalizeFilter(raw, { source, fields }) : null;
  if (f) out.filter = f;
  const target = X.normalizeTarget(input.target);
  if (target != null) out.target = target;
  return out;
}
// ' AND (...)' for a metric's own filter, compiled against today's fields with bound values.
export async function metricFilterSql(scope, cfg, tokens = {}) {
  if (!config.crm.dashFormulaMetrics || !cfg?.filter) return { sql: '', args: [] };
  const cw = await import('./custom-widgets.js');
  const info = await cw.sourceInfo(scope, cfg.source);
  const fields = await (await import('./depth.js')).listFields(scope, info.objectType);
  const group = normalizeFilter(cfg.filter, { source: cfg.source, fields });
  return compileFilter(group, { source: cfg.source, ids: new Map(fields.map((f) => [f.field_key, f.id])), tokens });
}
export const joinSql = (a, b) => ({ sql: `${a?.sql || ''}${b?.sql || ''}`, args: [...(a?.args || []), ...(b?.args || [])] });

export async function createFormulaMetric(scope, input) {
  if (!config.crm.dashFormulaMetrics) fail(404, 'Formula metrics are not switched on');
  const name = str(input.name, { max: 80, min: 1, label: 'Metric name' });
  const cw = await import('./custom-widgets.js');
  const cfg = X.normalizeFormula(input, await cw.listMetrics(scope));
  return tx(async (db) => {
    if (n((await db.get('SELECT COUNT(*) AS n FROM crm_custom_metrics WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 40) fail(409, 'Use up to 40 saved metrics');
    if (await db.get('SELECT id FROM crm_custom_metrics WHERE workspace_id=? AND project_id=? AND name=?', [scope.workspaceId, scope.projectId, name])) fail(409, 'A metric with that name already exists');
    const r = await db.run('INSERT INTO crm_custom_metrics (workspace_id, project_id, name, config, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, JSON.stringify(cfg), scope.userId ?? null]);
    await activity(db, scope, 'dashboard_metric.created', r.insertId, `${name} = ${cfg.formula}`);
    return { id: Number(r.insertId) };
  });
}
// "Show as widget" on a formula metric: the widget names the metric and reads it at every render, so a change shows at once.
export async function createFormulaWidget(scope, metric, title) {
  return tx(async (db) => {
    if (n((await db.get('SELECT COUNT(*) AS n FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n) >= 40) fail(409, 'Use up to 40 custom widgets');
    const r = await db.run('INSERT INTO crm_custom_widgets (workspace_id, project_id, title, kind, config, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, String(title || metric.name).slice(0, 80), 'formula', JSON.stringify({ metric_id: metric.id }), scope.userId ?? null]);
    await activity(db, scope, 'dashboard_widget.created', r.insertId, metric.name);
    return { id: r.insertId, key: widgetKey(r.insertId) };
  });
}
// The value of one saved (non-formula) metric, with its own filter: { value, money, label }.
async function metricValue(scope, m, tokens) {
  const cw = await import('./custom-widgets.js');
  const { computeMetric } = await import('./object-rules.js');
  const extra = await metricFilterSql(scope, m.config, tokens);
  const { rows, money: isMoney } = await cw.metricRows(scope, m.config, extra);
  return { value: computeMetric(rows, m.config).value, money: isMoney };
}
const formatAs = (format, v) => (v == null ? '—' : format === 'percent' ? `${fmtNum(v)}%` : format === 'money' ? dollars(v) : fmtNum(v));
// The widget section of a formula widget: the result, what it is made of, and how it stands against its comparison value.
export async function formulaSection(scope, widget, { hide = false, tokens = {} } = {}) {
  if (!config.crm.dashFormulaMetrics) return { kpis: [], tables: [], note: 'Formula metrics are switched off.' };
  const cw = await import('./custom-widgets.js');
  let m;
  try { m = await cw.readMetric(scope, widget.config.metric_id); } catch (e) { if (!e.crm) throw e; return { kpis: [], tables: [], note: 'The formula metric of this widget was deleted.' }; }
  if (m.config.kind !== 'formula') return { kpis: [], tables: [], note: 'This widget does not name a formula metric.' };
  const values = {}; const parts = []; let anyMoney = m.config.format === 'money';
  for (const [v, id] of Object.entries(m.config.vars || {})) {
    let part;
    try { part = await cw.readMetric(scope, id); } catch (e) { if (!e.crm) throw e; return { kpis: [], tables: [], note: `The metric used for ${v} was deleted. Save the formula again.` }; }
    // custom record types carry no owner: a login limited to its own records cannot be shown them, in a formula either (W7.1 GHL-023)
    if (typeIdOfObjectType(part.config?.source) && await crmOwnerOnly(scope) != null) return { kpis: [], tables: [], note: 'These records are not assigned to anyone, so they are hidden for a login limited to its own records.' };
    const r = await metricValue(scope, part, tokens);
    if (r.money) anyMoney = true;
    values[v] = r.value;
    parts.push({ letter: v, metric: part.name, value: r.value == null ? '—' : r.money ? (hide ? 'Hidden' : dollars(r.value)) : fmtNum(r.value) });
  }
  const label = m.name;
  if (hide && anyMoney) return { kpis: [{ label, value: 'Hidden', sub: 'your role cannot see money' }], tables: [{ title: 'Made of', columns: [{ key: 'letter', label: 'Letter' }, { key: 'metric', label: 'Saved metric' }], rows: parts.map(({ letter, metric }) => ({ letter, metric })) }] };
  const value = X.evalFormula(X.parseFormula(m.config.formula, Object.keys(m.config.vars || {})), values);
  const kpis = [{ label, value: formatAs(m.config.format, value), sub: `${m.config.formula}${value == null ? '; a metric has no value yet or the formula divides by zero' : ''}` }];
  const cmp = X.compareToTarget(value, m.config.target);
  if (cmp) kpis.push({ label: 'Against the comparison value', value: cmp.pct == null ? '—' : `${cmp.pct}%`, sub: `${formatAs(m.config.format, value)} of ${formatAs(m.config.format, m.config.target)}, ${cmp.reached ? 'reached' : 'not reached yet'}` });
  return { kpis, tables: [{ title: 'Made of', columns: [{ key: 'letter', label: 'Letter' }, { key: 'metric', label: 'Saved metric' }, { key: 'value', label: 'Value', align: 'right' }], rows: parts }] };
}
// The comparison-value figure of a plain saved-metric widget (value and target in the metric's own unit).
export function targetKpi(value, target, { isMoney = false } = {}) {
  const cmp = X.compareToTarget(value, target);
  if (!cmp) return null;
  const f = (v) => (isMoney ? dollars(v) : fmtNum(v));
  return { label: 'Against the comparison value', value: cmp.pct == null ? '—' : `${cmp.pct}%`, sub: `${f(value)} of ${f(target)}, ${cmp.reached ? 'reached' : 'not reached yet'}` };
}

// ---------- D-A1-088: refunds and coupons ----------
const winArgs = (col, win) => { const args = [win.from]; let sql = ` AND ${col}>=?`; if (win.to) { sql += ` AND ${col}<=?`; args.push(win.to); } return { sql, args }; };
const dayWin = (col, win) => { const args = [dayOf(win.from)]; let sql = ` AND ${col}>=?`; if (win.to) { sql += ` AND ${col}<=?`; args.push(dayOf(win.to)); } return { sql, args }; };
// ' AND <col> IN (this login's contacts)' for an assigned-only login; '' otherwise. `col` is a literal from this file.
async function ownContacts(scope, col) {
  const mine = await contactOwnSql(scope, 'oc');
  if (!mine.sql) return { sql: '', args: [] };
  return { sql: ` AND ${col} IN (SELECT oc.id FROM crm_contacts oc WHERE oc.workspace_id=? AND oc.project_id=?${mine.sql})`, args: [scope.workspaceId, scope.projectId, ...mine.args] };
}
// Online refunds (done, waiting, failed) by when they were asked for, and reversed manual payments by the day they were entered.
export async function buildRefundsSection(scope, win, { hide = false } = {}) {
  const W = scope.workspaceId; const P = scope.projectId;
  const mineT = await ownContacts(scope, 't.contact_id');
  const mineD = await ownContacts(scope, 'd.contact_id');
  const w = winArgs('r.created_at', win);
  const base = `FROM crm_pay_refunds r JOIN crm_pay_transactions t ON t.id=r.transaction_id AND t.workspace_id=r.workspace_id AND t.project_id=r.project_id WHERE r.workspace_id=? AND r.project_id=?${w.sql}${mineT.sql}`;
  const byStatus = await q(`SELECT r.status, COUNT(*) AS n, COALESCE(SUM(r.amount_cents),0) AS cents ${base} GROUP BY r.status`, [W, P, ...w.args, ...mineT.args]);
  const st = Object.fromEntries(byStatus.map((r) => [r.status, { n: n(r.n), cents: n(r.cents) }]));
  const reasons = await q(`SELECT CASE WHEN r.reason='' THEN 'No reason recorded' ELSE r.reason END AS reason, COUNT(*) AS n, COALESCE(SUM(r.amount_cents),0) AS cents ${base} AND r.status='done' GROUP BY reason ORDER BY n DESC, reason LIMIT 20`, [W, P, ...w.args, ...mineT.args]);
  const dw = dayWin('p.received_on', win);
  const rev = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(-p.amount_cents),0) AS cents FROM crm_manual_payments p JOIN crm_documents d ON d.id=p.document_id AND d.workspace_id=p.workspace_id AND d.project_id=p.project_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.reversal_of IS NOT NULL${dw.sql}${mineD.sql}`, [W, P, ...dw.args, ...mineD.args]);
  const done = st.done || { n: 0, cents: 0 };
  const kpis = [
    { label: 'Refunds made', value: done.n, ...(hide ? {} : { sub: `${money(done.cents)} refunded` }) },
    { label: 'Refunds waiting', value: (st.pending || { n: 0 }).n },
    { label: 'Refunds that failed', value: (st.failed || { n: 0 }).n },
    { label: 'Payments reversed', value: n(rev?.n), ...(hide ? {} : { sub: `${money(rev?.cents)} taken back from recorded payments` }) },
  ];
  const cols = [{ key: 'reason', label: 'Reason' }, { key: 'refunds', label: 'Refunds', kind: 'int' }, ...(hide ? [] : [{ key: 'value', label: 'Refunded', align: 'right' }])];
  const rows = reasons.map((r) => (hide ? { reason: r.reason, refunds: n(r.n) } : { reason: r.reason, refunds: n(r.n), value: money(r.cents) }));
  const any = byStatus.length || n(rev?.n);
  return { kpis, tables: [{ title: 'Refunds made, by reason', columns: cols, rows, note: rows.length ? undefined : NO_DATA }], ...(any ? {} : { note: NO_DATA }) };
}
// Coupon uses on issued invoices in the window (a coupon taken off again does not count) and the discount they gave.
export async function buildCouponsSection(scope, win, { hide = false } = {}) {
  const W = scope.workspaceId; const P = scope.projectId;
  const mine = await ownContacts(scope, 'rd.contact_id');
  const w = winArgs('rd.created_at', win);
  const rows = await q(`SELECT c.id, c.code, c.name, COUNT(rd.id) AS uses, COALESCE(SUM(d.coupon_discount_cents),0) AS cents
    FROM crm_coupon_redemptions rd JOIN crm_coupons c ON c.id=rd.coupon_id AND c.workspace_id=rd.workspace_id AND c.project_id=rd.project_id
    JOIN crm_documents d ON d.id=rd.document_id AND d.workspace_id=rd.workspace_id AND d.project_id=rd.project_id AND d.kind='invoice' AND d.status IN ('issued','partial','paid')
    WHERE rd.workspace_id=? AND rd.project_id=? AND rd.released_at IS NULL${w.sql}${mine.sql} GROUP BY c.id, c.code, c.name ORDER BY uses DESC, c.code LIMIT 50`, [W, P, ...w.args, ...mine.args]);
  const active = await one('SELECT COUNT(*) AS n FROM crm_coupons WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND (starts_on IS NULL OR starts_on<=CURRENT_DATE) AND (ends_on IS NULL OR ends_on>=CURRENT_DATE)', [W, P]);
  const uses = rows.reduce((t, r) => t + n(r.uses), 0);
  const cents = rows.reduce((t, r) => t + n(r.cents), 0);
  const kpis = [
    { label: 'Coupon uses', value: uses, sub: 'on issued invoices' },
    ...(hide ? [] : [{ label: 'Discount given', value: money(cents) }]),
    { label: 'Active coupons', value: n(active?.n), sub: 'today', noTrend: true }, // open-now: the period before has no different value
  ];
  const cols = [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Coupon' }, { key: 'uses', label: 'Uses', kind: 'int' }, ...(hide ? [] : [{ key: 'value', label: 'Discount given', align: 'right' }])];
  return { kpis, tables: [{ title: 'Coupons used', columns: cols, rows: rows.map((r) => (hide ? { code: r.code, name: r.name, uses: n(r.uses) } : { code: r.code, name: r.name, uses: n(r.uses), value: money(r.cents) })), note: rows.length ? undefined : NO_DATA }] };
}
