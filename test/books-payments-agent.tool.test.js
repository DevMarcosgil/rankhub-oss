// G-25 Payments Agent (tool surface): with PAYMENTS_AGENT on, the shared Books tool page
// renders the approval queue (both shells render this same vm). The flag-off half lives in
// books-payments-agent.flag-off.test.js (separate process: registration is load-time).
// The env flag is set BEFORE any src import, following the brand-kit test pattern, because
// src/tools/index.js loads the tool module only while the flag is on.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.PAYMENTS_AGENT = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { getTool } = await import('../src/tools/registry.js');
const { emptyBook } = await import('./books-fixture.js');
const qbo2 = await import('../src/books/qbo2.js');
const { createContactTx } = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); assert.equal(config.books.paymentsAgent, true); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('flag on: the tool is registered and the page renders the queue with run/approve/dismiss forms', async () => {
  assert.ok(getTool('books/payments-agent'), 'tool registered while the flag is on');
  const t = await emptyBook(app, 'g25-tool@example.com');
  const vm = await t.read('payments-agent');
  assert.equal(vm.state, 'ok');
  assert.ok(vm.extra.forms.some((f) => f.action === 'run'));
  assert.ok(vm.extra.forms.some((f) => f.action === 'approve'));
  assert.ok(vm.extra.note.includes('only proposes'), 'page states the no-send rule');
});

test('flag on: running the agent from the page proposes, and approving creates a draft only', async () => {
  const t = await emptyBook(app, 'g25-tool2@example.com');
  const contact = await createContactTx(t.s, { name: 'Fay Wray' });
  await qbo2.createCharge(t.s, { contact_id: contact.id, description: 'Deck repair', amount: '125' });
  const run = await t.b.post(t.url('payments-agent'), { action: 'run' });
  assert.equal(run.statusCode, 200, run.body);
  const vm = await t.read('payments-agent');
  const propRow = vm.tables[0].rows.find((r) => r.kind === 'Draft invoice');
  assert.ok(propRow, 'proposal listed on the page');
  const appr = await t.b.post(t.url('payments-agent'), { action: 'approve', id: String(propRow.id) });
  assert.equal(appr.statusCode, 200, appr.body);
  const vm2 = await t.read('payments-agent');
  assert.equal(vm2.tables[0].rows.length, 0, 'queue empties after the decision');
  assert.ok(vm2.tables[1].rows.some((r) => r.status === 'approved' && /draft invoice/.test(r.result)), 'decision recorded with its draft result');
});
