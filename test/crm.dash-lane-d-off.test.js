// GHL parity lane D (dashboards and reporting), database: with every lane D flag OFF (the default) nothing new shows, no new action
// answers, nothing new is written, and the pages and JSON are the ones main returns. test/crm.dash-lane-d.test.js covers them on.
for (const k of ['CRM_DASH_FILTER_BUILDER', 'CRM_DASH_KPI_HISTORY', 'CRM_DASH_CUSTOM_THEMES', 'CRM_DASH_FORMULA_METRICS', 'CRM_DASH_REFUNDS_COUPONS', 'CRM_DASH_RESIZE', 'CRM_DASH_COPY', 'CRM_STAGE_MOVE_LOG', 'CRM_AGENCY_ROLLUP_TOTALS', 'CRM_SITE_GEO_DRILL']) delete process.env[k];
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const dw = await import('../src/crm/dashboard-widgets.js');
const store = await import('../src/crm/store.js');
const snaps = await import('../src/agency/snapshots.js');
const core = await import('../src/agency/core.js');
const { recordStageMove } = await import('../src/crm/stage-moves.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const post = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await post(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, b, url, post, must, scope: { workspaceId, projectId, userId } };
}

test('lane D off: no new widget, chart, action or view-model key; nothing new in the page', async () => {
  for (const k of ['refunds_activity', 'coupons_activity', 'stage_conversion']) assert.equal(dw.WIDGET_KEYS.includes(k), false, k);
  assert.equal(dw.TREND_KEYS.has('refunds_activity'), false);
  assert.equal(snaps.SECTIONS.includes('dashboards'), false);
  const t = await tenant('ldoff@example.com');
  assert.equal((await t.post('dashboard', { action: 'add-widget', widget: 'refunds_activity' })).statusCode, 400);
  const line = await t.post('dashboards', { action: 'save-widget-settings', widget: 'key_numbers', chart: 'line' });
  assert.equal(line.statusCode, 400); assert.match(line.body, /table, bar or donut/);
  for (const action of ['create-theme', 'delete-theme', 'clone-dashboard', 'copy-dashboard']) {
    const r = await t.post('dashboards', { action, name: 'X', accent: '#1d5fd8', soft: '#ffffff', d: 1, target_project: 1, theme_id: 1 });
    assert.equal(r.statusCode, 400, action); assert.match(r.body, /Unknown action/);
  }
  assert.equal((await t.post('dashboards', { action: 'save-dashboard-settings', theme: 'c1' })).statusCode, 400);
  const fr = await t.post('dashboard-widgets', { action: 'save-formula', name: 'F', formula: 'A', var_A: 1 });
  assert.equal(fr.statusCode, 400); assert.match(fr.body, /Unknown action/);
  const vm = (await t.b.get(t.url('dashboard'))).json();
  for (const k of ['filterBuilder', 'filterCols', 'filterRows', 'customThemes', 'themeList', 'resize', 'customThemesOn']) assert.equal(k in vm.extra, false, k);
  assert.deepEqual(vm.extra.charts, ['default', 'table', 'bar', 'donut']);
  const html = (await t.b.get(`/crm/dashboard?project=${t.projectId}`)).body;
  assert.doesNotMatch(html, /data-can-resize|data-resize|data-filter-row|Your themes/);
  const mgr = (await t.b.get(t.url('dashboards'))).json();
  assert.equal('copyOn' in mgr.extra, false);
  const made = await t.must('dashboards', { action: 'create-dashboard', name: 'Sales' });
  const mgrHtml = (await t.b.get(`/crm/dashboards?project=${t.projectId}&d=${made.id}`));
  assert.equal(mgrHtml.statusCode, 200);
  assert.doesNotMatch(mgrHtml.body, /Make a copy here|Copy to project/);
  const wHtml = (await t.b.get(`/crm/dashboard-widgets?project=${t.projectId}&source=contacts`)).body;
  assert.doesNotMatch(wHtml, /Formula metric|name="filter_col_1"|Comparison value/);
});

test('lane D off: a saved metric keeps no filter or comparison value; no recorded values, no stage-move log, no rollup columns', async () => {
  const t = await tenant('ldoff2@example.com');
  await t.must('dashboard-widgets', { action: 'save-metric', name: 'Google', source: 'contacts', agg: 'count', filter_col_1: 'source', filter_cop_1: 'eq', filter_val_1: 'Google', target: '5' });
  const cfg = JSON.parse((await q('SELECT config FROM crm_custom_metrics WHERE workspace_id=?', [t.workspaceId]))[0].config);
  assert.equal('filter' in cfg, false); assert.equal('target' in cfg, false);
  // recorded values: nothing written, no badge from an existing row
  await t.must('dashboard', { action: 'add-widget', widget: 'tasks' });
  await t.must('dashboards', { action: 'save-widget-settings', widget: 'tasks', trend_good: 'down' });
  await q("INSERT INTO crm_dashboard_kpi_history (workspace_id, project_id, dashboard_id, owner_user_id, widget_key, label, day, value) VALUES (?,?,0,?,'tasks','Open tasks',DATE_SUB(CURDATE(), INTERVAL 3 DAY),4)", [t.workspaceId, t.projectId, t.userId]);
  const sec = (await t.b.get(t.url('dashboard'))).json().extra.sections.find((s) => s.key === 'tasks');
  assert.equal(sec.kpis.find((k) => k.label === 'Open tasks').trend, undefined);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_dashboard_kpi_history WHERE workspace_id=?', [t.workspaceId]))[0].n), 1, 'only the seeded row');
  // stage moves: the board move works as before and logs nothing
  const p = Number((await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Sales'])).insertId);
  const s1 = Number((await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'New',0,'open')", [t.workspaceId, p])).insertId);
  const s2 = Number((await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,'Quoted',1,'open')", [t.workspaceId, p])).insertId);
  const c = Number((await q("INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,'Ann')", [t.workspaceId, t.projectId])).insertId);
  const d = Number((await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, status) VALUES (?,?,?,?,'Roof','open')", [t.workspaceId, t.projectId, c, s1])).insertId);
  const moved = await store.moveOpportunity(t.scope, { opportunity_id: d, stage_id: s2, expected_stage_id: s1 });
  assert.equal(moved.stage_id, s2);
  assert.equal(Number((await q('SELECT COUNT(*) AS n FROM crm_opportunity_stage_moves'))[0].n), 0);
  assert.equal(await recordStageMove({ run: () => { throw new Error('must not write'); } }, t.scope, { dealId: d, from: s1, to: s2 }), false);
  // agency report: the columns it always had, no more
  await q('UPDATE workspaces SET is_agency=1 WHERE id=?', [t.workspaceId]);
  const sub = await createWorkspaceWithOwner({ plan: 'pro', email: 'ldoff-sub@example.com', password: 'longenough123', workspaceName: 'Sub' });
  await q('UPDATE workspaces SET parent_workspace_id=? WHERE id=?', [t.workspaceId, sub.workspaceId]);
  const rows = await core.locationReport(t.workspaceId);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['appointments_30d', 'contacts', 'id', 'last_activity', 'members', 'name', 'open_opportunities']);
  await q("UPDATE workspaces SET plan='agency' WHERE id=?", [t.workspaceId]);
  const agencyHtml = await t.b.get('/agency?tab=reports');
  assert.equal(agencyHtml.statusCode, 200);
  assert.match(agencyHtml.body, /Appointments, 30 days/);
  assert.doesNotMatch(agencyHtml.body, /Ad clicks|Reviews, 30 days|All accounts/);
  // sites analytics: no state map
  const html = (await t.b.get(`/crm/sites?project=${t.projectId}&tab=analytics&geo_region=KY`)).body;
  assert.doesNotMatch(html, /geo-map|Visitors by state/);
});
