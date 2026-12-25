// test/realty-field-books.test.js — realty field RF5 (spec "Tests", realty-field-books): with Books off, the rent roll balance
// comes from the lease's CRM invoices; with Books on, a posted charge's invoice posts once (Books' own idempotency in
// src/books/hooks.js invoiceIssued). No second ledger path: rent is a CRM invoice (Decision 5). Fake fixtures; made-up amounts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const charts = await import('../src/books/charts.js');
const hooks = await import('../src/books/hooks.js');
const pm = await import('../src/pm/properties.js');
const seeds = await import('../src/pm/seeds.js');
const ls = await import('../src/pm/leases.js');
const ch = await import('../src/pm/charges.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(closePool);
beforeEach(resetTables);

// A rental project with an active lease on unit A (Rita), activated 2026-09-01; Books started (chart seeded, back-fill
// from 2026-01-01) when books is true, the shape of test/books-fixture.js emptyBook.
async function rentalBook(email, { books }) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  await setWorkspaceApps(workspaceId, books ? ['crm', 'field', 'books', 'pm'] : ['crm', 'field', 'pm'], { source: 'owner' }); // the daily rent run needs pm (2026-10-12)
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `${email.split('@')[0]}.example`])).insertId);
  const scope = { workspaceId, projectId, userId };
  if (books) {
    await crm.tx((db) => charts.seedChart(db, scope, 'contractor'));
    await q("UPDATE books_settings SET backfill_from='2026-01-01' WHERE project_id=?", [projectId]);
  }
  await seeds.seedPropertyManagement(scope);
  const p = await pm.createProperty(scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  const owner = await crm.createContactTx(scope, { name: 'Olive Owner', email: 'olive.owner@example.com' });
  await pm.addOwner(scope, { property_id: p.id, contact_id: owner.id, pct: '100' });
  const units = (await pm.readProperty(scope, p.id)).units;
  const rita = await crm.createContactTx(scope, { name: 'Rita Renter', email: 'rita.renter@example.com' });
  const lease = await ls.createLease(scope, { unit_id: units[0].id, tenant_contact_id: rita.id, start_on: '2026-09-01', end_on: '2027-08-31', rent: '1250', deposit: '1250' });
  await ls.activateLease(scope, { lease_id: lease.id });
  await q('UPDATE pm_leases SET activated_at=? WHERE id=?', ['2026-09-01 12:00:00', lease.id]);
  return { scope, projectId, workspaceId, lease, units };
}
const journals = async (projectId, kind, sourceId, { reversals = false } = {}) => Number((await one(`SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind=? AND source_id=? AND reversal_of_id${reversals ? '<>' : '='}0`, [projectId, kind, sourceId])).n);

test('Books off: nothing reaches a ledger; the rent roll balance is the open total of the lease\'s posted invoices, payments taken off, drafts and voids left out; an ended lease leaves the roll', async () => {
  const b = await rentalBook('rr-off@example.com', { books: false });
  await ch.runCharges({ today: '2026-10-05', projectId: b.projectId });
  let roll = await ch.rentRoll(b.scope, { today: '2026-10-05' });
  assert.deepEqual(roll.rows.map((r) => [r.unit_label, r.tenants, r.rent_cents, r.deposit_cents, r.balance_cents, r.open_invoices, r.end_on, r.status]), [['A', 'Rita Renter', 125000, 125000, 250000, 2, '2027-08-31', 'active']]);
  assert.equal(roll.total_balance_cents, 250000);
  const sep = await one("SELECT id FROM pm_charges WHERE lease_id=? AND period='2026-09'", [b.lease.id]);
  await ch.recordChargePayment(b.scope, { charge_id: sep.id, amount: '500', method: 'check', received_on: '2026-09-03', request_key: crypto.randomUUID() });
  await ch.addCharge(b.scope, { lease_id: b.lease.id, kind: 'fee', amount: '40', due_on: '2026-10-10' }); // a draft: not owed yet
  const u = await ch.addCharge(b.scope, { lease_id: b.lease.id, kind: 'utility', amount: '60', due_on: '2026-10-12' });
  await ch.postCharge(b.scope, { charge_id: u.id, today: '2026-10-12' });
  await ch.voidCharge(b.scope, { charge_id: u.id });
  roll = await ch.rentRoll(b.scope, { today: '2026-10-05' });
  assert.deepEqual([roll.rows[0].balance_cents, roll.rows[0].open_invoices, roll.total_balance_cents], [200000, 2, 200000]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM books_journal WHERE project_id=?', [b.projectId])).n), 0, 'Books off: no ledger row');
  await ls.endLease(b.scope, { lease_id: b.lease.id });
  assert.deepEqual((await ch.rentRoll(b.scope)).rows, [], 'the rent roll lists live leases');
});

test('Books on: a posted charge\'s invoice posts once through the existing hook; another run, another post and the hook again add nothing; the payment posts through recordPayment; a void reverses; no new source kind', async () => {
  const b = await rentalBook('rr-on@example.com', { books: true });
  await ch.runCharges({ today: '2026-10-05', projectId: b.projectId });
  const charges = await q('SELECT id, document_id FROM pm_charges WHERE lease_id=? ORDER BY period', [b.lease.id]);
  assert.equal(charges.length, 2);
  for (const c of charges) assert.equal(await journals(b.projectId, 'invoice', c.document_id), 1, `invoice ${c.document_id} posted`);
  await ch.runCharges({ today: '2026-10-05', projectId: b.projectId });
  assert.equal((await ch.postCharge(b.scope, { charge_id: charges[0].id })).replay, true);
  assert.equal(await crm.tx((db) => hooks.invoiceIssued(db, b.scope, charges[0].document_id)), null, 'Books idempotency: already posted');
  for (const c of charges) assert.equal(await journals(b.projectId, 'invoice', c.document_id), 1, 'still once');
  await ch.recordChargePayment(b.scope, { charge_id: charges[0].id, amount: '1250', method: 'check', received_on: '2026-09-05', request_key: crypto.randomUUID() });
  const pay = await one('SELECT id FROM crm_manual_payments WHERE document_id=?', [charges[0].document_id]);
  assert.equal(await journals(b.projectId, 'payment', pay.id), 1);
  const fee = await ch.addCharge(b.scope, { lease_id: b.lease.id, kind: 'fee', amount: '40', due_on: '2026-10-10' });
  const posted = await ch.postCharge(b.scope, { charge_id: fee.id, today: '2026-10-10' });
  assert.equal(await journals(b.projectId, 'invoice', posted.document_id), 1);
  await ch.voidCharge(b.scope, { charge_id: fee.id });
  assert.equal(await journals(b.projectId, 'invoice', posted.document_id, { reversals: true }), 1, 'the void reverses through invoiceWithdrawn');
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM books_journal WHERE project_id=? AND source_kind NOT IN ('invoice', 'payment')", [b.projectId])).n), 0, 'rent posts as a CRM invoice: no new source kind');
  assert.deepEqual((await ch.rentRoll(b.scope, { today: '2026-10-05' })).rows.map((r) => r.balance_cents), [125000], 'September paid, October open');
});
