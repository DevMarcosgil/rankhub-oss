// test/field.profit.test.js — the Job Profit report (/field/profit): per-job math, totals, filters, scoping, and the
// company-expenses line that stays outside every job. Same harness as test/field.store.test.js. Fixture names are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser, grantTestApps } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const read = async (extra = '') => { const r = await b.get(`/field/profit?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read };
}
const byCode = (vm, code) => vm.extra.jobs.find(j => j.job_code === code);
const kpi = (vm, label) => vm.kpis.find(k => k.label === label);

// Three live jobs and one archived, with every money table touched, so each column's source is pinned by a number.
// Alder and Birch are sold (Sold / Invoiced) so they count in the gross profit, margin and outstanding totals; a job
// left in Needs Bid is a quote and stays out of those three (see the quotes test below).
//   Alder:  Sold; price from the picked bid $1,500 (job price stays from create); costs 300 + 200; A/P 100; A/R 1,500 paid 900
//   Birch:  Invoiced; price $2,000 typed on create, no bids; costs 1,500 + 700; no A/P; A/R 2,000 paid 2,000  (a loss)
//   Cedar:  Needs Bid; no price at all; costs 250                                                               (needs a price)
//   Dogwood: price $500, archived
async function seed(s) {
  const alder = await field.createJobTx(s, { customer_name: 'Ada Alder', price: '1000', status: 'Sold' });
  await field.addBid(s, { job_id: alder.id, label: 'Option 1 - patch', amount: '1,000' });
  const reroof = await field.addBid(s, { job_id: alder.id, label: 'Option 2 - section', amount: '1,500' });
  await field.pickBid(s, { bid_id: reroof.id });
  await field.addCost(s, { job_id: alder.id, materials: '300', sub_labor: '200' });
  await field.addAp(s, { job_id: alder.id, supplier: 'Fake Supply Co', amount: '100' });
  await field.addAr(s, { job_id: alder.id, amount: '1500', paid: '900' });
  const birch = await field.createJobTx(s, { customer_name: 'Bo Birch', price: '2,000', status: 'Invoiced' });
  await field.addCost(s, { job_id: birch.id, materials: '1500' });
  await field.addCost(s, { job_id: birch.id, employee_labor: '700', revenue: '2000' });
  await field.addAr(s, { job_id: birch.id, amount: '2000', paid: '2000' });
  const cedar = await field.createJobTx(s, { customer_name: 'Cy Cedar' });
  await field.addCost(s, { job_id: cedar.id, materials: '250' });
  const dogwood = await field.createJobTx(s, { customer_name: 'Di Dogwood', price: '500' });
  await field.archiveJob(s, { job_id: dogwood.id });
  return { alder, birch, cedar, dogwood };
}

test('per-job math: price from the picked bid or the job, received from A/R, costs + A/P, gross profit, margin, outstanding', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, birch, cedar } = await seed(a.scope);
  const vm = await a.read();
  assert.equal(vm.state, 'ok');
  assert.equal(vm.extra.jobs.length, 3, 'the archived job is out by default');
  const al = byCode(vm, alder.job_code);
  assert.equal(al.customer_name, 'Ada Alder');
  assert.deepEqual(
    [al.price_cents, al.received_cents, al.costs_cents, al.ap_cents, al.total_cost_cents, al.gross_profit_cents, al.margin_pct, al.outstanding_cents, al.needs_price],
    [150000, 90000, 50000, 10000, 60000, 90000, 60, 60000, false], 'picked bid wins over the typed price');
  assert.equal(al.price_source, 'bid');
  assert.equal(al.sold, true);
  const bi = byCode(vm, birch.job_code);
  assert.equal(bi.price_source, 'job');
  assert.deepEqual(
    [bi.price_cents, bi.received_cents, bi.costs_cents, bi.ap_cents, bi.total_cost_cents, bi.gross_profit_cents, bi.margin_pct, bi.outstanding_cents],
    [200000, 200000, 220000, 0, 220000, -20000, -10, 0], 'a loss shows as negative gross profit and margin; Actual Revenue on costing lines is not received');
  const ce = byCode(vm, cedar.job_code);
  assert.equal(ce.needs_price, true);
  assert.equal(ce.price_cents, null);
  assert.equal(ce.price_source, null, 'no bid, no Repair Price, no A/R: nothing to fall back on');
  assert.equal(ce.margin_pct, null, 'no price means no margin, never 0 or Infinity');
  assert.equal(ce.gross_profit_cents, null);
  assert.equal(ce.outstanding_cents, null);
  assert.equal(ce.total_cost_cents, 25000, 'the cost on an unpriced job is still shown');
  for (const j of vm.extra.jobs) for (const k of ['price_cents', 'received_cents', 'costs_cents', 'ap_cents', 'total_cost_cents', 'gross_profit_cents', 'outstanding_cents']) {
    if (j[k] != null) assert.ok(Number.isInteger(j[k]), `${j.job_code}.${k} is integer cents`);
  }
});

test('default order is margin ascending with unpriced jobs last; sort and dir params are honoured and whitelisted', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, birch, cedar } = await seed(a.scope);
  const vm = await a.read();
  assert.deepEqual(vm.extra.jobs.map(j => j.job_code), [birch.job_code, alder.job_code, cedar.job_code]);
  assert.equal(vm.extra.sort, 'margin'); assert.equal(vm.extra.dir, 'asc');
  const desc = await a.read('&sort=price&dir=desc');
  assert.deepEqual(desc.extra.jobs.map(j => j.job_code), [birch.job_code, alder.job_code, cedar.job_code]);
  const asc = await a.read('&sort=price&dir=asc');
  assert.deepEqual(asc.extra.jobs.map(j => j.job_code), [alder.job_code, birch.job_code, cedar.job_code]);
  const cost = await a.read('&sort=total_cost&dir=desc');
  assert.deepEqual(cost.extra.jobs.map(j => j.job_code), [birch.job_code, alder.job_code, cedar.job_code]);
  const names = await a.read('&sort=customer');
  assert.deepEqual(names.extra.jobs.map(j => j.customer_name), ['Ada Alder', 'Bo Birch', 'Cy Cedar']);
  const bogus = await a.read('&sort=DROP%20TABLE&dir=sideways');
  assert.equal(bogus.extra.sort, 'margin', 'an unknown sort falls back to the default');
  assert.equal(bogus.extra.dir, 'asc');
});

test('KPIs and the totals row: priced jobs carry gross profit, margin and outstanding; unpriced cost is its own number', async () => {
  const a = await tenant('owner-a@example.com');
  await seed(a.scope);
  const vm = await a.read();
  const t = vm.extra.totals;
  assert.deepEqual(
    { jobs: t.jobs, needs_price: t.needs_price, price: t.price_cents, received: t.received_cents, costs: t.costs_cents, ap: t.ap_cents, total_cost: t.total_cost_cents, gross: t.gross_profit_cents, margin: t.margin_pct, outstanding: t.outstanding_cents, unpriced: t.unpriced_cost_cents },
    { jobs: 3, needs_price: 1, price: 350000, received: 290000, costs: 295000, ap: 10000, total_cost: 305000, gross: 70000, margin: 20, outstanding: 60000, unpriced: 25000 });
  assert.equal(kpi(vm, 'Jobs').value, 3);
  assert.equal(kpi(vm, 'Jobs').sub, '1 need a price');
  assert.equal(kpi(vm, 'Total price').value, '$3,500.00');
  assert.equal(kpi(vm, 'Total cost').value, '$3,050.00');
  assert.equal(kpi(vm, 'Gross profit').value, '$700.00');
  assert.equal(kpi(vm, 'Blended margin').value, '20.0%');
  assert.equal(kpi(vm, 'Left to collect (contract)').value, '$600.00');
  // No jobs at all: every money KPI is a dash, margin is null, nothing divides by zero.
  const empty = await tenant('owner-e@example.com');
  const e = await empty.read();
  assert.equal(e.state, 'ok');
  assert.equal(e.extra.jobs.length, 0);
  assert.equal(e.extra.totals.margin_pct, null);
  assert.equal(kpi(e, 'Blended margin').value, '—');
  assert.equal(kpi(e, 'Jobs').sub, undefined);
  const html = await empty.b.get(`/field/profit?project=${empty.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /No jobs match/);
  assert.match(html.body, /Company expenses \(not tied to a job\)/, 'the company line renders even with no jobs');
});

test('quotes and canceled jobs stay in the table but out of gross profit, margin and outstanding; A/R total is the last price fallback', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, birch } = await seed(a.scope);                                                    // sold: price 1,500 + 2,000, received 900 + 2,000
  const hazel = await field.createJobTx(a.scope, { customer_name: 'Hal Hazel', price: '1000' });    // Needs Bid: a quote
  await field.addCost(a.scope, { job_id: hazel.id, materials: '100' });
  const iris = await field.createJobTx(a.scope, { customer_name: 'Ivy Iris', price: '800', status: 'Bid Submitted' }); // also a quote
  const kale = await field.createJobTx(a.scope, { customer_name: 'Kim Kale', price: '600', status: 'Canceled' });       // dead
  await field.addAr(a.scope, { job_id: kale.id, amount: '600', paid: '100' });
  const juniper = await field.createJobTx(a.scope, { customer_name: 'Jo Juniper', status: 'Invoiced' });                // no price; A/R carries the contract
  await field.addAr(a.scope, { job_id: juniper.id, amount: '1,200', paid: '500' });
  await field.addCost(a.scope, { job_id: juniper.id, sub_labor: '400' });
  const blank = await field.createJobTx(a.scope, { customer_name: 'Lou Lilac', price: '300', status: '' });            // no status: treated as sold
  await q("UPDATE field_jobs SET status='' WHERE id=?", [blank.id]); // r11 BUG-053: app jobs default a status; a legacy job can be blank
  const vm = await a.read();
  const row = code => byCode(vm, code);
  assert.deepEqual([row(hazel.job_code).sold, row(hazel.job_code).outstanding_cents, row(hazel.job_code).gross_profit_cents, row(hazel.job_code).margin_pct], [false, null, 90000, 90], 'a quote keeps its own row math but owes nothing');
  assert.deepEqual([row(iris.job_code).sold, row(iris.job_code).outstanding_cents], [false, null]);
  assert.deepEqual([row(kale.job_code).sold, row(kale.job_code).outstanding_cents, row(kale.job_code).received_cents], [false, null, 10000]);
  const ju = row(juniper.job_code);
  assert.deepEqual([ju.price_cents, ju.price_source, ju.needs_price, ju.received_cents, ju.gross_profit_cents, ju.outstanding_cents, ju.sold], [120000, 'ar', false, 50000, 80000, 70000, true], 'the A/R total stands in for a missing Repair Price');
  assert.deepEqual([row(blank.job_code).sold, row(blank.job_code).outstanding_cents], [true, 30000], 'anything outside the three quote/dead names is sold');
  const t = vm.extra.totals;
  assert.equal(t.jobs, 8);
  assert.equal(t.needs_price, 1, 'only Cedar still needs a price');
  assert.equal(t.price_cents, 150000 + 200000 + 100000 + 80000 + 60000 + 120000 + 30000, 'the price total still carries every priced job');
  assert.equal(t.sold_price_cents, 150000 + 200000 + 120000 + 30000);
  assert.equal(t.quoted_cents, 180000, 'Needs Bid + Bid Submitted');
  assert.equal(t.canceled_cents, 60000);
  assert.equal(t.gross_profit_cents, 90000 - 20000 + 80000 + 30000, 'sold jobs only');
  assert.equal(t.margin_pct, Math.round((180000 / 500000) * 1000) / 10);
  assert.equal(t.outstanding_cents, (150000 - 90000) + (200000 - 200000) + (120000 - 50000) + (30000 - 0), 'price - received over sold jobs only');
  assert.equal(t.received_cents, 90000 + 200000 + 10000 + 50000, 'received still counts every payment, the canceled job\'s too');
  assert.equal(t.unpriced_cost_cents, 25000);
  assert.equal(kpi(vm, 'Left to collect (contract)').value, '$1,600.00');
  assert.equal(kpi(vm, 'Gross profit').value, '$1,800.00');
  assert.equal(kpi(vm, 'Blended margin').value, '36.0%');
  const html = await a.b.get(`/field/profit?project=${a.projectId}`);
  assert.match(html.body, /Quoted, not yet sold \$1,800\.00 · Canceled \$600\.00 \(not counted in gross profit, margin or outstanding\)/);
  assert.match(html.body, /\$1,200\.00 <small class="muted" title="A\/R total: no Repair Price was filled">A\/R<\/small>/);
  assert.match(html.body, /title="Quotes and canceled jobs are not counted[^"]*">quote<\/span>/);
  assert.match(html.body, />canceled<\/span>/);
  // A quote that is won moves into the totals; nothing else about it changes.
  await field.moveJob(a.scope, { job_id: hazel.id, status: 'Sold', expected_status: 'Needs Bid' });
  const won = await a.read();
  assert.equal(won.extra.totals.quoted_cents, 80000);
  assert.equal(won.extra.totals.gross_profit_cents, 180000 + 90000);
  assert.equal(won.extra.totals.outstanding_cents, 160000 + 100000);
  assert.equal(byCode(won, hazel.job_code).outstanding_cents, 100000);
  // An A/R row of $0 is not a price.
  const zero = await field.createJobTx(a.scope, { customer_name: 'Mo Maple', status: 'Invoiced' });
  await field.addAr(a.scope, { job_id: zero.id, amount: '0' });
  assert.deepEqual([byCode(await a.read(), zero.job_code).price_cents, byCode(await a.read(), zero.job_code).price_source], [null, null]);
  assert.ok(field.QUOTE_STATUSES.every(s => field.STATUSES.includes(s)) && field.DEAD_STATUSES.every(s => field.STATUSES.includes(s)), 'the excluded names are real statuses');
  assert.equal(byCode(won, alder.job_code).price_source, 'bid'); assert.equal(byCode(won, birch.job_code).price_source, 'job');
});

test('archived jobs are out by default and in with ?archived=1, flagged', async () => {
  const a = await tenant('owner-a@example.com');
  const { dogwood } = await seed(a.scope);
  assert.equal(byCode(await a.read(), dogwood.job_code), undefined);
  const all = await a.read('&archived=1');
  assert.equal(all.extra.jobs.length, 4);
  const dw = byCode(all, dogwood.job_code);
  assert.equal(dw.archived, true);
  assert.equal(dw.price_cents, 50000);
  assert.equal(all.extra.totals.price_cents, 400000, 'the archived price joins the totals only when asked for');
  assert.equal(all.extra.archived, true);
  assert.equal(all.extra.jobs.filter(j => j.archived).length, 1);
});

test('status filter and search by Job ID or customer; an unknown status is a 400, never a silent "all"', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, birch } = await seed(a.scope);
  await field.moveJob(a.scope, { job_id: alder.id, status: 'Scheduled', expected_status: 'Sold' });
  const sold = await a.read('&status=Scheduled');
  assert.deepEqual(sold.extra.jobs.map(j => j.job_code), [alder.job_code]);
  assert.equal(sold.extra.totals.jobs, 1, 'totals follow the filter');
  assert.equal((await a.read('&status=Needs%20Bid')).extra.jobs.length, 1);
  assert.equal((await a.read('&status=Invoiced')).extra.jobs.length, 1);
  const bad = await a.b.get(`/field/profit?format=json&project=${a.projectId}&status=Done-ish`);
  assert.equal(bad.statusCode, 400, bad.body);
  assert.equal(bad.json().state, 'error');
  assert.deepEqual((await a.read('&search=Birch')).extra.jobs.map(j => j.job_code), [birch.job_code]);
  assert.deepEqual((await a.read(`&search=${encodeURIComponent(alder.job_code)}`)).extra.jobs.map(j => j.job_code), [alder.job_code]);
  assert.equal((await a.read('&search=Nobody')).extra.jobs.length, 0);
});

test('project scoping: another workspace\'s job never appears, and the SQL rollups never cross projects', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const { alder } = await seed(a.scope);
  const elm = await field.createJobTx(b.scope, { customer_name: 'Ed Elm', price: '999' });
  await field.addCost(b.scope, { job_id: elm.id, materials: '50' });
  // A second project in workspace A: the same workspace, a different project, must not leak either.
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  const s2 = { ...a.scope, projectId: p2.insertId };
  const fir = await field.createJobTx(s2, { customer_name: 'Fay Fir', price: '777' });
  await field.addAp(s2, { job_id: fir.id, supplier: 'Fake Supply Co', amount: '77' });
  const va = await a.read();
  assert.deepEqual(va.extra.jobs.map(j => j.customer_name).sort(), ['Ada Alder', 'Bo Birch', 'Cy Cedar']);
  assert.equal(va.extra.totals.price_cents, 350000);
  assert.equal(byCode(va, alder.job_code).ap_cents, 10000, 'A/P from the other project did not join this job');
  const vb = await b.read();
  assert.deepEqual(vb.extra.jobs.map(j => [j.customer_name, j.price_cents, j.costs_cents]), [['Ed Elm', 99900, 5000]]);
  const v2 = (await a.b.get(`/field/profit?format=json&project=${p2.insertId}`)).json();
  assert.deepEqual(v2.extra.jobs.map(j => [j.customer_name, j.price_cents, j.ap_cents]), [['Fay Fir', 77700, 7700]]);
  // Direct store call with the same scope agrees with the page.
  const direct = await field.jobProfit(a.scope, {});
  assert.deepEqual(direct.rows.map(r => r.job_code), va.extra.jobs.map(j => j.job_code));
  assert.deepEqual(direct.totals, va.extra.totals);
});

test('company expenses sit on one separate line and change no job number', async () => {
  const a = await tenant('owner-a@example.com');
  await seed(a.scope);
  const before = await a.read();
  assert.deepEqual(before.extra.company_expenses, { count: 0, total_cents: 0 });
  await crm.tx(db => field.insertCompanyExpense(db, a.scope, { supplier: 'Fake Office Supply', amount: '120.50', invoice_no: 'CK-1' }));
  await crm.tx(db => field.insertCompanyExpense(db, a.scope, { supplier: 'Fake Office Supply', amount: '79.50' }));
  await crm.tx(db => field.insertCompanyExpense(db, a.scope, { supplier: 'Fake Office Supply' }));
  const afterVm = await a.read();
  assert.deepEqual(afterVm.extra.company_expenses, { count: 3, total_cents: 20000 });
  assert.deepEqual(afterVm.extra.jobs, before.extra.jobs, 'no job row moved');
  assert.deepEqual(afterVm.extra.totals, before.extra.totals, 'no total moved');
  assert.deepEqual(afterVm.kpis, before.kpis);
  // Another workspace's expenses never show here.
  const b = await tenant('owner-b@example.com');
  await crm.tx(db => field.insertCompanyExpense(db, b.scope, { supplier: 'Fake Rent LLC', amount: '1000' }));
  assert.equal((await a.read()).extra.company_expenses.total_cents, 20000);
});

test('the HTML page renders the table, the flag, the totals row and the company-expenses line; REST serves the same view model read-only', async () => {
  const a = await tenant('owner-a@example.com');
  const { alder, cedar } = await seed(a.scope);
  const page = await a.b.get(`/field/profit?project=${a.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Job Profit/);
  assert.match(page.body, new RegExp(alder.job_code));
  assert.match(page.body, new RegExp(`${cedar.job_code}[\\s\\S]*needs a price`));
  assert.match(page.body, /Total \(3 jobs, 1 without a price\)/);
  assert.match(page.body, /Company expenses \(not tied to a job\)/);
  assert.match(page.body, /\$3,500\.00/);
  assert.match(page.body, /-\$200\.00|\$-200\.00/, 'the loss is printed');
  assert.match(page.body, /sort=margin&(amp;)?dir=desc/, 'the current column header flips direction');
  assert.match(page.body, /Quoted, not yet sold \$0\.00 · Canceled \$0\.00 \(not counted/, 'the quotes line is always there once jobs exist');
  assert.match(page.body, /\$1,500\.00 <small class="muted" title="Picked bid option">bid<\/small>/, 'price source tag');
  assert.match(page.body, /\$2,000\.00 <small class="muted" title="Repair Price on the job">job<\/small>/);
  // REST (/api/v1/tools/field/profit) with a read-only key: same extra, and a write key gains nothing because there is no action.
  const browser = createBrowser(app);
  await browser.post('/signup', { email: 'rest-a@example.com', password: 'longenough123', name: 'Rest', workspace: 'Rest Co' });
  await browser.post('/projects/new', { domain: 'rest-a.example', name: 'Rest', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'api key minted');
  const user = await one('SELECT * FROM users WHERE email = ?', ['rest-a@example.com']);
  await grantTestApps(user.workspace_id, ['field']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  const s = { workspaceId: user.workspace_id, projectId: project.id, userId: user.id };
  const job = await field.createJobTx(s, { customer_name: 'Gus Gum', price: '400' });
  await field.addCost(s, { job_id: job.id, materials: '100' });
  const res = await app.inject({ method: 'POST', url: '/api/v1/tools/field/profit', headers: { authorization: `Bearer ${key}` }, payload: { project: project.id } });
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.equal(body.tool, 'field/profit');
  assert.deepEqual(body.extra.jobs.map(j => [j.customer_name, j.price_cents, j.total_cost_cents, j.gross_profit_cents, j.margin_pct]), [['Gus Gum', 40000, 10000, 30000, 75]]);
  assert.deepEqual(body.extra.company_expenses, { count: 0, total_cents: 0 });
});
