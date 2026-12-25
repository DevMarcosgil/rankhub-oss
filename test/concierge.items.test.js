// test/concierge.items.test.js — Concierge Plan A: repairs (items), data/trades.json and the crew route (spec Flow 4,
// without vendors). Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const wo = await import('../src/field/work-orders.js');
const catalog = await import('../src/field/catalog.js');
const requests = await import('../src/concierge/requests.js');
const items = await import('../src/concierge/items.js');
const moves = await import('../src/concierge/moves.js');
const { world, acceptedRequest } = await import('./concierge.fixtures.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

test('trades.json: 23 trades, the eight crew trades of the spec, the rest vendor', () => {
  assert.equal(items.TRADES.length, 23);
  assert.deepEqual(items.TRADES.filter((t) => t.who === 'crew').map((t) => t.key).sort(), ['deck', 'drywall', 'exteriors', 'flooring', 'handyman', 'minor-repairs', 'painting', 'roofing']);
  assert.ok(items.TRADES.every((t) => ['crew', 'vendor'].includes(t.who) && t.label && Array.isArray(t.sub_items)));
  assert.equal(new Set(items.TRADE_KEYS).size, 23, 'keys are unique');
});

test('a repair routed to a crew becomes one draft work order on the move\'s job; vendor waits for Plan B; an unaccepted request is 409', async () => {
  const w = await world();
  const x = await acceptedRequest(w);
  const crew = await wo.createCrew(w.provider, { name: 'Crew Fixture' });
  await assert.rejects(items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'vendor' }), /Plan B/);
  const a = await items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew', crew_id: crew.id });
  const order = await one('SELECT * FROM field_work_orders WHERE id=?', [a.work_order_id]);
  const m = await one('SELECT job_id FROM concierge_moves WHERE id=?', [x.moveId]);
  assert.equal(Number(order.job_id), Number(m.job_id));
  assert.equal(order.status, 'draft');
  assert.equal(Number(order.crew_id), Number(crew.id));
  assert.equal(order.title, 'Patch hall drywall');
  assert.match(order.instructions, /Concierge move #\d+, request "Before closing"/);
  const it = await one('SELECT status, route, work_order_id FROM concierge_request_items WHERE id=?', [x.itemIds[0]]);
  assert.deepEqual([it.status, it.route, Number(it.work_order_id)], ['accepted', 'crew', Number(a.work_order_id)]);
  await assert.rejects(items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew' }), (e) => e.statusCode === 409, 'once only');
  const r2 = await requests.fileRequest(w.referrer, { move_id: x.moveId, kind: 'single', title: 'Fix the gate latch' });
  const i2 = await one('SELECT id FROM concierge_request_items WHERE request_id=?', [r2.id]);
  await assert.rejects(items.acceptItem(w.provider, { item_id: i2.id, route: 'crew' }), (e) => e.statusCode === 409 && /Accept the request first/.test(e.message));
  await assert.rejects(items.acceptItem(w.referrer, { item_id: x.itemIds[1], route: 'crew' }), (e) => e.statusCode === 404, 'the realty side never routes');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_work_orders')).n), 1);
});

test('adding and editing repairs: a catalog item needs a quantity; an archived or foreign one is 404; the trade is a trades.json key', async () => {
  const w = await world();
  const x = await acceptedRequest(w);
  const patch = await catalog.upsertCatalogItem(w.provider, { name: 'Drywall patch', type: 'labor', measure_key: 'each', unit: 'each', cost: '40.00' });
  await assert.rejects(items.addItem(w.provider, { request_id: x.requestId, text: 'Patch closet', catalog_id: patch.id }), /needs a quantity/);
  await assert.rejects(items.addItem(w.provider, { request_id: x.requestId, text: 'Patch closet', trade: 'rocket-science' }), /Trade must be one of/);
  const foreign = await catalog.upsertCatalogItem(w.referrer, { name: 'Other project item', type: 'labor', measure_key: 'each', unit: 'each', cost: '10.00' });
  await assert.rejects(items.addItem(w.provider, { request_id: x.requestId, text: 'Patch closet', catalog_id: foreign.id, qty: '1' }), (e) => e.statusCode === 404);
  const added = await items.addItem(w.provider, { request_id: x.requestId, text: 'Patch closet', trade: 'drywall', catalog_id: patch.id, qty: '2', page_ref: '14' });
  assert.equal(added.seq, 3);
  const row = await one('SELECT trade, catalog_id, qty, page_ref, source, status FROM concierge_request_items WHERE id=?', [added.id]);
  assert.deepEqual([row.trade, Number(row.catalog_id), Number(row.qty), row.page_ref, row.source, row.status], ['drywall', Number(patch.id), 2, '14', 'typed', 'proposed']);
  await items.setItem(w.provider, { item_id: x.itemIds[0], trade: 'drywall', catalog_id: patch.id, qty: '1.5' });
  assert.equal(Number((await one('SELECT qty FROM concierge_request_items WHERE id=?', [x.itemIds[0]])).qty), 1.5);
  await assert.rejects(items.setItem(w.provider, { item_id: x.itemIds[1], catalog_id: patch.id }), /needs a quantity/);
  await q('UPDATE field_catalog SET active=0 WHERE id=?', [patch.id]);
  await assert.rejects(items.addItem(w.provider, { request_id: x.requestId, text: 'Patch attic', catalog_id: patch.id, qty: '1' }), (e) => e.statusCode === 404);
  await assert.rejects(items.addItem(w.referrer, { request_id: x.requestId, text: 'From the realty side' }), (e) => e.statusCode === 404, 'the referrer adds repairs by filing a request');
  assert.ok(!(await q('SELECT text FROM concierge_move_log WHERE move_id=?', [x.moveId])).some((l) => /\$|40\.00/.test(l.text)), 'the log never carries money');
});

test('review focus 4: the Concierge job is in the trash: routing a repair is 409 with the trash message and the move keeps its one job', async () => {
  const w = await world();
  const x = await acceptedRequest(w);
  const m = await one('SELECT job_id FROM concierge_moves WHERE id=?', [x.moveId]);
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [m.job_id]);
  await assert.rejects(items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew' }), (e) => e.statusCode === 409 && /trash/.test(e.message));
  const r2 = await requests.fileRequest(w.referrer, { move_id: x.moveId, kind: 'single', title: 'Fix the gate latch' });
  await requests.acceptRequest(w.provider, { request_id: r2.id });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_jobs WHERE project_id=?', [w.repair])).n), 1, 'no second job');
  assert.equal((await one('SELECT status FROM concierge_request_items WHERE id=?', [x.itemIds[0]])).status, 'proposed', 'the refused route changed nothing');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_work_orders')).n), 0);
});

test('createWorkOrder still works through the Field page action (insertWorkOrder refactor)', async () => {
  const w = await world();
  const x = await acceptedRequest(w);
  const m = await one('SELECT job_id FROM concierge_moves WHERE id=?', [x.moveId]);
  const made = await wo.createWorkOrder(w.provider, { job_id: m.job_id, title: 'Walkthrough' });
  assert.equal(made.status, 'draft');
  await assert.rejects(wo.createWorkOrder(w.provider, { job_id: m.job_id, title: 'No crew', status: 'dispatched' }), /Pick a crew/);
  await assert.rejects(wo.createWorkOrder(w.provider, { job_id: m.job_id, title: '' }), /Title is required/);
});

test('a cancelled or completed move takes no repair writes: addItem, setItem and acceptItem are 409 and no work order is drafted', async () => {
  const w = await world();
  const x = await acceptedRequest(w);
  const m = await one('SELECT revision FROM concierge_moves WHERE id=?', [x.moveId]);
  await moves.cancelMove(w.provider, { move_id: x.moveId, revision: m.revision, reason: 'Client withdrew' });
  assert.equal((await one('SELECT status FROM concierge_requests WHERE id=?', [x.requestId])).status, 'accepted', 'cancel leaves an accepted request standing');
  const closed = (e) => e.statusCode === 409 && /This move is cancelled/.test(e.message);
  await assert.rejects(items.addItem(w.provider, { request_id: x.requestId, text: 'Late repair' }), closed);
  await assert.rejects(items.setItem(w.provider, { item_id: x.itemIds[0], trade: 'drywall' }), closed);
  await assert.rejects(items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew' }), closed);
  await q("UPDATE concierge_request_items SET status='proposed', route=NULL WHERE id=?", [x.itemIds[1]]);
  await assert.rejects(items.acceptItem(w.provider, { item_id: x.itemIds[1], route: 'crew' }), closed, 'even a repair still waiting for a route');
  await q("UPDATE concierge_moves SET status='completed' WHERE id=?", [x.moveId]);
  await assert.rejects(items.acceptItem(w.provider, { item_id: x.itemIds[1], route: 'crew' }), (e) => e.statusCode === 409 && /This move is completed/.test(e.message));
  await assert.rejects(items.addItem(w.provider, { request_id: x.requestId, text: 'Late repair' }), (e) => e.statusCode === 409);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_work_orders')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM concierge_request_items WHERE request_id=?', [x.requestId])).n), 2);
});
