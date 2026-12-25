// test/books-p7-budgets.test.js — Books PR 7a Task 1: migration 234 (four tables, replay), fiscal-month arithmetic
// (a July fiscal year), the grid round trip (signed cents, notes, a cleared row), the spreadsheet paste and its refusals,
// copy last year from the budget and from the ledger's actuals (never over a typed row), the job purge.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, migrate } = await import('../src/db.js');
const budgets = await import('../src/books/budgets.js');
const { makeBook, manual, grid, newJob } = await import('./books-p7-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const MIG = '234_books_planning.sql';
const cents = (xs) => xs.map((x) => Number(x));

test('migration 234: the four tables exist and the migration replays safely', async () => {
  const cols = async (t) => (await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).map((r) => r.c || r.COLUMN_NAME);
  for (const t of ['books_budgets', 'books_forecast_assumptions', 'books_recurring', 'books_recurring_runs']) assert.ok((await cols(t)).length, t);
  assert.ok((await cols('books_budgets')).includes('m12_cents'));
  for (let i = 0; i < 2; i++) {
    await q('DELETE FROM schema_migrations WHERE name=?', [MIG]);
    await q('DELETE FROM schema_migration_runs WHERE name=?', [MIG]);
    await migrate();
  }
  assert.ok(await one('SELECT name FROM schema_migrations WHERE name=?', [MIG]));
});

test('fiscal months: a January year and a July year; slots; months between; signed dollars', () => {
  assert.deepEqual([budgets.fiscalMonths(2026, 1)[0], budgets.fiscalMonths(2026, 1)[11]], ['2026-01', '2026-12']);
  assert.deepEqual([budgets.fiscalMonths(2026, 7)[0], budgets.fiscalMonths(2026, 7)[6], budgets.fiscalMonths(2026, 7)[11]], ['2026-07', '2027-01', '2027-06']);
  assert.deepEqual(budgets.slotOf('2027-03', 7), { fy: 2026, idx: 8 });
  assert.deepEqual(budgets.slotOf('2026-07', 7), { fy: 2026, idx: 0 });
  assert.equal(budgets.fiscalYearOf('2026-06-30', 7), 2025);
  assert.deepEqual(budgets.monthsBetween('2025-11-15', '2026-02-01'), ['2025-11', '2025-12', '2026-01', '2026-02']);
  assert.equal(budgets.lastDay('2028-02'), '2028-02-29');
  assert.equal(budgets.signedCentsIn('$1,250.5', 'x'), 125050n);
  assert.equal(budgets.signedCentsIn('-300', 'x'), -30000n);
  assert.equal(budgets.signedCentsIn('', 'x'), 0n);
  assert.throws(() => budgets.signedCentsIn('12.345', 'Rent'), /Rent must be a dollar amount/);
  assert.throws(() => budgets.yearIn('26'), /Fiscal year looks like 2026/);
});

test('grid round trip: save, read back, signed cents and notes; twelve zeros clear a row; other accounts untouched', async () => {
  const t = await makeBook('bud-grid@example.com');
  const rent = await t.acct('6500'); const income = await t.acct('4000');
  let r = await budgets.saveGrid(t.s, { year: '2026', ...(await grid(t, '6500', Array(12).fill('1,200.00'), 'Shop lease')), ...(await grid(t, '4000', ['10000', '12000.50', '', '', '', '', '', '', '', '', '', '-500'])) });
  assert.deepEqual(r, { fiscal_year: 2026, saved: 2, cleared: 0 });
  let g = await budgets.readGrid(t.s, { year: '2026' });
  const line = (id) => g.lines.find((l) => l.account_id === id);
  assert.deepEqual(cents(line(rent).months), Array(12).fill(120000));
  assert.equal(line(rent).total, 1440000n);
  assert.equal(line(rent).note, 'Shop lease');
  assert.deepEqual(cents(line(income).months), [1000000, 1200050, 0, 0, 0, 0, 0, 0, 0, 0, 0, -50000]);
  assert.equal(line(income).section, 'income');
  assert.equal(line(await t.acct('5000')).section, 'cogs');
  assert.equal(g.totals.net[0], 1000000n - 120000n);
  assert.equal(g.has_budget, true);
  r = await budgets.saveGrid(t.s, { year: '2026', ...(await grid(t, '6500', Array(12).fill(''), '')) });
  assert.deepEqual(r, { fiscal_year: 2026, saved: 0, cleared: 1 });
  g = await budgets.readGrid(t.s, { year: '2026' });
  assert.deepEqual(cents(line(rent).months), Array(12).fill(0));
  assert.deepEqual(cents(line(income).months).slice(0, 2), [1000000, 1200050], 'an account not on the form is kept');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_budgets WHERE project_id=?', [t.projectId])).n), 1);
  await assert.rejects(budgets.saveGrid(t.s, { year: '2026', ...(await grid(t, '6500', ['12.345'])) }), /6500 Rent, 2026-01 must be a dollar amount/);
});

test('a job budget is its own grid; a July fiscal year labels its months from July', async () => {
  const t = await makeBook('bud-job@example.com');
  const job = await newJob(t);
  await budgets.saveGrid(t.s, { year: '2026', job_id: String(job.id), ...(await grid(t, '4000', ['5000'])) });
  assert.equal((await budgets.readGrid(t.s, { year: '2026' })).has_budget, false);
  const g = await budgets.readGrid(t.s, { year: '2026', job_id: String(job.id) });
  assert.deepEqual([g.has_budget, g.dims.job_id, Number(g.lines.find((l) => l.number === '4000').months[0])], [true, Number(job.id), 500000]);
  await assert.rejects(budgets.readGrid(t.s, { year: '2026', job_id: '999999' }), /Job not found/);
  await q('UPDATE books_settings SET fiscal_year_start=7 WHERE project_id=?', [t.projectId]);
  const july = await budgets.readGrid(t.s, { year: '2026' });
  assert.deepEqual([july.months[0], july.months[11]], ['2026-07', '2027-06']);
  assert.equal((await budgets.readGrid(t.s, { today: '2026-03-15' })).fiscal_year, 2025, 'March 2026 is in the fiscal year that started July 2025');
});

test('parsePaste: header, name column, dollars and minus; refusals name the line', () => {
  const accounts = [{ id: 1, number: '4000', name: 'Construction Income' }, { id: 2, number: '6500', name: 'Rent' }];
  const twelve = (v) => Array(12).fill(v).join('\t');
  const rows = budgets.parsePaste(`Account\tJan\tFeb\n4000\t${twelve('$1,250.00')}\n6500\tRent\t${twelve('-300')}\t\t\n\n`, accounts);
  assert.deepEqual(rows.map((r) => [r.account.number, Number(r.months[0]), Number(r.months[11])]), [['4000', 125000, 125000], ['6500', -30000, -30000]]);
  assert.throws(() => budgets.parsePaste(`4000\t${twelve('1')}\n9999\t${twelve('1')}`, accounts), /Line 2: 9999 is not an income or expense account of this book/);
  assert.throws(() => budgets.parsePaste(`4000\t${twelve('1')}\n4000\t${twelve('1')}`, accounts), /Line 2: account 4000 is pasted twice/);
  assert.throws(() => budgets.parsePaste(`4000\t${Array(11).fill('1').join('\t')}`, accounts), /Line 1: 12 monthly amounts after the account, found 11/);
  assert.throws(() => budgets.parsePaste(`4000\t${twelve('abc')}`, accounts), /Line 1, month 1 must be a dollar amount/);
  assert.throws(() => budgets.parsePaste('Account\tJan\nRent\t1', accounts), /Line 2: start the row with the account number/);
  assert.throws(() => budgets.parsePaste('  \n', accounts), /Nothing to paste/);
});

test('parsePaste: a name column with a blank last month keeps the name out and reads December as 0', () => {
  const accounts = [{ id: 2, number: '6500', name: 'Rent' }];
  const eleven = Array(11).fill('100').join('\t');
  const [named] = budgets.parsePaste(`6500\tRent\t${eleven}\t`, accounts);
  const [bare] = budgets.parsePaste(`6500\t${eleven}\t`, accounts);
  assert.deepEqual(named.months.map(Number), [...Array(11).fill(10000), 0]);
  assert.deepEqual(named.months.map(Number), bare.months.map(Number));
});

test('pasteGrid replaces the pasted accounts and keeps their notes; writes nothing on a bad line', async () => {
  const t = await makeBook('bud-paste@example.com');
  await budgets.saveGrid(t.s, { year: '2026', ...(await grid(t, '6500', ['100'], 'Lease')) });
  const twelve = (v) => Array(12).fill(v).join('\t');
  await assert.rejects(budgets.pasteGrid(t.s, { year: '2026', paste: `6500\t${twelve('900')}\n9999\t${twelve('1')}` }), /Line 2/);
  let g = await budgets.readGrid(t.s, { year: '2026' });
  assert.equal(Number(g.lines.find((l) => l.number === '6500').months[0]), 10000, 'the bad paste wrote nothing');
  assert.deepEqual(await budgets.pasteGrid(t.s, { year: '2026', paste: `6500\t${twelve('900')}\n4000\t${twelve('5000')}` }), { fiscal_year: 2026, pasted: 2 });
  g = await budgets.readGrid(t.s, { year: '2026' });
  const rent = g.lines.find((l) => l.number === '6500');
  assert.deepEqual([Number(rent.months[0]), Number(rent.months[11]), rent.note], [90000, 90000, 'Lease']);
});

test('copy last year: from the budget, and from the ledger actuals; a typed row this year is kept', async () => {
  const t = await makeBook('bud-copy@example.com');
  await budgets.saveGrid(t.s, { year: '2025', ...(await grid(t, '6500', Array(12).fill('1000'))), ...(await grid(t, '6650', ['80', '80'])) });
  await budgets.saveGrid(t.s, { year: '2026', ...(await grid(t, '6650', ['95'])) });
  assert.deepEqual(await budgets.copyLastYear(t.s, { year: '2026' }), { fiscal_year: 2026, source: 'budget', copied: 1, kept: 1 });
  let g = await budgets.readGrid(t.s, { year: '2026' });
  assert.equal(Number(g.lines.find((l) => l.number === '6500').months[5]), 100000);
  assert.equal(Number(g.lines.find((l) => l.number === '6650').months[0]), 9500, 'the typed row is not overwritten');
  await manual(t, '2026-02-10', 'Feb rent', '6500', '1000', 130000);
  await manual(t, '2026-03-12', 'Job income', '1000', '4000', 750000);
  assert.deepEqual(await budgets.copyLastYear(t.s, { year: '2027', source: 'actuals' }), { fiscal_year: 2027, source: 'actuals', copied: 2, kept: 0 });
  g = await budgets.readGrid(t.s, { year: '2027' });
  assert.deepEqual(cents(g.lines.find((l) => l.number === '6500').months).slice(0, 3), [0, 130000, 0]);
  assert.deepEqual(cents(g.lines.find((l) => l.number === '4000').months).slice(2, 3), [750000]);
  await assert.rejects(budgets.copyLastYear(t.s, { year: '2030' }), /There is no budget for 2029 to copy/);
  await assert.rejects(budgets.copyLastYear(t.s, { year: '2026', source: 'forecast' }), /Copy from last year's budget or last year's actuals/);
});

test('actualsByMonth: natural sign per month on the chosen basis, the whole book or one job', async () => {
  const t = await makeBook('bud-actuals@example.com');
  await manual(t, '2026-01-05', 'Income', '1000', '4000', 200000);
  await manual(t, '2026-01-20', 'Refund', '4000', '1000', 5000);
  await manual(t, '2026-02-01', 'Rent', '6500', '1000', 120000);
  const a = await budgets.actualsByMonth({ get: one, all: q }, t.s, { from: '2026-01-01', to: '2026-12-31', basis: 'cash' });
  assert.equal(a.get(await t.acct('4000')).get('2026-01'), 195000n);
  assert.equal(a.get(await t.acct('6500')).get('2026-02'), 120000n);
  assert.equal(a.get(await t.acct('1000')), undefined, 'balance-sheet accounts are not budgeted');
  const job = await newJob(t);
  const none = await budgets.actualsByMonth({ get: one, all: q }, t.s, { from: '2026-01-01', to: '2026-12-31', basis: 'cash', job_id: job.id });
  assert.equal(none.size, 0, 'nothing posted on the job');
});
