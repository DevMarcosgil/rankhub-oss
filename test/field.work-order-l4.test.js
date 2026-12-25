// test/field.work-order-l4.test.js - Roofr walk lane L4 (RX-w4-34, 35, 39, 49; migration 346): the customer on the work order rows, the
// Viewed mark when the crew lead opens the link, the order's own activity, and a crew's papers. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const wo = await import('../src/field/work-orders.js');
const wolist = await import('../src/field/work-order-list.js');
const crewDocs = await import('../src/field/crew-docs.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

async function setup(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `wo-${workspaceId}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const contact = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name) VALUES (?,?,?)', [workspaceId, scope.projectId, 'Gil Customer'])).insertId);
  const job = Number((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, contact_id) VALUES (?,?,?,?,?)', [workspaceId, scope.projectId, '26-01-Elm', '12 Elm St', contact])).insertId);
  return { scope, job };
}

test('work order rows carry the customer; the list can be searched by it', async () => {
  const t = await setup();
  const made = await wo.createWorkOrder(t.scope, { job_id: String(t.job), title: 'Tear-off' });
  const { rows } = await wo.listWorkOrders(t.scope, {});
  assert.equal(rows[0].customer_name, 'Gil Customer');
  assert.equal(wolist.searchRows(rows, 'customer').length, 1);
  assert.equal(wolist.searchRows(rows, 'nobody').length, 0);
  assert.ok(made.id);
});

test('Viewed: stamped once, only on a sent order; the order\'s activity lists its own lines', async () => {
  const t = await setup();
  const a = await wo.createWorkOrder(t.scope, { job_id: String(t.job), title: 'First' });
  const b = await wo.createWorkOrder(t.scope, { job_id: String(t.job), title: 'Second' });
  const row = async (id) => (await wo.readWorkOrder(t.scope, id));
  const asPublic = async (id) => ({ ...(await row(id)), workspace_id: t.scope.workspaceId, project_id: t.scope.projectId });
  assert.equal(await wo.markViewed(await asPublic(a.id)), false, 'a draft is not viewed');
  await q("UPDATE field_work_orders SET status='dispatched' WHERE id=?", [a.id]);
  const before = await asPublic(a.id);
  const opens = await Promise.all([wo.markViewed(before), wo.markViewed(before)]);
  assert.deepEqual(opens.sort(), [false, true], 'concurrent opens record one transition');
  assert.equal((await row(a.id)).status, 'viewed');
  assert.deepEqual((await wo.listWorkOrders(t.scope, { status: 'open' })).rows.map(w => w.id).sort(), [a.id, b.id].sort());
  assert.equal(await wo.markViewed(await asPublic(a.id)), false, 'only the first open counts');
  assert.ok((await row(a.id)).viewed_at);
  assert.equal((await row(b.id)).viewed_at, null);
  const feed = await wolist.activityFor(t.scope, a.id, t.job);
  assert.ok(feed.some(f => /created/.test(f.said)) && feed.some(f => /opened by the crew lead/.test(f.said)));
  assert.equal(feed.filter(f => /opened by the crew lead/.test(f.said)).length, 1);
  await q("UPDATE field_work_orders SET status='dispatched' WHERE id=?", [a.id]);
  const legacyStamp = (await row(a.id)).viewed_at;
  assert.equal(await wo.markViewed(await asPublic(a.id)), true, 'repair a stamped Sent row');
  const repaired = await row(a.id);
  assert.equal(repaired.status, 'viewed');
  assert.deepEqual(repaired.viewed_at, legacyStamp);
  const repairedFeed = await wolist.activityFor(t.scope, a.id, t.job);
  assert.equal(repairedFeed.filter(f => /opened by the crew lead/.test(f.said)).length, 1);
  assert.ok(feed.every(f => f.said.startsWith(`Work order #${a.id} `)), 'nothing from the other order');
});

test('crew papers: add, list with the expiry flag, remove; another workspace cannot touch them', async () => {
  const a = await setup('a@example.com'); const b = await setup('b@example.com');
  const crew = await wo.createCrew(a.scope, { name: 'Crew A' });
  const added = await crewDocs.addCrewDoc(a.scope, { crew_id: String(crew.id), name: 'Insurance certificate', reference: 'Filed in Drive', expires_on: '2026-11-15' });
  await crewDocs.addCrewDoc(a.scope, { crew_id: String(crew.id), name: 'License' });
  const docs = (await crewDocs.docsByCrew(a.scope, '2026-11-01'))[crew.id];
  assert.deepEqual(docs.map(d => [d.name, d.status]), [['Insurance certificate', 'soon'], ['License', 'none']]);
  await assert.rejects(() => crewDocs.addCrewDoc(b.scope, { crew_id: String(crew.id), name: 'Sneaky' }), /Crew not found/);
  await assert.rejects(() => crewDocs.removeCrewDoc(b.scope, { doc_id: String(added.id) }), /not found/);
  assert.deepEqual(await crewDocs.docsByCrew(b.scope, '2026-11-01'), {});
  await crewDocs.removeCrewDoc(a.scope, { doc_id: String(added.id) });
  assert.equal((await crewDocs.docsByCrew(a.scope, '2026-11-01'))[crew.id].length, 1);
});
