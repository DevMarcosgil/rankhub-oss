// test/books-p4-spending.test.js — Bank spending (books/bank-spending, src/books/bank-analysis.js) and the r15-bank MCP
// path end to end: an API key drives bank_import_preview -> bank_import_commit -> bank_review_queue -> bank_line_action
// -> bank_spending through toRestCall and /api/v1/tools, the same calls the MCP servers make.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { makeBook, memberWith, csv, bankFor, importCsv, lineId } = await import('./books-p4-fixture.js');
const review = await import('../src/books/bank-review.js');
const rules = await import('../src/books/bank-rules.js');
const { toRestCall, shapeResult } = await import('../src/api/mcp-tools.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const BANK = csv([['2026-03-01', 'ACME ROOFING SUPPLY', '-1234.50', 'F1'], ['2026-03-02', 'CUSTOMER DEPOSIT', '2500.00', 'F2'], ['2026-03-03', 'SHELL OIL', '(45.10)', 'F3'], ['2026-04-04', 'SHELL OIL', '-20.00', 'F4'], ['2026-04-05', 'DUPLICATE FEE', '-9.99', 'F5']]);
const CARD = csv([['2026-03-10', 'SHELL OIL', '-30.00', 'C1'], ['2026-03-11', 'CARD PAYMENT', '500.00', 'C2']]);

test('bank spending: totals, top payees, categories (posted, suggested, none), months and banks in integer cents; excluded left out unless asked; filters; gates', async () => {
  const t = await makeBook('spend@example.com', { app });
  const bank = await bankFor(t, '1000', { name: 'Chase' });
  const card = await bankFor(t, '2100', { name: 'Apple Card', kind: 'card' });
  await importCsv(t, bank, BANK);
  await importCsv(t, card, CARD);
  const fuel = await t.acct('6150');
  await review.addLine(t.s, { line_id: await lineId(t, 'F3'), account_id: fuel }, {});
  await rules.saveRule(t.s, { name: 'Fuel', contains: 'shell', direction: 'out', account_id: fuel, priority: '10' }, {});
  await rules.applyRules(t.s, {});
  await review.excludeLine(t.s, { line_id: await lineId(t, 'F5'), reason: 'bank error' });

  const vm = await t.read('bank-spending', '&from=2026-03-01&to=2026-04-30');
  assert.equal(vm.state, 'ok');
  const a = vm.extra.analysis;
  // bank: -123450 + 250000 - 4510 - 2000 (F5 excluded); card: -3000 + 50000
  assert.deepEqual(a.totals, { lines: 6, in_cents: 300000, out_cents: -132960, net_cents: 167040 });
  assert.deepEqual(a.top_payees.slice(0, 2).map((p) => [p.payee, p.lines, p.out_cents]), [['ACME ROOFING SUPPLY', 1, -123450], ['SHELL OIL', 3, -9510]]);
  const cat = Object.fromEntries(a.by_account.map((r) => [`${r.source}|${r.account}`, r.out_cents]));
  assert.equal(cat['posted|6150 Fuel'], -4510, 'the added line is categorised by its entry');
  assert.equal(cat['suggested|6150 Fuel'], -5000, 'new lines carry their rule suggestion (bank F4 + card C1)');
  assert.equal(cat['none|(not categorized)'], -123450);
  assert.deepEqual(a.by_month.map((m) => [m.month, m.out_cents]), [['2026-03', -130960], ['2026-04', -2000]]);
  assert.deepEqual(a.by_bank.map((b) => [b.bank, b.net_cents]), [['Chase', 120040], ['Apple Card', 47000]]);
  assert.equal(vm.tables.length, 4);

  const withEx = await t.read('bank-spending', '&from=2026-03-01&to=2026-04-30&include_excluded=1');
  assert.equal(withEx.extra.analysis.totals.out_cents, -133959);
  const cardOnly = await t.read('bank-spending', `&from=2026-03-01&to=2026-04-30&bank_account_id=${card}`);
  assert.deepEqual(cardOnly.extra.analysis.totals, { lines: 2, in_cents: 50000, out_cents: -3000, net_cents: 47000 });
  const march = await t.read('bank-spending', '&from=2026-03-01&to=2026-03-31');
  assert.equal(march.extra.analysis.totals.lines, 5);
  const missing = await t.b.get(t.url('bank-spending', '&bank_account_id=999999'));
  assert.equal(missing.statusCode, 404);
  assert.equal((await t.b.get(`/books/bank-spending?project=${t.projectId}&from=2026-03-01&to=2026-04-30`)).statusCode, 200, 'the HTML page renders');

  const reader = await memberWith(app, t, ['books.view'], 'reader-spend@example.com');
  const denied = await reader.b.get(t.url('bank-spending'));
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().denied, 'money.view');
  // Another book in another workspace sees none of these lines.
  const other = await makeBook('other-spend@example.com', { app });
  assert.equal((await other.read('bank-spending', '&from=2026-01-01&to=2026-12-31')).extra.analysis.totals.lines, 0);
});

test('MCP r15-bank over /api/v1: preview writes nothing, commit lands lines once, review queue, add, spending', async () => {
  const t = await makeBook('mcpbank@example.com', { app });
  const bank = await bankFor(t, '1000', { name: 'Chase' });
  const mint = await t.b.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'an API key was minted');
  const call = async (name, args) => {
    const rest = toRestCall(name, { project: t.projectId, ...args });
    assert.ok(rest && !rest.local, `${name}: ${JSON.stringify(rest?.local)}`);
    const r = await app.inject({ method: rest.method, url: rest.path, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, payload: JSON.stringify(rest.body || {}) });
    return { status: r.statusCode, body: r.json() };
  };
  const count = async () => Number((await q('SELECT COUNT(*) AS n FROM books_bank_lines WHERE project_id=?', [t.projectId]))[0].n);

  const pv = await call('bank_import_preview', { bank_account_id: bank, text: BANK, filename: 'chase.csv' });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.deepEqual([pv.body.extra.preview.counts.new, pv.body.extra.preview.format], [5, 'csv']);
  assert.equal(await count(), 0, 'a preview writes nothing');
  assert.doesNotMatch(shapeResult(pv).content[0].text, /ACME ROOFING SUPPLY,-1234/, 'the statement is not echoed to the assistant');

  const cm = await call('bank_import_commit', { bank_account_id: bank, text: BANK, filename: 'chase.csv', confirm: true });
  assert.equal(cm.status, 200, JSON.stringify(cm.body));
  assert.equal(cm.body.result.rows_new, 5);
  assert.equal(await count(), 5);
  const again = await call('bank_import_commit', { bank_account_id: bank, text: BANK, confirm: true });
  assert.match(String(again.body.error || ''), /already imported/, 'the same file twice is refused');
  assert.equal(await count(), 5);

  const queue = await call('bank_review_queue', { bank_account_id: bank });
  assert.equal(queue.body.extra.queue.rows.length, 5);
  const shell = queue.body.extra.queue.rows.find((r) => r.payee === 'SHELL OIL');
  const add = await call('bank_line_action', { action: 'add', line_id: shell.id, account_id: await t.acct('6150'), confirm: true });
  assert.equal(add.status, 200, JSON.stringify(add.body));
  assert.equal(add.body.error, undefined, JSON.stringify(add.body));

  const sp = await call('bank_spending', { from: '2026-03-01', to: '2026-04-30', bank_account_id: bank });
  assert.equal(sp.body.extra.analysis.totals.lines, 5);
  assert.ok(sp.body.extra.analysis.by_account.some((r) => r.source === 'posted' && r.account === '6150 Fuel'));
});
