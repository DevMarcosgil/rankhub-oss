// test/field.jn108.test.js — JobNimbus batch 3 (migration 108) through the HTTP tool pages and the store: the report
// builder on every record type, filters / group_by / aggregates, presets, bulk edit with the revision guard,
// budgets vs actuals (Job page + Job Profit), commissions, scheduled exports + alerts through the real tick(),
// the per-user dashboard, Excel and the full data export zip, tenant isolation and the 095 trash filter.
// Same harness as test/field.store.test.js. Every name and number is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const reports = await import('../src/field/reports.js');
const messaging = await import('../src/crm/messaging.js');
const bc = await import('../src/field/budget-commissions.js');
const { zipEntries } = await import('../src/util/zip.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); reports.resetCaps(); reports.deps.mail = undefined; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
// One of every record the builder reads. Alder is sold with costs, A/P, A/R (part paid, overdue) and time;
// Birch is a quote; there is a task, an estimate, an invoice with a payment and a company expense.
async function seed(s) {
  const alder = await field.createJobTx(s, { customer_name: 'Ada Alder', price: '10,000', status: 'Sold', sales_rep: 'Rita Rep', lead_source: 'Yard sign', type: 'Reroof', date_sales: field.businessDay().date });
  await field.addCost(s, { job_id: alder.id, materials: '3000', sub_labor: '1000', employee_labor: '500' });
  await field.addAp(s, { job_id: alder.id, supplier: 'Fake Supply Co', amount: '700' });
  await field.addAr(s, { job_id: alder.id, amount: '10000', paid: '4000', due_date: '2020-01-01' });
  const birch = await field.createJobTx(s, { customer_name: 'Bo Birch', price: '2,500', status: 'Bid Submitted', sales_rep: 'Sam Seller', type: 'Repair' });
  const worker = await field.createWorker(s, { name: 'Pat Pine', rate: '30' });
  await field.addTimeEntry(s, { job_id: alder.id, worker_id: worker.id, date: '2026-09-01', start: '08:00', end: '10:00' });
  const contact = await one('SELECT id FROM crm_contacts WHERE project_id=? AND name=?', [s.projectId, 'Ada Alder']);
  await q("UPDATE crm_contacts SET source='referral' WHERE id=?", [contact.id]);
  const task = await crm.createTaskTx(s, { contact_id: contact.id, title: 'Call about gutters' });
  for (const [kind, num, total, paid] of [['estimate', 'E-1', 250000, 0], ['invoice', 'I-1', 1000000, 400000]]) {
    await q('INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, total_cents, paid_cents, issue_date, due_date, public_token) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [s.workspaceId, s.projectId, kind, num, kind === 'invoice' ? 'partial' : 'sent', contact.id, total, paid, '2026-09-01', '2026-09-15', `${kind}${s.projectId}`.padEnd(32, 'x')]);
  }
  const inv = await one("SELECT id FROM crm_documents WHERE project_id=? AND kind='invoice'", [s.projectId]);
  await q('INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, received_on, request_key) VALUES (?,?,?,?,?,?,?)', [s.workspaceId, s.projectId, inv.id, 400000, 'check', '2026-09-10', `k-${s.projectId}`.padEnd(36, '0')]);
  await q('INSERT INTO field_company_expenses (workspace_id, project_id, supplier, amount_cents, invoice_date) VALUES (?,?,?,?,?)', [s.workspaceId, s.projectId, 'Office Rent LLC', 120000, '2026-09-01']);
  await reports.seedPresets(s); // r11 BUG-048: a GET no longer writes presets; the explicit "Add preset reports" action does
  return { alder, birch, worker, contact, task };
}

test('presets are seeded once per project (explicit action, r11 BUG-048) and every record type runs through the builder', async () => {
  const a = await tenant('owner-a@example.com');
  await seed(a.scope);
  let vm = await a.read('report-builder');
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.reports.length, reports.PRESETS.length, 'all presets seeded');
  assert.deepEqual(vm.extra.reports.map(r => r.name).sort(), reports.PRESETS.map(p => p.name).sort());
  vm = await a.read('report-builder');
  assert.equal(vm.extra.reports.length, reports.PRESETS.length, 'a second visit adds nothing');
  const expected = { contacts: 2, jobs: 2, tasks: 1, estimates: 1, invoices: 1, payments: 1, ar: 1, costs: 2, time_entries: 1, expenses: 1, commissions: 0 };
  for (const [type, n] of Object.entries(expected)) {
    const r = await a.read('report-builder', `&record_type=${type}`);
    assert.equal(r.extra.error, null, `${type}: ${r.extra.error}`);
    assert.equal(r.extra.run.total, n, `${type} row count`);
    assert.ok(r.source.fetchedAt, 'source and fetched-at on the page');
  }
  const log = await a.read('report-builder', '&record_type=log');
  assert.ok(log.extra.run.total >= 5, 'Job Log rows from the seed');
  const activity = await a.read('report-builder', '&record_type=activity');
  assert.ok(activity.extra.run.total >= 1);
});

test('filters, sort, group_by and aggregates; presets compute A/R aging, sold jobs, days in status and lead-source revenue', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder } = await seed(a.scope);
  const r = await a.read('report-builder', '&record_type=jobs&columns=job_code&columns=price_cents&columns=sales_rep&f1_field=price_cents&f1_op=gt&f1_value=3000&f2_field=status&f2_op=in&f2_value=Sold,Paid&agg1_field=price_cents&agg1_fn=sum&sort_field=price_cents&sort_dir=desc');
  assert.equal(r.extra.run.total, 1);
  assert.equal(r.extra.run.rows[0].job_code, alder.job_code);
  assert.equal(r.extra.run.rows[0].price_cents, 1000000);
  assert.equal(r.extra.run.summary.sum__price_cents, 1000000);
  const g = await a.read('report-builder', '&record_type=jobs&group_field=sales_rep&agg1_field=price_cents&agg1_fn=sum&agg2_field=price_cents&agg2_fn=max');
  assert.deepEqual(g.extra.run.groups.map(x => [x.key, x.count__all, x.sum__price_cents]), [['Rita Rep', 1, 1000000], ['Sam Seller', 1, 250000]]);
  const bad = await a.read('report-builder', '&record_type=jobs&columns=password_hash');
  assert.match(bad.extra.error, /not a field of Jobs/, 'unknown column is an error message, not SQL');
  const list = (await a.read('report-builder')).extra.reports;
  const run = async name => (await a.read('report-builder', `&report=${list.find(x => x.name === name).id}`)).extra.run;
  const aging = await run('A/R Aging');
  assert.deepEqual(aging.groups.map(x => [x.key, x.sum__balance_cents]), [['90+', 600000]], 'due 2020-01-01, 6,000 still open');
  const unpaid = await run('Unpaid Invoices');
  assert.equal(unpaid.summary.sum__balance_cents, 600000);
  const sold = await run('Sold Jobs (this month)');
  assert.equal(sold.total, 1);
  assert.equal(sold.summary.sum__price_cents, 1000000);
  const days = await run('Days in Lead Status');
  assert.equal(days.total, 1, 'only the quote');
  assert.equal(days.rows[0].days_in_status, 0, 'updated today (no status_changed_at on main)');
  const src = await run('Revenue by lead source');
  assert.deepEqual(src.groups.map(x => [x.key, x.sum__price_cents, x.sum__received_cents]), [['referral', 1000000, 400000]]);
  const yoy = await run('Sold revenue by month (year over year)');
  assert.equal(yoy.groups.length, 1);
  assert.ok('prior_year' in yoy.groups[0]);
});

test('builder saves column order and includes or excludes literal text terms across exports', async () => {
  const a = await tenant('owner@example.com');
  await seed(a.scope);
  const save = await a.must('report-builder', {
    action: 'create', name: 'Selected contacts', record_type: 'contacts', columns: ['email', 'name'],
    order_email: '2', order_name: '1', f1_field: 'name', f1_op: 'contains_any', f1_value: 'Ada,Birch',
    f2_field: 'name', f2_op: 'excludes_all', f2_value: 'Birch,100%_',
  });
  const report = await a.read('report-builder', `&report=${save.result.id}`);
  assert.deepEqual(report.extra.definition.columns, ['name', 'email']);
  assert.deepEqual(report.extra.run.rows.map(r => r.name), ['Ada Alder']);
  const csv = await a.b.get(`/field/report-builder?project=${a.projectId}&report=${save.result.id}&format=csv&table=0`);
  assert.match(csv.body, /^Name,Email\r?\nAda Alder,/);
  const all = await a.read('report-builder', '&record_type=contacts&f1_field=name&f1_op=contains_all&f1_value=Ada,Alder');
  assert.deepEqual(all.extra.run.rows.map(r => r.name), ['Ada Alder']);
  const wildcard = await a.read('report-builder', '&record_type=contacts&f1_field=name&f1_op=contains_any&f1_value=%25');
  assert.equal(wildcard.extra.run.total, 0);
});

test('builder groups completed jobs by crew, and reports the location and planned budget on a job', async () => {
  const a = await tenant('owner@example.com');
  const { alder, birch } = await seed(a.scope);
  const loc = await q("INSERT INTO workspace_locations (workspace_id,name) VALUES (?,?)", [a.workspaceId, 'Main office']);
  await q('UPDATE field_jobs SET crew=?,location_id=?,date_build_start=?,date_build_end=?,date_completed=? WHERE id=?',
    ['Crew A', loc.insertId, '2026-09-01', '2026-09-03', field.businessDay().date, alder.id]);
  await q('UPDATE field_jobs SET crew=?,date_completed=NULL WHERE id=?', ['Crew A', birch.id]);
  await bc.setBudget(a.scope, { job_id: alder.id, cost_type: 'materials', planned: '1,234.56' });
  const presets = await a.read('report-builder');
  const prod = presets.extra.reports.find(r => r.preset === 'completed_by_crew');
  assert.ok(prod, 'the Production folder includes completed jobs by crew');
  const results = await a.read('report-builder', `&report=${prod.id}`);
  assert.deepEqual(results.extra.run.groups.map(r => [r.key, r.count__all, r.avg__build_days]), [['Crew A', 1, 3]]);
  assert.equal(results.extra.run.rows[0].location, 'Main office');
  const budgets = await a.read('report-builder', '&record_type=budgets&group_field=cost_type&agg1_field=planned_cents&agg1_fn=sum');
  assert.deepEqual(budgets.extra.run.groups.map(r => [r.key, r.sum__planned_cents]), [['materials', 123456]]);
});

test('the inbound email activity preset excludes drafts and texts and can be pinned to the dashboard', async () => {
  const a = await tenant('owner@example.com');
  const { contact } = await seed(a.scope);
  for (const channel of ['email', 'sms']) {
    const conv = await messaging.openConversation(a.scope, { contact_id: contact.id, channel });
    await messaging.logInbound(a.scope, { conversation_id: conv.id, body: 'Sample reply' });
    if (channel === 'email') await messaging.saveDraft(a.scope, { conversation_id: conv.id, subject: 'Following up', body: 'Draft reply' });
  }
  const list = (await a.read('report-builder')).extra.reports;
  const inbox = list.find(r => r.preset === 'inbound_email_activity');
  assert.ok(inbox);
  const report = await a.read('report-builder', `&report=${inbox.id}`);
  assert.equal(report.extra.run.total, 1);
  assert.equal(report.extra.run.rows[0].detail, 'email logged by staff');
  await a.must('dashboard-mine', { action: 'add-widget', report_id: inbox.id, kind: 'top10' });
  const dashboard = await a.read('dashboard-mine');
  assert.equal(dashboard.extra.widgets[0].total, 1);
  const byJobSource = list.find(r => r.preset === 'job_lead_source_revenue');
  assert.ok(byJobSource);
  const revenue = await a.read('report-builder', `&report=${byJobSource.id}`);
  assert.deepEqual(revenue.extra.run.groups.map(g => [g.key, g.sum__received_cents]), [['Yard sign', 400000]]);
});

test('save, update, CSV and Excel exports, tenant isolation', async () => {
  const a = await tenant('owner-a@example.com');
  const z = await tenant('owner-z@example.com');
  await seed(a.scope);
  const saved = await a.must('report-builder', { action: 'create', name: 'Big jobs', folder: 'Sales', shared_set: '1', shared: '1', record_type: 'jobs', columns: ['job_code', 'price_cents'], f1_field: 'price_cents', f1_op: 'gt', f1_value: '5000' });
  const id = saved.result.id;
  const vm = await a.read('report-builder', `&report=${id}`);
  assert.equal(vm.extra.report.name, 'Big jobs');
  assert.equal(vm.extra.run.total, 1);
  await a.must('report-builder', { action: 'update', report_id: id, name: 'Big jobs v2', shared_set: '1', record_type: 'jobs', columns: ['job_code'], sort_field: 'job_code', sort_dir: 'asc' });
  const upd = await a.read('report-builder', `&report=${id}`);
  assert.equal(upd.extra.report.name, 'Big jobs v2');
  assert.equal(upd.extra.report.shared, false, 'unticked box saves private');
  assert.deepEqual(upd.extra.definition.columns, ['job_code']);
  const csv = await a.b.get(`/field/report-builder?project=${a.projectId}&report=${id}&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /^Job ID\r\n\d{2}-\d+-Alder\r\n\d{2}-\d+-Birch\r\n$/);
  const x = await a.b.get(`/x/field/report.xlsx?project=${a.projectId}&report=${id}`);
  assert.equal(x.statusCode, 200);
  assert.match(x.headers['content-type'], /spreadsheetml/);
  const parts = zipEntries(x.rawPayload);
  assert.ok(parts.some(p => p.name === 'xl/worksheets/sheet1.xml'));
  assert.match(parts.find(p => p.name === 'xl/worksheets/sheet1.xml').data.toString(), /Alder/);
  // Another workspace sees neither the report nor its rows.
  const other = await z.read('report-builder', `&report=${id}`);
  assert.match(other.extra.error, /Report not found/);
  assert.equal((await z.read('report-builder', '&record_type=jobs')).extra.run.total, 0);
  assert.equal((await z.b.get(`/x/field/report.xlsx?project=${a.projectId}&report=${id}`)).statusCode, 404, 'not your project');
  const del = await z.act('report-builder', { action: 'delete', report_id: id });
  assert.equal(del.statusCode, 404);
});

test('bulk edit jobs from a result set: revision guard skips a changed row; logged to the Job Log; tasks too', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, birch, task } = await seed(a.scope);
  const vm = await a.read('report-builder', '&record_type=jobs');
  const guards = Object.fromEntries(vm.extra.run.rows.map(r => [r.id, r._guard]));
  // Birch changes after the page loaded.
  const b0 = await one('SELECT revision FROM field_jobs WHERE id=?', [birch.id]);
  await field.updateJob(a.scope, { job_id: birch.id, revision: b0.revision, crew: 'Other crew' });
  const res = await a.must('report-builder', { action: 'bulk-jobs', record_type: 'jobs', items: [guards[alder.id], guards[birch.id]], status: 'Scheduled', crew: 'Crew A' });
  assert.equal(res.result.updated, 1);
  assert.equal(res.result.conflicts.length, 1);
  assert.equal(res.result.conflicts[0].id, birch.id);
  const al = await one('SELECT status, crew FROM field_jobs WHERE id=?', [alder.id]);
  assert.deepEqual([al.status, al.crew], ['Scheduled', 'Crew A']);
  assert.equal((await one('SELECT crew FROM field_jobs WHERE id=?', [birch.id])).crew, 'Other crew', 'the conflicting row is untouched');
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND said LIKE 'Bulk edit from a report%'", [alder.id]), 'per-job log line');
  assert.ok(await one("SELECT id FROM field_log WHERE kind='bulk' AND said LIKE 'Bulk edit of 2 jobs: 1 updated, 1 skipped%'"));
  const aRev = (await one('SELECT revision FROM field_jobs WHERE id=?', [alder.id])).revision;
  const bad = await a.act('report-builder', { action: 'bulk-jobs', items: [`${alder.id}:${aRev}`], status: 'Won' });
  assert.equal(bad.statusCode, 200);
  assert.equal(bad.json().result.errors.length, 1, 'an invalid status is refused per row');
  // Round 3: a status-only bulk edit leaves one status line on the job (no update_job line repeating it); the bulk
  // summary line still records the edit.
  const fromId = Number((await one('SELECT COALESCE(MAX(id), 0) AS n FROM field_log WHERE job_id=?', [alder.id])).n);
  const so = await a.must('report-builder', { action: 'bulk-jobs', items: [`${alder.id}:${aRev}`], status: 'In Progress' });
  assert.equal(so.result.updated, 1);
  assert.deepEqual((await q('SELECT kind, said FROM field_log WHERE job_id=? AND id>? ORDER BY id', [alder.id, fromId])).map(r => [r.kind, r.said]), [['status', 'Status: Scheduled → In Progress']]);
  assert.ok(await one("SELECT id FROM field_log WHERE kind='bulk' AND job_id IS NULL AND said LIKE 'Bulk edit of 1 job: 1 updated%'"));
  const t = await a.read('report-builder', '&record_type=tasks');
  const tg = t.extra.run.rows[0]._guard;
  assert.equal(tg, `${task.id}:open`);
  const tr = await a.must('report-builder', { action: 'bulk-tasks', items: [tg], complete: '1', assignee_id: String(a.userId) });
  assert.equal(tr.result.updated, 1);
  const row = await one('SELECT completed_at, assignee_id FROM crm_tasks WHERE id=?', [task.id]);
  assert.ok(row.completed_at); assert.equal(row.assignee_id, a.userId);
  const again = await a.must('report-builder', { action: 'bulk-tasks', items: [tg], complete: '0' });
  assert.equal(again.result.conflicts.length, 1, 'the old open guard no longer matches');
});

test('budgets vs actuals: Budget tab variance per cost type and planned / variance on Job Profit', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder } = await seed(a.scope);
  await a.must('job', { action: 'set-budget', job_id: alder.id, cost_type: 'materials', planned: '2,500', note: 'From the estimate' });
  await a.must('job', { action: 'set-budget', job_id: alder.id, cost_type: 'sub_labor', planned: '1500' });
  await a.must('job', { action: 'set-budget', job_id: alder.id, cost_type: 'materials', planned: '2,800' });
  const vm = await a.read('job', `&job=${alder.id}&tab=budget`);
  assert.equal(vm.extra.tab, 'budget');
  const line = k => vm.extra.budget.lines.find(l => l.cost_type === k);
  assert.deepEqual([line('materials').planned_cents, line('materials').actual_cents, line('materials').variance_cents], [280000, 300000, -20000], 'over budget by $200');
  assert.deepEqual([line('sub_labor').planned_cents, line('sub_labor').actual_cents, line('sub_labor').variance_cents], [150000, 100000, 50000]);
  assert.equal(line('other').planned_cents, null); assert.equal(line('other').actual_cents, 70000, 'A/P is the other bucket');
  assert.equal(vm.extra.budget.totals.variance_cents, 30000);
  assert.equal(vm.extra.budget.tracked_labor_cents, 6000, '2h x $30');
  assert.ok(await one("SELECT id FROM field_log WHERE job_id=? AND kind='budget' AND said LIKE 'Budget Materials: $2,500.00 → $2,800.00%'", [alder.id]));
  const profit = await a.read('profit');
  assert.equal(profit.state, 'ok', profit.message);
  assert.equal(profit.extra.has_budgets, true);
  const pj = profit.extra.jobs.find(j => j.id === alder.id);
  assert.equal(pj.planned_cents, 430000);
  assert.equal(pj.variance_cents, 430000 - pj.total_cost_cents);
  assert.equal(profit.extra.jobs.find(j => j.id !== alder.id).planned_cents, null);
  const page = await a.b.get(`/field/job?project=${a.projectId}&job=${alder.id}&tab=budget`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Budget vs actual/); assert.match(page.body, /aria-current="page">Budget</);
  const pp = await a.b.get(`/field/profit?project=${a.projectId}`);
  assert.match(pp.body, />Planned</);
  const bad = await a.act('job', { action: 'set-budget', job_id: alder.id, cost_type: 'fuel', planned: '1' });
  assert.equal(bad.statusCode, 400);
});

test('commissions: plans, compute on gross profit / revenue / collected, status to paid, report preset', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, birch, worker } = await seed(a.scope);
  const gp = (await a.must('commissions', { action: 'create-plan', name: 'GP 10%', basis: 'gross_profit', rate_pct: '10' })).result;
  const rev = (await a.must('commissions', { action: 'create-plan', name: 'Rev 2% + $50', basis: 'revenue', rate_pct: '2', flat: '50' })).result;
  const col = (await a.must('commissions', { action: 'create-plan', name: 'Collected 5%', basis: 'collected', rate_pct: '5' })).result;
  // Alder: price 10,000; costs 4,500 + A/P 700 = 5,200; gross profit 4,800; collected 4,000.
  const c1 = (await a.must('job', { action: 'compute-commission', job_id: alder.id, plan_id: gp.id })).result;
  assert.deepEqual([c1.rep, c1.basis_cents, c1.computed_cents], ['Rita Rep', 480000, 48000]);
  const c2 = (await a.must('job', { action: 'compute-commission', job_id: alder.id, plan_id: rev.id, worker_id: worker.id })).result;
  assert.deepEqual([c2.rep, c2.basis_cents, c2.computed_cents], ['Pat Pine', 1000000, 25000]);
  const c3 = (await a.must('job', { action: 'compute-commission', job_id: alder.id, plan_id: col.id })).result;
  assert.equal(c3.computed_cents, 20000);
  assert.equal(bc.computeCommission({ rate_bp: 1000, flat_cents: 0 }, -5000), -500, 'a loss gives a negative commission');
  const page = await a.read('commissions');
  assert.equal(page.extra.totals.pending_cents, 93000);
  await a.must('commissions', { action: 'set-status', commission_id: c1.id, status: 'paid' });
  const paid = await one('SELECT status, paid_at FROM field_commissions WHERE id=?', [c1.id]);
  assert.equal(paid.status, 'paid'); assert.ok(paid.paid_at);
  assert.equal((await a.act('commissions', { action: 'remove-commission', commission_id: c1.id })).statusCode, 409, 'a paid row stays on the books');
  const filtered = await a.read('commissions', '&status=paid');
  assert.equal(filtered.extra.rows.length, 1);
  const list = (await a.read('report-builder')).extra.reports;
  const preset = await a.read('report-builder', `&report=${list.find(r => r.name === 'Commissions').id}`);
  assert.equal(preset.extra.run.total, 3);
  assert.equal(preset.extra.run.summary.sum__computed_cents, 93000);
  await a.must('commissions', { action: 'retire-plan', plan_id: gp.id });
  assert.equal((await a.act('job', { action: 'compute-commission', job_id: alder.id, plan_id: gp.id })).statusCode, 409);
  const nojob = await a.act('job', { action: 'compute-commission', job_id: birch.id, plan_id: rev.id });
  assert.equal(nojob.statusCode, 200, 'a priced quote still has revenue');
  assert.ok(await one("SELECT id FROM field_log WHERE kind='commission' AND said LIKE 'Commission for Rita Rep on plan \"GP 10%\": $480.00%'"));
});

test('scheduled export + alert on the jobs worker: sent:false without SMTP is recorded; an alert fires once a day into the Job Log', async () => {
  const a = await tenant('owner-a@example.com');
  await seed(a.scope);
  const list = (await a.read('report-builder')).extra.reports;
  const unpaid = list.find(r => r.name === 'Unpaid Invoices');
  const sched = await a.must('report-builder', { action: 'add-schedule', report: unpaid.id, report_id: unpaid.id, cadence: 'daily', file_format: 'xlsx', recipients: 'office@example.com' });
  assert.equal(sched.result.format, 'xlsx');
  assert.equal((await a.act('report-builder', { action: 'add-schedule', report_id: unpaid.id, cadence: 'hourly', recipients: 'x@example.com' })).statusCode, 400);
  await a.must('report-builder', { action: 'add-alert', report: unpaid.id, report_id: unpaid.id, metric: 'balance_cents', comparator: 'gt', threshold: '1,000' });
  const jobs = await q("SELECT id, state FROM jobs WHERE type='field_report_schedule'");
  assert.equal(jobs.length, 1, 'one dedupe-keyed series row');
  await reports.ensureScheduleJob();
  assert.equal((await q("SELECT id FROM jobs WHERE type='field_report_schedule'")).length, 1);
  let s = await tick({ budgetMs: 20000 });
  assert.equal(s.ran, 1); assert.equal(s.requeued, 1);
  const row = await one('SELECT last_run_at, last_result FROM field_report_schedules WHERE id=?', [sched.result.id]);
  assert.ok(row.last_run_at);
  assert.deepEqual(JSON.parse(row.last_result), { sent: false, reason: 'needs SMTP_HOST, SMTP_USER, SMTP_PASS' });
  const alert = await one('SELECT * FROM field_report_alerts');
  assert.equal(Number(alert.last_seen_value), 600000); assert.ok(alert.last_fired_at);
  // With jn107's per-user crm_notifications installed (#92 merged first) the notice is the owner's row; else the Job Log.
  const per = (await reports.caps(a.scope)).notifications?.has('user_id');
  const notice = per ? await one("SELECT body AS said FROM crm_notifications WHERE kind='report_alert'") : await one("SELECT * FROM field_log WHERE kind='alert'");
  assert.match(notice.said, /Report alert: Unpaid Invoices — sum of Balance is above \$1,000\.00 \(now \$6,000\.00\)/);
  // Pull the series forward: same Eastern day, so neither the daily export nor the alert repeats.
  await q("UPDATE jobs SET run_after = NOW() - INTERVAL 1 MINUTE WHERE type='field_report_schedule'");
  s = await tick({ budgetMs: 20000 });
  assert.equal(s.ran, 1);
  assert.equal(Number((await one(per ? "SELECT COUNT(*) AS n FROM crm_notifications WHERE kind='report_alert'" : "SELECT COUNT(*) AS n FROM field_log WHERE kind='alert'")).n), 1);
  // With a mail transport: the attachment is a real xlsx.
  const sent = [];
  reports.deps.mail = { isConfigured: () => true, sendMail: async m => { sent.push(m); return { sent: true }; } };
  const now = await a.must('report-builder', { action: 'send-now', report: unpaid.id, schedule_id: sched.result.id });
  assert.equal(now.result.sent, true);
  assert.equal(sent[0].to[0], 'office@example.com');
  assert.match(sent[0].attachments[0].filename, /^Unpaid_Invoices-\d{4}-\d{2}-\d{2}\.xlsx$/);
  assert.ok(zipEntries(sent[0].attachments[0].content).some(e => e.name === 'xl/workbook.xml'));
  // Removing both ends the series on its next run.
  await a.must('report-builder', { action: 'remove-schedule', report: unpaid.id, schedule_id: sched.result.id });
  await a.must('report-builder', { action: 'remove-alert', report: unpaid.id, alert_id: alert.id });
  await q("UPDATE jobs SET run_after = NOW() - INTERVAL 1 MINUTE WHERE type='field_report_schedule'");
  s = await tick({ budgetMs: 20000 });
  assert.equal(s.done, 1);
});

test('My Dashboard: per-user widgets (count, sum, top 10), max six, order, not shared between users', async () => {
  const a = await tenant('owner-a@example.com');
  await seed(a.scope);
  const list = (await a.read('report-builder')).extra.reports;
  const unpaid = list.find(r => r.name === 'Unpaid Invoices');
  const sold = list.find(r => r.name === 'Sold Jobs (this month)');
  await a.must('dashboard-mine', { action: 'add-widget', report_id: sold.id, kind: 'count' });
  await a.must('dashboard-mine', { action: 'add-widget', report_id: unpaid.id, kind: 'sum', metric: 'balance_cents' });
  const top = await a.must('dashboard-mine', { action: 'add-widget', report_id: sold.id, kind: 'top10' });
  const notSum = await a.act('dashboard-mine', { action: 'add-widget', report_id: sold.id, kind: 'sum', metric: 'customer' });
  assert.equal(notSum.statusCode, 400, notSum.body.slice(0, 400));
  let vm = await a.read('dashboard-mine');
  assert.deepEqual(vm.extra.widgets.map(w => w.kind), ['count', 'sum', 'top10']);
  assert.equal(vm.extra.widgets[0].value, 1);
  assert.equal(vm.extra.widgets[1].value, 600000);
  assert.equal(vm.extra.widgets[2].rows.length, 1);
  assert.equal(vm.kpis[1].value, '$6,000.00');
  await a.must('dashboard-mine', { action: 'move-widget', widget_id: top.result.id, dir: 'up' });
  vm = await a.read('dashboard-mine');
  assert.deepEqual(vm.extra.widgets.map(w => w.kind), ['count', 'top10', 'sum']);
  for (let i = 0; i < 3; i++) await a.must('dashboard-mine', { action: 'add-widget', report_id: sold.id, kind: 'count' });
  assert.equal((await a.act('dashboard-mine', { action: 'add-widget', report_id: sold.id, kind: 'count' })).statusCode, 400, 'at most six');
  // A second login in the same workspace starts with an empty dashboard.
  const u2 = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [a.workspaceId, 'second@example.com', 'x', 'Second', 'admin']);
  const b2 = createBrowser(app, { cookie: `rh_session=${session(u2.insertId, a.workspaceId)}` });
  const r2 = await b2.get(`/field/dashboard-mine?format=json&project=${a.projectId}`);
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(r2.json().extra.widgets.length, 0);
  const page = await a.b.get(`/field/dashboard-mine?project=${a.projectId}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Sold Jobs \(this month\)/);
});

test('full data export: a streamed zip with one CSV per table, scoped to the project, no public tokens', async () => {
  const a = await tenant('owner-a@example.com');
  const z = await tenant('owner-z@example.com');
  await seed(a.scope);
  await seed(z.scope);
  const vm = await a.read('export');
  assert.equal(vm.extra.counts.find(c => c.name === 'jobs').rows, 2);
  const r = await a.b.get(`/x/field/export.zip?project=${a.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-type'], 'application/zip');
  const entries = zipEntries(r.rawPayload);
  const names = entries.map(e => e.name);
  for (const n of ['contacts.csv', 'jobs.csv', 'bids.csv', 'costs.csv', 'ap.csv', 'ar.csv', 'log.csv', 'tasks.csv', 'documents.csv', 'README.txt']) assert.ok(names.includes(n), n);
  const jobsCsv = entries.find(e => e.name === 'jobs.csv').data.toString();
  assert.equal(jobsCsv.trim().split('\r\n').length, 3, 'header + two of our jobs, none of the other tenant');
  assert.match(jobsCsv, /Alder/);
  const docs = entries.find(e => e.name === 'documents.csv').data.toString();
  assert.doesNotMatch(docs.split('\r\n')[0], /public_token/);
  const bids = entries.find(e => e.name === 'bids.csv').data.toString();
  assert.match(bids, /^id,workspace_id,project_id,job_id/, 'an empty table still has its header');
  const page = await a.b.get(`/field/export?project=${a.projectId}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Download zip/);
});

test('095 trash and labels: reports drop trashed jobs and offer labels (095 tables are migrated; no DDL here)', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, birch } = await seed(a.scope);
  try {
    reports.resetCaps();
    await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [birch.id]);
    const lb = await q('INSERT INTO field_job_labels (workspace_id, project_id, name) VALUES (?,?,?)', [a.workspaceId, a.projectId, 'Storm']);
    await q('INSERT INTO field_job_label_links (job_id, label_id) VALUES (?,?)', [alder.id, lb.insertId]);
    const jobs = await a.read('report-builder', '&record_type=jobs&columns=job_code&columns=labels&f1_field=labels&f1_op=contains&f1_value=Storm');
    assert.equal(jobs.extra.error, null, jobs.extra.error);
    assert.equal(jobs.extra.run.total, 1);
    assert.equal(jobs.extra.run.rows[0].labels, 'Storm');
    assert.ok(jobs.extra.meta.fields.some(f => f.key === 'labels'), 'labels offered in the builder');
    assert.equal((await a.read('report-builder', '&record_type=jobs')).extra.run.total, 1, 'the trashed quote is gone');
    const contacts = await a.read('report-builder', '&record_type=contacts&columns=name&columns=jobs&sort_field=name&sort_dir=asc');
    assert.deepEqual(contacts.extra.run.rows.map(r => [r.name, r.jobs]), [['Ada Alder', 1], ['Bo Birch', 0]]);
  } finally {
    reports.resetCaps();
  }
});

test('a role without money.view cannot open Reports, My Dashboard, Commissions, Data export or the downloads', async () => {
  const a = await tenant('owner-a@example.com');
  const crew = await q('INSERT INTO users (workspace_id, email, password_hash, name, role) VALUES (?,?,?,?,?)', [a.workspaceId, 'crew@example.com', 'x', 'Crew', 'member']).catch(() => null);
  if (!crew) return; // role names differ: covered by team tests
  await a.must('team', { action: 'seed-roles' });
  const role = await one("SELECT id FROM field_roles WHERE workspace_id=? AND name='Crew'", [a.workspaceId]);
  await a.must('team', { action: 'set-role', user_id: crew.insertId, role_id: role.id });
  const b = createBrowser(app, { cookie: `rh_session=${session(crew.insertId, a.workspaceId)}` });
  for (const tool of ['report-builder', 'dashboard-mine', 'commissions', 'export']) {
    const r = await b.get(`/field/${tool}?format=json&project=${a.projectId}`);
    assert.equal(r.statusCode, 403, `${tool}: ${r.body.slice(0, 120)}`);
  }
  assert.equal((await b.get(`/x/field/export.zip?project=${a.projectId}`)).statusCode, 403);
});

// #83 roles (Marcos 10/04): money.view sees reports; saving reports, schedules, alerts and bulk edits need jobs.edit;
// budgets and commissions need money.edit; the whole-project export zip is admin only.
test('#83: jobs.edit saves reports, money.edit changes budgets and commissions, admin exports the project', async () => {
  const a = await tenant('owner-roles@example.com');
  const seeded = await seed(a.scope);
  const mk = async (email, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
    const role = await team.createRole(a.scope, { name: 'Role ' + email, permissions });
    await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
    const b = createBrowser(app, { cookie: 'rh_session=' + session(r.insertId, a.workspaceId) });
    return { b, act: (tool, payload) => b.post('/field/' + tool + '?format=json&project=' + a.projectId, payload), get: tool => b.get('/field/' + tool + '?format=json&project=' + a.projectId) };
  };
  const looker = await mk('looker@example.com', ['jobs.view', 'money.view']);
  const lead = await mk('lead@example.com', ['jobs.view', 'jobs.edit', 'money.view']);
  const books = await mk('books@example.com', ['jobs.view', 'money.view', 'money.edit']);
  assert.equal((await looker.get('report-builder')).statusCode, 200, 'money.view reads reports');
  const report = { action: 'create', name: 'Role test', record_type: 'jobs', columns: ['job_code'] };
  assert.equal((await looker.act('report-builder', report)).statusCode, 403);
  assert.equal((await looker.act('report-builder', { action: 'bulk-jobs', ids: '1', crew: 'X' })).statusCode, 403);
  const made = await lead.act('report-builder', report);
  assert.equal(made.statusCode, 200, made.body);
  const jobId = seeded?.alder?.id || (await one('SELECT id FROM field_jobs WHERE workspace_id=? ORDER BY id LIMIT 1', [a.workspaceId])).id;
  const leadBudget = await lead.act('job', { action: 'set-budget', job_id: jobId, cost_type: 'materials', planned: '100' });
  assert.equal(leadBudget.statusCode, 403, leadBudget.body.slice(0, 400));
  assert.equal((await lead.act('commissions', { action: 'create-plan', name: 'Nope', basis: 'revenue', rate_pct: '1' })).statusCode, 403);
  const budget = await books.act('job', { action: 'set-budget', job_id: jobId, cost_type: 'materials', planned: '100' });
  assert.equal(budget.statusCode, 200, budget.body);
  const plan = await books.act('commissions', { action: 'create-plan', name: 'Books plan', basis: 'revenue', rate_pct: '1' });
  assert.equal(plan.statusCode, 200, plan.body);
  // Export: not for money.view or money.edit roles, yes for the owner.
  assert.equal((await books.get('export')).statusCode, 403);
  assert.equal((await books.b.get('/x/field/export.zip?project=' + a.projectId)).statusCode, 403);
  assert.equal((await a.b.get('/x/field/export.zip?project=' + a.projectId)).statusCode, 200);
  // PR #101 review: a custom role holding 'admin' but no money.view gets neither the zip (every table carries *_cents)
  // nor the export page that links to it; report.xlsx was already gated the same way. MUST-FAIL probe.
  const adminNoMoney = await mk('admin-no-money@example.com', ['jobs.view', 'admin']);
  const zip = await adminNoMoney.b.get('/x/field/export.zip?project=' + a.projectId);
  assert.equal(zip.statusCode, 403, 'admin without money.view: no export zip');
  assert.match(zip.body, /money\.view/);
  assert.equal(zip.rawPayload.subarray(0, 2).toString('latin1') === 'PK', false, 'no zip bytes');
  assert.equal((await adminNoMoney.get('export')).statusCode, 403, 'admin without money.view: no export page');
  const savedId = (await one('SELECT id FROM field_reports WHERE workspace_id=? ORDER BY id LIMIT 1', [a.workspaceId]).catch(() => null))?.id;
  if (savedId) assert.equal((await adminNoMoney.b.get(`/x/field/report.xlsx?project=${a.projectId}&report=${savedId}`)).statusCode, 403);
  assert.equal((await adminNoMoney.b.get(`/x/field/report.xlsx?project=${a.projectId}&record_type=jobs&columns=job_code`)).statusCode, 403, 'admin without money.view: no xlsx');
  // admin + money.view: the zip downloads.
  const adminMoney = await mk('admin-money@example.com', ['jobs.view', 'money.view', 'admin']);
  assert.equal((await adminMoney.b.get('/x/field/export.zip?project=' + a.projectId)).statusCode, 200);
});

// #90: a schedule mails money out under its creator's authority. Losing money.view pauses it on the next send;
// deactivating the creator pauses every schedule they made at once (team.deactivateUser).
test('#90: report schedules stop when their creator loses money.view or is deactivated', async () => {
  const a = await tenant('owner-sched@example.com');
  await seed(a.scope);
  // Scheduling is a 'publish' action (src/security.js), so over HTTP only workspace admins schedule; a member's
  // schedule comes in through the store. Workspace admins hold every field permission (team.permissionsFor).
  const mk = async (email, wsRole = 'member') => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', wsRole]);
    const role = await team.createRole(a.scope, { name: 'Role ' + email, permissions: ['jobs.view', 'jobs.edit', 'money.view'] });
    await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
    const b = createBrowser(app, { cookie: 'rh_session=' + session(r.insertId, a.workspaceId) });
    return { id: r.insertId, roleId: role.id, act: (tool, payload) => b.post('/field/' + tool + '?format=json&project=' + a.projectId, payload) };
  };
  const unpaid = (await a.read('report-builder')).extra.reports.find(r => r.name === 'Unpaid Invoices');
  const sent = [];
  reports.deps.mail = { isConfigured: () => true, sendMail: async m => { sent.push(m); return { sent: true }; } };
  const addVia = async u => { const r = await u.act('report-builder', { action: 'add-schedule', report: unpaid.id, report_id: unpaid.id, cadence: 'daily', recipients: 'office@example.com' }); assert.equal(r.statusCode, 200, r.body); return r.json().result.id; };

  // Loses money.view: the worker skips the send, pauses the row and writes one Job Log line.
  const lead = await mk('lead-sched@example.com');
  const s1 = (await reports.addSchedule({ ...a.scope, userId: lead.id }, { report_id: unpaid.id, cadence: 'daily', recipients: 'office@example.com' })).id;
  assert.equal(Number((await one('SELECT created_by FROM field_report_schedules WHERE id=?', [s1])).created_by), lead.id);
  await team.updateRole(a.scope, { role_id: lead.roleId, name: 'Role lead-sched@example.com', permissions: ['jobs.view', 'jobs.edit'] });
  const out = await reports.runSchedules();
  assert.equal(out.paused, 1); assert.equal(out.sent, 0);
  assert.equal(sent.length, 0, 'nothing mailed');
  let row = await one('SELECT enabled, last_result FROM field_report_schedules WHERE id=?', [s1]);
  assert.equal(Number(row.enabled), 0);
  assert.deepEqual(JSON.parse(row.last_result), { sent: false, paused: true, reason: 'paused: its creator no longer has money.view' });
  assert.match((await one("SELECT said FROM field_log WHERE kind='alert' AND said LIKE 'Report schedule%'")).said, new RegExp(`Report schedule ${s1} paused`));
  // send-now goes through the same check.
  const now = await a.must('report-builder', { action: 'send-now', report: unpaid.id, schedule_id: s1 });
  assert.equal(now.result.sent, false); assert.equal(now.result.paused, true);
  assert.equal(sent.length, 0);

  // Deactivated: deactivateUser pauses the schedule immediately; the owner's own schedule keeps sending.
  const other = await mk('other-sched@example.com', 'admin');
  const s2 = await addVia(other);
  const mine = (await a.must('report-builder', { action: 'add-schedule', report: unpaid.id, report_id: unpaid.id, cadence: 'daily', recipients: 'boss@example.com' })).result.id;
  await team.deactivateUser(a.scope, { user_id: other.id });
  row = await one('SELECT enabled, last_result FROM field_report_schedules WHERE id=?', [s2]);
  assert.equal(Number(row.enabled), 0);
  assert.equal(JSON.parse(row.last_result).reason, 'paused: its creator was deactivated');
  assert.ok(await one("SELECT id FROM field_log WHERE kind='role' AND said LIKE '1 report schedule by%paused'"));
  // A schedule re-enabled by hand under a deactivated creator still does not send.
  await q('UPDATE field_report_schedules SET enabled=1 WHERE id=?', [s2]);
  const out2 = await reports.runSchedules();
  assert.equal(out2.paused, 1); assert.equal(out2.sent, 1);
  assert.deepEqual(sent.map(m => m.to[0]), ['boss@example.com']);
  assert.equal(Number((await one('SELECT enabled FROM field_report_schedules WHERE id=?', [mine])).enabled), 1);
  assert.equal(JSON.parse((await one('SELECT last_result FROM field_report_schedules WHERE id=?', [s2])).last_result).reason, 'paused: its creator was deactivated');
});

// jn107's DDL for the notification center, verbatim (migrations/107_jobnimbus_communication.sql). Created here only
// when #92 is not merged yet, and dropped again at the end so the rest of the run sees the DB it started with.
const DDL_107 = [
  `CREATE TABLE IF NOT EXISTS crm_notifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NULL,
  user_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  title VARCHAR(200) NOT NULL,
  body VARCHAR(1000) NOT NULL DEFAULT '',
  url VARCHAR(500) NOT NULL DEFAULT '',
  read_at DATETIME(3) NULL,
  emailed_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_notifications_user (workspace_id, user_id, read_at, id)
)`,
  `CREATE TABLE IF NOT EXISTS crm_notification_prefs (
  user_id INT NOT NULL,
  kind VARCHAR(24) NOT NULL,
  workspace_id INT NOT NULL,
  in_app TINYINT(1) NOT NULL DEFAULT 1,
  email TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, kind)
)`,
];

test('#92 alerts on jn107 crm_notifications: one row per user with money.view (creator first), url set, prefs honoured, Job Log when the table is absent', async () => {
  const had = Number((await one("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name='crm_notifications'")).n) > 0;
  if (!had) for (const sql of DDL_107) await q(sql);
  reports.resetCaps();
  try {
    const a = await tenant('owner-notif@example.com');
    await seed(a.scope);
    const mk = async (email, permissions) => {
      const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
      const role = await team.createRole(a.scope, { name: 'Role ' + email, permissions });
      await team.setUserRole(a.scope, { user_id: r.insertId, role_id: role.id });
      return r.insertId;
    };
    const lead = await mk('lead-notif@example.com', ['jobs.view', 'jobs.edit', 'money.view']);
    const crew = await mk('crew-notif@example.com', ['jobs.view', 'jobs.edit']);
    const gone = await mk('gone-notif@example.com', ['jobs.view', 'money.view']);
    await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [gone]);
    const unpaid = (await a.read('report-builder')).extra.reports.find(r => r.name === 'Unpaid Invoices');
    const href = `/field/report-builder?project=${a.projectId}&report=${unpaid.id}`;
    const rows = () => q("SELECT user_id, kind, title, body, url, project_id FROM crm_notifications WHERE workspace_id=? AND kind='report_alert' ORDER BY user_id", [a.workspaceId]);
    const byId = (x, y) => x - y;

    // 1. The owner's alert: the creator is allowed, so exactly one row, theirs, with the url column.
    await a.must('report-builder', { action: 'add-alert', report: unpaid.id, report_id: unpaid.id, metric: 'balance_cents', comparator: 'gt', threshold: '1,000' });
    let out = await reports.checkAlerts();
    assert.equal(out.fired, 1, JSON.stringify(out)); assert.equal(out.errors, 0);
    let got = await rows();
    assert.deepEqual(got.map(r => Number(r.user_id)), [a.userId]);
    assert.equal(got[0].url, href); assert.equal(Number(got[0].project_id), a.projectId);
    assert.match(got[0].body, /Report alert: Unpaid Invoices/);
    assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE kind='alert'")).n), 0, 'no Job Log fallback');

    // 2. A crew member's alert (no money.view): never to the crew; every active user with money.view instead
    //    (owner + lead), not the deactivated one.
    await q('DELETE FROM crm_notifications'); await q('DELETE FROM field_report_alerts');
    await reports.addAlert({ ...a.scope, userId: crew }, { report_id: unpaid.id, metric: 'balance_cents', comparator: 'gt', threshold: '1,000' });
    out = await reports.checkAlerts();
    assert.equal(out.fired, 1);
    got = await rows();
    assert.deepEqual(got.map(r => Number(r.user_id)).sort(byId), [a.userId, lead].sort(byId));
    assert.ok(!got.some(r => [crew, gone].includes(Number(r.user_id))), 'no row for the crew or the deactivated user');

    // 3. jn107 prefs: the lead turned report alerts off in the app.
    await q('DELETE FROM crm_notifications'); await q('UPDATE field_report_alerts SET last_fired_at=NULL');
    await q("INSERT INTO crm_notification_prefs (user_id, kind, workspace_id, in_app, email) VALUES (?, 'report_alert', ?, 0, 0)", [lead, a.workspaceId]);
    reports.resetCaps();
    await reports.checkAlerts();
    assert.deepEqual((await rows()).map(r => Number(r.user_id)), [a.userId]);

    // 4. Nobody left to tell (the owner turned it off too): the alert still lands, in the Job Log.
    await q('DELETE FROM crm_notifications'); await q('UPDATE field_report_alerts SET last_fired_at=NULL');
    await q("INSERT INTO crm_notification_prefs (user_id, kind, workspace_id, in_app, email) VALUES (?, 'report_alert', ?, 0, 0)", [a.userId, a.workspaceId]);
    await reports.checkAlerts();
    assert.equal((await rows()).length, 0);
    assert.match((await one("SELECT said FROM field_log WHERE kind='alert'")).said, /Report alert: Unpaid Invoices.*nobody with money\.view/);
  } finally {
    if (!had) { await q('DROP TABLE IF EXISTS crm_notification_prefs'); await q('DROP TABLE IF EXISTS crm_notifications'); }
    reports.resetCaps();
  }
  // 5. Table absent (108 alone): the Job Log, as before.
  if (!had) {
    await resetTables();
    const b = await tenant('owner-notif2@example.com');
    await seed(b.scope);
    const unpaid = (await b.read('report-builder')).extra.reports.find(r => r.name === 'Unpaid Invoices');
    await b.must('report-builder', { action: 'add-alert', report: unpaid.id, report_id: unpaid.id, metric: 'balance_cents', comparator: 'gt', threshold: '1,000' });
    assert.equal((await reports.checkAlerts()).fired, 1);
    assert.match((await one("SELECT said FROM field_log WHERE kind='alert'")).said, /^Report alert: Unpaid Invoices/);
  }
});
