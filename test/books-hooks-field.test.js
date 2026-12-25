// test/books-hooks-field.test.js — Books P2 posting hooks on Field money: Job Costing, A/P, A/P paid, company
// expenses, A/R and its payments, removed lines, restated lines, and rollback on a refused post.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tx } = await import('../src/crm/store.js');
const fstore = await import('../src/field/store.js');
const charts = await import('../src/books/charts.js');
const hooks = await import('../src/books/hooks.js');
const org = await import('../src/field/jobs-org.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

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
  await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const r = await b.post(`/field/board?format=json&project=${projectId}`, { action: 'create', customer_name: 'Ann Lee', price: '5000' });
  assert.equal(r.statusCode, 200, r.body);
  return { s, projectId, jobId: Number(r.json().result.id) };
}
const rows = async (projectId, kind, sourceId) => (await q(`SELECT a.number, l.debit_cents, l.credit_cents, l.basis FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id JOIN books_accounts a ON a.id=l.account_id
  WHERE j.project_id=? AND j.source_kind=? AND j.source_id=? AND j.reversal_of_id=0 AND j.locked=0 ORDER BY j.id, l.id`, [projectId, kind, sourceId])).map((r) => [r.number, Number(r.debit_cents), Number(r.credit_cents), r.basis]);
const net = async (projectId, number, basis = 'accrual') => Number((await one(`SELECT COALESCE(SUM(l.debit_cents),0) - COALESCE(SUM(l.credit_cents),0) AS n FROM books_journal_lines l JOIN books_accounts a ON a.id=l.account_id
  WHERE l.project_id=? AND a.number=? AND l.basis IN (?,'both')`, [projectId, number, basis])).n);
const balanced = async (projectId) => {
  for (const basis of ['accrual', 'cash']) {
    const r = await one("SELECT COALESCE(SUM(debit_cents),0) AS dr, COALESCE(SUM(credit_cents),0) AS cr FROM books_journal_lines WHERE project_id=? AND basis IN (?,'both')", [projectId, basis]);
    assert.equal(Number(r.dr), Number(r.cr), `${basis} balances`);
  }
};

test('Job Costing row: Dr cost account per bucket, Cr Uncategorized Costs (both); revenue posts nothing', async () => {
  const b = await book('cost@example.com');
  const c = await fstore.addCost(b.s, { job_id: b.jobId, materials: '400', sub_labor: '250', revenue: '900', cost_date: '2026-02-03' });
  assert.deepEqual(await rows(b.projectId, 'cost', c.id), [['5000', 40000, 0, 'both'], ['5100', 25000, 0, 'both'], ['2300', 0, 65000, 'both']]);
  const rev = await fstore.addCost(b.s, { job_id: b.jobId, revenue: '900', cost_date: '2026-02-04' });
  assert.deepEqual(await rows(b.projectId, 'cost', rev.id), [], 'revenue-only row posts nothing');
  assert.equal(Number((await one("SELECT job_id FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id WHERE j.source_kind='cost' AND j.source_id=? LIMIT 1", [c.id])).job_id), b.jobId);
});

test('bill entered, paid, unpaid and paid again at another amount', async () => {
  const b = await book('ap@example.com');
  const ap = await fstore.addAp(b.s, { job_id: b.jobId, supplier: 'ABC Supply', amount: '1200', invoice_date: '2026-02-05' });
  assert.deepEqual(await rows(b.projectId, 'bill', ap.id), [['5000', 120000, 0, 'accrual'], ['2000', 0, 120000, 'accrual']]);
  await fstore.markApPaid(b.s, { id: ap.id, paid_at: '2026-02-20' });
  assert.deepEqual(await rows(b.projectId, 'bill_payment', ap.id), [['2000', 120000, 0, 'accrual'], ['5000', 120000, 0, 'cash'], ['1000', 0, 120000, 'both']]);
  await fstore.markApPaid(b.s, { id: ap.id, unpaid: '1' });
  assert.deepEqual(await rows(b.projectId, 'bill_payment', ap.id), [], 'unpaid: the payment entry is reversed');
  assert.equal(await net(b.projectId, '2000'), -120000, 'A/P owed again');
  await fstore.markApPaid(b.s, { id: ap.id, paid_at: '2026-02-25', paid: '1100' });
  assert.deepEqual(await rows(b.projectId, 'bill_payment', ap.id), [['2000', 110000, 0, 'accrual'], ['5000', 110000, 0, 'cash'], ['1000', 0, 110000, 'both']]);
  assert.equal(Number((await one("SELECT MAX(source_seq) AS n FROM books_journal WHERE source_kind='bill_payment' AND source_id=?", [ap.id])).n), 1);
  await balanced(b.projectId);
});

test('company expense: unpaid = Dr expense, Cr A/P (accrual); paid on entry = Dr expense, Cr bank (both); blank amount posts nothing', async () => {
  const b = await book('exp@example.com');
  const unpaid = await tx((db) => fstore.insertCompanyExpense(db, b.s, { supplier: 'Verizon', amount: '85.50', invoice_date: '2026-03-01' }));
  assert.deepEqual(await rows(b.projectId, 'expense', unpaid.id), [['6999', 8550, 0, 'accrual'], ['2000', 0, 8550, 'accrual']]);
  const paid = await tx((db) => fstore.insertCompanyExpense(db, b.s, { supplier: 'Shell', amount: '60', invoice_date: '2026-03-02', paid_at: '2026-03-02' }));
  assert.deepEqual(await rows(b.projectId, 'expense', paid.id), [['6999', 6000, 0, 'both'], ['1000', 0, 6000, 'both']]);
  const blank = await tx((db) => fstore.insertCompanyExpense(db, b.s, { supplier: 'Unknown supplier', invoice_date: '2026-03-03' }));
  assert.deepEqual(await rows(b.projectId, 'expense', blank.id), []);
});

test('A/R row with a payment: ar (accrual) and ar_payment (Dr Undeposited both, Cr A/R accrual, Cr income cash); removal reverses both', async () => {
  const b = await book('ar@example.com');
  const ar = await fstore.addAr(b.s, { job_id: b.jobId, amount: '1000', paid: '400', invoice_date: '2026-04-01' });
  assert.deepEqual(await rows(b.projectId, 'ar', ar.id), [['1100', 100000, 0, 'accrual'], ['4000', 0, 100000, 'accrual']]);
  assert.deepEqual(await rows(b.projectId, 'ar_payment', ar.id), [['1050', 40000, 0, 'both'], ['1100', 0, 40000, 'accrual'], ['4000', 0, 40000, 'cash']]);
  await fstore.removeLine(b.s, { line: 'ar', id: ar.id });
  for (const n of ['1100', '4000', '1050']) assert.equal(await net(b.projectId, n), 0, `${n} nets to zero after removal`);
  await balanced(b.projectId);
});

test('field_ar overpaid posts the full payment, A/R goes negative, still balanced (review focus 1)', async () => {
  const b = await book('arover@example.com');
  await fstore.addAr(b.s, { job_id: b.jobId, amount: '100', paid: '150', invoice_date: '2026-04-02' });
  assert.equal(await net(b.projectId, '1100'), -5000, 'customer credit of $50');
  await balanced(b.projectId);
});

test('a sheet-style edit restates the A/R entry (reverse + seq 1); an unchanged row posts nothing new', async () => {
  const b = await book('restate@example.com');
  const ar = await fstore.addAr(b.s, { job_id: b.jobId, amount: '1000', paid: '0', invoice_date: '2026-04-03' });
  const count = async () => Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [b.projectId])).n);
  const n0 = await count();
  await tx((db) => hooks.arPosted(db, b.s, ar.id));
  assert.equal(await count(), n0, 'unchanged: nothing posted');
  await q('UPDATE field_ar SET amount_cents=120000, paid_cents=20000 WHERE id=?', [ar.id]);
  await tx((db) => hooks.arPosted(db, b.s, ar.id));
  assert.deepEqual(await rows(b.projectId, 'ar', ar.id), [['1100', 120000, 0, 'accrual'], ['4000', 0, 120000, 'accrual']]);
  assert.equal(await net(b.projectId, '1100'), 100000, 'A/R = 1200 billed - 200 paid');
  await balanced(b.projectId);
});

test('a refused post rolls the field write back', async () => {
  const b = await book('fieldrb@example.com');
  await q("UPDATE books_settings SET closing_date='2099-12-31' WHERE project_id=?", [b.projectId]);
  await assert.rejects(fstore.addCost(b.s, { job_id: b.jobId, materials: '10', cost_date: '2026-05-01' }), /closed through/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_costs WHERE project_id=?', [b.projectId])).n), 0);
});

test('purging a trashed job reverses its cost, A/P and A/R entries and detaches the ledger job tag (Task 5 fix 1)', async () => {
  const b = await book('purge@example.com');
  const ar = await fstore.addAr(b.s, { job_id: b.jobId, amount: '1000', paid: '400', invoice_date: '2026-04-01' });
  const ap = await fstore.addAp(b.s, { job_id: b.jobId, supplier: 'ABC Supply', amount: '300', invoice_date: '2026-04-02' });
  await fstore.markApPaid(b.s, { id: ap.id, paid_at: '2026-04-10' });
  await fstore.addCost(b.s, { job_id: b.jobId, materials: '250', cost_date: '2026-04-03' });
  assert.equal(await net(b.projectId, '1100'), 60000, 'A/R open before the purge');
  // New payments prevent trash. Keep the ledger regression for jobs already in trash before that guard.
  await assert.rejects(org.trashJob(b.s, { job_id: b.jobId }), { statusCode: 409, code: 'cannot_trash_paid_job' });
  assert.equal((await one('SELECT deleted_at FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=?', [b.s.workspaceId, b.projectId, b.jobId])).deleted_at, null);
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE workspace_id=? AND project_id=? AND id=?', [b.s.workspaceId, b.projectId, b.jobId]);
  await org.purgeJob({ ...b.s, role: 'owner' }, { job_id: b.jobId });
  for (const kind of ['ar', 'ar_payment', 'bill', 'bill_payment', 'cost']) assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind=?', [b.projectId, kind])).n) > 0, true, `${kind} was posted`);
  for (const basis of ['accrual', 'cash']) {
    for (const n of ['1100', '2000', '4000', '5000', '1000', '1050', '2300']) assert.equal(await net(b.projectId, n, basis), 0, `${n} (${basis}) nets to zero after the purge`);
  }
  assert.deepEqual(await rows(b.projectId, 'ar', ar.id), [], 'no live A/R entry is left');
  assert.deepEqual(await rows(b.projectId, 'bill', ap.id), [], 'no live bill entry is left');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal_lines WHERE project_id=? AND job_id=?', [b.projectId, b.jobId])).n), 0, 'no ledger line names the purged job');
  await balanced(b.projectId);
});
