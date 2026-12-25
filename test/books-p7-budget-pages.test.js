// test/books-p7-budget-pages.test.js — Books PR 7a Task 2: the Budgets page (grid JSON and HTML inputs, save, paste,
// copy last year, a job grid, CSV), /books/budgets/:year, books.edit / money.view / assigned-only gates.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { makeBook, memberWith, newJob, assignedOnly, grid } = await import('./books-p7-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };

test('Budgets: save the grid, read it back, paste, copy last year, CSV and HTML inputs', async () => {
  const t = await makeBook('bp-grid@example.com', { app });
  const rent = await t.acct('6500');
  let r = await post(t.b, t.url('budgets', '&year=2026'), { action: 'save-grid', year: '2026', ...(await grid(t, '6500', Array(12).fill('1200'), 'Lease')) });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.vm.redirect, `/books/budgets?project=${t.projectId}&year=2026&saved=save-grid`);
  let d = await t.read('budgets', '&year=2026');
  assert.deepEqual([d.extra.year, d.extra.months[0], d.extra.months[11]], [2026, '2026-01', '2026-12']);
  const line = d.extra.lines.find((l) => l.account_id === rent);
  assert.deepEqual([line.months[0], line.total, line.note], [120000, 1440000, 'Lease']);
  assert.deepEqual(d.kpis.map((k) => k.label), ['Income budget', 'Expense budget', 'Net income budget']);
  const twelve = (v) => Array(12).fill(v).join('\t');
  r = await post(t.b, t.url('budgets', '&year=2026'), { action: 'paste', year: '2026', paste: `Account\tJan\n4000\tConstruction Income\t${twelve('10,000.00')}` });
  assert.equal(r.status, 200, r.body);
  d = await t.read('budgets', '&year=2026');
  assert.equal(d.extra.totals.net[0], 1000000 - 120000);
  r = await post(t.b, t.url('budgets', '&year=2027'), { action: 'copy-last-year', year: '2027', source: 'budget' });
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(r.vm.result, { fiscal_year: 2027, source: 'budget', copied: 2, kept: 0 });
  r = await post(t.b, t.url('budgets', '&year=2026'), { action: 'paste', year: '2026', paste: '9999\t1' });
  assert.equal(r.status, 400);
  assert.match(r.vm.error, /9999 is not an income or expense account/);
  const csv = await t.b.get(`/books/budgets?project=${t.projectId}&year=2026&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /6500 Rent/);
  assert.match(csv.body, /1,200\.00/);
  const html = await t.b.get(`/books/budgets?project=${t.projectId}&year=2026`);
  assert.equal(html.statusCode, 200);
  assert.doesNotMatch(html.body, /This tool hit an error/);
  assert.match(html.body, new RegExp(`name="m_${rent}_1"[^>]*value="1200.00"`));
  assert.match(html.body, /name="paste"/);
});

test('a job grid is separate; /books/budgets/:year redirects; a bad job is 404', async () => {
  const t = await makeBook('bp-job@example.com', { app });
  const job = await newJob(t);
  const r = await post(t.b, t.url('budgets', `&year=2026&job_id=${job.id}`), { action: 'save-grid', year: '2026', job_id: String(job.id), ...(await grid(t, '4000', ['5000'])) });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.vm.redirect, `/books/budgets?project=${t.projectId}&year=2026&job_id=${job.id}&saved=save-grid`);
  assert.equal((await t.read('budgets', '&year=2026')).extra.has_budget, false);
  const j = await t.read('budgets', `&year=2026&job_id=${job.id}`);
  assert.deepEqual([j.extra.has_budget, j.extra.job_id, j.extra.jobs.some((x) => x.id === Number(job.id))], [true, Number(job.id), true]);
  assert.equal((await t.b.get(`/books/budgets?format=json&project=${t.projectId}&job_id=999999`)).statusCode, 404);
  const go = await t.b.get(`/books/budgets/2027?project=${t.projectId}`);
  assert.equal(go.statusCode, 302);
  assert.equal(go.headers.location, `/books/budgets?project=${t.projectId}&year=2027`);
  assert.equal((await t.b.get(`/books/budgets/abc?project=${t.projectId}`)).headers.location, `/books/budgets?project=${t.projectId}&year=`);
});

test('gates: money.view needed to see, books.edit to save; an assigned-only login is refused; no chart = empty state', async () => {
  const t = await makeBook('bp-gates@example.com', { app });
  const viewer = await memberWith(app, t, ['books.view', 'money.view'], 'bp-viewer@example.com');
  assert.equal((await viewer.b.get(t.url('budgets'))).statusCode, 200);
  assert.equal((await post(viewer.b, t.url('budgets'), { action: 'save-grid', year: '2026', ...(await grid(t, '6500', ['1'])) })).status, 403);
  const nomoney = await memberWith(app, t, ['books.view', 'books.edit'], 'bp-nomoney@example.com');
  assert.equal((await nomoney.b.get(t.url('budgets'))).statusCode, 403);
  const job = await newJob(t);
  const crew = await assignedOnly(app, t, job.id, 'bp-crew@example.com');
  const r = await crew.b.get(t.url('budgets'));
  assert.equal(r.statusCode, 403);
  assert.match(r.json().message, /covers the whole book/);
  const bare = await makeBook('bp-bare@example.com', { app });
  await (await import('../src/db.js')).q('DELETE FROM books_settings WHERE project_id=?', [bare.projectId]);
  const e = await bare.read('budgets');
  assert.equal(e.state, 'empty');
  assert.match(e.message, /Set up Books for this project first/);
});
