// r11 money track (2026-10-05): BUG-014 (commissions scoped to the rep for roles without money.edit/admin, in the
// page, JSON, CSV, the job's Budget tab and the Report Builder) and BUG-049 (a paid commission keeps its rule, the UI
// says why and offers "Revert to approved"). Every name and number is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const bc = await import('../src/field/budget-commissions.js');
const reports = await import('../src/field/reports.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  return { b, userId, scope: { workspaceId, projectId, userId }, get: (tool, extra) => b.get(url(tool, extra)), read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); }, html: (path) => b.get(path), post: (tool, payload) => b.post(`/field/${tool}?format=json&project=${projectId}`, payload) };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS money' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'money.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
async function twoReps(t) {
  const sales = ['jobs.view', 'money.view', 'documents.view'];
  const a = await member(t, 'rep-a@example.com', sales);
  const b = await member(t, 'rep-b@example.com', sales);
  const wa = await field.createWorker(t.scope, { name: 'Ava Aster', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  const job = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '10,000', status: 'Sold' });
  const plan = await bc.createPlan(t.scope, { name: 'Standard', basis: 'revenue', rate_pct: '10' });
  const ca = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: plan.id, worker_id: wa.id });
  const cb = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: plan.id, worker_id: wb.id });
  const typed = await bc.computeForJob(t.scope, { job_id: job.id, plan_id: plan.id, sales_rep: 'Dee Dogwood' });
  return { a, b, job, plan, ca, cb, typed };
}

test('BUG-014: a Sales role sees only its own commissions on the page, JSON and CSV; the owner sees all', async () => {
  const t = await tenant();
  const { a, b, job } = await twoReps(t);
  const own = await t.read('commissions');
  assert.equal(own.extra.rows.length, 3, 'the owner sees every commission');
  assert.equal(own.extra.own_only, false);

  const ja = await a.read('commissions');
  assert.deepEqual(ja.extra.rows.map(r => r.rep), ['Ava Aster']);
  assert.equal(ja.extra.own_only, true);
  assert.equal(ja.extra.totals.total_cents, 100000);
  assert.ok(!JSON.stringify(ja).includes('Bo Birch') && !JSON.stringify(ja).includes('Dee Dogwood'), 'no other rep anywhere in the JSON');

  const csv = await a.b.get(`/field/commissions?project=${t.projectId}&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Ava Aster/);
  assert.doesNotMatch(csv.body, /Bo Birch|Dee Dogwood/);

  const page = await a.html(`/field/commissions?project=${t.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Showing only your own commissions/);
  assert.doesNotMatch(page.body, /Bo Birch/);
  assert.doesNotMatch(page.body, /name="action" value="create-plan"/, 'no edit forms for a role without money.edit');

  const jb = await b.read('job', `&job=${job.id}&tab=budget`);
  assert.deepEqual(jb.extra.commissions.map(r => r.rep), ['Bo Birch'], 'the Budget tab lists only the own commission too');
});

test('BUG-014: the Report Builder (ad-hoc, preset, widget and export) limits commissions to the rep', async () => {
  const t = await tenant();
  const { a } = await twoReps(t);
  const adhoc = await a.read('report-builder', '&record_type=commissions');
  assert.deepEqual(adhoc.extra.run.rows.map(r => r.rep), ['Ava Aster']);
  assert.equal(adhoc.extra.run.total, 1);
  const csv = await a.b.get(`/field/report-builder?project=${t.projectId}&record_type=commissions&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.doesNotMatch(csv.body, /Bo Birch|Dee Dogwood/);

  await reports.seedPresets(t.scope);
  const preset = (await q("SELECT id FROM field_reports WHERE preset='commissions' AND workspace_id=?", [t.workspaceId]))[0];
  const run = await a.read('report-builder', `&report=${preset.id}`);
  assert.deepEqual(run.extra.run.rows.map(r => r.rep), ['Ava Aster']);
  assert.equal(run.extra.run.summary.sum__computed_cents, 100000, 'the totals row sums only the own commission');

  await reports.addWidget(a.scope, { report_id: preset.id, kind: 'sum', metric: 'computed_cents' });
  const tiles = await reports.renderWidgets(a.scope);
  assert.equal(tiles[0].value, 100000, 'a dashboard tile sums only the own commission');

  const ownerRun = await t.read('report-builder', '&record_type=commissions');
  assert.equal(ownerRun.extra.run.total, 3, 'the owner sees every commission');
});

test('BUG-049: a paid commission keeps its rule; the page shows the reason and a Revert to approved action that works', async () => {
  const t = await tenant();
  const { ca } = await twoReps(t);
  await bc.setCommissionStatus(t.scope, { commission_id: ca.id, status: 'paid' });
  const page = await t.html(`/field/commissions?project=${t.projectId}`);
  assert.match(page.body, /A paid commission stays on the books\. Revert it to approved first, then remove it\./);
  assert.match(page.body, /Revert to approved/);
  const refused = await t.post('commissions', { action: 'remove-commission', commission_id: String(ca.id) });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /Revert it to approved first/);
  const back = await t.post('commissions', { action: 'set-status', commission_id: String(ca.id), status: 'approved' });
  assert.equal(back.statusCode, 200, back.body);
  const removed = await t.post('commissions', { action: 'remove-commission', commission_id: String(ca.id) });
  assert.equal(removed.statusCode, 200, removed.body);
});

// r12 (review of #122): a rep with money.view + jobs.edit but no money.edit could read every rep's commission total
// through a report alert on the shared Commissions report (the alert ran with no user limits). Probes every way out.
test('BUG-014 (r12): a rep\'s alert on the shared Commissions report reads only its own commissions; no limited login sees another login\'s value', async () => {
  const t = await tenant();
  const sales = ['jobs.view', 'jobs.edit', 'money.view', 'documents.view'];
  const a = await member(t, 'rep-a@example.com', sales);
  const b = await member(t, 'rep-b@example.com', sales);
  const wa = await field.createWorker(t.scope, { name: 'Ava Aster', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  const job = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '10,000', status: 'Sold' });
  const plan = await bc.createPlan(t.scope, { name: 'Standard', basis: 'revenue', rate_pct: '10' });
  for (const w of [wa, wb]) await bc.computeForJob(t.scope, { job_id: job.id, plan_id: plan.id, worker_id: w.id });
  await bc.computeForJob(t.scope, { job_id: job.id, plan_id: plan.id, sales_rep: 'Dee Dogwood' });
  await reports.seedPresets(t.scope);
  reports.resetCaps?.();
  const preset = (await q("SELECT id FROM field_reports WHERE preset='commissions' AND workspace_id=?", [t.workspaceId]))[0];
  const alertOn = { action: 'add-alert', report: preset.id, report_id: preset.id, metric: 'computed_cents', comparator: 'gt', threshold: '1' };
  const notes = async uid => q("SELECT body FROM crm_notifications WHERE workspace_id=? AND kind='report_alert' AND user_id=?", [t.workspaceId, uid]);

  // 1. Rep A's alert reads A's own commission ($1,000), never the $3,000 project total; only A is told.
  const added = await a.post('report-builder', alertOn);
  assert.equal(added.statusCode, 200, added.body);
  let out = await reports.checkAlerts();
  assert.equal(out.errors, 0); assert.equal(out.fired, 1);
  assert.equal(Number((await one('SELECT last_seen_value FROM field_report_alerts WHERE created_by=?', [a.userId])).last_seen_value), 100000);
  const toA = await notes(a.userId);
  assert.equal(toA.length, 1);
  assert.match(toA[0].body, /\(now \$1,000\.00\)/);
  assert.doesNotMatch(toA[0].body, /3,000/);
  assert.equal((await notes(b.userId)).length, 0, 'rep B is never told about rep A\'s alert');

  // 2. The owner's alert reads every commission and goes to the owner only.
  assert.equal((await t.post('report-builder', alertOn)).statusCode, 200);
  await reports.checkAlerts();
  assert.equal(Number((await one('SELECT last_seen_value FROM field_report_alerts WHERE created_by=?', [t.scope.userId])).last_seen_value), 300000);
  assert.equal((await notes(b.userId)).length, 0);

  // 3. The alerts list (JSON and page): a limited rep sees a value only on its own alert.
  const jb = await b.read('report-builder', `&report=${preset.id}`);
  assert.equal(jb.extra.alerts.length, 2);
  assert.ok(jb.extra.alerts.every(x => x.last_seen_value == null && x.value_hidden), 'rep B sees no alert value');
  const ja = await a.read('report-builder', `&report=${preset.id}`);
  const mine = ja.extra.alerts.find(x => Number(x.created_by) === a.userId);
  const owners = ja.extra.alerts.find(x => Number(x.created_by) === t.scope.userId);
  assert.equal(Number(mine.last_seen_value), 100000);
  assert.equal(owners.last_seen_value, null, 'rep A does not see the owner\'s total');
  const pageB = await b.html(`/field/report-builder?project=${t.projectId}&report=${preset.id}`);
  assert.equal(pageB.statusCode, 200);
  assert.doesNotMatch(pageB.body, /\$3,000\.00|\$2,000\.00/, 'no total wider than rep B\'s own $1,000 row');
  assert.match(pageB.body, /hidden: another login set this alert/);
  const own = await t.read('report-builder', `&report=${preset.id}`);
  assert.deepEqual(own.extra.alerts.map(x => Number(x.last_seen_value)).sort((x, y) => x - y), [100000, 300000], 'the owner sees both values');

  // 4. A's login is gone: the fallback goes only to members with no row limits (the owner), never to rep B.
  await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [a.userId]);
  await q("DELETE FROM crm_notifications WHERE kind='report_alert'"); await q('UPDATE field_report_alerts SET last_fired_at=NULL');
  await reports.checkAlerts();
  const told = (await q("SELECT DISTINCT user_id FROM crm_notifications WHERE kind='report_alert' AND workspace_id=?", [t.workspaceId])).map(r => Number(r.user_id));
  assert.deepEqual(told, [t.scope.userId]);

  // 5. Nobody to tell in the app: the Job Log line every member reads carries no commission amount.
  await q("INSERT INTO crm_notification_prefs (user_id, kind, workspace_id, in_app, email) VALUES (?, 'report_alert', ?, 0, 0)", [t.scope.userId, t.workspaceId]);
  await q("DELETE FROM crm_notifications WHERE kind='report_alert'"); await q('UPDATE field_report_alerts SET last_fired_at=NULL');
  reports.resetCaps?.();
  await reports.checkAlerts();
  const lines = await q("SELECT said FROM field_log WHERE kind='alert' AND workspace_id=?", [t.workspaceId]);
  assert.ok(lines.length >= 1, 'the alert still lands in the Job Log');
  assert.ok(lines.every(l => !/\$/.test(l.said)), `no amount in the shared Job Log: ${lines.map(l => l.said).join(' | ')}`);
});

test('BUG-014 (r12): the CSV export and a scheduled export a rep sets on the Commissions report carry only its own rows', async () => {
  const t = await tenant();
  const { a } = await twoReps(t);
  await reports.seedPresets(t.scope);
  const preset = (await q("SELECT id FROM field_reports WHERE preset='commissions' AND workspace_id=?", [t.workspaceId]))[0];
  const csv = await a.b.get(`/field/report-builder?project=${t.projectId}&report=${preset.id}&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.doesNotMatch(csv.body, /Bo Birch|Dee Dogwood/);
  const sent = [];
  reports.deps.mail = { isConfigured: () => true, sendMail: async m => { sent.push(m); return { sent: true }; } };
  try {
    const row = { id: 1, workspace_id: t.workspaceId, project_id: t.projectId, report_id: preset.id, created_by: a.userId, format: 'csv', cadence: 'daily', recipients: 'rep-a@example.com' };
    const res = await reports.sendSchedule(row);
    assert.equal(sent.length, 1, JSON.stringify(res));
    const body = String(sent[0].attachments?.[0]?.content || '');
    assert.match(body, /Ava Aster/);
    assert.doesNotMatch(body, /Bo Birch|Dee Dogwood/, 'the scheduled CSV carries only the rep\'s own row');
  } finally { reports.deps.mail = undefined; }
});
