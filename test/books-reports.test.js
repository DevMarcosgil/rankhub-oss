// test/books-reports.test.js — Books P2 reports and pages: Trial Balance zero on seeded data (both bases), GL ties to
// TB, Journal lists entries, CSV, money hidden without money.view, closing date and overrides from the pages.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { tx, createContactTx } = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const fstore = await import('../src/field/store.js');
const charts = await import('../src/books/charts.js');
const reports = await import('../src/books/reports.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function seeded(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const job = Number((await b.post(`/field/board?format=json&project=${projectId}`, { action: 'create', customer_name: 'Ann Lee', price: '5000' })).json().result.id);
  const contact = await createContactTx(s, { name: 'Bob Roe' });
  const d = await pay.createDocument(s, { kind: 'invoice', contact_id: contact.id, due_date: '2099-12-31' });
  await pay.addLine(s, { document_id: d.id, description: 'Roof', quantity: '1', unit_price: '2000', taxable: '1' });
  await q('UPDATE crm_documents SET tax_rate_bp=600, issue_date=? WHERE id=?', ['2026-02-01', d.id]);
  await tx(async (db) => pay.recompute(db, await db.get('SELECT * FROM crm_documents WHERE id=?', [d.id])));
  await pay.finalize(s, { document_id: d.id });
  await pay.recordPayment(s, { document_id: d.id, amount: '1000', method: 'check', received_on: '2026-02-15', request_key: randomUUID() });
  await fstore.addCost(s, { job_id: job, materials: '300', sub_labor: '200', cost_date: '2026-02-10' });
  const ap = await fstore.addAp(s, { job_id: job, supplier: 'ABC Supply', amount: '450', invoice_date: '2026-02-12' });
  await fstore.markApPaid(s, { id: ap.id, paid_at: '2026-03-01' });
  await fstore.addAr(s, { job_id: job, amount: '700', paid: '700', invoice_date: '2026-03-05' });
  const url = (tool, extra = '') => `/books/${tool}?format=json&project=${projectId}${extra}`;
  return { s, projectId, workspaceId, userId, b, url, read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); } };
}

test('trialBalanceRows (pure): debit and credit columns from net, totals equal', () => {
  const tb = reports.trialBalanceRows([{ id: 1, number: '1000', name: 'Checking', type: 'asset', dr: 5000n, cr: 1000n }, { id: 2, number: '4000', name: 'Income', type: 'income', dr: 0n, cr: 4000n }, { id: 3, number: '5000', name: 'Idle', type: 'expense', dr: 10n, cr: 10n }]);
  assert.deepEqual(tb.rows.map((r) => [r.number, r.debit_cents, r.credit_cents]), [['1000', 4000n, 0n], ['4000', 0n, 4000n]], 'zero rows drop out');
  assert.equal(tb.debit_total, tb.credit_total);
});

test('Trial Balance balances on both bases on seeded data, and as-of excludes later entries', async () => {
  const t = await seeded('tb@example.com');
  for (const basis of ['accrual', 'cash']) {
    const tb = await reports.trialBalance(t.s, { basis, asOf: '2026-12-31' });
    assert.equal(tb.debit_total, tb.credit_total, `${basis}: debits = credits`);
    assert.ok(tb.debit_total > 0n);
  }
  const early = await reports.trialBalance(t.s, { basis: 'accrual', asOf: '2026-02-05' });
  assert.deepEqual(early.rows.map((r) => r.number).sort(), ['1100', '2200', '4000'], 'only the invoice by Feb 5');
  const vm = await t.read('trial-balance', '&basis=cash&as_of=2026-12-31');
  const tot = vm.tables[0].totals;
  assert.equal(tot.find((x) => x.label === 'Debit $').value, tot.find((x) => x.label === 'Credit $').value);
});

test('General Ledger closing balance per account equals the Trial Balance; Journal lists every entry', async () => {
  const t = await seeded('gl@example.com');
  const tb = await reports.trialBalance(t.s, { basis: 'accrual', asOf: '2026-12-31' });
  const gl = await reports.generalLedger(t.s, { basis: 'accrual', from: '2026-01-01', to: '2026-12-31' });
  for (const r of tb.rows) {
    const a = gl.accounts.find((x) => x.account.number === r.number);
    const want = charts.natural(r.type, r.debit_cents, r.credit_cents);
    assert.equal(a.closing_cents, want, r.number);
  }
  const n = Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [t.projectId])).n);
  const jr = await t.read('journal-report', '&from=2026-01-01&to=2026-12-31');
  assert.equal(new Set(jr.tables[0].rows.map((r) => r.entry)).size, n);
  const list = await t.read('journal');
  assert.equal(list.tables[0].rows.length, n);
});

test('CSV export of the Trial Balance; Books Home tiles read the ledger', async () => {
  const t = await seeded('csv@example.com');
  const cashCsv = await t.b.get(`/books/trial-balance?format=csv&table=0&project=${t.projectId}&as_of=2026-12-31`);
  assert.equal(cashCsv.statusCode, 200);
  assert.doesNotMatch(cashCsv.body, /Accounts Receivable/, 'the default export is the cash basis, which has no open A/R');
  const r = await t.b.get(`/books/trial-balance?format=csv&table=0&project=${t.projectId}&as_of=2026-12-31&basis=accrual`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Accounts Receivable/);
  const cash = await reports.homeTiles(t.s, '2026-03-20');
  assert.equal(cash.basis, 'cash', 'a new book reports on cash until Settings says otherwise');
  assert.equal(cash.ar_cents, 112000n, 'Home A/R is the accrual balance even when the book is cash');
  assert.equal(cash.cash_cents, -45000n, 'Checking paid the bill; payments sit in Undeposited Funds until a deposit (PR 4)');
  const tiles = await reports.homeTiles(t.s, '2026-03-20', 'accrual');
  assert.equal(tiles.ar_cents, 112000n, 'invoice 2,000 + 6% tax = 2,120, less the 1,000 payment; the field A/R 700 is fully paid');
  assert.equal(tiles.ap_cents, 0n, 'the A/P bill is paid');
  const home = await t.read('home');
  assert.ok(home.kpis.some((k) => k.label === 'A/R' && k.value === '$1,120.00' && k.sub === 'always accrual'));
  assert.ok(home.kpis.some((k) => k.label === 'Net income (month)' && k.sub === 'cash'));
});

test('without money.view: Books pages show, amounts do not', async () => {
  const t = await seeded('nomoney@example.com');
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'v@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Books reader', JSON.stringify(['books.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const b = createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` });
  const r = await b.get(t.url('trial-balance'));
  assert.equal(r.statusCode, 200);
  const vm = r.json();
  assert.equal(vm.extra.money_hidden, true);
  assert.ok(vm.tables[0].columns.every((c) => !/\$/.test(c.label)), 'no dollar columns');
  assert.doesNotMatch(JSON.stringify(vm.tables), /\d+\.\d{2}/, 'no amounts anywhere in the tables');
  const home = (await b.get(t.url('home'))).json();
  assert.ok(home.kpis.length && home.kpis.every((k) => !/^\$/.test(String(k.value)) && !/Margin/.test(k.label)), 'no money or margin tiles on Home');
});

test('Close page: member cannot set it; owner sets it; manual entry into the closed period needs a reason and is logged; reverse from the entry page', async () => {
  const t = await seeded('closepage@example.com');
  const mid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'm@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const m = createBrowser(app, { cookie: `rh_session=${session(mid, t.workspaceId)}` });
  assert.equal((await m.post(t.url('close'), { action: 'set-closing', closing_date: '2026-02-28' })).statusCode, 403);
  assert.equal((await t.b.post(t.url('close'), { action: 'set-closing', closing_date: '2026-02-28' })).statusCode, 200);
  const acct = async (n) => String((await one('SELECT id FROM books_accounts WHERE project_id=? AND number=?', [t.projectId, n])).id);
  const form = { action: 'post-entry', entry_date: '2026-02-20', memo: 'Late accrual', line_account_0: await acct('6000'), line_debit_0: '25', line_basis_0: 'both', line_account_1: await acct('2000'), line_credit_1: '25', line_basis_1: 'both' };
  let r = await t.b.post(t.url('journal-new'), form);
  assert.equal(r.statusCode, 409);
  r = await m.post(t.url('journal-new'), { ...form, override_reason: 'member tries' });
  assert.equal(r.statusCode, 409, 'a member cannot override (no books.close): the reason is ignored and the post is refused');
  r = await t.b.post(t.url('journal-new'), { ...form, override_reason: 'Vendor invoice arrived late' });
  assert.equal(r.statusCode, 200, r.body);
  const id = r.json().result.id;
  const close = await t.read('close');
  assert.equal(close.tables[0].rows.length, 1);
  assert.equal(close.tables[0].rows[0].reason, 'Vendor invoice arrived late');
  assert.equal((await t.b.post(t.url('journal-entry', `&id=${id}`), { action: 'reverse', journal_id: String(id), date: '2026-03-10' })).statusCode, 200);
  const hookEntry = (await one("SELECT id FROM books_journal WHERE project_id=? AND source_kind='invoice'", [t.projectId])).id;
  assert.equal((await t.b.post(t.url('journal-entry', `&id=${hookEntry}`), { action: 'reverse', journal_id: String(hookEntry) })).statusCode, 409);
  const page = await t.b.get(`/books/journal-entry?project=${t.projectId}&id=${hookEntry}`);
  assert.match(page.body, /Edit it there; Books updates itself/);
});
