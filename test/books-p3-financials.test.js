// test/books-p3-financials.test.js — Books PR 3 financial statements: P&L, P&L compare, Balance Sheet (Task 1); Cash Flow and
// P&L by class / location / job (Task 2). The seeded book and its numbers: test/books-fixture.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { seedBook } from './books-fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const ledger = await import('../src/books/ledger.js');
const charts = await import('../src/books/charts.js');
const fin = await import('../src/books/financials.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const acct = async (t, n) => Number((await one('SELECT id FROM books_accounts WHERE project_id=? AND number=?', [t.projectId, n])).id);
const manual = (t, date, lines) => tx((db) => ledger.post(db, t.s, { kind: 'manual', date, memo: 'test', lines }));

test('plSections (pure): sections, COGS by detail type, zero rows drop out', () => {
  const pl = fin.plSections([
    { id: 1, number: '4000', name: 'Construction Income', type: 'income', detail_type: 'construction_income', dr: 0n, cr: 100000n },
    { id: 2, number: '5000', name: 'Job Materials', type: 'expense', detail_type: 'cogs_materials', dr: 30000n, cr: 0n },
    { id: 3, number: '6000', name: 'Advertising', type: 'expense', detail_type: 'advertising', dr: 5000n, cr: 1000n },
    { id: 4, number: '6100', name: 'Bad Debt', type: 'expense', detail_type: 'bad_debt', dr: 700n, cr: 700n },
    { id: 5, number: '1000', name: 'Checking', type: 'asset', detail_type: 'checking', dr: 9n, cr: 0n },
  ]);
  assert.deepEqual([pl.total_income, pl.total_cogs, pl.gross_profit, pl.total_expenses, pl.net_income], [100000n, 30000n, 70000n, 4000n, 66000n]);
  assert.deepEqual(pl.expenses.map((x) => x.number), ['6000'], 'Bad Debt nets to zero and drops; Checking is not a P&L account');
  assert.deepEqual(fin.plRows(pl).filter((r) => r.kind === 'total').map((r) => r.label), ['Total Income', 'Total Cost of Goods Sold', 'Gross Profit', 'Total Expenses', 'Net Income']);
});

test('priorRange, fiscalYearStart, pctChange (pure)', () => {
  assert.deepEqual(fin.priorRange('2026-02-01', '2026-02-28'), { from: '2026-01-01', to: '2026-01-31' }, 'a whole month compares with the month before');
  assert.deepEqual(fin.priorRange('2026-01-01', '2026-03-31'), { from: '2025-10-01', to: '2025-12-31' }, 'a quarter with the quarter before');
  assert.deepEqual(fin.priorRange('2026-03-10', '2026-03-19'), { from: '2026-02-28', to: '2026-03-09' }, 'other ranges: the same number of days just before');
  assert.deepEqual(fin.priorRange('2024-02-29', '2024-02-29', 'prior_year'), { from: '2023-02-28', to: '2023-02-28' }, 'Feb 29 a year back is Feb 28');
  assert.equal(fin.fiscalYearStart('2026-03-31', 7), '2025-07-01');
  assert.equal(fin.fiscalYearStart('2026-07-01', 7), '2026-07-01');
  assert.equal(fin.fiscalYearStart('2026-07-01'), '2026-01-01');
  assert.equal(fin.pctChange(70000n, 105000n), -33.3);
  assert.equal(fin.pctChange(5n, 0n), null);
  assert.throws(() => fin.checkRange('2026-03-01', '2026-02-01'), /after the end date/);
});

test('P&L on the seeded book: accrual and cash differ only by the unpaid invoice net of its tax', async () => {
  const t = await seedBook(app, 'pl@example.com');
  const acc = await fin.profitAndLoss(t.s, { from: '2026-01-01', to: '2026-12-31', basis: 'accrual' });
  assert.deepEqual([acc.total_income, acc.total_cogs, acc.total_expenses, acc.net_income], [270000n, 95000n, 0n, 175000n]);
  assert.deepEqual(acc.cogs.map((x) => [x.number, x.cents]), [['5000', 75000n], ['5100', 20000n]]);
  const cash = await fin.profitAndLoss(t.s, { from: '2026-01-01', to: '2026-12-31', basis: 'cash' });
  assert.equal(cash.total_income, 164340n, '943.40 of the 1,000 payment is income (2,000 of 2,120), plus the paid field A/R 700');
  assert.equal(cash.net_income, 69340n);
  // Open invoice 1,120 = 1,056.60 income not yet received + 63.40 tax not yet received. Nothing is open on A/P.
  assert.equal(acc.net_income - cash.net_income, 105660n);
});

test('a deleted manual entry leaves every period unchanged; from and to are inclusive', async () => {
  const t = await seedBook(app, 'plrev@example.com');
  const ad = await acct(t, '6000'); const chk = await acct(t, '1000');
  const r = await manual(t, '2026-04-01', [{ account_id: ad, debit: 10000n, basis: 'both' }, { account_id: chk, credit: 10000n, basis: 'both' }]);
  assert.equal((await fin.profitAndLoss(t.s, { from: '2026-04-01', to: '2026-04-01' })).total_expenses, 10000n, 'an entry dated on from = to is in');
  await ledger.deleteManual(t.s, { journal_id: String(r.id) });
  const april = await fin.profitAndLoss(t.s, { from: '2026-04-01', to: '2026-04-30' });
  assert.equal(april.expenses.length, 0, 'the entry and its reversal net to nothing, so the account is not listed');
  assert.equal((await fin.profitAndLoss(t.s, { from: '2026-01-01', to: '2026-12-31' })).net_income, 175000n);
  assert.equal((await fin.profitAndLoss(t.s, { from: '2026-02-01', to: '2026-02-01' })).total_income, 200000n, 'the invoice dated 2026-02-01');
  assert.equal((await fin.profitAndLoss(t.s, { from: '2026-01-01', to: '2026-01-31' })).total_income, 0n);
});

test('P&L compare: March against February, and against March last year', async () => {
  const t = await seedBook(app, 'plcmp@example.com');
  const c = await fin.plCompare(t.s, { from: '2026-03-01', to: '2026-03-31', basis: 'accrual' });
  assert.deepEqual(c.prior, { from: '2026-02-01', to: '2026-02-28' });
  const net = c.rows.find((r) => r.label === 'Net Income');
  assert.deepEqual([net.cur, net.prev, net.change, net.pct], [70000n, 105000n, -35000n, -33.3]);
  const mat = c.rows.find((r) => r.label === '5000 Job Materials');
  assert.deepEqual([mat.cur, mat.prev], [0n, 75000n], 'an account active in one period only shows 0 in the other');
  const y = await fin.plCompare(t.s, { from: '2026-03-01', to: '2026-03-31', compare: 'prior_year' });
  assert.deepEqual(y.prior, { from: '2025-03-01', to: '2025-03-31' });
  assert.equal(y.rows.find((r) => r.label === 'Net Income').pct, null, 'nothing a year earlier: no percentage');
});

test('Balance Sheet balances on both bases; a July fiscal year moves the income into retained earnings', async () => {
  const t = await seedBook(app, 'bs@example.com');
  const acc = await fin.balanceSheet(t.s, { asOf: '2026-12-31', basis: 'accrual' });
  assert.equal(acc.balanced, true);
  assert.deepEqual([acc.total_assets, acc.total_liabilities, acc.net_income, acc.retained_earnings], [237000n, 62000n, 175000n, 0n]);
  assert.deepEqual(acc.assets.map((x) => [x.number, x.cents]), [['1000', -45000n], ['1050', 170000n], ['1100', 112000n]]);
  assert.ok(fin.bsRows(acc).some((r) => r.label === 'Total Liabilities and Equity' && r.cents === 237000n));
  const cash = await fin.balanceSheet(t.s, { asOf: '2026-12-31', basis: 'cash' });
  assert.equal(cash.balanced, true);
  assert.deepEqual([cash.total_assets, cash.total_liabilities, cash.net_income], [125000n, 55660n, 69340n]);
  await q('UPDATE books_settings SET fiscal_year_start=7 WHERE project_id=?', [t.projectId]);
  const fy = await fin.balanceSheet(t.s, { asOf: '2026-12-31', basis: 'accrual' });
  assert.equal(fy.fiscal_year_start, '2026-07-01');
  assert.deepEqual([fy.retained_earnings, fy.net_income, fy.balanced], [175000n, 0n, true]);
});

test('cashFlowFrom (pure): the indirect method ties to the bank movement', () => {
  const cf = fin.cashFlowFrom([
    { id: 1, number: '1000', name: 'Checking', type: 'asset', detail_type: 'checking', is_bank: true, dr: 50000n, cr: 20000n },
    { id: 2, number: '1100', name: 'A/R', type: 'asset', detail_type: 'accounts_receivable', is_bank: false, dr: 80000n, cr: 50000n },
    { id: 3, number: '1500', name: 'Trucks', type: 'asset', detail_type: 'fixed_asset', is_bank: false, dr: 20000n, cr: 0n },
    { id: 4, number: '3200', name: "Owner's Draw", type: 'equity', detail_type: 'owners_draw', is_bank: false, dr: 0n, cr: 0n },
    { id: 5, number: '4000', name: 'Income', type: 'income', detail_type: 'construction_income', is_bank: false, dr: 0n, cr: 80000n },
  ]);
  assert.deepEqual([cf.net_income, cf.operating_total, cf.investing_total, cf.financing_total, cf.net_change, cf.cash_change, cf.ties], [80000n, 50000n, -20000n, 0n, 30000n, 30000n, true]);
  assert.deepEqual(cf.financing, [], 'a zero movement is not listed');
  assert.deepEqual(fin.cfRows(cf).filter((r) => r.kind === 'total').map((r) => r.label), ['Net cash from operating activities', 'Net cash from investing activities', 'Net cash from financing activities', 'Net change in cash']);
});

test('cash flow ties to bank movement through a transfer, a card purchase and a financed truck', async () => {
  const t = await seedBook(app, 'cf@example.com');
  const [chk, sav, card, office, truck, loan] = [await acct(t, '1000'), await acct(t, '1010'), await acct(t, '2100'), await acct(t, '6450'), await acct(t, '1500'), await acct(t, '2700')];
  await manual(t, '2026-04-01', [{ account_id: sav, debit: 20000n, basis: 'both' }, { account_id: chk, credit: 20000n, basis: 'both' }]);
  await manual(t, '2026-04-02', [{ account_id: office, debit: 4000n, basis: 'both' }, { account_id: card, credit: 4000n, basis: 'both' }]);
  await manual(t, '2026-04-03', [{ account_id: truck, debit: 100000n, basis: 'both' }, { account_id: loan, credit: 100000n, basis: 'both' }]);
  for (const basis of ['accrual', 'cash']) {
    const cf = await fin.cashFlow(t.s, { from: '2026-01-01', to: '2026-12-31', basis });
    assert.equal(cf.ties, true, basis);
    assert.equal(cf.net_change, -45000n, `${basis}: only the bill payment left the bank`);
    assert.deepEqual([cf.investing_total, cf.financing_total], [-100000n, 100000n], basis);
    assert.ok(cf.operating.some((x) => x.number === '2100' && x.cents === 4000n), `${basis}: the card is an operating liability, not cash`);
    assert.ok(![...cf.operating, ...cf.investing, ...cf.financing].some((x) => ['1000', '1010'].includes(x.number)), `${basis}: bank accounts are the cash, never an adjustment`);
  }
  const year = await fin.cashFlow(t.s, { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(year.net_income, 171000n, '1,750.00 less the 40.00 card purchase');
  assert.deepEqual([year.opening_cash, year.closing_cash], [0n, -45000n]);
  const late = await fin.cashFlow(t.s, { from: '2026-03-02', to: '2026-12-31' });
  assert.deepEqual([late.opening_cash, late.closing_cash], [-45000n, -45000n], 'opening cash is the balance the day before');
});

test('P&L by job, by location and by class (book) sum to the P&L', async () => {
  const t = await seedBook(app, 'dims@example.com');
  const byJob = await fin.plBy(t.s, { from: '2026-01-01', to: '2026-12-31', dim: 'job' });
  assert.equal(byJob.net.get(String(t.jobId)), -25000n, 'job: field A/R 700 less costs 500 and the bill 450');
  assert.equal(byJob.net.get('0'), 200000n, 'the CRM invoice names no job');
  assert.equal(byJob.net_total, 175000n);
  assert.equal(byJob.columns.at(-1).label, 'No job', 'the "none" column is last');
  const loc = Number((await q('INSERT INTO workspace_locations (workspace_id, name) VALUES (?,?)', [t.workspaceId, 'Richmond'])).insertId);
  await q('UPDATE field_jobs SET location_id=? WHERE id=?', [loc, t.jobId]);
  const byLoc = await fin.plBy(t.s, { from: '2026-01-01', to: '2026-12-31', dim: 'location' });
  assert.deepEqual(byLoc.columns.map((c) => c.label), ['Richmond', 'No location']);
  assert.deepEqual([byLoc.net.get(String(loc)), byLoc.net.get('0')], [-25000n, 200000n]);
  // class = the book: a second project of the same workspace on the realtor chart
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Realty', 'realty-dims.example'])).insertId);
  const s2 = { ...t.s, projectId: p2 };
  await tx((db) => charts.seedChart(db, s2, 'realtor'));
  const id2 = async (detail) => Number((await one('SELECT id FROM books_accounts WHERE project_id=? AND detail_type=? ORDER BY id LIMIT 1', [p2, detail])).id);
  const bank2 = await id2('checking'); const comm = await id2('commission_listing');
  await tx((db) => ledger.post(db, s2, { kind: 'manual', date: '2026-04-01', memo: 'commission', lines: [{ account_id: bank2, debit: 30000n, basis: 'both' }, { account_id: comm, credit: 30000n, basis: 'both' }] }));
  const byClass = await fin.plBy(t.s, { from: '2026-01-01', to: '2026-12-31', dim: 'class', books: [{ id: t.projectId, name: 'Book' }, { id: p2, name: 'Realty' }] });
  assert.deepEqual(byClass.columns.map((c) => c.label), ['Book', 'Realty']);
  assert.deepEqual([byClass.net.get(String(t.projectId)), byClass.net.get(String(p2)), byClass.net_total], [175000n, 30000n, 205000n]);
  assert.equal(fin.pivotRows(byClass).find((r) => r.label === 'Net Income').total, 205000n);
  await assert.rejects(fin.plBy(t.s, { from: '2026-01-01', to: '2026-12-31', dim: 'vendor' }), /class, location or job/);
});

// ---- tie-outs (Books PR 3 hardening, 2026-10-10) ----
const { emptyBook } = await import('./books-fixture.js');
const snapshot = async (t) => {
  const j = await one('SELECT COUNT(*) AS n, COALESCE(SUM(id),0) AS ids, COALESCE(SUM(locked),0) AS locked FROM books_journal WHERE project_id=?', [t.projectId]);
  const l = await one('SELECT COUNT(*) AS n, COALESCE(SUM(debit_cents),0) AS dr, COALESCE(SUM(credit_cents),0) AS cr, COALESCE(SUM(id),0) AS ids FROM books_journal_lines WHERE project_id=?', [t.projectId]);
  const a = await one('SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=?', [t.workspaceId]);
  return JSON.stringify([j, l, a]);
};
const bankBalance = async (t, basis, asOf) => {
  const rows = await (await import('../src/books/reports.js')).sums(t.s, { basis, to: asOf });
  return rows.filter((r) => r.type === 'asset' && r.is_bank).reduce((s, r) => s + r.dr - r.cr, 0n);
};

test('an empty book: every statement is zero, balanced and tied, and nothing is written', async () => {
  const t = await emptyBook(app, 'emptyfin@example.com');
  const before = await snapshot(t);
  for (const basis of ['accrual', 'cash']) {
    const f = { from: '2026-01-01', to: '2026-12-31', basis };
    const pl = await fin.profitAndLoss(t.s, f);
    assert.deepEqual([pl.total_income, pl.total_cogs, pl.total_expenses, pl.net_income], [0n, 0n, 0n, 0n], basis);
    const bs = await fin.balanceSheet(t.s, { asOf: '2026-12-31', basis });
    assert.deepEqual([bs.balanced, bs.total_assets, bs.total_liabilities_and_equity], [true, 0n, 0n], basis);
    const cf = await fin.cashFlow(t.s, f);
    assert.deepEqual([cf.ties, cf.net_change, cf.opening_cash, cf.closing_cash], [true, 0n, 0n, 0n], basis);
    assert.equal((await fin.plCompare(t.s, f)).rows.find((r) => r.label === 'Net Income').pct, null, 'no base, no percentage');
    for (const dim of ['job', 'location']) { const pv = await fin.plBy(t.s, { ...f, dim }); assert.deepEqual([pv.columns.length, pv.net_total], [0, 0n], `${basis} ${dim}`); }
  }
  assert.equal(await snapshot(t), before, 'reports are read-only');
});

test('net income ties to the equity movement; cash flow closing cash is the bank balance (both bases, an owner draw in the period)', async () => {
  const t = await seedBook(app, 'tie@example.com');
  const [draw, chk] = [await acct(t, '3200'), await acct(t, '1000')];
  await manual(t, '2026-04-10', [{ account_id: draw, debit: 30000n, basis: 'both' }, { account_id: chk, credit: 30000n, basis: 'both' }]);
  const before = await snapshot(t);
  for (const basis of ['accrual', 'cash']) {
    const f = { from: '2026-02-01', to: '2026-06-30', basis };
    const pl = await fin.profitAndLoss(t.s, f);
    const open = await fin.balanceSheet(t.s, { asOf: '2026-01-31', basis });
    const close = await fin.balanceSheet(t.s, { asOf: '2026-06-30', basis });
    assert.ok(open.balanced && close.balanced, `${basis}: both sheets balance`);
    assert.equal(close.total_equity - open.total_equity, pl.net_income - 30000n, `${basis}: equity moves by net income less the owner's draw, to the cent`);
    assert.equal(close.total_assets - open.total_assets, (close.total_liabilities - open.total_liabilities) + (close.total_equity - open.total_equity), `${basis}: and assets move with them`);
    const cf = await fin.cashFlow(t.s, f);
    assert.equal(cf.net_income, pl.net_income, `${basis}: the cash flow starts from the P&L net income`);
    assert.equal(cf.ties, true);
    assert.equal(cf.closing_cash, await bankBalance(t, basis, '2026-06-30'), `${basis}: closing cash is the bank balance`);
    assert.equal(cf.opening_cash, await bankBalance(t, basis, '2026-01-31'), `${basis}: opening cash too`);
    assert.equal(cf.financing_total, -30000n, `${basis}: the draw is financing`);
  }
  assert.equal(await snapshot(t), before, 'reports are read-only');
});

test('a reversed entry changes no statement: balance sheet and cash flow equal the book without it', async () => {
  const t = await seedBook(app, 'revall@example.com');
  const [rent, chk] = [await acct(t, '6450'), await acct(t, '1000')];
  const grab = async () => Promise.all(['accrual', 'cash'].map(async (basis) => {
    const f = { from: '2026-01-01', to: '2026-12-31', basis };
    const bs = await fin.balanceSheet(t.s, { asOf: '2026-12-31', basis }); const cf = await fin.cashFlow(t.s, f); const pl = await fin.profitAndLoss(t.s, f);
    return [bs.total_assets, bs.total_liabilities, bs.total_equity, cf.net_change, cf.closing_cash, pl.net_income, pl.expenses.length].map(String);
  }));
  const plain = await grab();
  const r = await manual(t, '2026-05-05', [{ account_id: rent, debit: 12345n, basis: 'both' }, { account_id: chk, credit: 12345n, basis: 'both' }]);
  const during = await grab();
  assert.notDeepEqual(during, plain, 'the entry is visible while it stands');
  await ledger.deleteManual(t.s, { journal_id: String(r.id) });
  assert.deepEqual(await grab(), plain, 'after the reversal every figure is back, to the cent');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND reversal_of_id=?', [t.projectId, r.id])).n), 1, 'the original stays posted; a reversal sits beside it');
});

test('a closed period: an entry posted into it with an override is in the statements, and they still tie', async () => {
  const t = await seedBook(app, 'closed@example.com');
  const [adv, chk] = [await acct(t, '6000'), await acct(t, '1000')];
  const plBefore = await fin.profitAndLoss(t.s, { from: '2026-01-01', to: '2026-03-31', basis: 'cash' });
  await ledger.setClosingDate(t.s, { closing_date: '2026-03-31' });
  await assert.rejects(manual(t, '2026-02-20', [{ account_id: adv, debit: 5000n, basis: 'both' }, { account_id: chk, credit: 5000n, basis: 'both' }]), /closed through 2026-03-31/);
  assert.equal((await fin.profitAndLoss(t.s, { from: '2026-01-01', to: '2026-03-31', basis: 'cash' })).net_income, plBefore.net_income, 'a refused post leaves the period alone');
  await tx((db) => ledger.post(db, t.s, { kind: 'manual', date: '2026-02-20', memo: 'late ad invoice', override: { reason: 'accountant adjustment' }, lines: [{ account_id: adv, debit: 5000n, basis: 'both' }, { account_id: chk, credit: 5000n, basis: 'both' }] }));
  const pl = await fin.profitAndLoss(t.s, { from: '2026-01-01', to: '2026-03-31', basis: 'cash' });
  assert.equal(pl.net_income, plBefore.net_income - 5000n, 'the override entry is in the closed period');
  for (const basis of ['accrual', 'cash']) {
    const bs = await fin.balanceSheet(t.s, { asOf: '2026-03-31', basis });
    assert.equal(bs.balanced, true, basis);
    assert.equal((await fin.cashFlow(t.s, { from: '2026-01-01', to: '2026-03-31', basis })).ties, true, basis);
  }
});
