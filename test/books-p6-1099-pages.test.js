// test/books-p6-1099-pages.test.js — Books PR 6a Task 6: the 1099 page (year totals, the threshold line by year, "Nothing
// is filed or sent"), the CSV for books.close only (anyone else: 404 "No table to export", no vendor in the body),
// money.view required, an assigned-only login refused, the spec path /books/reports/1099-summary.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const fstore = await import('../src/field/store.js');
const vendors = await import('../src/books/vendors.js');
const { makeBook, memberWith, newJob, assignedOnly } = await import('./books-p6-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('1099 page: year totals and the threshold by year; CSV for the owner only; money.view; assigned-only; spec path (review focus 5)', async () => {
  const t = await makeBook('t99-page@example.com', { app });
  const job = await newJob(t);
  await vendors.createVendor(t.s, { name: 'Sam Sub', track_1099: '1', tax_id_last4: '4321' });
  const a = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Sam Sub', amount: '2100', invoice_date: '2026-02-01' });
  await fstore.markApPaid(t.s, { id: a.id, paid_at: '2026-02-10' });
  const d = await t.read('1099', '&year=2026');
  assert.deepEqual([d.extra.threshold.cents, d.extra.rows[0].name, d.extra.rows[0].paid_cents, d.extra.rows[0].reportable, d.extra.rows[0].tax_id_last4], [200000, 'Sam Sub', 210000, true, '4321']);
  assert.equal((await t.read('1099', '&year=2025')).extra.threshold.cents, 60000);
  const csv = await t.b.get(`/books/1099?project=${t.projectId}&year=2026&format=csv&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  for (const s of [/Sam Sub/, /4321/, /2,100\.00/]) assert.match(csv.body, s);
  const bookkeeper = await memberWith(app, t, ['books.view', 'books.edit', 'money.view'], 't99-bk@example.com');
  assert.equal((await bookkeeper.b.get(`/books/1099?format=json&project=${t.projectId}&year=2026`)).statusCode, 200);
  const no = await bookkeeper.b.get(`/books/1099?project=${t.projectId}&year=2026&format=csv&table=0`);
  assert.equal(no.statusCode, 404);
  assert.doesNotMatch(no.body, /Sam Sub/);
  const reader = await memberWith(app, t, ['books.view'], 't99-reader@example.com');
  assert.equal((await reader.b.get(`/books/1099?format=json&project=${t.projectId}`)).statusCode, 403, 'money.view needed');
  const lead = await assignedOnly(app, t, job.id, 't99-lead@example.com');
  assert.equal((await lead.b.get(`/books/1099?format=json&project=${t.projectId}`)).statusCode, 403, 'company-wide totals');
  const res = await t.b.get(`/books/reports/1099-summary?project=${t.projectId}`);
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, `/books/1099?project=${t.projectId}`);
  const html = await t.b.get(`/books/1099?project=${t.projectId}&year=2026`);
  assert.equal(html.statusCode, 200);
  assert.doesNotMatch(html.body, /This tool hit an error/);
  assert.match(html.body, /Nothing is filed or sent/);
  assert.match(html.body, /Download CSV/);
  assert.doesNotMatch((await bookkeeper.b.get(`/books/1099?project=${t.projectId}&year=2026`)).body, /Download CSV/);
});
