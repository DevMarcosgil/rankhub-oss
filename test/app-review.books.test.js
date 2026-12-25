// Run alone against the disposable test database. Exercise both Books surfaces on the same fixtures.
process.env.ROS_FULL_SUITE = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { emptyBook, seedBook } = await import('./books-fixture.js');
const { recordPayment } = await import('../src/crm/payments.js');
const { createTrip } = await import('../src/books/mileage.js');
const { accountRegister } = await import('../src/books/charts.js');
const { buildTaxPackSummary } = await import('../src/ros/ros-tax-pack-engine.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function taxSummary(t, year) {
  const r = await t.b.get(`/api/ros/v1/money/tax-pack?project=${t.projectId}&year=${year}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 250));
  return r.json();
}

test('ROS records partial invoice receipts in their actual years and keeps projects separate', async () => {
  const t = await seedBook(app, 'receipts@example.com');
  await seedBook(app, 'unrelated@example.com');
  assert.equal((await taxSummary(t, 2026)).totals.gross_income_cents, 100000);
  await recordPayment(t.s, { document_id: t.docId, amount: '1120', method: 'check', received_on: '2027-01-15', request_key: randomUUID() });
  assert.equal((await taxSummary(t, 2026)).totals.gross_income_cents, 100000);
  assert.equal((await taxSummary(t, 2027)).totals.gross_income_cents, 112000);
});

test('ROS uses business trips only and sums each recorded deduction across rate periods', async () => {
  const t = await emptyBook(app, 'trips@example.com');
  await createTrip(t.s, { trip_on: '2026-02-15', miles: '45.2', business: '0' });
  const first = await createTrip(t.s, { trip_on: '2026-06-30', miles: '13.2', purpose: 'Supply run' });
  const second = await createTrip(t.s, { trip_on: '2026-07-01', miles: '12.3', purpose: 'Job site' });
  const pack = await taxSummary(t, 2026);
  assert.equal(pack.counts.mileage_trips, 2);
  assert.equal(pack.totals.total_miles, 25.5);
  assert.equal(pack.totals.mileage_deduction_cents, first.deduction_cents + second.deduction_cents);
});

test('a reversal in a later year reduces collections in that year', () => {
  const data = { projectId: 1, taxYear: 2026, paidInvoices: [
    { project_id: 1, paid_at: '2025-12-30', amount_cents: 12000 },
    { project_id: 1, paid_at: '2026-01-03', amount_cents: -12000 },
  ] };
  assert.equal(buildTaxPackSummary(data).totals.gross_income_cents, -12000);
});

test('the ROS tax page has one working CSV download for the chosen project and year', async () => {
  const t = await seedBook(app, 'download@example.com');
  const page = await t.b.get(`/ros/money/tax-pack?project=${t.projectId}&year=2026`);
  assert.equal(page.statusCode, 200);
  const downloads = [...page.body.matchAll(/href="([^"]*tax-pack\.csv[^"]*)"/g)].map(m => m[1].replaceAll('&amp;', '&'));
  assert.equal(downloads.length, 1, JSON.stringify(downloads));
  const url = new URL(downloads[0], 'https://test.invalid');
  assert.equal(url.searchParams.get('project'), String(t.projectId));
  assert.equal(url.searchParams.get('year'), '2026');
  const csv = await t.b.get(downloads[0]);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.body, /\$1,000\.00/);
  assert.match(csv.body, /Cash basis,Income,"?\$1,643\.40/);
  assert.match(csv.body, /Cash basis,Net income,\$693\.40/);
});

test('the register closing balance includes lines after the display limit, with a working next page', async () => {
  const t = await emptyBook(app, 'register@example.com');
  const ids = [t.workspaceId, t.projectId];
  const [asset, other, third, fourth] = await q("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND type='asset' ORDER BY number LIMIT 4", ids);
  // Test-only bulk seed of balanced one-cent entries without modifying any posted rows.
  for (let start = 1; start <= 5001; start += 500) {
    const rows = Array.from({ length: Math.min(500, 5002 - start) }, (_, i) => [...ids, '2026-05-10', 'manual', start + i]);
    await q('INSERT INTO books_journal (workspace_id,project_id,entry_date,source_kind,source_id) VALUES ?', [rows]);
  }
  for (const [account, dr, cr] of [[asset, 1, 0], [other, 0, 1], [third, 1, 0], [fourth, 0, 1]]) {
    await q(`INSERT INTO books_journal_lines (workspace_id,project_id,journal_id,account_id,debit_cents,credit_cents)
      SELECT workspace_id,project_id,id,?,?,? FROM books_journal WHERE workspace_id=? AND project_id=?`, [account.id, dr, cr, ...ids]);
  }
  const reg = await accountRegister(t.s, { id: asset.id });
  assert.equal(reg.closing_cents, 5001n);
  const first = await t.read('account', `&id=${asset.id}&basis=cash&from=2026-05-10&to=2026-05-10`);
  const next = first.extra.links.find(l => /Next/.test(l.label));
  assert.ok(next, 'can open remaining lines');
  const last = await t.b.get(next.href + '&format=json');
  assert.equal(last.statusCode, 200);
  const tail = last.json();
  assert.equal(tail.extra.closing_cents, 5001);
  assert.equal(tail.tables[0].rows.at(-1).balance, '50.01');
  assert.equal(tail.tables[0].rows.length + first.tables[0].rows.length, 5001);
  assert.ok(tail.extra.links.some(l => /Previous/.test(l.label)));
  for (const tool of ['journal', 'journal-report']) {
    const report = await t.read(tool, '&kind=manual&from=2026-05-10&to=2026-05-10');
    assert.equal(report.extra.pagination.total, 5001);
    const more = report.extra.links.find(l => /Next/.test(l.label));
    assert.ok(more);
    const continued = await t.b.get(more.href + '&format=json');
    assert.equal(continued.statusCode, 200);
    const seen = new Set(report.tables[0].rows.map(r => r.entry));
    assert.ok(continued.json().tables[0].rows.every(r => !seen.has(r.entry)));
  }
  const dates = '&from=2026-05-10&to=2026-05-10';
  const wide = await t.b.get(t.url('general-ledger', dates));
  assert.equal(wide.statusCode, 422);
  assert.match(wide.json().message, /20,000 lines/);
  assert.equal(wide.json().tables?.length || 0, 0, 'no misleading partial ledger');
  const narrow = await t.read('general-ledger', dates + '&account_id=' + asset.id);
  assert.equal(narrow.tables[0].rows.at(-1).balance, '50.01');
});

test('Classic keeps the ledger account and journal source through date changes and refuses foreign accounts', async () => {
  const t = await seedBook(app, 'report@example.com');
  const other = await emptyBook(app, 'other@example.com');
  const account = async book => (await q("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND number='4000'", [book.workspaceId, book.projectId]))[0].id;
  const id = await account(t);
  const html = await t.b.get(`/books/general-ledger?project=${t.projectId}&account_id=${id}`);
  assert.ok(html.body.includes('name="account_id"') && html.body.includes(`value="${id}" selected`));
  const journal = await t.b.get(`/books/journal?project=${t.projectId}&kind=payment`);
  assert.ok(journal.body.includes('name="kind"') && journal.body.includes('value="payment" selected'));
  const foreign = await t.b.get(t.url('general-ledger', '&account_id=' + await account(other)));
  assert.equal(foreign.statusCode, 404);
});

test('Classic management pack uses the book basis and honors explicit dates and basis', async () => {
  const t = await emptyBook(app, 'basis@example.com');
  assert.match((await t.read('reports')).extra.links[0].href, /basis=cash/);
  const link = (await t.read('reports', '&basis=accrual&from=2026-03-01&to=2026-04-20')).extra.links[0].href;
  assert.match(link, /from=2026-03-01&to=2026-04-20&basis=accrual/);
});
