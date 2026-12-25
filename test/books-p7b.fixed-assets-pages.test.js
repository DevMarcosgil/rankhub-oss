// test/books-p7b.fixed-assets-pages.test.js — regression: the Books › Fixed assets page crashed for
// every started book with "Do not know how to serialize a BigInt" — the tool put raw
// charts.listAccounts rows (BigInt balance_cents from charts.natural) into extra.accounts, and the
// raw fixed-asset rows rode along unflattened. This exercises the page path end to end: read the
// page on a fresh book (the crash needed no asset at all), record an asset against real chart
// accounts, and read the page back with accounts and the asset rendered.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { makeBook } = await import('./books-p7-fixture.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

test('fixed assets page renders accounts and assets instead of crashing (BigInt regression)', async () => {
  const t = await makeBook('p7b-fa-pages@example.com', { app });

  // A started book alone crashed the page: its chart accounts carry BigInt balances.
  const empty = await t.read('fixed-assets');
  assert.equal(empty.state, 'ok', JSON.stringify(empty).slice(0, 300));
  assert.ok(Array.isArray(empty.extra.accounts) && empty.extra.accounts.length > 0, 'accounts are listed');
  assert.ok(empty.extra.accounts.every((a) => typeof a.balance_cents === 'number'), 'account balances are plain numbers, not BigInt');
  assert.doesNotThrow(() => JSON.stringify(empty), 'the whole view model serializes to JSON');

  const post = async (url, body) => { const r = await t.b.post(url, body); return { status: r.statusCode, body: r.body }; };
  const r = await post(t.url('fixed-assets'), {
    action: 'add-asset', name: 'Work truck', serial_no: 'VIN-1', acquired_on: '2026-06-01', cost: '12000.00', salvage: '0.00', useful_life_months: '60',
    asset_account_id: await t.acct('1500'), accumulated_account_id: await t.acct('1590'), expense_account_id: await t.acct('6200'), acquisition_account_id: await t.acct('1000'),
  });
  assert.equal(r.status, 200, r.body);

  const page = await t.read('fixed-assets');
  assert.equal(page.state, 'ok');
  assert.doesNotThrow(() => JSON.stringify(page), 'the populated view model serializes to JSON');
  const asset = page.extra.assets.find((x) => x.name === 'Work truck');
  assert.ok(asset, 'the recorded asset is listed');
  assert.equal(typeof asset.id, 'number');
  assert.equal(asset.cost_cents, '1200000');
  assert.equal(asset.book_value_cents, '1200000');

  const row = page.tables[0].rows.find((x) => x.name === 'Work truck');
  assert.ok(row, 'fixed assets table lists the asset');
  assert.equal(row.cost, '12,000.00');
  assert.equal(row.monthly, '200.00');
  assert.equal(row.book_value, '12,000.00');
  assert.equal(row.status, 'Active');
  assert.equal(page.kpis[0].value, 1);
  assert.equal(page.kpis[1].value, '$12,000.00');
});
