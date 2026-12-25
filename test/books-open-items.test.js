// Company-wide Accounts Receivable and Accounts Payable: aging, filters, the accrual tie, CSV, mark paid, permissions.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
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
const items = await import('../src/books/open-items.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const addDays = (iso, n) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

test('aging buckets are days past the due date', () => {
  assert.equal(items.bucketOf(items.ageDays('2026-10-09', '2026-10-10', '2026-01-01')), 'current');
  assert.equal(items.bucketOf(items.ageDays('2026-10-09', null, '2026-10-09')), 'current');
  assert.equal(items.bucketOf(items.ageDays('2026-10-09', '2026-09-20', null)), 'd1_30');
  assert.equal(items.bucketOf(items.ageDays('2026-10-09', '2026-08-20', null)), 'd31_60');
  assert.equal(items.bucketOf(items.ageDays('2026-10-09', '2026-07-20', null)), 'd61_90');
  assert.equal(items.bucketOf(items.ageDays('2026-10-09', '2026-06-01', null)), 'd90');
});

async function book(email, { live = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, ['books', 'field'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  const s = { workspaceId, projectId, userId };
  await tx((db) => charts.seedChart(db, s, 'contractor'));
  if (live) await q("UPDATE books_settings SET backfill_from='2020-01-01' WHERE project_id=?", [projectId]);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { s, projectId, workspaceId, userId, b };
}

test('open receivables and payables age, filter, tie to the accrual accounts, export, and mark paid', async () => {
  const t = await book('open@example.com');
  const today = new Date().toISOString().slice(0, 10);
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  await fstore.addAr(t.s, { job_id: job.id, amount: '100.00', paid: '0', invoice_date: addDays(today, -10), due_date: addDays(today, -10), invoice_no: 'AR-10' });
  await fstore.addAr(t.s, { job_id: job.id, amount: '40.00', paid: '40.00', invoice_date: today, due_date: today, invoice_no: 'AR-PAID' });
  await fstore.addAr(t.s, { job_id: job.id, amount: '80.00', paid: '0', invoice_date: addDays(today, -45), due_date: addDays(today, -45), invoice_no: 'AR-45' });
  const contact = await createContactTx(t.s, { name: 'Bob Roe' });
  const doc = await pay.createDocument(t.s, { kind: 'invoice', contact_id: contact.id });
  await pay.addLine(t.s, { document_id: doc.id, description: 'Repair', quantity: '1', unit_price: '300', taxable: '0' });
  await pay.finalize(t.s, { document_id: doc.id });
  await q('UPDATE crm_documents SET due_date=?, field_job_id=? WHERE id=?', [addDays(today, 5), job.id, doc.id]);
  const bill = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Fake Supply', amount: '60.00', invoice_date: addDays(today, -100), invoice_no: 'BILL-90' });
  await q('UPDATE field_ap SET due_date=? WHERE id=?', [addDays(today, -100), bill.id]);
  await fstore.addAp(t.s, { job_id: job.id, supplier: 'Paid Vendor', amount: '15.00', invoice_date: today });
  const exp = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Office Co', amount: '25.00', invoice_date: addDays(today, -20) }));
  await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Paid Office', amount: '12.00', invoice_date: today, paid_at: today, paid: '4.00' }));
  const paidBill = (await q('SELECT id FROM field_ap WHERE project_id=? AND supplier=?', [t.projectId, 'Paid Vendor']))[0];
  await fstore.markApPaid(t.s, { id: paidBill.id, paid_at: today });

  const ar = await items.listOpenItems(t.s, 'ar', { state: 'open' }, today);
  assert.equal(ar.tie.matched, true, `open ${ar.tie.open_cents} books ${ar.tie.books_cents}`);
  assert.equal(ar.tie.open_cents, 10000 + 8000 + 30000);
  assert.equal(ar.aging.d1_30, 10000);
  assert.equal(ar.aging.d31_60, 8000);
  assert.equal(ar.aging.current, 30000);
  assert.ok(ar.rows.every((r) => r.balance_cents !== 0));
  const paidOnly = await items.listOpenItems(t.s, 'ar', { state: 'paid' }, today);
  assert.ok(paidOnly.rows.some((r) => r.number === 'AR-PAID'));
  const byJob = await items.listOpenItems(t.s, 'ar', { state: 'open', job: job.job_code }, today);
  assert.equal(byJob.rows.length, ar.rows.length);
  const byWho = await items.listOpenItems(t.s, 'ar', { state: 'all', party: 'Bob' }, today);
  assert.ok(byWho.rows.length === 1 && byWho.rows[0].kind === 'invoice');

  const ap = await items.listOpenItems(t.s, 'ap', { state: 'open' }, today);
  assert.equal(ap.tie.matched, true, `open ${ap.tie.open_cents} books ${ap.tie.books_cents}`);
  assert.equal(ap.aging.d90, 6000);
  assert.ok(ap.rows.some((r) => r.kind === 'expense' && r.id === Number(exp.id)));
  assert.ok(ap.rows.every((r) => r.party !== 'Paid Vendor' && r.party !== 'Paid Office'));

  const page = await t.b.get(`/books/receivables?format=json&project=${t.projectId}`);
  assert.equal(page.statusCode, 200, page.body);
  assert.equal(page.json().extra.tie.matched, true);
  const html = await t.b.get(`/books/payables?project=${t.projectId}`);
  assert.match(html.body, /Mark paid/);
  assert.match(html.body, /Fake Supply/);
  const csv = await t.b.get(`/books/payables?format=csv&project=${t.projectId}&party=Fake`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Fake Supply/);
  assert.match(csv.headers['content-type'], /text\/csv/);
  const marked = await t.b.post(`/books/payables?project=${t.projectId}&party=Fake`, { action: 'mark-paid', id: String(bill.id), paid_at: today });
  assert.equal(marked.statusCode, 302, marked.body);
  const after = await items.listOpenItems(t.s, 'ap', { state: 'open' }, today);
  assert.ok(after.rows.every((r) => !(r.kind === 'bill' && r.id === Number(bill.id))));
  assert.equal(after.tie.matched, true);

  const other = await book('other-open@example.com');
  const foreign = await items.listOpenItems(other.s, 'ar', { state: 'all' }, today);
  assert.equal(foreign.rows.length, 0);

  const fieldPage = await t.b.get(`/field/receivables?project=${t.projectId}`);
  assert.equal(fieldPage.statusCode, 200);
  assert.match(fieldPage.body, /Ann Lee/);
});

test('an unposted receivable warns that it does not match the ledger', async () => {
  const t = await book('mismatch@example.com', { live: false });
  const job = await fstore.createJobTx(t.s, { customer_name: 'Una Posted' });
  await fstore.addAr(t.s, { job_id: job.id, amount: '50.00', paid: '0', invoice_date: '2026-10-01' });
  const ar = await items.listOpenItems(t.s, 'ar', {}, '2026-10-09');
  assert.equal(ar.tie.matched, false);
  assert.equal(ar.tie.open_cents, 5000);
  assert.equal(ar.tie.books_cents, 0);
  const html = await t.b.get(`/books/receivables?project=${t.projectId}`);
  assert.match(html.body, /role="alert"/);
  assert.match(html.body, /differ/);
});

test('money.view is required to see the lists; money.edit is required to mark paid', async () => {
  const t = await book('perms@example.com');
  const job = await fstore.createJobTx(t.s, { customer_name: 'Ann Lee' });
  const bill = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Fake Supply', amount: '10.00' });
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'reader@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Books reader', JSON.stringify(['books.view', 'jobs.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  const reader = createBrowser(app, { cookie: `rh_session=${signSession({ uid, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const denied = await reader.get(`/books/receivables?format=json&project=${t.projectId}`);
  assert.equal(denied.statusCode, 403);
  const viewRole = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Money reader', JSON.stringify(['books.view', 'jobs.view', 'money.view'])])).insertId;
  await q('UPDATE field_user_roles SET role_id=? WHERE user_id=?', [viewRole, uid]);
  const see = await reader.get(`/books/payables?project=${t.projectId}`);
  assert.equal(see.statusCode, 200);
  assert.doesNotMatch(see.body, /value="mark-paid"/);
  const no = await reader.post(`/books/payables?format=json&project=${t.projectId}`, { action: 'mark-paid', id: String(bill.id) });
  assert.equal(no.statusCode, 403);
  assert.equal((await one('SELECT paid_at FROM field_ap WHERE id=?', [bill.id])).paid_at, null);
});

test('an assigned-only login sees its jobs only, and not the company ledger total', async () => {
  const t = await book('crew-ar@example.com');
  const today = '2026-10-09';
  const mine = await fstore.createJobTx(t.s, { customer_name: 'Mine Job' });
  const other = await fstore.createJobTx(t.s, { customer_name: 'Other Job' });
  await fstore.addAr(t.s, { job_id: mine.id, amount: '10.00', paid: '0', invoice_date: today });
  await fstore.addAr(t.s, { job_id: other.id, amount: '90.00', paid: '0', invoice_date: today });
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, 'crew-ar-user@example.com', hashPassword('longenough123'), 'member'])).insertId;
  const role = (await q('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [t.workspaceId, 'Assigned money', JSON.stringify(['books.view', 'jobs.view', 'money.view', 'jobs.assigned_only'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, uid, role]);
  await q('INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id, role_label, assigned_by) VALUES (?,?,?,?,?,?)', [t.workspaceId, t.projectId, mine.id, uid, 'crew', t.userId]);
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: uid };
  const list = await items.listOpenItems(scope, 'ar', { state: 'open' }, today);
  assert.deepEqual(list.rows.map((r) => r.party), ['Mine Job']);
  assert.equal(list.tie.restricted, true);
  assert.equal(list.tie.books_cents, null);
  assert.equal(list.tie.open_cents, null);
  const crew = createBrowser(app, { cookie: `rh_session=${signSession({ uid, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  const html = await crew.get(`/field/receivables?project=${t.projectId}`);
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /Mine Job/);
  assert.doesNotMatch(html.body, /Other Job/);
  assert.match(html.body, /jobs assigned to you/);
  assert.match(html.body, /\/field\/payables\?project=/);
});

// Live defect 2026-10-12 (project 2): seven undated bills and expenses sat in Current on Payables (age 0) while the
// A/P aging put the same money in 61-90 and 90+ from their ledger dates. An undated row is dated by its ledger entry.
test('an undated open bill, expense or A/R row ages from its ledger entry, the same as the agings', async () => {
  const agings = await import('../src/books/agings.js');
  const t = await book('undated@example.com');
  const today = new Date().toISOString().slice(0, 10);
  const old = addDays(today, -120);
  const job = await fstore.createJobTx(t.s, { customer_name: 'Cy Doe' });
  const bill = await fstore.addAp(t.s, { job_id: job.id, supplier: 'Undated Supply', amount: '320.35', invoice_date: old, invoice_no: 'NO-DATE' });
  const exp = await tx((db) => fstore.insertCompanyExpense(db, t.s, { supplier: 'Undated Office', amount: '80.00', invoice_date: addDays(today, -70) }));
  const arRow = await fstore.addAr(t.s, { job_id: job.id, amount: '55.00', paid: '0', invoice_date: old, invoice_no: 'AR-NODATE' });
  // Rows stored before invoice dates were required (sheet imports) carry none; the ledger still dates them.
  await q('UPDATE field_ap SET invoice_date=NULL, due_date=NULL WHERE id=?', [bill.id]);
  await q('UPDATE field_company_expenses SET invoice_date=NULL, due_date=NULL WHERE id=?', [exp.id]);
  await q('UPDATE field_ar SET invoice_date=NULL, due_date=NULL WHERE id=?', [arRow.id]);

  const ap = await items.listOpenItems(t.s, 'ap', { state: 'open' }, today);
  const b = ap.rows.find((r) => r.kind === 'bill' && r.id === Number(bill.id));
  const e = ap.rows.find((r) => r.kind === 'expense' && r.id === Number(exp.id));
  assert.deepEqual([b.on_date, b.age, b.bucket], [old, 120, 'd90'], 'the bill is dated by its ledger entry');
  assert.deepEqual([e.on_date, e.age, e.bucket], [addDays(today, -70), 70, 'd61_90']);
  assert.equal(ap.aging.current, 0);
  const apa = await agings.apAging(t.s, { asOf: today });
  assert.equal(BigInt(ap.aging.d90), apa.totals['90+']);
  assert.equal(BigInt(ap.aging.d61_90), apa.totals['61-90']);

  const ar = await items.listOpenItems(t.s, 'ar', { state: 'open' }, today);
  const a = ar.rows.find((r) => r.kind === 'ar' && r.id === Number(arRow.id));
  assert.deepEqual([a.on_date, a.bucket], [old, 'd90']);
  const ara = await agings.arAging(t.s, { asOf: today });
  assert.equal(BigInt(ar.aging.d90), ara.totals['90+']);
});
