// test/books-p7-forecast-pages.test.js — Books PR 7a Task 7: the Cash Forecast page (as_of, weekly / monthly tables,
// sources per cell, KPIs), saving assumptions, gates, a book not started, HTML.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const fstore = await import('../src/field/store.js');
const { makeBook, memberWith, manual, newJob, assignedOnly } = await import('./books-p7-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const post = async (b, url, body) => { const r = await b.post(url, body); return { status: r.statusCode, vm: /json/.test(r.headers['content-type'] || '') ? r.json() : null, body: r.body }; };

test('Cash Forecast: as_of, weekly and monthly tables with sources, assumptions saved, HTML', async () => {
  const t = await makeBook('fp-page@example.com', { app });
  await manual(t, '2026-01-05', 'Opening balance', '1000', '3000', 1000000);
  const job = await newJob(t);
  await fstore.addAr(t.s, { job_id: job.id, amount: '1000', paid: '0', invoice_date: '2026-02-20', due_date: '2026-03-04' });
  let d = await t.read('forecast', '&as_of=2026-03-02');
  assert.deepEqual(d.tables.map((x) => x.title), ['Weekly, 13 weeks from 2026-03-02', '12 months from 2026-03', 'Cash today']);
  assert.deepEqual(d.tables[0].columns.map((c) => c.label), ['Period', 'From', 'To', 'Opening $', 'In $', 'Out $', 'Net $', 'Closing $']);
  assert.deepEqual([d.tables[0].rows[1].inflow, d.tables[0].rows[1].closing], ['900.00', '10,900.00']);
  assert.deepEqual(d.extra.weekly[1].sources.map((x) => [x.kind, x.date, x.cents]), [['ar', '2026-03-11', 90000]]);
  assert.deepEqual(d.kpis.map((k) => k.label), ['Cash today', 'Lowest weekly balance', 'After the last week', 'After 12 months']);
  assert.equal(d.extra.assumptions.collect_pct, '90');
  const r = await post(t.b, t.url('forecast', '&as_of=2026-03-02'), { action: 'save-assumptions', horizon_weeks: '4', collect_pct: '100', ar_slip_days: '0', ap_pay_on: 'due', include_recurring: ['0', '1'] });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.vm.redirect, `/books/forecast?project=${t.projectId}&saved=save-assumptions`);
  d = await t.read('forecast', '&as_of=2026-03-02');
  assert.equal(d.extra.weekly.length, 4);
  assert.deepEqual(d.extra.weekly[0].sources.map((x) => [x.kind, x.cents]), [['ar', 100000]]);
  assert.equal((await post(t.b, t.url('forecast'), { action: 'save-assumptions', horizon_weeks: '99', collect_pct: '90', ar_slip_days: '7', ap_pay_on: 'due' })).status, 400);
  assert.equal((await t.b.get(`/books/forecast?format=json&project=${t.projectId}&as_of=2026-02-30`)).statusCode, 200, 'a bad as_of falls back to today');
  const html = await t.b.get(`/books/forecast?project=${t.projectId}&as_of=2026-03-02`);
  assert.equal(html.statusCode, 200);
  assert.doesNotMatch(html.body, /This tool hit an error/);
  assert.match(html.body, /name="collect_pct"/);
  assert.match(html.body, /<details/);
});

test('gates and states: money.view needed, books.edit to save, assigned-only refused, a book not started', async () => {
  const t = await makeBook('fp-gates@example.com', { app });
  const viewer = await memberWith(app, t, ['books.view', 'money.view'], 'fp-viewer@example.com');
  assert.equal((await viewer.b.get(t.url('forecast'))).statusCode, 200);
  assert.equal((await post(viewer.b, t.url('forecast'), { action: 'save-assumptions', horizon_weeks: '13', collect_pct: '90', ar_slip_days: '7', ap_pay_on: 'due' })).status, 403);
  const nomoney = await memberWith(app, t, ['books.view', 'books.edit'], 'fp-nomoney@example.com');
  assert.equal((await nomoney.b.get(t.url('forecast'))).statusCode, 403);
  const job = await newJob(t);
  assert.equal((await (await assignedOnly(app, t, job.id, 'fp-crew@example.com')).b.get(t.url('forecast'))).statusCode, 403);
  const cold = await makeBook('fp-cold@example.com', { app, live: false });
  const e = await cold.read('forecast');
  assert.equal(e.state, 'empty');
  assert.match(e.message, /Start this book first/);
});
