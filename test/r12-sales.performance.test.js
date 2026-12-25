// test/r12-sales.performance.test.js — r12 BQ-05 (2026-10-06): /field/performance. Monthly revenue / jobs-won trend,
// lead sources with close rate, the team leaderboard, lost jobs with lost reasons. Checks: values equal the Job Profit
// contract value (price + signed change orders, BUG-019) for the same fixture; a rep without money.edit sees only their
// own commission (BUG-014 rule); an assigned-only login sees only its jobs; no money.view = 403; CSV goes through the
// formula guard; the page renders inside the phone-safe table wrapper. Every name and number is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const bc = await import('../src/field/budget-commissions.js');
const perf = await import('../src/field/performance.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, scope: { workspaceId, projectId, userId }, get: (extra = '') => b.get(`/field/performance?format=json&project=${projectId}${extra}`) };
}
async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'perf-owner@example.com', password: 'longenough123', workspaceName: 'WS perf' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'perf.example']);
  return { workspaceId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), email.split('@')[0], 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  return client(r.insertId, t.workspaceId, t.projectId);
}
const thisMonth = new Date().toISOString().slice(0, 7);
async function signedCo(t, jobId, deltaCents) {
  const doc = 900000 + jobId;
  const p = await q("INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status, signed_at) VALUES (?,?,?,?, '[]', 'signed', NOW(3))", [t.workspaceId, t.projectId, doc, jobId]);
  await q("INSERT INTO field_change_orders (workspace_id, project_id, proposal_id, number, description, `lines`, delta_cents, status, public_token) VALUES (?,?,?,1,'Extra flashing','[]',?, 'signed', ?)", [t.workspaceId, t.projectId, p.insertId, deltaCents, String(jobId).padStart(32, 'c')]);
}
async function lostDeal(t, jobId, reason) {
  const c = await q("INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)", [t.workspaceId, t.projectId, `Lost ${jobId}`]);
  const lr = await q('INSERT INTO crm_lost_reasons (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, reason]);
  const o = await q("INSERT INTO crm_opportunities (workspace_id, project_id, contact_id, stage_id, title, status, lost_reason_id) VALUES (?,?,?,1,'Deal','lost',?)", [t.workspaceId, t.projectId, c.insertId, lr.insertId]);
  await q('UPDATE field_jobs SET opportunity_id=? WHERE id=?', [o.insertId, jobId]);
}
async function fixture(t) {
  const sales = ['jobs.view', 'money.view', 'documents.view'];
  const a = await member(t, 'perf-rep-a@example.com', sales);
  const b = await member(t, 'perf-rep-b@example.com', sales);
  const wa = await field.createWorker(t.scope, { name: 'Ava Aster', user_id: a.userId });
  const wb = await field.createWorker(t.scope, { name: 'Bo Birch', user_id: b.userId });
  const day = `${thisMonth}-01`;
  const j1 = await field.createJobTx(t.scope, { customer_name: 'Cy Cedar', price: '10,000', status: 'Sold', sales_rep: 'Ava Aster', lead_source: 'Google', date_contract: day });
  const j2 = await field.createJobTx(t.scope, { customer_name: 'Di Dahlia', price: '6,000', status: 'Completed', sales_rep: 'Bo Birch', lead_source: 'Referral', date_contract: day });
  const j3 = await field.createJobTx(t.scope, { customer_name: 'Ed Elm', price: '4,000', status: 'Canceled', sales_rep: 'Bo Birch', lead_source: 'Google' });
  const j4 = await field.createJobTx(t.scope, { customer_name: 'Fay Fern', price: '3,000', status: 'Bid Submitted', sales_rep: 'Ava Aster', lead_source: 'Google' });
  const j5 = await field.createJobTx(t.scope, { customer_name: 'Gus Gorse', price: '2,500', status: 'Canceled', sales_rep: 'Ava Aster', lead_source: '=HYPERLINK("http://x")' });
  await signedCo(t, j1.id, 50000); // +$500 signed change order on J1 (BUG-019)
  await lostDeal(t, j3.id, 'Price too high');
  const plan = await bc.createPlan(t.scope, { name: 'Standard', basis: 'revenue', rate_pct: '10' });
  await bc.computeForJob(t.scope, { job_id: j1.id, plan_id: plan.id, worker_id: wa.id });
  await bc.computeForJob(t.scope, { job_id: j2.id, plan_id: plan.id, worker_id: wb.id });
  return { a, b, j1, j2, j3, j4, j5 };
}

test('BQ-05 numbers: trend, lead sources, leaderboard and lost jobs; values equal Job Profit (price + signed change orders)', async () => {
  const t = await tenant();
  const f = await fixture(t);
  const d = await perf.performanceData(t.scope, {});
  const profit = await field.jobProfit(t.scope, {});
  const soldContract = profit.rows.filter(r => r.sold).reduce((s, r) => s + Number(r.contract_cents || 0), 0);
  assert.equal(d.totals.won_cents, 1650000, '$10,000 + $500 CO + $6,000');
  assert.equal(d.totals.won_cents, soldContract, 'won value = Job Profit contract value of the sold jobs');
  assert.equal(d.totals.job_profit_contract_cents, profit.totals.contract_cents);
  assert.deepEqual([d.totals.won, d.totals.lost, d.totals.open, d.totals.close_rate_pct], [2, 2, 1, 50]);
  assert.equal(d.trend.length, 12); assert.equal(d.trend.at(-1).month, thisMonth);
  assert.deepEqual([d.trend.at(-1).jobs_won, d.trend.at(-1).revenue_cents, d.trend.at(-1).leads], [2, 1650000, 5]);
  const google = d.sources.find(s => s.lead_source === 'Google');
  assert.deepEqual([google.leads, google.won, google.lost, google.open, google.close_rate_pct, google.won_cents], [3, 1, 1, 1, 50, 1050000]);
  assert.deepEqual(d.leaderboard.map(r => [r.rank, r.sales_rep, r.won, r.won_cents, r.commission_cents]), [[1, 'Ava Aster', 1, 1050000, 100000], [2, 'Bo Birch', 1, 600000, 60000]]);
  assert.deepEqual(d.lost.map(j => [j.job_code, j.lost_reason]).sort(), [[f.j3.job_code, 'Price too high'], [f.j5.job_code, perf.NO_REASON]].sort());
  assert.deepEqual(d.reasons.map(r => [r.lost_reason, r.jobs]), [[perf.NO_REASON, 1], ['Price too high', 1]]);
  assert.equal(d.commissions_own_only, false);
});

test('BQ-05 who sees what: rep without money.edit sees only own commission; assigned-only sees only its jobs; no money.view is 403', async () => {
  const t = await tenant();
  const f = await fixture(t);
  const r = await f.b.get();
  assert.equal(r.statusCode, 200, r.body);
  const jb = r.json();
  const ava = jb.extra.leaderboard.find(x => x.sales_rep === 'Ava Aster'); const bo = jb.extra.leaderboard.find(x => x.sales_rep === 'Bo Birch');
  assert.equal(ava.commission_cents, null, "rep B never sees rep A's commission");
  assert.equal(bo.commission_cents, 60000, 'rep B sees their own');
  assert.equal(jb.extra.commissions_own_only, true);
  const board = jb.tables.find(x => x.title === 'Team leaderboard');
  assert.equal(board.rows.find(x => x.sales_rep === 'Ava Aster').commission_usd, null);
  assert.ok(!JSON.stringify(jb).includes('100000') && !JSON.stringify(jb).includes('1,000.00'), 'no trace of the $1,000 Ava commission');
  const csv = await f.b.b.get(`/field/performance?project=${t.projectId}&format=csv&table=2`);
  assert.equal(csv.statusCode, 200); assert.doesNotMatch(csv.body, /1,000\.00|100000/);

  const crew = await member(t, 'perf-crew@example.com', ['jobs.view', 'time.edit', 'documents.view', 'jobs.assigned_only']);
  const denied = await crew.get();
  assert.equal(denied.statusCode, 403); assert.match(denied.json().message, /money\.view/);
  assert.equal((await crew.b.get(`/field/performance?project=${t.projectId}&format=csv&table=0`)).statusCode, 404, 'no table to export without money.view');

  const lead = await member(t, 'perf-lead@example.com', ['jobs.view', 'money.view', 'jobs.assigned_only']);
  await team.assign(t.scope, { job_id: f.j2.id, user_id: lead.userId, role_label: 'crew' });
  const mine = (await lead.get()).json().extra;
  assert.deepEqual([mine.totals.won, mine.totals.lost, mine.totals.won_cents], [1, 0, 600000], 'only the assigned job counts');
  assert.deepEqual(mine.leaderboard.map(x => x.sales_rep), ['Bo Birch']);
  assert.ok(!JSON.stringify(mine).includes('Cy Cedar'));
});

test('BQ-05 page + CSV: phone-safe tables, formula guard on CSV, IA entry and months bound', async () => {
  const t = await tenant();
  await fixture(t);
  const page = await t.b.get(`/field/performance?project=${t.projectId}`);
  assert.equal(page.statusCode, 200, page.body);
  for (const title of ['Monthly trend', 'Lead sources', 'Team leaderboard', 'Lost jobs', 'Lost reasons']) assert.match(page.body, new RegExp(title));
  assert.match(page.body, /table-scroll|table-wrap/, 'tables sit inside the horizontal scroll wrapper');
  assert.match(page.body, /\$16,500\.00/);
  const csv = await t.b.get(`/field/performance?project=${t.projectId}&format=csv&table=1`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /'=HYPERLINK/, 'a lead source that starts with = opens as text');
  const j = (await t.get('&months=99')).json();
  assert.equal(j.extra.months, perf.MONTHS_MAX); assert.equal(j.extra.trend.length, perf.MONTHS_MAX);
  assert.equal((await t.get('&months=3')).json().extra.trend.length, 3);
  const { allTools } = await import('../src/ia.js');
  assert.ok(allTools().some(x => x.toolkit === 'field' && x.slug === 'performance'));
});
