// test/books-p5-records.test.js — Books PR 5 Task 8: the report builder's bills and vendors record types (spec
// "RECORD_TYPES gains ... bills ... vendors"): vendor, due date, approval and aging on job bills; an assigned-only job
// list limits the bills; vendors list the book's vendors.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const fstore = await import('../src/field/store.js');
const rb = await import('../src/field/report-builder.js');
const vendors = await import('../src/books/vendors.js');
const { makeBook, newJob } = await import('./books-p5-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const run = async (s, def, opts = {}) => { const b = rb.buildQuery(s, rb.normalizeDefinition(def), opts); return q(b.rows.sql, b.rows.args); };

test('bills: vendor, due date, approval, aging; jobIds limits it', async () => {
  const t = await makeBook('rb-bills@example.com');
  const mine = await newJob(t, 'Mine'); const theirs = await newJob(t, 'Theirs');
  await vendors.createVendor(t.s, { name: 'Roof Depot', terms_days: '10' });
  await fstore.addAp(t.s, { job_id: mine.id, supplier: 'roof depot', amount: '75', invoice_date: '2026-03-01' });
  await fstore.addAp(t.s, { job_id: theirs.id, supplier: 'ABC Supply', amount: '20', invoice_date: '2026-03-02' });
  const cols = ['vendor', 'due_date', 'amount_cents', 'balance_cents', 'approval', 'aging'];
  const all = await run(t.s, { record_type: 'bills', columns: cols, sort: { field: 'due_date', dir: 'asc' } });
  assert.deepEqual(all.map((r) => [r.vendor, new Date(r.due_date).toISOString().slice(0, 10), Number(r.amount_cents), Number(r.balance_cents), r.approval]), [['Roof Depot', '2026-03-11', 7500, 7500, 'none'], ['ABC Supply', '2026-04-01', 2000, 2000, 'none']]);
  assert.ok(all.every((r) => rb.AGING_BUCKETS.includes(r.aging)));
  const only = await run(t.s, { record_type: 'bills', columns: cols }, { jobIds: [Number(mine.id)] });
  assert.deepEqual(only.map((r) => r.vendor), ['Roof Depot']);
});

test('vendors: the book\'s vendors with terms and expiry dates', async () => {
  const t = await makeBook('rb-vendors@example.com');
  await vendors.createVendor(t.s, { name: 'Roof Depot', terms_days: '10', coi_expires_on: '2026-12-31' });
  const other = await makeBook('rb-vendors-other@example.com');
  await vendors.createVendor(other.s, { name: 'Not Mine' });
  const rows = await run(t.s, { record_type: 'vendors', columns: ['name', 'terms_days', 'coi_expires_on'] });
  assert.deepEqual(rows.map((r) => [r.name, Number(r.terms_days), new Date(r.coi_expires_on).toISOString().slice(0, 10)]), [['Roof Depot', 10, '2026-12-31']]);
});
