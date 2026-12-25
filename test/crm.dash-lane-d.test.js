// GHL parity lane D (dashboards and reporting), database: every lane D flag is ON for this file (set before the app loads, since the
// widget catalogue and the snapshot sections read the flags at start-up). test/crm.dash-lane-d-off.test.js covers the flags off.
// Pure rules: test/crm.dash-lane-d.pure.test.js.
for (const k of ['CRM_DASH_FILTER_BUILDER', 'CRM_DASH_KPI_HISTORY', 'CRM_DASH_CUSTOM_THEMES', 'CRM_DASH_FORMULA_METRICS', 'CRM_DASH_REFUNDS_COUPONS', 'CRM_DASH_RESIZE', 'CRM_DASH_COPY', 'CRM_STAGE_MOVE_LOG', 'CRM_AGENCY_ROLLUP_TOTALS', 'CRM_SITE_GEO_DRILL']) process.env[k] = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const store = await import('../src/crm/store.js');
const snaps = await import('../src/agency/snapshots.js');
const core = await import('../src/agency/core.js');
const A = await import('../src/sites/analytics.js');
const pw = await import('../src/crm/pipelines-w13.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '', pid = projectId) => `/crm/${tool}?format=json&project=${pid}${extra}`;
  const read = async (tool, extra = '', browser = b) => { const r = await browser.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const post = (tool, payload, browser = b, pid = projectId) => browser.post(url(tool, '', pid), payload);
  const must = async (tool, payload, browser = b) => { const r = await post(tool, payload, browser); assert.equal(r.statusCode, 200, `${r.headers.location || ""} ${r.body}`); return r.json().result; };
  const asRole = async (role, mail, perms = null) => {
    const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, mail, mail.split('@')[0], hashPassword('longenough123'), role])).insertId);
    if (perms) { const r = await team.createRole({ workspaceId, projectId, userId }, { name: `R ${mail}`, permissions: perms }); await team.setUserRole({ workspaceId, projectId, userId }, { user_id: id, role_id: r.id }); }
    return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, workspaceId)}` }) };
  };
  const section = async (key, extra = '', browser = b) => (await read('dashboard', extra, browser)).extra.sections.find((s) => s.key === key);
  return { workspaceId, userId, projectId, b, url, read, post, must, asRole, section, scope: { workspaceId, projectId, userId } };
}
const contact = async (t, name, owner = null) => Number((await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source, owner_id) VALUES (?,?,?,'manual',?)", [t.workspaceId, t.projectId, name, owner])).insertId);
async function pipeline(t, names = ['New', 'Quoted', 'Won']) {
  const p = Number((await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Sales'])).insertId);
  const ids = [];
  for (const [i, n] of names.entries()) ids.push(Number((await q('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,?)', [t.workspaceId, p, n, i, n === 'Won' ? 'won' : 'open'])).insertId));
  return { pipelineId: p, stages: ids };
}
const deal = async (t, contactId, stageId, cents = 10000) => Number((await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, amount_cents, status) VALUES (?,?,?,?,?,?,'open')", [t.workspaceId, t.projectId, contactId, stageId, 'Roof', cents])).insertId);
const kpi = (sec, label) => sec.kpis.find((k) => k.label === label);
async function metricWidget(t, input) {
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', title: input.title || 'M', source: 'contacts', agg: 'count', ...input });
  return `cw_${(await q('SELECT MAX(id) AS id FROM crm_custom_widgets WHERE workspace_id=?', [t.workspaceId]))[0].id}`;
}

test('GHL-013: column and line charts are accepted and drawn; the point-and-click rows set and clear a widget filter', async () => {
  const t = await tenant('ld-chart@example.com');
  await contact(t, 'Ann'); await contact(t, 'Bob');
  await q("UPDATE crm_contacts SET source='Google' WHERE workspace_id=? AND name='Ann'", [t.workspaceId]);
  const key = await metricWidget(t, { title: 'By source', group_by: 'source' });
  await t.must('dashboard', { action: 'add-widget', widget: key });
  await t.must('dashboards', { action: 'save-widget-settings', widget: key, chart: 'line' });
  let sec = await t.section(key);
  assert.equal(sec.chart.type, 'line');
  assert.match(sec.chart.polyline, /^[\d., ]+$/, 'numbers only');
  await t.must('dashboards', { action: 'save-widget-settings', widget: key, chart: 'column' });
  assert.equal((await t.section(key)).chart.type, 'column');
  assert.equal((await t.post('dashboards', { action: 'save-widget-settings', widget: key, chart: 'pie' })).statusCode, 400);
  // the rows: source is Google
  await t.must('dashboards', { action: 'save-widget-settings', widget: key, filter_rows: '1', filter_op: 'and', filter_col_1: 'source', filter_cop_1: 'eq', filter_val_1: 'Google' });
  const vm = await t.read('dashboard');
  assert.ok(vm.extra.filterCols[key].some((c) => c.key === 'source'));
  assert.deepEqual(vm.extra.filterRows[key].rows, [{ col: 'source', op: 'eq', value: 'Google' }]);
  sec = vm.extra.sections.find((s) => s.key === key);
  assert.equal(kpi(sec, 'Count of contacts').value, '1');
  // all rows emptied: the filter is cleared
  await t.must('dashboards', { action: 'save-widget-settings', widget: key, filter_rows: '1', filter_col_1: '' });
  assert.equal(kpi(await t.section(key), 'Count of contacts').value, '2');
  // a bad row is refused with the reason
  const bad = await t.post('dashboards', { action: 'save-widget-settings', widget: key, filter_rows: '1', filter_col_1: 'created_at', filter_cop_1: 'gt', filter_val_1: 'yesterday' });
  assert.equal(bad.statusCode, 400);
  const html = (await t.b.get(`/crm/dashboard?project=${t.projectId}`)).body;
  assert.match(html, /data-filter-row/);
  assert.match(html, /data-can-resize="1"/, 'D-A1-096: the resize handle is on');
  assert.match(html, /data-resize/);
});

test('D-A1-078: an open-now figure shows a trend against the value recorded on an earlier day; filtered views neither record nor compare', async () => {
  const t = await tenant('ld-hist@example.com');
  await t.must('dashboard', { action: 'add-widget', widget: 'tasks' });
  await q('INSERT INTO crm_tasks (workspace_id, project_id, title, due_at) VALUES (?,?,?,DATE_SUB(NOW(), INTERVAL 1 DAY)), (?,?,?,NULL)', [t.workspaceId, t.projectId, 'Call back', t.workspaceId, t.projectId, 'Quote']);
  await t.must('dashboards', { action: 'save-widget-settings', widget: 'tasks', trend_good: 'down' });
  const earlier = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
  await q('INSERT INTO crm_dashboard_kpi_history (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, label, day, value) VALUES (?,?,0,?,?,?,?,?)', [t.workspaceId, t.projectId, t.userId, 'tasks@182', 'Open tasks', earlier, 4]); // the date range (6 months = 182 days) is part of the key
  const sec = await t.section('tasks');
  const open = kpi(sec, 'Open tasks');
  assert.equal(open.value, 2);
  assert.equal(open.trend.dir, 'down'); assert.equal(open.trend.pct, -50); assert.equal(open.trend.tone, 'good'); assert.equal(open.trend.since, earlier);
  assert.match(open.trend.label, new RegExp(`since ${earlier}`));
  const today = new Date().toISOString().slice(0, 10);
  const rec = await q("SELECT label, value FROM crm_dashboard_kpi_history WHERE workspace_id=? AND day=? AND widget_key='tasks@182' ORDER BY label", [t.workspaceId, today]);
  assert.ok(rec.some((r) => r.label === 'Open tasks' && Number(r.value) === 2), 'today recorded');
  // a filtered view: no badge, nothing more recorded
  await q('DELETE FROM crm_dashboard_kpi_history WHERE workspace_id=? AND day=?', [t.workspaceId, today]);
  const filtered = await t.section('tasks', '&qsource=Google');
  assert.equal(kpi(filtered, 'Open tasks').trend, undefined);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboard_kpi_history WHERE workspace_id=? AND day=?', [t.workspaceId, today]))[0].n), 0);
  // another workspace never sees these rows
  const other = await tenant('ld-hist2@example.com');
  await other.must('dashboard', { action: 'add-widget', widget: 'tasks' });
  await other.must('dashboards', { action: 'save-widget-settings', widget: 'tasks', trend_good: 'down' });
  assert.equal(kpi(await other.section('tasks'), 'Open tasks').trend, undefined);
});

test('D-A1-080: an owner makes a theme and picks it; a dark background, a member and another project\'s theme are refused', async () => {
  const t = await tenant('ld-theme@example.com');
  assert.equal((await t.post('dashboards', { action: 'create-theme', name: 'Night', accent: '#1d5fd8', soft: '#222222' })).statusCode, 400);
  const made = await t.must('dashboards', { action: 'create-theme', name: 'Brand', accent: '#0F766E', soft: '#ecfdf5' });
  assert.equal(made.key, `c${made.id}`);
  assert.equal(made.accent, '#0f766e');
  const member = await t.asRole('member', 'ld-theme-m@example.com');
  assert.equal((await t.post('dashboards', { action: 'create-theme', name: 'X', accent: '#1d5fd8', soft: '#ffffff' }, member.b)).statusCode, 403);
  await t.must('dashboards', { action: 'save-widget-settings', widget: 'key_numbers', theme: made.key });
  await t.must('dashboards', { action: 'save-dashboard-settings', theme: made.key });
  const html = (await t.b.get(`/crm/dashboard?project=${t.projectId}`)).body;
  assert.match(html, /style="--accent:#0f766e;--accent-soft:#ecfdf5"/);
  const vm = await t.read('dashboard');
  assert.equal(vm.extra.themeList[0].name, 'Brand');
  // another project of the same workspace cannot pick it
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Two', 'two.example'])).insertId);
  const r = await t.post('dashboards', { action: 'save-dashboard-settings', theme: made.key }, t.b, p2);
  assert.equal(r.statusCode, 400);
  await t.must('dashboards', { action: 'delete-theme', theme_id: made.id });
  assert.equal((await t.read('dashboard')).extra.themeList.length, 0);
});

test('D-A1-082: a saved metric with its own filter and comparison value; a formula over two metrics shows its result', async () => {
  const t = await tenant('ld-formula@example.com');
  const c = await contact(t, 'Ann'); await contact(t, 'Bob'); await contact(t, 'Cy');
  await q("UPDATE crm_contacts SET source='Google' WHERE workspace_id=? AND name IN ('Ann','Bob')", [t.workspaceId]);
  assert.ok(c);
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'All contacts', source: 'contacts', agg: 'count' });
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'Google contacts', source: 'contacts', agg: 'count', filter_op: 'and', filter_col_1: 'source', filter_cop_1: 'eq', filter_val_1: 'Google', target: '4' });
  const metrics = await q('SELECT id, name, config FROM crm_custom_metrics WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  const [all, google] = metrics.map((m) => ({ id: Number(m.id), config: JSON.parse(m.config) }));
  assert.deepEqual(google.config.filter, { op: 'and', items: [{ col: 'source', op: 'eq', value: 'Google' }] });
  assert.equal(google.config.target, 4);
  // the metric as a widget: its own filter applies, and the comparison value shows
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', metric_id: google.id, title: 'Google' });
  const gKey = `cw_${(await q('SELECT MAX(id) AS id FROM crm_custom_widgets WHERE workspace_id=?', [t.workspaceId]))[0].id}`;
  await t.must('dashboard', { action: 'add-widget', widget: gKey });
  let sec = await t.section(gKey);
  assert.equal(sec.kpis[0].value, '2');
  assert.equal(kpi(sec, 'Against the comparison value').value, '50%');
  // a formula
  assert.equal((await t.post('dashboard-widgets', { action: 'save-formula', name: 'Bad', formula: 'A +', var_A: all.id })).statusCode, 400);
  await t.must('dashboard-widgets', { action: 'save-formula', name: 'Google share', formula: 'B / A * 100', var_A: all.id, var_B: google.id, show_as: 'percent', target: '50' });
  const f = (await q("SELECT id FROM crm_custom_metrics WHERE workspace_id=? AND name='Google share'", [t.workspaceId]))[0];
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', metric_id: f.id, title: 'Share' });
  const fw = (await q("SELECT id, kind FROM crm_custom_widgets WHERE workspace_id=? AND title='Share'", [t.workspaceId]))[0];
  assert.equal(fw.kind, 'formula');
  await t.must('dashboard', { action: 'add-widget', widget: `cw_${fw.id}` });
  sec = await t.section(`cw_${fw.id}`);
  assert.equal(sec.kpis[0].value, '66.67%');
  assert.equal(kpi(sec, 'Against the comparison value').value, '133.3%');
  assert.deepEqual(sec.tables[0].rows.map((r) => r.metric), ['All contacts', 'Google contacts']);
  const page = (await t.b.get(`/crm/dashboard-widgets?project=${t.projectId}&source=contacts`)).body;
  assert.match(page, /Formula metric/); assert.match(page, /name="show_as"/); assert.match(page, /name="filter_col_1"/); assert.match(page, /B \/ A \* 100 \(formula, compared with 50\)/);
  // a formula cannot use another formula
  assert.equal((await t.post('dashboard-widgets', { action: 'save-formula', name: 'Nested', formula: 'A', var_A: f.id })).statusCode, 400);
  // a deleted part says so instead of guessing
  await t.must('dashboard-widgets', { action: 'delete-metric', metric_id: all.id });
  assert.match((await t.section(`cw_${fw.id}`)).note, /was deleted/);
});

test('D-A1-082: a formula over money is hidden from a login without money.view', async () => {
  const t = await tenant('ld-formula-money@example.com');
  const { stages } = await pipeline(t);
  const c = await contact(t, 'Ann');
  await deal(t, c, stages[0], 25000); await deal(t, c, stages[1], 15000);
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'Pipeline', source: 'opportunities', agg: 'sum', field: 'amount' });
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'Deals', source: 'opportunities', agg: 'count' });
  const [m1, m2] = (await q('SELECT id FROM crm_custom_metrics WHERE workspace_id=? ORDER BY id', [t.workspaceId])).map((r) => Number(r.id));
  await t.must('dashboard-widgets', { action: 'save-formula', name: 'Average deal', formula: 'A / B', var_A: m1, var_B: m2, show_as: 'money' });
  const f = (await q("SELECT id FROM crm_custom_metrics WHERE name='Average deal' AND workspace_id=?", [t.workspaceId]))[0].id;
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', metric_id: f, title: 'Avg' });
  const key = `cw_${(await q("SELECT id FROM crm_custom_widgets WHERE title='Avg' AND workspace_id=?", [t.workspaceId]))[0].id}`;
  await t.must('dashboard', { action: 'add-widget', widget: key });
  assert.equal((await t.section(key)).kpis[0].value, '$200.00');
  const viewer = await t.asRole('member', 'ld-nomoney@example.com', ['jobs.view']);
  await t.must('dashboard', { action: 'add-widget', widget: key }, viewer.b);
  const sec = await t.section(key, '', viewer.b);
  assert.equal(sec.kpis[0].value, 'Hidden');
  assert.doesNotMatch(JSON.stringify(sec), /\$/);
});

test('D-A1-088: refunds and coupons widgets count stored rows; money is hidden without money.view', async () => {
  const t = await tenant('ld-refund@example.com');
  const c = await contact(t, 'Ann');
  const doc = Number((await q("INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, subtotal_cents, paid_cents, issue_date, public_token, coupon_discount_cents) VALUES (?,?,'invoice',?,'issued',?,10000,10000,0,CURDATE(),?,1500)", [t.workspaceId, t.projectId, 'INV-1', c, randomBytes(16).toString('hex')])).insertId);
  const tx1 = Number((await q("INSERT INTO crm_pay_transactions (workspace_id, project_id, contact_id, document_id, provider, idem_key, amount_cents, status) VALUES (?,?,?,?,'stripe',?,10000,'succeeded')", [t.workspaceId, t.projectId, c, doc, randomUUID()])).insertId);
  await q("INSERT INTO crm_pay_refunds (workspace_id, project_id, transaction_id, amount_cents, reason, status, request_key) VALUES (?,?,?,?,?,?,?), (?,?,?,?,?,?,?), (?,?,?,?,?,?,?)",
    [t.workspaceId, t.projectId, tx1, 2500, 'Damaged', 'done', randomUUID(), t.workspaceId, t.projectId, tx1, 1000, '', 'pending', randomUUID(), t.workspaceId, t.projectId, tx1, 500, '', 'failed', randomUUID()]);
  const pay = Number((await q("INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, received_on, request_key) VALUES (?,?,?,4000,'cash',CURDATE(),?)", [t.workspaceId, t.projectId, doc, randomUUID()])).insertId);
  await q("INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, received_on, request_key, reversal_of) VALUES (?,?,?,-4000,'cash',CURDATE(),?,?)", [t.workspaceId, t.projectId, doc, randomUUID(), pay]);
  const cp = Number((await q("INSERT INTO crm_coupons (workspace_id, project_id, name, code, kind, amount_cents) VALUES (?,?,'Spring','SPRING','fixed',1500)", [t.workspaceId, t.projectId])).insertId);
  await q('INSERT INTO crm_coupon_redemptions (workspace_id, project_id, coupon_id, document_id, contact_id) VALUES (?,?,?,?,?)', [t.workspaceId, t.projectId, cp, doc, c]);
  await q('INSERT INTO crm_coupon_redemptions (workspace_id, project_id, coupon_id, document_id, contact_id, released_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, t.projectId, cp, doc, c]); // taken off again: not a use
  await t.must('dashboard', { action: 'add-widget', widget: 'refunds_activity' });
  await t.must('dashboard', { action: 'add-widget', widget: 'coupons_activity' });
  const r = await t.section('refunds_activity');
  assert.equal(kpi(r, 'Refunds made').value, 1); assert.equal(kpi(r, 'Refunds made').sub, '$25.00 refunded');
  assert.equal(kpi(r, 'Refunds waiting').value, 1); assert.equal(kpi(r, 'Refunds that failed').value, 1);
  assert.equal(kpi(r, 'Payments reversed').value, 1); assert.equal(kpi(r, 'Payments reversed').sub, '$40.00 taken back from recorded payments');
  assert.deepEqual(r.tables[0].rows, [{ reason: 'Damaged', refunds: 1, value: '$25.00' }]);
  const cs = await t.section('coupons_activity');
  assert.equal(kpi(cs, 'Coupon uses').value, 1);
  assert.equal(kpi(cs, 'Discount given').value, '$15.00');
  assert.equal(kpi(cs, 'Active coupons').value, 1);
  const viewer = await t.asRole('member', 'ld-refund-v@example.com', ['jobs.view']);
  await t.must('dashboard', { action: 'add-widget', widget: 'refunds_activity' }, viewer.b);
  await t.must('dashboard', { action: 'add-widget', widget: 'coupons_activity' }, viewer.b);
  const vr = await t.section('refunds_activity', '', viewer.b); const vc = await t.section('coupons_activity', '', viewer.b);
  assert.doesNotMatch(JSON.stringify([vr, vc]), /\$/, 'no amount anywhere');
  assert.equal(kpi(vr, 'Refunds made').value, 1);
  assert.equal(kpi(vc, 'Coupon uses').value, 1);
  // another workspace sees none of it
  const other = await tenant('ld-refund2@example.com');
  await other.must('dashboard', { action: 'add-widget', widget: 'refunds_activity' });
  assert.equal(kpi(await other.section('refunds_activity'), 'Refunds made').value, 0);
});

test('D-A1-098: clone in place, copy to another project (owner or admin only), and dashboards in a snapshot', async () => {
  const t = await tenant('ld-copy@example.com');
  const { pipelineId } = await pipeline(t);
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Sales' });
  const key = await metricWidget(t, { title: 'Contacts' });
  await t.must('dashboard', { action: 'add-widget', widget: key, d: made.id });
  await t.must('dashboards', { action: 'add-element', d: made.id, kind: 'sticky', text: 'Call Mondays' });
  await t.must('dashboards', { action: 'save-widget-settings', d: made.id, widget: key, theme: 'green', w: 2 });
  await t.must('dashboards', { action: 'save-perms', d: made.id, level_viewer: 'none' });
  await q("UPDATE crm_dashboard_settings SET settings=? WHERE dashboard_id=? AND widget_key='*'", [JSON.stringify({ pipeline: pipelineId }), made.id]);
  await q("INSERT IGNORE INTO crm_dashboard_settings (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, settings) VALUES (?,?,?,0,'*',?)", [t.workspaceId, t.projectId, made.id, JSON.stringify({ pipeline: pipelineId })]);
  const mgr = (await t.b.get(`/crm/dashboards?project=${t.projectId}&d=${made.id}`)).body;
  assert.match(mgr, /Make a copy here/);
  const clone = await t.must('dashboards', { action: 'clone-dashboard', d: made.id });
  assert.equal(clone.name, 'Sales (copy)');
  const cl = (await q('SELECT widgets FROM crm_dashboards WHERE id=?', [clone.id]))[0];
  const list = JSON.parse(cl.widgets);
  assert.equal(list.length, 3); assert.ok(list.includes(key), 'the same custom widget in the same project'); assert.ok(list.some((k) => /^el_\d+$/.test(k)));
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboard_elements WHERE dashboard_id=?', [clone.id]))[0].n), 1, 'its own note row');
  assert.deepEqual((await q("SELECT level FROM crm_dashboard_perms WHERE dashboard_id=? AND role='viewer'", [clone.id])).map((r) => r.level), ['none']);
  const dashSet = JSON.parse((await q("SELECT settings FROM crm_dashboard_settings WHERE dashboard_id=? AND widget_key='*'", [clone.id]))[0].settings);
  assert.equal(dashSet.pipeline, pipelineId, 'same project keeps the pipeline');
  // copy to another project: a new custom widget row, the pipeline left out and said so
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second.example'])).insertId);
  const member = await t.asRole('member', 'ld-copy-m@example.com');
  assert.equal((await t.post('dashboards', { action: 'copy-dashboard', d: made.id, target_project: p2 }, member.b)).statusCode, 403);
  assert.equal((await t.post('dashboards', { action: 'clone-dashboard', d: made.id }, member.b)).statusCode, 403, 'view without export cannot copy');
  await t.must('dashboards', { action: 'save-perms', d: made.id, level_member: 'view', export_member: 'on', level_viewer: 'none' });
  const memberCopy = await t.must('dashboards', { action: 'clone-dashboard', d: made.id }, member.b);
  assert.equal(memberCopy.name, 'Sales (copy 2)');
  await t.must('dashboards', { action: 'delete-dashboard', d: memberCopy.id }, member.b);
  const other = await tenant('ld-copy-other@example.com');
  assert.equal((await t.post('dashboards', { action: 'copy-dashboard', d: made.id, target_project: other.projectId })).statusCode, 404, 'a project of another workspace');
  const copied = await t.must('dashboards', { action: 'copy-dashboard', d: made.id, target_project: p2 });
  assert.equal(copied.projectId, p2);
  assert.ok(copied.warnings.some((w) => /pipeline/.test(w)));
  const c2 = (await q('SELECT widgets, project_id FROM crm_dashboards WHERE id=?', [copied.id]))[0];
  assert.equal(Number(c2.project_id), p2);
  const cw2 = JSON.parse(c2.widgets).find((k) => /^cw_/.test(k));
  assert.notEqual(cw2, key);
  assert.equal(Number((await q('SELECT project_id FROM crm_custom_widgets WHERE id=?', [Number(cw2.slice(3))]))[0].project_id), p2);
  const s2 = await q("SELECT settings FROM crm_dashboard_settings WHERE dashboard_id=? AND widget_key='*'", [copied.id]);
  assert.ok(!s2.length || JSON.parse(s2[0].settings).pipeline === undefined);
  // the source never changed
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboards WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]))[0].n), 2);
  // snapshots carry the dashboard, never a record
  assert.ok(snaps.SECTIONS.includes('dashboards'));
  const built = await snaps.buildPayload(t.workspaceId, t.projectId, ['dashboards']);
  assert.deepEqual(built.payload.sections.dashboards.map((d) => d.name).sort(), ['Sales', 'Sales (copy)']);
  assert.doesNotMatch(built.text, /@example/);
  const res = await snaps.applyPayload(built.payload, { workspaceId: other.workspaceId, projectId: other.projectId, sections: ['dashboards'] });
  assert.equal(res.created.crm_dashboards, 2);
  const again = await snaps.applyPayload(built.payload, { workspaceId: other.workspaceId, projectId: other.projectId, sections: ['dashboards'] });
  assert.equal(again.skipped.crm_dashboards, 2, 'additive: an existing name is skipped');
  assert.ok((await other.read('dashboards')).extra.dashboards.some((d) => d.name === 'Sales'));
});

test('GHL-375: board and bulk moves are logged and the widget counts stage to stage conversion from the log only', async () => {
  const depth = await import('../src/crm/depth.js');
  const t = await tenant('ld-stage@example.com');
  const { stages } = await pipeline(t);
  const c = await contact(t, 'Ann');
  await t.must('dashboard', { action: 'add-widget', widget: 'stage_conversion' });
  let sec = await t.section('stage_conversion');
  assert.match(sec.note, /No stage moves recorded yet/);
  const d1 = await deal(t, c, stages[0]); const d2 = await deal(t, c, stages[0]);
  await q('UPDATE crm_opportunities SET created_at=DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id IN (?,?)', [d1, d2]);
  await store.moveOpportunity(t.scope, { opportunity_id: d1, stage_id: stages[1], expected_stage_id: stages[0] });
  await store.moveOpportunity(t.scope, { opportunity_id: d1, stage_id: stages[2], expected_stage_id: stages[1] });
  await depth.bulkDeals(t.scope, { ids: [d2], op: 'move', stage_id: stages[1] });
  const log = await q('SELECT opportunity_id, from_stage_id, to_stage_id, source FROM crm_opportunity_stage_moves WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
  assert.deepEqual(log.map((r) => [Number(r.opportunity_id), Number(r.from_stage_id), Number(r.to_stage_id), r.source]), [[d1, stages[0], stages[1], 'board'], [d1, stages[1], stages[2], 'board'], [d2, stages[0], stages[1], 'bulk']]);
  sec = await t.section('stage_conversion');
  // both deals were created before the first logged move, so only logged entries count: d1 and d2 into Quoted, d1 on to Won
  assert.deepEqual(sec.tables[0].rows.map((r) => [r.from, r.to, r.entered, r.movedOn, r.rate]), [['New', 'Quoted', 0, 0, '—'], ['Quoted', 'Won', 2, 1, '50%']]);
  assert.match(sec.tables[0].note, /recorded since/);
  assert.equal(kpi(sec, 'Stage moves recorded').value, 3);
  // another workspace's log row is never counted here
  await q('INSERT INTO crm_opportunity_stage_moves (workspace_id, project_id, opportunity_id, from_stage_id, to_stage_id, source) VALUES (?,?,?,?,?,?)', [t.workspaceId + 999, t.projectId, d2, stages[1], stages[2], 'board']);
  assert.equal((await t.section('stage_conversion')).tables[0].rows[1].movedOn, 1);
});

test('GHL-382: the agency report adds review and ad totals per sub-account (counts only) and an all-accounts line', async () => {
  const { workspaceId: agencyId, userId: agencyOwner } = await createWorkspaceWithOwner({ email: 'ld-agency@example.com', password: 'longenough123', workspaceName: 'Agency', plan: 'agency' });
  await q('UPDATE workspaces SET is_agency=1 WHERE id=?', [agencyId]);
  const subs = [];
  for (const name of ['Alpha', 'Beta']) {
    const { workspaceId } = await createWorkspaceWithOwner({ plan: 'pro', email: `ld-${name.toLowerCase()}@example.com`, password: 'longenough123', workspaceName: name });
    await q('UPDATE workspaces SET parent_workspace_id=? WHERE id=?', [agencyId, workspaceId]);
    const pid = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, name, `${name.toLowerCase()}.example`])).insertId);
    subs.push({ workspaceId, pid });
  }
  const [a, b] = subs;
  const rev = (stars, days, ext) => q("INSERT INTO crm_reviews (workspace_id, project_id, source, external_id, author, rating, body, reviewed_at) VALUES (?,?,'manual',?,'A reviewer',?,'Text stays in the account',DATE_SUB(CURDATE(), INTERVAL ? DAY))", [a.workspaceId, a.pid, ext, stars, days]);
  await rev(5, 0, 'r1'); await rev(3, 2, 'r2'); await rev(1, 60, 'r3');
  await q("INSERT INTO crm_ad_stats (workspace_id, project_id, provider, campaign_id, campaign, day, spend_cents, impressions, clicks, conversions) VALUES (?,?,'google','c1','Roofs',CURDATE(),99999,1000,40,3), (?,?,'google','c1','Roofs',DATE_SUB(CURDATE(), INTERVAL 1 DAY),5000,500,10,1)", [b.workspaceId, b.pid, b.workspaceId, b.pid]);
  const rows = await core.locationReport(agencyId);
  const by = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(by.Alpha.reviews_30d, 2); assert.equal(by.Alpha.rating_30d, 4);
  assert.equal(by.Beta.ad_clicks_30d, 50); assert.equal(by.Beta.ad_conversions_30d, 4); assert.equal(by.Beta.ad_campaigns_30d, 1);
  assert.equal(JSON.stringify(rows).includes('99999'), false, 'no ad spend');
  const total = core.rollupTotalsRow(rows);
  assert.equal(total.reviews_30d, 2); assert.equal(total.ad_clicks_30d, 50); assert.equal(total.rating_30d, 4);
  const html = (await createBrowser(app, { cookie: `rh_session=${session(agencyOwner, agencyId)}` }).get('/agency?tab=reports')).body;
  assert.match(html, /Ad clicks, 30 days/); assert.match(html, /All accounts/); assert.doesNotMatch(html, /99999|\$999/);
});

test('D-A5-056: visitors by state with a state map and a city drilldown, scoped to the project', async () => {
  const t = await tenant('ld-geo@example.com');
  const site = Number((await q("INSERT INTO site_sites (workspace_id, project_id, name, kind, slug) VALUES (?,?,?,?,?)", [t.workspaceId, t.projectId, 'Main', 'website', 'ld-geo-main'])).insertId);
  const ev = (region, city, visitor) => q("INSERT INTO site_events (workspace_id, project_id, site_id, kind, visitor_hash, country, region, city) VALUES (?,?,?,'view',?,'US',?,?)", [t.workspaceId, t.projectId, site, visitor, region, city]);
  await ev('KY', 'Richmond', 'v1'); await ev('KY', 'Richmond', 'v1'); await ev('KY', 'Lexington', 'v2'); await ev('KY', '', 'v3'); await ev('OH', 'Dayton', 'v4');
  const other = await tenant('ld-geo2@example.com');
  const g = await A.geoDrill(t.scope, { days: 30 }, { country: 'US', region: 'KY' });
  assert.deepEqual(g.regions.map((r) => [r.label, r.n, r.visitors]), [['KY', 4, 3], ['OH', 1, 1]]);
  assert.deepEqual(g.cities.map((r) => [r.label, r.n]), [['Richmond', 2], ['Lexington', 1]]);
  assert.equal(g.noCity, 1);
  assert.equal(g.tiles.find((x) => x.code === 'KY').shade, 5);
  assert.equal((await A.geoDrill(other.scope, { days: 30 }, { country: 'US' })).regions.length, 0, 'another workspace sees nothing');
  const html = (await t.b.get(`/crm/sites?project=${t.projectId}&tab=analytics&geo_region=KY`)).body;
  assert.match(html, /class="geo-map"/);
  assert.match(html, /Cities in KY/);
});


// ---------- round 1 fixes ----------
const objType = async (t, label = 'Claim') => Number((await q('INSERT INTO crm_object_types (workspace_id, project_id, object_key, singular, plural, name_label) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, label.toLowerCase(), label, `${label}s`, 'Name'])).insertId);
const objRecord = async (t, typeId, name) => Number((await q('INSERT INTO crm_object_records (workspace_id, project_id, type_id, name) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, typeId, name])).insertId);
const lastWidget = async (t) => `cw_${(await q('SELECT MAX(id) AS id FROM crm_custom_widgets WHERE workspace_id=?', [t.workspaceId]))[0].id}`;

test('fix: a formula over a custom record type is hidden from an assigned-only login and from the only-my-records switch', async () => {
  const t = await tenant('ld-fx-own@example.com');
  const ty = await objType(t);
  await objRecord(t, ty, 'C1'); await objRecord(t, ty, 'C2'); await objRecord(t, ty, 'C3');
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'Claims', source: `o${ty}`, agg: 'count' });
  const m = Number((await q('SELECT id FROM crm_custom_metrics WHERE workspace_id=?', [t.workspaceId]))[0].id);
  await t.must('dashboard-widgets', { action: 'save-formula', name: 'Claims x2', formula: 'A * 2', var_A: m });
  const f = Number((await q("SELECT id FROM crm_custom_metrics WHERE name='Claims x2' AND workspace_id=?", [t.workspaceId]))[0].id);
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', metric_id: f, title: 'Claims x2' });
  const key = await lastWidget(t);
  await t.must('dashboard', { action: 'add-widget', widget: key });
  assert.equal((await t.section(key)).kpis[0].value, '6', 'the owner sees the count');
  const crew = await t.asRole('member', 'ld-fx-own-c@example.com', ['jobs.view', 'crm.assigned_only']);
  await t.must('dashboard', { action: 'add-widget', widget: key }, crew.b);
  const sec = await t.section(key, '', crew.b);
  assert.deepEqual(sec.kpis, []);
  assert.match(sec.note, /not assigned to anyone/);
  assert.doesNotMatch(JSON.stringify(sec), /"6"|Made of/);
  // the switch on the owner's own view
  const mine = await t.section(key, '&qmine=1');
  assert.deepEqual(mine.kpis, []);
  assert.match(mine.note, /not assigned to anyone/);
});

test('fix: recorded-value trends skip a member who cannot see every pipeline, and never mix ranges or per-viewer figures', async () => {
  const t = await tenant('ld-fx-hist@example.com');
  const { pipelineId, stages } = await pipeline(t);
  const c = await contact(t, 'Ann');
  await deal(t, c, stages[0], 50000);
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Ops' });
  await t.must('dashboard', { action: 'add-widget', widget: 'key_numbers', d: made.id });
  await t.must('dashboards', { action: 'save-widget-settings', d: made.id, widget: 'key_numbers', trend_good: 'up' });
  await t.must('dashboards', { action: 'save-perms', d: made.id, level_member: 'view' });
  const view = (b = t.b, extra = '') => b.get(t.url('dashboard', `&d=${made.id}${extra}`)).then((r) => { assert.equal(r.statusCode, 200, r.body); return r.json().extra.sections.find((x) => x.key === 'key_numbers'); });
  const today = new Date().toISOString().slice(0, 10);
  await view();
  const rows = await q("SELECT widget_key, owner_user_id, label, value FROM crm_dashboard_kpi_history WHERE workspace_id=? AND day=? ORDER BY label", [t.workspaceId, today]);
  assert.ok(rows.length > 0 && rows.every((r) => r.widget_key === 'key_numbers@182' && Number(r.owner_user_id) === 0), 'recorded under the range, shared owner');
  assert.ok(!rows.some((r) => r.label === 'Unread conversations'), 'a figure that is the viewer\'s own is not recorded');
  await q("UPDATE crm_dashboard_kpi_history SET day=DATE_SUB(day, INTERVAL 3 DAY) WHERE workspace_id=?", [t.workspaceId]);
  // control: the owner sees the badge for an open-now figure; another range does not compare with this one
  assert.ok((await view()).kpis.find((k) => k.label === 'Open pipeline').trend, 'the owner sees a trend');
  await q('DELETE FROM crm_dashboard_kpi_history WHERE workspace_id=? AND day=?', [t.workspaceId, today]);
  const oneMonth = await view(t.b, '&range=1m');
  assert.equal(oneMonth.kpis.find((k) => k.label === 'New contacts').trend, undefined, 'a 1 month figure is not compared with a 6 month one');
  assert.equal(oneMonth.kpis.find((k) => k.label === 'Open pipeline').trend, undefined);
  await q('DELETE FROM crm_dashboard_kpi_history WHERE workspace_id=? AND day=?', [t.workspaceId, today]);
  const before = await q('SELECT label, value, day FROM crm_dashboard_kpi_history WHERE workspace_id=? ORDER BY label', [t.workspaceId]);
  // a member with no access to the pipeline: no badge, nothing written
  await pw.savePipelineAccess(t.scope, { pipeline_id: pipelineId, share_mode: 'selected', users: [] });
  const member = await t.asRole('member', 'ld-fx-hist-m@example.com', ['jobs.view', 'money.view']);
  const ms = await view(member.b);
  assert.ok(ms.kpis.every((k) => k.trend === undefined), 'no badge for a restricted member');
  assert.deepEqual(await q('SELECT label, value, day FROM crm_dashboard_kpi_history WHERE workspace_id=? ORDER BY label', [t.workspaceId]), before, 'the member wrote nothing into the shared history');
});

test('fix: a custom metric widget on a named dashboard is recorded per viewer, since its filter may read {{user.*}}', async () => {
  const t = await tenant('ld-fx-viewer@example.com');
  await contact(t, 'Ann', t.userId);
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Mine' });
  const key = await metricWidget(t, { title: 'Mine', filter_json: JSON.stringify({ op: 'and', items: [{ col: 'owner_id', op: 'eq', value: '{{user.id}}' }] }) });
  await t.must('dashboard', { action: 'add-widget', widget: key, d: made.id });
  await t.read('dashboard', `&d=${made.id}`);
  const rows = await q("SELECT owner_user_id FROM crm_dashboard_kpi_history WHERE workspace_id=? AND widget_key LIKE 'cw\\_%'", [t.workspaceId]);
  for (const r of rows) assert.equal(Number(r.owner_user_id), t.userId, 'under the viewer, not the shared 0');
});

test('fix: snapshots carry no sticky notes, text boxes or typed filter values, and say what stayed behind', async () => {
  const t = await tenant('ld-fx-snap@example.com');
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Ops' });
  const key = await metricWidget(t, { title: 'Mails' });
  await t.must('dashboard', { action: 'add-widget', widget: key, d: made.id });
  await t.must('dashboards', { action: 'add-element', d: made.id, kind: 'sticky', text: 'Smith claim, push for 12k Tuesday' });
  await t.must('dashboards', { action: 'add-element', d: made.id, kind: 'text', text: 'Quarterly goals: beat Acme' });
  await t.must('dashboards', { action: 'save-widget-settings', d: made.id, widget: key, filter_json: JSON.stringify({ op: 'and', items: [{ col: 'email', op: 'eq', value: 'jane@client.com' }] }) });
  const built = await snaps.buildPayload(t.workspaceId, t.projectId, ['dashboards']);
  assert.doesNotMatch(built.text, /Smith claim|Quarterly goals|jane@client/);
  assert.ok(built.report.redacted >= 3, `redacted ${built.report.redacted}`);
  const b = built.payload.sections.dashboards.find((d) => d.name === 'Ops');
  assert.equal(b.elements.length, 0); assert.ok(!b.widgets.includes(key) && !b.widgets.some((k) => /^el_/.test(k)), 'the widget whose filter was removed is left out too');
  // an older stored snapshot that still holds them loads without them
  const other = await tenant('ld-fx-snap2@example.com');
  const old = JSON.parse(built.text);
  old.sections.dashboards[0].elements = [{ key: 'el_1', kind: 'sticky', config: { text: 'Smith claim', color: 'yellow' } }];
  old.sections.dashboards[0].widgets.push('el_1');
  await snaps.applyPayload(old, { workspaceId: other.workspaceId, projectId: other.projectId, sections: ['dashboards'] });
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboard_elements WHERE workspace_id=?', [other.workspaceId]))[0].n), 0);
  // the Dashboards box is not ticked by default
  assert.match(await (async () => { const { readFile } = await import('node:fs/promises'); return readFile(new URL('../views/agency/index.ejs', import.meta.url), 'utf8'); })(), /s === 'dashboards' \? '' : ' checked'/);
});

test('fix: a snapshot leaves out a widget whose filter had to stay behind, and the target never shows an unfiltered figure under its name', async () => {
  const t = await tenant('ld-fx-snapf@example.com');
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?,?,'google'), (?,?,?,'manual'), (?,?,?,'manual')", [t.workspaceId, t.projectId, 'G', t.workspaceId, t.projectId, 'M', t.workspaceId, t.projectId, 'N']);
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Filtered' });
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'Google leads', source: 'contacts', agg: 'count', filter_op: 'and', filter_col_1: 'source', filter_cop_1: 'eq', filter_val_1: 'google' });
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', metric_id: Number((await q('SELECT id FROM crm_custom_metrics WHERE workspace_id=?', [t.workspaceId]))[0].id), title: 'Google leads' });
  const gl = `cw_${(await q('SELECT MAX(id) AS id FROM crm_custom_widgets WHERE workspace_id=?', [t.workspaceId]))[0].id}`;
  const all = await metricWidget(t, { title: 'All contacts' });
  await t.must('dashboard', { action: 'add-widget', widget: gl, d: made.id });
  await t.must('dashboard', { action: 'add-widget', widget: all, d: made.id });
  const ml = await metricWidget(t, { title: 'Manual leads' });
  await t.must('dashboard', { action: 'add-widget', widget: ml, d: made.id });
  await t.must('dashboards', { action: 'save-widget-settings', d: made.id, widget: ml, filter_json: JSON.stringify({ op: 'and', items: [{ col: 'source', op: 'eq', value: 'manual' }] }) });
  const built = await snaps.buildPayload(t.workspaceId, t.projectId, ['dashboards']);
  const b = built.payload.sections.dashboards.find((d) => d.name === 'Filtered');
  assert.ok(!b.widgets.includes(gl) && !b.widgets.includes(ml) && b.widgets.includes(all), JSON.stringify(b.widgets));
  assert.ok(!b.customs.some((c) => c.title === 'Google leads') && !b.settings.widgets[ml]);
  const other = await tenant('ld-fx-snapf2@example.com');
  for (const n of ['a', 'b', 'c', 'd']) await contact(other, n);
  const res = await snaps.applyPayload(built.payload, { workspaceId: other.workspaceId, projectId: other.projectId, sections: ['dashboards'] });
  assert.ok(res.warnings.some((w) => /Google leads/.test(w)) && res.warnings.some((w) => /Manual leads/.test(w)), res.warnings.join('|'));
  const d = (await q('SELECT id FROM crm_dashboards WHERE workspace_id=? AND project_id=? AND name=?', [other.workspaceId, other.projectId, 'Filtered']))[0];
  const secs = (await other.read('dashboard', `&d=${d.id}`)).extra.sections;
  assert.ok(!secs.some((s) => /Google leads|Manual leads/.test(s.title)), secs.map((s) => s.title).join('|'));
  assert.ok(secs.some((s) => s.title === 'All contacts'), 'the unfiltered widget still travels');
});

test('fix: a snapshot load into a project holding 20 dashboards skips the dashboard with a warning, and a refresh survives a section whose flag went off', async () => {
  const t = await tenant('ld-fx-lim@example.com');
  await t.must('dashboards', { action: 'create-dashboard', name: 'Extra' });
  const built = await snaps.buildPayload(t.workspaceId, t.projectId, ['pipelines', 'dashboards']);
  const other = await tenant('ld-fx-lim2@example.com');
  for (let i = 0; i < 20; i++) await q("INSERT INTO crm_dashboards (workspace_id, project_id, name, widgets) VALUES (?,?,?,'[]')", [other.workspaceId, other.projectId, `D${i}`]);
  const res = await snaps.applyPayload(built.payload, { workspaceId: other.workspaceId, projectId: other.projectId, sections: ['pipelines', 'dashboards'] });
  assert.ok(res.warnings.some((w) => /Extra.*20 dashboards/.test(w)), res.warnings.join('|'));
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboards WHERE workspace_id=?', [other.workspaceId]))[0].n), 20);
  // refresh: a stored section that is no longer offered is skipped, the rest refreshes
  const agency = { id: t.workspaceId }; const actor = { id: t.userId, role: 'owner' };
  const snap = await snaps.createSnapshot(agency, actor, { name: 'S', description: '', project_id: t.projectId, sections: 'pipelines' });
  await q("UPDATE agency_snapshots SET sections='pipelines,gone_section' WHERE id=?", [snap.id]);
  const r = await snaps.refreshSnapshot(agency, actor, snap.id);
  assert.equal(r.version, 2);
});

test('fix: the stage conversion widget leaves out a pipeline this login is denied, and follows the lead source filter', async () => {
  const t = await tenant('ld-fx-stage@example.com');
  const open = await pipeline(t);
  const hiddenP = Number((await q("INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,'Secret commercial')", [t.workspaceId, t.projectId])).insertId);
  const hs = [];
  for (const [i, n] of ['Bid', 'Signed'].entries()) hs.push(Number((await q('INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,?)', [t.workspaceId, hiddenP, n, i, 'open'])).insertId));
  const c = await contact(t, 'Ann');
  await q("UPDATE crm_contacts SET source='Google' WHERE id=?", [c]);
  const d1 = await deal(t, c, open.stages[0]); const d2 = await deal(t, c, hs[0]);
  await q('UPDATE crm_opportunities SET created_at=DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id IN (?,?)', [d1, d2]);
  await store.moveOpportunity(t.scope, { opportunity_id: d1, stage_id: open.stages[1], expected_stage_id: open.stages[0] });
  await store.moveOpportunity(t.scope, { opportunity_id: d2, stage_id: hs[1], expected_stage_id: hs[0] });
  await t.must('dashboard', { action: 'add-widget', widget: 'stage_conversion' });
  const own = await t.section('stage_conversion');
  assert.equal(kpi(own, 'Stage moves recorded').value, 2);
  assert.ok(own.tables[0].rows.some((r) => r.pipeline === 'Secret commercial'));
  await pw.savePipelineAccess(t.scope, { pipeline_id: hiddenP, share_mode: 'selected', users: [] });
  const member = await t.asRole('member', 'ld-fx-stage-m@example.com', ['jobs.view']);
  await t.must('dashboard', { action: 'add-widget', widget: 'stage_conversion' }, member.b);
  const sec = await t.section('stage_conversion', '', member.b);
  assert.doesNotMatch(JSON.stringify(sec), /Secret commercial|Bid|Signed/);
  assert.equal(kpi(sec, 'Stage moves recorded').value, 1, 'the move into the hidden pipeline is not counted');
  // the lead source quick filter narrows it, like every other deal widget
  assert.equal(kpi(await t.section('stage_conversion', '&qsource=Google'), 'Stage moves recorded').value, 2);
  assert.equal(kpi(await t.section('stage_conversion', '&qsource=Nobody'), 'Stage moves recorded').value, 0);
});

test('fix: copying a dashboard to another project leaves out widgets on custom fields that project lacks, and says so', async () => {
  const t = await tenant('ld-fx-cf@example.com');
  await t.must('custom-fields', { action: 'create-field', object_type: 'contact', label: 'Roof squares', field_type: 'number' });
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Estimating' });
  const sumKey = await metricWidget(t, { title: 'Squares', agg: 'sum', field: 'roof_squares' });
  const plain = await metricWidget(t, { title: 'Plain' });
  for (const k of [sumKey, plain]) await t.must('dashboard', { action: 'add-widget', widget: k, d: made.id });
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Realty', 'realty.example'])).insertId);
  const copied = await t.must('dashboards', { action: 'copy-dashboard', d: made.id, target_project: p2 });
  assert.ok(copied.warnings.some((w) => /Squares.*roof_squares/.test(w)), copied.warnings.join('|'));
  const titles = (await q('SELECT title FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [t.workspaceId, p2])).map((r) => r.title);
  assert.deepEqual(titles, ['Plain']);
});

test('fix: a formula widget refuses a filter, a stale metric filter is not shown as a different figure with the flag off, and Active coupons gets no trend', async () => {
  const t = await tenant('ld-fx-misc@example.com');
  await contact(t, 'Ann'); await contact(t, 'Bob');
  await q("UPDATE crm_contacts SET source='Google' WHERE workspace_id=? AND name='Ann'", [t.workspaceId]);
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'Google leads', source: 'contacts', agg: 'count', filter_op: 'and', filter_col_1: 'source', filter_cop_1: 'eq', filter_val_1: 'Google' });
  const m = Number((await q('SELECT id FROM crm_custom_metrics WHERE workspace_id=?', [t.workspaceId]))[0].id);
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', metric_id: m, title: 'Google leads' });
  const key = await lastWidget(t);
  await t.must('dashboard', { action: 'add-widget', widget: key });
  assert.equal((await t.section(key)).kpis[0].value, '1');
  await t.must('dashboard-widgets', { action: 'save-formula', name: 'F', formula: 'A', var_A: m });
  const f = Number((await q("SELECT id FROM crm_custom_metrics WHERE name='F' AND workspace_id=?", [t.workspaceId]))[0].id);
  await t.must('dashboard-widgets', { action: 'create-widget', kind: 'metric', metric_id: f, title: 'F' });
  const fkey = await lastWidget(t);
  await t.must('dashboard', { action: 'add-widget', widget: fkey });
  const bad = await t.post('dashboards', { action: 'save-widget-settings', widget: fkey, filter_json: JSON.stringify({ op: 'and', items: [{ col: 'source', op: 'eq', value: 'x' }] }) });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error || bad.body, /no filter of its own/);
  assert.doesNotMatch((await t.b.get(`/crm/dashboard?project=${t.projectId}`)).body, new RegExp(`name="widget" value="${fkey}"[\\s\\S]{0,1500}Filter \\(advanced\\)`), 'no advanced filter box on a formula widget');
  config.crm.dashFormulaMetrics = false;
  try {
    const off = await t.section(key);
    assert.deepEqual(off.kpis, []); assert.match(off.note, /switched off/);
    assert.match((await t.section(fkey)).note, /switched off/);
  } finally { config.crm.dashFormulaMetrics = true; }
  // coupons: the open-now figure has no "period before"
  await t.must('dashboard', { action: 'add-widget', widget: 'coupons_activity' });
  await q("INSERT INTO crm_coupons (workspace_id, project_id, name, code, kind, amount_cents) VALUES (?,?,'Spring','SPRING','fixed',1500)", [t.workspaceId, t.projectId]);
  await t.must('dashboards', { action: 'save-widget-settings', widget: 'coupons_activity', trend_good: 'up' });
  assert.equal(kpi(await t.section('coupons_activity'), 'Active coupons').trend, undefined);
});

test('fix: copying a dashboard to another project leaves out a widget whose saved filter names a custom field the target lacks, and names it', async () => {
  const t = await tenant('ld-fx-cf@example.com');
  await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact','region','Region','text')", [t.workspaceId, t.projectId]);
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Regions' });
  const key = await metricWidget(t, { title: 'KY leads' });
  const plain = await metricWidget(t, { title: 'All leads' });
  await t.must('dashboard', { action: 'add-widget', widget: key, d: made.id });
  await t.must('dashboard', { action: 'add-widget', widget: plain, d: made.id });
  await q("INSERT INTO crm_dashboard_settings (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, settings) VALUES (?,?,?,0,?,?)", [t.workspaceId, t.projectId, made.id, key, JSON.stringify({ filter: { op: 'and', items: [{ col: 'cf:region', op: 'eq', value: 'KY' }] } })]);
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', 'second2.example'])).insertId);
  const copied = await t.must('dashboards', { action: 'copy-dashboard', d: made.id, target_project: p2 });
  assert.ok(copied.warnings.some((w) => /"KY leads" was left out.*region/.test(w)), copied.warnings.join('|'));
  const list = JSON.parse((await q('SELECT widgets FROM crm_dashboards WHERE id=?', [copied.id]))[0].widgets);
  assert.equal(list.filter((k) => /^cw_/.test(k)).length, 1, 'only the unfiltered custom widget is copied: ' + list.join(','));
  const titles = (await q('SELECT title FROM crm_custom_widgets WHERE workspace_id=? AND project_id=?', [t.workspaceId, p2])).map((r) => r.title);
  assert.ok(titles.includes('All leads'));
  assert.equal((await q("SELECT COUNT(*) AS n FROM crm_dashboard_settings WHERE dashboard_id=? AND widget_key<>'*'", [copied.id]))[0].n, 0);
  const page = (await t.b.get(`/crm/dashboards?project=${p2}&d=${copied.id}`)).body;
  assert.doesNotMatch(page, /KY leads/);
});
