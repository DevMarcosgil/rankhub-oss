// test/crm.pending-requests.test.js - Roofr walk lane L4 (RX-w4-21), database: the Pending requests tab lists every payment request still
// waiting, soonest due first, 25 a page, with percent amounts resolved against each invoice; settled, cancelled and void ones are left out.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const reqs = await import('../src/crm/payment-requests.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

async function setup(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `pr-${workspaceId}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const contact = await crm.createContactTx(scope, { name: 'Ivy Invoice', email: 'ivy@example.com' });
  return { scope, contact };
}
const issued = async (t, price = '1000.00') => {
  const d = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Reroof', tax_rate: '0', due_date: '2030-01-01' });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Work', quantity: '1', unit_price: price });
  await pay.finalize(t.scope, { document_id: d.id });
  return d.id;
};

test('pending list: soonest due first, amounts resolved, settled and void invoices left out, paged at 25', async () => {
  const t = await setup();
  const a = await issued(t);
  await reqs.createRequest(t.scope, { document_id: a, kind: 'percent', percent: '30', due_date: '2030-02-01', label: 'Deposit' });
  await reqs.createRequest(t.scope, { document_id: a, kind: 'remainder', due_date: '2030-03-01', label: 'Balance' });
  const b = await issued(t, '200.00');
  await reqs.createRequest(t.scope, { document_id: b, kind: 'fixed', amount: '50.00', due_date: '2030-01-15', label: 'Start' });
  const gone = await issued(t);
  await reqs.createRequest(t.scope, { document_id: gone, kind: 'percent', percent: '50', due_date: '2030-01-01' });
  await pay.voidInvoice(t.scope, { document_id: gone });
  const r = await reqs.listPending(t.scope, {});
  assert.deepEqual(r.rows.map(x => [x.label, x.amount_cents, x.due_date]), [['Start', 5000, '2030-01-15'], ['Deposit', 30000, '2030-02-01'], ['Balance', 70000, '2030-03-01']]);
  assert.equal(r.total, 3); assert.equal(r.open_cents, 105000); assert.equal(r.rows[0].customer, 'Ivy Invoice');
  const big = await setup('b@example.com');
  for (let i = 0; i < 27; i++) { const d = await issued(big, '10.00'); await reqs.createRequest(big.scope, { document_id: d, kind: 'percent', percent: '10', due_date: `2030-04-${String((i % 28) + 1).padStart(2, '0')}` }); }
  const p1 = await reqs.listPending(big.scope, { page: 1 }); const p2 = await reqs.listPending(big.scope, { page: 2 });
  assert.equal(p1.rows.length, 25); assert.equal(p2.rows.length, 2); assert.equal(p1.pages, 2);
  assert.equal((await reqs.listPending(big.scope, { page: 99 })).page, 2, 'a page past the end lands on the last page');
  assert.equal((await reqs.listPending(t.scope, {})).total, 3, 'another workspace never shows here');
});
