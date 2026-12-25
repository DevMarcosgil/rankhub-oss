// test/books-p6-mileage-rates.test.js — Books PR 6a Task 1: migration 230 (tables, the vendor 1099 columns, the two 2026
// rates seeded into every existing book, replay), the rate table seeded with a chart, the rate in force on a trip date
// (inside the trip's calendar year), and the deduction arithmetic. The figures are the irs.gov ones (plan fact 8).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, migrate } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const charts = await import('../src/books/charts.js');
const rates = await import('../src/books/mileage-rates.js');
const { makeBook } = await import('./books-p6-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const MIG = '230_books_mileage_1099.sql';
const R = { get: one };
const book = async (projectId) => (await q("SELECT DATE_FORMAT(effective_from, '%Y-%m-%d') AS d, rate_hundredths, source_url, source_label FROM books_mileage_rates WHERE project_id=? ORDER BY effective_from", [projectId]))
  .map((r) => [r.d, Number(r.rate_hundredths), r.source_url, r.source_label]);
const SEEDED = [
  ['2026-01-01', 7250, 'https://www.irs.gov/newsroom/irs-sets-2026-business-standard-mileage-rate-at-725-cents-per-mile-up-25-cents', 'IR-2025-128'],
  ['2026-07-01', 7600, 'https://www.irs.gov/irb/2026-29_irb', 'Announcement 2026-11 (IRB 2026-29)'],
];

test('migration 230: tables and vendor columns exist; the two 2026 rates reach a book set up before it; replays safely', async () => {
  const cols = async (t) => (await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).map((r) => r.c || r.COLUMN_NAME);
  for (const t of ['books_mileage_rates', 'books_mileage']) assert.ok((await cols(t)).length, t);
  for (const c of ['track_1099', 'tax_id_last4', 'w9_document_id']) assert.ok((await cols('books_vendors')).includes(c), c);
  const t = await makeBook('mig230@example.com', { live: false });
  await q('DELETE FROM books_mileage_rates WHERE project_id=?', [t.projectId]); // as a book set up before 230
  await q('DELETE FROM schema_migrations WHERE name=?', [MIG]);
  await q('DELETE FROM schema_migration_runs WHERE name=?', [MIG]);
  await migrate();
  assert.deepEqual(await book(t.projectId), SEEDED);
  await q('DELETE FROM schema_migrations WHERE name=?', [MIG]);
  await q('DELETE FROM schema_migration_runs WHERE name=?', [MIG]);
  await migrate();
  assert.deepEqual(await book(t.projectId), SEEDED, 'a replay adds nothing and refuses nothing');
});

test('a new book gets the two verified 2026 rates with their irs.gov sources; seeding again adds nothing', async () => {
  const t = await makeBook('rates-seed@example.com');
  assert.deepEqual(await book(t.projectId), SEEDED);
  assert.deepEqual(rates.IRS_RATES.map((r) => [r.effective_from, r.rate_hundredths, r.source_url, r.source_label]), SEEDED);
  await tx((db) => charts.seedChart(db, t.s, 'contractor'));
  assert.equal((await book(t.projectId)).length, 2);
  assert.deepEqual((await rates.listRates(t.s)).map((r) => [r.effective_from, r.rate]), [['2026-07-01', '76¢'], ['2026-01-01', '72.5¢']]);
});

test('rateFor: the rate in force on the trip date inside its own year (June 30 72.5, July 1 76, 2025 and 2027 refused)', async () => {
  const t = await makeBook('rates-for@example.com');
  assert.equal((await rates.rateFor(R, t.s, '2026-01-01')).rate_hundredths, 7250);
  assert.equal((await rates.rateFor(R, t.s, '2026-06-30')).rate_hundredths, 7250);
  assert.equal((await rates.rateFor(R, t.s, '2026-07-01')).rate_hundredths, 7600);
  assert.equal((await rates.rateFor(R, t.s, '2026-12-31')).rate_hundredths, 7600);
  await assert.rejects(rates.rateFor(R, t.s, '2027-01-04'), /No IRS standard mileage rate for 2027 is on file/);
  await assert.rejects(rates.rateFor(R, t.s, '2025-12-31'), /for 2025/);
  const other = await makeBook('rates-other@example.com');
  await q('DELETE FROM books_mileage_rates WHERE project_id=?', [other.projectId]);
  await assert.rejects(rates.rateFor(R, other.s, '2026-03-01'), /for 2026/, "another book's rates are not this book's");
});

test('deductionFor is miles in tenths x rate in hundredths of a cent, half-up; milesIn and rateIn refuse what they cannot read', () => {
  assert.equal(rates.deductionFor(1234, 7250), 8947n, '123.4 mi x 72.5 cents = $89.465 -> $89.47');
  assert.equal(rates.deductionFor(1234, 7600), 9378n, '123.4 mi x 76 cents = $93.784 -> $93.78');
  assert.equal(rates.deductionFor(2, 7250), 15n, '0.2 mi x 72.5 = 14.5 cents -> 15');
  assert.equal(rates.deductionFor(1, 7250), 7n, '0.1 mi x 72.5 = 7.25 cents -> 7');
  assert.deepEqual(['12.5', '12', ' 3.0 ', '9999.9'].map((v) => rates.milesIn(v)), [125, 120, 30, 99999]);
  for (const bad of ['0', '0.0', '12.25', '10000', '1,234.5', 'abc', '', '-3']) assert.throws(() => rates.milesIn(bad), /Miles/, bad);
  assert.deepEqual(['72.5', '76', '65.25', '70¢'].map((v) => rates.rateIn(v)), [7250, 7600, 6525, 7000]);
  for (const bad of ['0', '7.255', '1000', 'x', '']) assert.throws(() => rates.rateIn(bad), /rate/i, bad);
  assert.deepEqual([rates.milesText(1234), rates.milesText(1000), rates.rateText(7250), rates.rateText(7600), rates.rateText(6505)], ['123.4', '100.0', '72.5¢', '76¢', '65.05¢']);
});
