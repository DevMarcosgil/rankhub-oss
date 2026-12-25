// test/books-p6-records.test.js — Books PR 6a Task 7: the report builder's mileage record type (spec "RECORD_TYPES gains
// ... mileage") with miles, rate, deduction and driver; a jobIds list keeps trips with no job and the listed jobs, and an
// assigned-only login (rowLimits driverUserId) reports only the trips it drove; vendors gain the 1099 flag and W-9 on file (never the tax ID).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const rb = await import('../src/field/report-builder.js');
const mileage = await import('../src/books/mileage.js');
const vendors = await import('../src/books/vendors.js');
const reports = await import('../src/field/reports.js');
const { makeBook, newJob, doc, assignedOnly, memberScope } = await import('./books-p6-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const run = async (s, def, opts = {}) => { const b = rb.buildQuery(s, rb.normalizeDefinition(def), opts); return q(b.rows.sql, b.rows.args); };

test('mileage: trips with miles, rate and deduction; jobIds keeps no-job trips and the listed jobs', async () => {
  const t = await makeBook('rb-mi@example.com');
  const mine = await newJob(t, 'Mine'); const theirs = await newJob(t, 'Theirs');
  await mileage.createTrip(t.s, { trip_on: '2026-06-30', miles: '123.4', purpose: 'Inspection', job_id: String(mine.id) });
  await mileage.createTrip(t.s, { trip_on: '2026-07-01', miles: '10', purpose: 'Bid', job_id: String(theirs.id) });
  await mileage.createTrip(t.s, { trip_on: '2026-07-02', miles: '5', purpose: 'Bank run' });
  const cols = ['trip_on', 'miles', 'rate', 'deduction_cents', 'purpose'];
  const all = await run(t.s, { record_type: 'mileage', columns: cols, sort: { field: 'trip_on', dir: 'asc' } });
  assert.deepEqual(all.map((r) => [Number(r.miles), Number(r.rate), Number(r.deduction_cents), r.purpose]), [[123.4, 72.5, 8947, 'Inspection'], [10, 76, 760, 'Bid'], [5, 76, 380, 'Bank run']]);
  const only = await run(t.s, { record_type: 'mileage', columns: cols, sort: { field: 'trip_on', dir: 'asc' } }, { jobIds: [Number(mine.id)] });
  assert.deepEqual(only.map((r) => r.purpose), ['Inspection', 'Bank run']);
  assert.ok(rb.RECORD_TYPE_KEYS.includes('mileage'));
});

test('vendors: the 1099 flag and W-9 on file are report fields; the tax ID is not', async () => {
  const t = await makeBook('rb-v99@example.com');
  await vendors.createVendor(t.s, { name: 'Sam Sub', track_1099: '1', tax_id_last4: '4321', w9_document_id: String(await doc(t, null, 'w9.pdf')) });
  await vendors.createVendor(t.s, { name: 'Paper Co' });
  const rows = await run(t.s, { record_type: 'vendors', columns: ['name', 'track_1099', 'w9_on_file'], sort: { field: 'name', dir: 'asc' } });
  assert.deepEqual(rows.map((r) => [r.name, Number(r.track_1099), Number(r.w9_on_file)]), [['Paper Co', 0, 0], ['Sam Sub', 1, 1]]);
  assert.ok(!Object.keys(rb.RECORD_TYPES.vendors.fields).some((k) => /tax_id/.test(k)));
  await q("UPDATE field_documents SET archived_at=NOW() WHERE project_id=? AND name='w9.pdf'", [t.projectId]);
  const trashed = await run(t.s, { record_type: 'vendors', columns: ['name', 'w9_on_file'], sort: { field: 'name', dir: 'asc' } });
  assert.deepEqual(trashed.map((r) => [r.name, Number(r.w9_on_file)]), [['Paper Co', 0], ['Sam Sub', 0]], 'a W-9 in Trash is not on file (review fix)');
});

test('mileage: an assigned-only login reports only the trips it drove, never another driver\'s (review: permission leak)', async () => {
  const t = await makeBook('rb-mi-lead@example.com');
  const mine = await newJob(t, 'Mine');
  const lead = await assignedOnly(null, t, mine.id, 'rb-mi-crew@example.com');
  await mileage.createTrip(t.s, { trip_on: '2026-07-01', miles: '5', purpose: 'Owner bank run' });
  await mileage.createTrip(t.s, { trip_on: '2026-07-02', miles: '8', purpose: 'Owner on lead job', job_id: String(mine.id) });
  await mileage.createTrip(lead.scope, { trip_on: '2026-07-03', miles: '12', purpose: 'Lead tear-off', job_id: String(mine.id) });
  await mileage.createTrip(lead.scope, { trip_on: '2026-07-04', miles: '3', purpose: 'Lead supply run' });
  const limits = await reports.rowLimits(lead.scope);
  assert.equal(limits.driverUserId, lead.userId);
  assert.ok(reports.isLimited(limits, 'mileage'));
  const def = { record_type: 'mileage', columns: ['trip_on', 'purpose'], sort: { field: 'trip_on', dir: 'asc' } };
  assert.deepEqual((await run(lead.scope, def, limits)).map((r) => r.purpose), ['Lead tear-off', 'Lead supply run']);
  const m = rb.metricQuery(lead.scope, rb.normalizeDefinition(def), 'count', {}, new Date(), limits);
  assert.equal(Number((await q(m.sql, m.args))[0][m.key]), 2);
  const owner = await reports.rowLimits(t.s);
  assert.equal(owner.driverUserId, null);
  assert.equal((await run(t.s, def, owner)).length, 4, 'the owner reports every trip');
});

test('mileage report: needs books.view like /books/mileage; trips on a trashed job stay in, matching the mileage page (review fix)', async () => {
  const t = await makeBook('rb-mi-gate@example.com');
  const job = await newJob(t, 'Trashed later');
  await mileage.createTrip(t.s, { trip_on: '2026-07-01', miles: '100', purpose: 'Final walk', job_id: String(job.id) });
  await mileage.createTrip(t.s, { trip_on: '2026-07-02', miles: '10', purpose: 'Bank run' });
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [job.id]);
  const def = rb.normalizeDefinition({ record_type: 'mileage', columns: ['trip_on', 'purpose', 'deduction_cents'], sort: { field: 'trip_on', dir: 'asc' } });
  const page = await reports.runReport(t.s, def, {});
  assert.deepEqual(page.rows.map((r) => r.purpose), ['Final walk', 'Bank run']);
  const log = await mileage.listTrips(t.s, { year: 2026 });
  assert.equal(page.rows.reduce((s, r) => s + Number(r.deduction_cents), 0), log.totals.deduction_cents, 'the report and the mileage page agree');
  const crew = await memberScope(t, ['jobs.view', 'money.view'], 'rb-mi-crewlead@example.com');
  assert.equal((await reports.rowLimits(crew.scope)).booksView, false);
  await assert.rejects(reports.runReport(crew.scope, def, {}), (e) => e.statusCode === 403 && /books\.view/.test(e.message));
  assert.throws(() => rb.metricQuery(crew.scope, def, 'count', {}, new Date(), { booksView: false }), /books\.view/);
  const books = await memberScope(t, ['jobs.view', 'money.view', 'books.view'], 'rb-mi-bookkeeper@example.com');
  assert.equal((await reports.runReport(books.scope, def, {})).rows.length, 2);
  // Vendors and other types keep their own gates.
  assert.ok((await reports.runReport(crew.scope, rb.normalizeDefinition({ record_type: 'vendors', columns: ['name'] }), {})).rows);
});
