// test/r11-jobs.profit.test.js — r11 track A (jobs):
//   BUG-017: Job Profit takes tracked labor out (GP after labor) and flags losing jobs (styled row + JSON flag).
//   BUG-019 (job half): the Job page and Job Profit show the contract value after SIGNED change orders, read from
//            field_change_orders (draft / sent / declined change orders do not count).
// Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const store = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS profit' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'profit.example']);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const must = async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, `${tool} ${payload.action}: ${r.body}`); return r.json().result; };
  return { workspaceId, userId, projectId, b, read, must, scope: { workspaceId, projectId, userId } };
}
async function changeOrder(t, jobId, deltaCents, status) {
  const doc = await q("INSERT INTO crm_documents (workspace_id, project_id, kind, title, public_token) VALUES (?,?, 'proposal', 'P', ?)", [t.workspaceId, t.projectId, Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)]).catch(() => null);
  const docId = doc ? doc.insertId : 1;
  const p = await q("INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status) VALUES (?,?,?,?, '[]', 'signed')", [t.workspaceId, t.projectId, docId, jobId]);
  await q("INSERT INTO field_change_orders (workspace_id, project_id, proposal_id, number, description, `lines`, delta_cents, status, public_token) VALUES (?,?,?,1,'Extra decking','[]',?,?,?)",
    [t.workspaceId, t.projectId, p.insertId, deltaCents, status, Math.random().toString(16).slice(2).padEnd(32, '0').slice(0, 32)]);
}
const kpi = (body, label) => body.kpis.find(k => k.label === label);

test('BUG-017: tracked labor is subtracted (GP after labor) and a losing job is flagged in JSON and styled in HTML', async () => {
  const t = await tenant();
  const win = await t.must('board', { action: 'create', customer_name: 'Wren Winner', address: '1 Fake St', price: '1000', status: 'Sold' });
  const lose = await t.must('board', { action: 'create', customer_name: 'Lark Loser', address: '2 Fake St', price: '300', status: 'Sold' });
  await t.must('job', { action: 'add-cost', job_id: win.id, materials: '400' });
  await t.must('job', { action: 'add-cost', job_id: lose.id, materials: '250' });
  const w = await t.must('timesheets', { action: 'add-worker', name: 'Wade Worker', rate: '30' });
  await t.must('job', { action: 'add-time', job_id: lose.id, worker_id: w.id, date: '2026-10-01', minutes: '271' }); // $135.50
  await t.must('job', { action: 'add-time', job_id: win.id, worker_id: w.id, date: '2026-10-01', minutes: '60' }); // $30
  const body = await t.read('profit');
  const rows = Object.fromEntries(body.extra.jobs.map(r => [r.id, r]));
  assert.equal(rows[lose.id].labor_cost_cents, 13550);
  assert.equal(rows[lose.id].gross_profit_cents, 5000, 'GP before labor is unchanged');
  assert.equal(rows[lose.id].gross_profit_after_labor_cents, 5000 - 13550);
  assert.equal(rows[lose.id].negative_margin, true, 'flagged in JSON');
  assert.equal(rows[win.id].gross_profit_after_labor_cents, 60000 - 3000);
  assert.equal(rows[win.id].negative_margin, false);
  assert.equal(body.extra.totals.gross_profit_after_labor_cents, 5000 - 13550 + 57000);
  assert.equal(body.extra.totals.negative_jobs, 1);
  assert.match(kpi(body, 'GP after labor').sub, /1 job losing money/);
  const sorted = await t.read('profit', '&sort=gross_profit_after_labor');
  assert.equal(sorted.extra.jobs[0].id, lose.id);
  const html = await t.b.get(`/field/profit?project=${t.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /data-negative="1"/);
  assert.match(html.body, /losing money/);
  // The Job page carries the same numbers.
  const page = await t.read('job', `&job=${lose.id}`);
  assert.equal(page.extra.record.totals.money.gross_profit_after_labor_cents, 5000 - 13550);
  assert.match(kpi(page, 'GP after labor').sub, /losing money/);
});

test('BUG-019: contract value after signed change orders on the Job page and Job Profit (draft and declined do not count)', async () => {
  const t = await tenant();
  const job = await t.must('board', { action: 'create', customer_name: 'Cora Change', address: '3 Fake St', price: '1000', status: 'Sold' });
  await changeOrder(t, job.id, 26000, 'signed');
  await changeOrder(t, job.id, 5000, 'draft');
  await changeOrder(t, job.id, 7000, 'declined');
  await changeOrder(t, job.id, -1000, 'signed');
  const page = await t.read('job', `&job=${job.id}`);
  const m = page.extra.record.totals.money;
  assert.equal(m.price_cents, 100000, 'the job price is not changed by a change order');
  assert.equal(m.co_cents, 25000);
  assert.equal(m.contract_cents, 125000);
  assert.equal(kpi(page, 'Contract value').value, store.money(125000));
  assert.match(kpi(page, 'Contract value').sub, /signed change orders/);
  const profit = await t.read('profit');
  const row = profit.extra.jobs.find(r => r.id === job.id);
  assert.equal(row.contract_cents, 125000);
  assert.equal(profit.extra.totals.contract_cents, 125000);
  const html = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Contract value/);
});
