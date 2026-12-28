// G-25 Payments Agent (flag off): PAYMENTS_AGENT unset — the tool module is never loaded,
// so there is no tool in the catalog and no surface; the page falls back to the honest
// placeholder like any unregistered tool, and the Books pages around it are untouched.
import './ros-env.js';
import assert from 'node:assert/strict';
import { test, before, after, beforeEach } from 'node:test';
import { dbAvailable, resetTables } from './helpers.js';
import { emptyBook } from './books-fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { getTool } = await import('../src/tools/registry.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); assert.equal(config.books.paymentsAgent, false, 'flag must start off in this process'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

test('flag off: no payments-agent tool in the catalog', () => {
  assert.equal(getTool('books/payments-agent'), null);
});

test('flag off: the page is not the agent surface, and Books itself still works', async () => {
  const t = await emptyBook(app, 'g25-flagoff@example.com');
  const r = await t.b.get(t.url('payments-agent'));
  assert.equal(r.statusCode, 404, 'no route/surface exists for the agent with the flag off');
  assert.ok(!r.body.includes('Approval queue'), 'no agent queue renders with the flag off');
  const dun = await t.read('dunning');
  assert.equal(dun.state, 'ok', 'the existing Reminders page is untouched');
});
