// test/books-p5-vendors.test.js — Books PR 5 Task 1: migration 226 (tables, the vendor back-fill, replay), and the vendor
// store: find-or-create by name, terms, due dates, default account, COI / license flags, open and paid-YTD figures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool, migrate } = await import('../src/db.js');
const { tx } = await import('../src/crm/store.js');
const vendors = await import('../src/books/vendors.js');
const { makeBook, newJob, assignedOnly } = await import('./books-p5-fixture.js');

before(() => { assert.ok(ok, 'test DB unavailable'); });
beforeEach(resetTables);
after(closePool);

const MIG = '226_books_payables.sql';

test('migration 226: tables and settings columns exist; the back-fill links every bill to one vendor per name and replays safely', async () => {
  const cols = async (t) => (await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).map((r) => r.c);
  for (const t of ['books_vendors', 'books_receipts', 'books_bill_approvals']) assert.ok((await cols(t)).length, t);
  for (const c of ['bill_approval_on', 'bill_approval_min_cents', 'bill_approvals_needed', 'bill_approval_group_id']) assert.ok((await cols('books_settings')).includes(c), c);
  const t = await makeBook('mig226@example.com', { live: false });
  const job = await newJob(t);
  // Rows as they were before 226: no vendor_id. Two spellings of one supplier, one company expense of another.
  await q("INSERT INTO field_ap (workspace_id, project_id, job_id, supplier, invoice_date, amount_cents) VALUES (?,?,?,'ABC Supply','2026-02-01',10000), (?,?,?,' abc supply ','2026-02-02',2000)", [t.workspaceId, t.projectId, job.id, t.workspaceId, t.projectId, job.id]);
  await q("INSERT INTO field_company_expenses (workspace_id, project_id, supplier, invoice_date, amount_cents) VALUES (?,?,'Office Co','2026-02-03',500)", [t.workspaceId, t.projectId]);
  await q('DELETE FROM books_vendors WHERE project_id=?', [t.projectId]);
  await q('DELETE FROM schema_migrations WHERE name=?', [MIG]);
  await q('DELETE FROM schema_migration_runs WHERE name=?', [MIG]);
  await migrate();
  const vs = await q('SELECT id, name, terms_days FROM books_vendors WHERE project_id=? ORDER BY name', [t.projectId]);
  assert.deepEqual(vs.map((v) => [v.name.toLowerCase(), Number(v.terms_days)]), [['abc supply', 30], ['office co', 30]], 'one vendor per name, case and spaces folded; 30-day terms');
  const linked = await q('SELECT vendor_id FROM field_ap WHERE project_id=?', [t.projectId]);
  assert.ok(linked.every((r) => Number(r.vendor_id) === Number(vs[0].id)), 'both spellings link to the one vendor');
  assert.equal(Number((await one('SELECT vendor_id FROM field_company_expenses WHERE project_id=?', [t.projectId])).vendor_id), Number(vs[1].id));
  // Replay: the runner re-applies a resumable file without a second vendor or an error.
  await q('DELETE FROM schema_migrations WHERE name=?', [MIG]);
  await q('DELETE FROM schema_migration_runs WHERE name=?', [MIG]);
  await migrate();
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_vendors WHERE project_id=?', [t.projectId])).n), 2);
});

test('dueDateFor adds the terms to the invoice date; vendorFlags flags expired and soon-to-expire COI and license', () => {
  assert.equal(vendors.dueDateFor('2026-01-31', 30), '2026-03-02');
  assert.equal(vendors.dueDateFor('2026-03-01', 0), '2026-03-01');
  assert.equal(vendors.dueDateFor('2026-03-01', null), '2026-03-31', 'no terms = the 30-day default');
  assert.equal(vendors.dueDateFor(null, 30), null, 'no invoice date, no due date');
  assert.deepEqual(vendors.vendorFlags({ coi_expires_on: '2026-03-01', license_expires_on: '2026-03-20' }, '2026-03-05').map((f) => [f.key, f.severity]), [['coi_expired', 'high'], ['license_expiring', 'medium']]);
  assert.deepEqual(vendors.vendorFlags({ coi_expires_on: '2026-05-01', license_expires_on: null }, '2026-03-05'), [], 'more than 30 days out, or no date: no flag');
});

test('resolveVendor: by id inside the book, else find-or-create by trimmed name ignoring case (review focus 1)', async () => {
  const t = await makeBook('resolve@example.com');
  const other = await makeBook('resolve-other@example.com');
  const a = await tx((db) => vendors.resolveVendor(db, t.s, { supplier: 'ABC Supply' }));
  const b = await tx((db) => vendors.resolveVendor(db, t.s, { supplier: '  abc supply ' }));
  assert.equal(Number(b.id), Number(a.id));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_vendors WHERE project_id=?', [t.projectId])).n), 1);
  assert.equal(await tx((db) => vendors.resolveVendor(db, t.s, { supplier: '   ' })), null, 'a blank name makes no vendor');
  await assert.rejects(tx((db) => vendors.resolveVendor(db, other.s, { vendor_id: a.id })), /Vendor not found/, 'another book\'s vendor id is refused');
  await assert.rejects(vendors.createVendor(t.s, { name: 'Abc Supply' }), /already exists/);
});

test('create, edit, archive: terms 0-365, the default account must be an active expense account of this book', async () => {
  const t = await makeBook('crud@example.com');
  const { id } = await vendors.createVendor(t.s, { name: 'Roof Depot', email: 'orders@roofdepot.example', terms_days: '15', default_account_id: await t.acct('5000'), coi_expires_on: '2026-12-31' });
  let v = (await vendors.getVendor(t.s, id, { asOf: '2026-06-30' })).vendor;
  assert.deepEqual([v.name, v.terms_days, v.default_account_id, v.coi_expires_on], ['Roof Depot', 15, await t.acct('5000'), '2026-12-31']);
  await assert.rejects(vendors.updateVendor(t.s, { id, terms_days: '400' }), /0 to 365/);
  await assert.rejects(vendors.updateVendor(t.s, { id, default_account_id: await t.acct('1000') }), /expense account/);
  await q('UPDATE books_accounts SET active=0 WHERE project_id=? AND number=?', [t.projectId, '6150']);
  await assert.rejects(vendors.updateVendor(t.s, { id, default_account_id: await t.acct('6150') }), /inactive/);
  await vendors.updateVendor(t.s, { id, terms_days: '0', phone: '859-555-0100' });
  v = (await vendors.getVendor(t.s, id, { asOf: '2026-06-30' })).vendor;
  assert.deepEqual([v.terms_days, v.phone], [0, '859-555-0100']);
  await vendors.setArchived(t.s, { id, archived: '1' });
  assert.equal((await vendors.listVendors(t.s, { asOf: '2026-06-30' })).rows.length, 0, 'archived vendors leave the list');
  assert.equal((await vendors.listVendors(t.s, { asOf: '2026-06-30', archived: '1' })).rows.length, 1);
  assert.ok(await one("SELECT id FROM crm_activity WHERE project_id=? AND action='books.vendor.archived'", [t.projectId]));
});

test('open and paid-YTD per vendor from its bills; an assigned-only login gets its jobs\' bills and no totals', async () => {
  const t = await makeBook('figures@example.com');
  const mine = await newJob(t, 'Mine');
  const theirs = await newJob(t, 'Theirs');
  const v = await tx((db) => vendors.resolveVendor(db, t.s, { supplier: 'ABC Supply' }));
  const ins = (job, amount, paidAt, paid) => q('INSERT INTO field_ap (workspace_id, project_id, job_id, supplier, vendor_id, invoice_date, amount_cents, paid_at, paid_cents) VALUES (?,?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, job.id, 'ABC Supply', v.id, '2026-02-01', amount, paidAt, paid]);
  await ins(mine, 30000, null, null);
  await ins(theirs, 12000, '2026-03-01', 12000);
  await ins(theirs, 5000, '2025-12-20', 5000); // paid last year: not in 2026 YTD
  await q("INSERT INTO field_company_expenses (workspace_id, project_id, supplier, vendor_id, invoice_date, amount_cents) VALUES (?,?,'ABC Supply',?,'2026-02-05',700)", [t.workspaceId, t.projectId, v.id]);
  const list = await vendors.listVendors(t.s, { asOf: '2026-06-30' });
  const row = list.rows.find((r) => r.id === Number(v.id));
  assert.deepEqual([row.bills, row.open_cents, row.paid_ytd_cents], [4, 30000 + 700, 12000]);
  const lead = await assignedOnly(null, t, mine.id, 'lead@example.com');
  const seen = await vendors.getVendor(lead.scope, v.id, { asOf: '2026-06-30' });
  assert.deepEqual([seen.restricted, seen.open_cents, seen.paid_ytd_cents, seen.bills.map((b) => b.job_id)], [true, null, null, [Number(mine.id)]]);
});

// Review fix: find-or-create under REPEATABLE READ. A transaction whose snapshot predates another writer's insert of the
// same new name gets that row back (a locking read), not null.
test('resolveVendor finds a vendor another writer created after this transaction took its snapshot', async () => {
  const t = await makeBook('vend-race@example.com');
  const v = await tx(async (db) => {
    await db.get('SELECT COUNT(*) AS n FROM books_vendors WHERE project_id=?', [t.projectId]); // fixes the snapshot
    await q('INSERT INTO books_vendors (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'ABC Supply']); // another connection, committed
    return vendors.resolveVendor(db, t.s, { supplier: 'abc supply' });
  });
  assert.ok(v, 'the vendor is found');
  assert.equal(v.name, 'ABC Supply');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_vendors WHERE project_id=?', [t.projectId])).n), 1);
});
