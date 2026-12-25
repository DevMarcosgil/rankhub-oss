// test/concierge.sync.test.js — Concierge Plan A: work-order status back to the repair and the request (spec Flow 5),
// the draft invoice when a request is done (Flow 8 without the warranty window), and cancel with open work (Flow 6).
// Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const wo = await import('../src/field/work-orders.js');
const catalog = await import('../src/field/catalog.js');
const templates = await import('../src/field/templates.js');
const moves = await import('../src/concierge/moves.js');
const items = await import('../src/concierge/items.js');
const pricing = await import('../src/concierge/pricing.js');
const sync = await import('../src/concierge/sync.js');
const { world, member, acceptedRequest } = await import('./concierge.fixtures.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

const itemStatus = async (id) => (await one('SELECT status FROM concierge_request_items WHERE id=?', [id])).status;
const request = (id) => one('SELECT * FROM concierge_requests WHERE id=?', [id]);
const invoices = () => q("SELECT * FROM crm_documents WHERE kind='invoice' ORDER BY id");

test('dispatched → scheduled, done → done, canceled → declined; the request follows; done makes one empty draft invoice on the job', async () => {
  const w = await world();
  const x = await acceptedRequest(w);
  const crew = await wo.createCrew(w.provider, { name: 'Crew Fixture' });
  const a = await items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew', crew_id: crew.id });
  const b = await items.acceptItem(w.provider, { item_id: x.itemIds[1], route: 'crew', crew_id: crew.id });
  await wo.setWorkOrderStatus(w.provider, { work_order_id: a.work_order_id, status: 'dispatched' });
  assert.equal(await itemStatus(x.itemIds[0]), 'scheduled');
  assert.equal((await request(x.requestId)).status, 'in_progress');
  await wo.setWorkOrderStatus(w.provider, { work_order_id: a.work_order_id, status: 'done' });
  assert.equal(await itemStatus(x.itemIds[0]), 'done');
  assert.equal((await request(x.requestId)).status, 'in_progress', 'the other repair is still open');
  assert.equal((await invoices()).length, 0);
  await wo.setWorkOrderStatus(w.provider, { work_order_id: b.work_order_id, status: 'canceled' });
  assert.equal(await itemStatus(x.itemIds[1]), 'declined');
  const r = await request(x.requestId);
  assert.equal(r.status, 'done', 'every live repair is done');
  assert.ok(r.done_at);
  const inv = await invoices();
  assert.equal(inv.length, 1);
  assert.equal(inv[0].status, 'draft');
  assert.equal(Number(r.invoice_document_id), Number(inv[0].id));
  const m = await one('SELECT job_id, provider_contact_id FROM concierge_moves WHERE id=?', [x.moveId]);
  assert.equal(Number(inv[0].field_job_id), Number(m.job_id));
  assert.equal(Number(inv[0].contact_id), Number(m.provider_contact_id));
  assert.equal(Number(inv[0].total_cents), 0, 'no signed proposal: an empty draft for staff to fill');
  const kinds = (await q('SELECT kind FROM concierge_move_log WHERE move_id=? ORDER BY id', [x.moveId])).map((l) => l.kind);
  assert.ok(kinds.includes('work_order') && kinds.includes('invoice'));
  assert.ok(!(await q('SELECT text FROM concierge_move_log WHERE move_id=?', [x.moveId])).some((l) => /\$/.test(l.text)));
});

test('a signed proposal: the invoice copies its lines and total', async () => {
  const w = await world();
  const x = await acceptedRequest(w, 'Patch hall drywall');
  const patch = await catalog.upsertCatalogItem(w.provider, { name: 'Drywall patch', type: 'labor', measure_key: 'each', unit: 'each', cost: '40.00' });
  const tpl = await templates.upsertProposalTemplate(w.provider, { name: 'Concierge repairs', roof_kind: 'repair' });
  await templates.setTemplateOption(w.provider, { template_id: tpl.id, revision: tpl.revision, option: 'good', pricing: 'markup', rate_pct: '50' });
  await items.setItem(w.provider, { item_id: x.itemIds[0], catalog_id: patch.id, qty: '2' });
  const p = await pricing.priceRequest(w.provider, { request_id: x.requestId, template_id: tpl.id });
  await q("UPDATE field_proposals SET status='signed', chosen_option='good' WHERE id=?", [p.proposal_id]); // signing itself is /p/<token>, tested in field.proposals
  const a = await items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew' });
  await wo.setWorkOrderStatus(w.provider, { work_order_id: a.work_order_id, status: 'done' });
  const inv = await invoices();
  assert.equal(inv.length, 1);
  assert.equal(Number(inv[0].total_cents), 12000);
  const prop = await one('SELECT document_id FROM field_proposals WHERE id=?', [p.proposal_id]);
  assert.equal(Number(inv[0].source_document_id), Number(prop.document_id));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=?', [inv[0].id])).n), 1);
});

test('review focus 5: a sub login finishes the work; a removed work order returns its repair; the invoice is made once', async () => {
  const w = await world();
  const x = await acceptedRequest(w);
  const sub = await member(w, 'sub@concierge.example', { permissions: ['jobs.view'] });
  const subScope = { workspaceId: w.workspaceId, projectId: w.repair, userId: sub };
  const crew = await wo.createCrew(w.provider, { name: 'Sub Crew' });
  await wo.addMember(w.provider, { crew_id: crew.id, user_id: sub, kind: 'sub' });
  const a = await items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew', crew_id: crew.id });
  await wo.removeWorkOrder(w.provider, { work_order_id: a.work_order_id });
  const back = await one('SELECT status, route, work_order_id FROM concierge_request_items WHERE id=?', [x.itemIds[0]]);
  assert.deepEqual([back.status, back.route, back.work_order_id], ['proposed', null, null], 'the repair waits for a crew again');
  const b = await items.acceptItem(w.provider, { item_id: x.itemIds[1], route: 'crew', crew_id: crew.id });
  await wo.setWorkOrderStatus(w.provider, { work_order_id: b.work_order_id, status: 'dispatched' });
  await wo.setWorkOrderStatus(subScope, { work_order_id: b.work_order_id, status: 'accepted' });
  await wo.setWorkOrderStatus(subScope, { work_order_id: b.work_order_id, status: 'done' });
  assert.equal(await itemStatus(x.itemIds[1]), 'done');
  assert.equal((await request(x.requestId)).status, 'in_progress', 'the returned repair still waits');
  const d = await items.declineItem(w.provider, { item_id: x.itemIds[0] });
  assert.equal(d.request_status, 'done');
  const inv = await invoices();
  assert.equal(inv.length, 1);
  assert.equal(inv[0].created_by, null, 'made by the system after commit, not under the sub login');
  const again = await sync.ensureInvoice(w.provider, x.requestId);
  assert.deepEqual([again.id, again.existed], [Number(inv[0].id), true]);
  assert.equal((await invoices()).length, 1);
  await assert.rejects(sync.ensureInvoice(w.referrer, x.requestId), (e) => e.statusCode === 404);
});

test('the provider cancels a move with open work: drafts cancelled, a viewed one named and kept, waiting repairs declined; the referrer may not cancel once the job exists', async () => {
  const w = await world();
  const x = await acceptedRequest(w, 'Patch hall drywall\nRehang back door\nCaulk tub');
  const crew = await wo.createCrew(w.provider, { name: 'Crew Fixture' });
  const a = await items.acceptItem(w.provider, { item_id: x.itemIds[0], route: 'crew', crew_id: crew.id });
  const b = await items.acceptItem(w.provider, { item_id: x.itemIds[1], route: 'crew', crew_id: crew.id });
  await wo.setWorkOrderStatus(w.provider, { work_order_id: b.work_order_id, status: 'dispatched' });
  const publicOrder = { ...(await wo.readWorkOrder(w.provider, b.work_order_id)), workspace_id: w.provider.workspaceId, project_id: w.provider.projectId };
  assert.equal(await wo.markViewed(publicOrder), true);
  assert.equal(await itemStatus(x.itemIds[1]), 'scheduled');
  const m = await one('SELECT revision FROM concierge_moves WHERE id=?', [x.moveId]);
  await assert.rejects(moves.cancelMove(w.referrer, { move_id: x.moveId, revision: m.revision }), (e) => e.statusCode === 409 && /provider has started/.test(e.message));
  const c = await moves.cancelMove(w.provider, { move_id: x.moveId, revision: m.revision, reason: 'Client withdrew' });
  assert.deepEqual(c.canceled_work_orders, [Number(a.work_order_id)]);
  assert.deepEqual(c.kept.map((k) => k.id), [Number(b.work_order_id)]);
  assert.equal((await one('SELECT status FROM field_work_orders WHERE id=?', [a.work_order_id])).status, 'canceled');
  assert.equal((await one('SELECT status FROM field_work_orders WHERE id=?', [b.work_order_id])).status, 'viewed');
  assert.deepEqual((await q('SELECT status FROM concierge_request_items WHERE request_id=? ORDER BY seq', [x.requestId])).map((i) => i.status), ['declined', 'scheduled', 'declined']);
  assert.match((await one("SELECT text FROM concierge_move_log WHERE move_id=? AND kind='cancel'", [x.moveId])).text, /Still open: #\d+ Rehang back door/);
});
