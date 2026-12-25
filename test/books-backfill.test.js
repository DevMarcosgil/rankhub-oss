// test/books-backfill.test.js — Books P2 back-fill: switches the ledger on, posts what came before from the chosen
// start (open items before it too), is idempotent, keeps its start date, and is books.close only.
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
const backfill = await import('../src/books/backfill.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function book(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  const contact = await createContactTx(s, { name: 'Ann Lee' });
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const job = await b.post(`/field/board?format=json&project=${projectId}`, { action: 'create', customer_name: 'Ann Lee', price: '5000' });
  return { s, projectId, workspaceId, b, contactId: contact.id, jobId: Number(job.json().result.id) };
}
async function issued(t, price, issueDate) {
  const d = await pay.createDocument(t.s, { kind: 'invoice', contact_id: t.contactId, due_date: '2099-12-31' });
  await pay.addLine(t.s, { document_id: d.id, description: 'Work', quantity: '1', unit_price: price, taxable: '0' });
  await q('UPDATE crm_documents SET issue_date=? WHERE id=?', [issueDate, d.id]);
  await pay.finalize(t.s, { document_id: d.id });
  return d.id;
}
const count = async (projectId) => Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [projectId])).n);
const balanced = async (projectId) => {
  for (const basis of ['accrual', 'cash']) {
    const r = await one("SELECT COALESCE(SUM(debit_cents),0) AS dr, COALESCE(SUM(credit_cents),0) AS cr FROM books_journal_lines WHERE project_id=? AND basis IN (?,'both')", [projectId, basis]);
    assert.equal(Number(r.dr), Number(r.cr), `${basis} balances`);
  }
};

test('before the back-fill nothing posts; the back-fill posts what came before, open items included, closed old items excluded', async () => {
  const t = await book('bf@example.com');
  const recent = await issued(t, '1000', '2026-02-01');
  await pay.recordPayment(t.s, { document_id: recent, amount: '400', method: 'check', received_on: '2026-02-10', request_key: randomUUID() });
  const oldPaid = await issued(t, '300', '2025-11-20');
  await pay.recordPayment(t.s, { document_id: oldPaid, amount: '300', method: 'check', received_on: '2025-12-01', request_key: randomUUID() });
  const oldOpen = await issued(t, '250', '2025-12-15');
  await fstore.addCost(t.s, { job_id: t.jobId, materials: '50', cost_date: '2025-12-15' });
  await fstore.addCost(t.s, { job_id: t.jobId, materials: '75', cost_date: '2026-03-01' });
  await fstore.addAp(t.s, { job_id: t.jobId, supplier: 'ABC Supply', amount: '90', invoice_date: '2025-11-01' });
  assert.equal(await count(t.projectId), 0, 'Books not live: hooks posted nothing');
  const c = await backfill.runBackfill(t.s, { from: '2026-01-01' });
  assert.equal(c.failed, 0, JSON.stringify(c.failures));
  assert.deepEqual(Object.keys(c.by_kind).sort(), ['bill', 'cost', 'invoice', 'payment']);
  assert.equal(c.by_kind.invoice.posted, 2, 'recent + old open; the old paid one is out');
  assert.ok(await one("SELECT id FROM books_journal WHERE source_kind='invoice' AND source_id=?", [oldOpen]));
  assert.equal(await one("SELECT id FROM books_journal WHERE source_kind='invoice' AND source_id=?", [oldPaid]), null);
  assert.equal(c.by_kind.cost.posted, 1, 'only the 2026 cost');
  assert.equal(c.by_kind.bill.posted, 1, 'the unpaid 2025 bill is an open item');
  await balanced(t.projectId);
  const st = await one('SELECT backfill_from, backfilled_at, backfill_counts FROM books_settings WHERE project_id=?', [t.projectId]);
  assert.equal(new Date(st.backfill_from).toISOString().slice(0, 10), '2026-01-01');
  assert.ok(st.backfilled_at);
  assert.equal(JSON.parse(st.backfill_counts).posted, c.posted);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='books.backfill' AND project_id=?", [t.projectId]));
});

test('pre-start A/P: a sheet-synced bill with no paid_at is not an open item; insurance payment rows and claim credits post only by date', async () => {
  const t = await book('bfsheet@example.com');
  const sheetBill = await fstore.addAp(t.s, { job_id: t.jobId, supplier: 'ABC Supply', amount: '120', invoice_date: '2024-06-01', source: 'sheet' });
  const appBill = await fstore.addAp(t.s, { job_id: t.jobId, supplier: 'ABC Supply', amount: '80', invoice_date: '2025-10-01' });
  assert.equal((await one('SELECT paid_at FROM field_ap WHERE id=?', [sheetBill.id])).paid_at, null);
  const ar = (no, date, amount, paid) => q('INSERT INTO field_ar (workspace_id, project_id, job_id, invoice_no, invoice_date, amount_cents, paid_cents) VALUES (?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, t.jobId, no, date, amount, paid]).then((r) => r.insertId);
  const insPay = await ar('Insurance ACV', '2025-08-01', 0, 1500000); // insurance.js 'Record as payment': amount 0, paid X
  const credit = await ar('Claim credit', '2025-08-02', -50000, 0); // claim credit: amount -X, paid 0
  const underPaid = await ar('INV-9', '2025-09-01', 100000, 40000); // a real open item before the start
  const newPay = await ar('Insurance RCV', '2026-02-01', 0, 30000); // a payment row on or after the start still posts
  const c = await backfill.runBackfill(t.s, { from: '2026-01-01' });
  assert.equal(c.failed, 0, JSON.stringify(c.failures));
  const posted = async (kind, id) => !!(await one('SELECT id FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=?', [t.projectId, kind, id]));
  assert.equal(await posted('bill', sheetBill.id), false, 'the 2024 sheet bill is not posted by default');
  assert.equal(await posted('bill', appBill.id), true, 'the unpaid app bill from 2025 is an open item');
  assert.equal(c.by_kind.bill.posted, 1);
  assert.equal(await posted('ar', insPay) || await posted('ar_payment', insPay), false, 'the 2025 insurance payment row is not posted');
  assert.equal(await posted('ar', credit) || await posted('ar_payment', credit), false, 'the 2025 claim credit is not posted');
  assert.equal(await posted('ar', underPaid), true, 'the under-paid 2025 row is an open item');
  assert.equal(await posted('ar', newPay) || await posted('ar_payment', newPay), true, 'a 2026 payment row posts by its date');
  await balanced(t.projectId);
});

test('a second back-fill run posts nothing and changes no balance; a live post is not doubled (review focus 5)', async () => {
  const t = await book('replay@example.com');
  await issued(t, '500', '2026-02-01');
  const first = await backfill.runBackfill(t.s, {});
  const n = await count(t.projectId);
  const liveInv = await issued(t, '200', '2026-03-01');
  assert.equal(await count(t.projectId), n + 1, 'live after the first run');
  const second = await backfill.runBackfill(t.s, {});
  assert.equal(second.posted, 0);
  assert.equal(second.skipped, first.posted + 1);
  assert.equal(await count(t.projectId), n + 1);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM books_journal WHERE source_kind='invoice' AND source_id=?", [liveInv])).n), 1);
  await assert.rejects(backfill.runBackfill(t.s, { from: '2025-06-01' }), /back-filled from 2026-01-01/);
});

test('refused while a closing date is set; refused before the chart exists', async () => {
  const t = await book('bfclose@example.com');
  await q("UPDATE books_settings SET closing_date='2026-01-31' WHERE project_id=?", [t.projectId]);
  await assert.rejects(backfill.runBackfill(t.s, {}), /closing date/);
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'nochart@example.com', password: 'longenough123', workspaceName: 'X', plan: 'pro' });
  const pid = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'P', 'nochart.example'])).insertId;
  await assert.rejects(backfill.runBackfill({ workspaceId, projectId: pid, userId }, {}), /chart of accounts first/);
});

test('Settings: owner runs the back-fill from the page; a member gets 403', async () => {
  const t = await book('bfpage@example.com');
  const mid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'm@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const m = createBrowser(app, { cookie: `rh_session=${session(mid, t.workspaceId)}` });
  assert.equal((await m.post(`/books/settings?format=json&project=${t.projectId}`, { action: 'run-backfill', backfill_from: '2026-01-01' })).statusCode, 403);
  const r = await t.b.post(`/books/settings?format=json&project=${t.projectId}`, { action: 'run-backfill', backfill_from: '2026-01-01' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().result.from, '2026-01-01');
  const page = await t.b.get(`/books/settings?project=${t.projectId}`);
  assert.match(page.body, /Back-filled from 2026-01-01/);
});
