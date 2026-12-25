// Migration 593 + PR #192: work orders carry their SLA due instant (stamped at creation from the pm_settings
// response targets), the wo_sla_breached time trigger stamps sla_breached_at and raises a draft-only reminder
// once, and the owner's price decision can be recorded from the Field side when the Property Management app
// is locked — the same decide() semantics, behind properties.edit + money.view, never a status bypass.
// Fixtures mirror test/realty-field-approvals.test.js; every name and email is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const wo = await import('../src/field/work-orders.js');
const pm = await import('../src/pm/properties.js');
const mr = await import('../src/pm/requests.js');
const ap = await import('../src/pm/approvals.js');
const tt = await import('../src/crm/time-triggers.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(apps = ['pm', 'field']) {
  const email = `pm-sla-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, apps, { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, permissions) {
  const email = `pm-sla-m-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }, b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const contact = (t, name) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });
// A two-unit property; owners added with the given percentage shares; approval limit blank (always ask).
async function duplex(t, shares = [100]) {
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  for (let i = 0; i < shares.length; i++) {
    const o = await contact(t, `Owner ${i + 1}`);
    await pm.addOwner(t.scope, { property_id: p.id, contact_id: o.id, pct: String(shares[i]) });
  }
  return { p, units: (await pm.readProperty(t.scope, p.id)).units };
}
const woRow = (id) => one('SELECT * FROM field_work_orders WHERE id=?', [id]);
const HOUR = 3600e3;

test('migration 593: creating a work order stamps the SLA from the pm_settings targets; no target, no stamp', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  await mr.saveTargets(t.scope, { target_emergency: 4, target_urgent: 24, target_routine: 72 });

  const rE = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Water pouring in', category: 'plumbing', priority: 'emergency' });
  const woE = await mr.makeWorkOrder(t.scope, { request_id: rE.id, title: 'Stop the leak' });
  const rowE = await woRow(woE.work_order_id);
  assert.equal(rowE.sla_target_hours, 4);
  assert.ok(rowE.sla_due_at, 'due instant stamped');
  assert.ok(Math.abs(new Date(rowE.sla_due_at) - new Date(rowE.created_at) - 4 * HOUR) < 120e3, 'due = created_at + target');
  assert.equal(rowE.sla_breached_at, null);
  const shaped = await wo.readWorkOrder(t.scope, woE.work_order_id);
  assert.equal(shaped.sla_target_hours, 4);
  assert.ok(shaped.sla_due_at);

  const rR = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Dripping tap', category: 'plumbing', priority: 'routine' });
  const woR = await mr.makeWorkOrder(t.scope, { request_id: rR.id, title: 'Fix the tap' });
  assert.equal((await woRow(woR.work_order_id)).sla_target_hours, 72);

  // A project with no targets configured: the columns stay NULL (nothing is invented).
  const t2 = await tenant();
  const d2 = await duplex(t2);
  const r2 = await mr.createRequest(t2.scope, { unit_id: d2.units[0].id, description: 'No heat', category: 'hvac', priority: 'emergency' });
  const wo2 = await mr.makeWorkOrder(t2.scope, { request_id: r2.id, title: 'Look at the furnace' });
  const row2 = await woRow(wo2.work_order_id);
  assert.equal(row2.sla_target_hours, null);
  assert.equal(row2.sla_due_at, null);
  assert.equal(row2.sla_breached_at, null);

  // The stamper itself: an unknown priority never stamps.
  assert.equal(await wo.stampWorkOrderSla({ q, one }, t.scope, wo2.work_order_id, 'whenever'), null);
});

test('the flagger stamps sla_breached_at once and returns draft-only reminders', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  await mr.saveTargets(t.scope, { target_emergency: 1 });
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Sparking outlet', category: 'electrical', priority: 'emergency' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, title: 'Make it safe' });
  await q('UPDATE field_work_orders SET sla_due_at = DATE_SUB(NOW(3), INTERVAL 2 HOUR) WHERE id=?', [w.work_order_id]);
  const flagged = await crm.tx((db) => tt.flagBreachedWorkOrderSlas(db, t.scope, { now: new Date() }));
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].workOrderId, w.work_order_id);
  assert.equal(flagged[0].jobId, w.job_id);
  assert.equal(flagged[0].sendMode, 'draft_only');
  assert.match(flagged[0].summary, /SLA breached/);
  assert.ok((await woRow(w.work_order_id)).sla_breached_at, 'stamped');
  assert.deepEqual(await crm.tx((db) => tt.flagBreachedWorkOrderSlas(db, t.scope, { now: new Date() })), [], 'never twice');
  // A done work order past its due instant is not a breach.
  const r2 = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Done already', category: 'handyman', priority: 'emergency' });
  const w2 = await mr.makeWorkOrder(t.scope, { request_id: r2.id, title: 'Finished job' });
  await q("UPDATE field_work_orders SET sla_due_at = DATE_SUB(NOW(3), INTERVAL 2 HOUR), status='done' WHERE id=?", [w2.work_order_id]);
  assert.deepEqual(await crm.tx((db) => tt.flagBreachedWorkOrderSlas(db, t.scope, { now: new Date() })), []);
  assert.equal((await woRow(w2.work_order_id)).sla_breached_at, null);
});

test('wo_sla_breached is a registered time trigger: the scan raises a draft-only event once', async () => {
  assert.ok(tt.TIME_TRIGGERS.includes('wo_sla_breached'));
  const t = await tenant(['pm', 'field', 'crm']);
  const { units } = await duplex(t);
  await mr.saveTargets(t.scope, { target_emergency: 1 });
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Gas smell', category: 'plumbing', priority: 'emergency' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, title: 'Check the gas line' });
  await q('UPDATE field_work_orders SET sla_due_at = DATE_SUB(NOW(3), INTERVAL 1 HOUR) WHERE id=?', [w.work_order_id]);

  const must = async (payload) => { const r = await t.b.post(`/crm/workflows?format=json&project=${t.projectId}`, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  const wf = await must({ action: 'create-workflow', name: 'SLA breach follow-up' });
  await must({ action: 'save-json', workflow_id: wf.id, revision: 1, definition: JSON.stringify({ trigger: { type: 'wo_sla_breached', filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: 'Chase the breached work order' } }] }) });
  await must({ action: 'publish', workflow_id: wf.id });
  await q('UPDATE crm_workflows SET allow_reentry=1 WHERE id=?', [wf.id]);

  const first = await tt.runTimeTriggers({ now: new Date() });
  assert.ok(first.emitted >= 1, 'the breach raised an event');
  const ev = await one("SELECT * FROM crm_workflow_events WHERE workspace_id=? AND event_type='wo_sla_breached' ORDER BY id DESC LIMIT 1", [t.workspaceId]);
  assert.ok(ev, 'event row written');
  assert.equal(JSON.parse(ev.payload).send_mode, 'draft_only');
  assert.equal(JSON.parse(ev.payload).work_order_id, w.work_order_id);
  assert.ok((await woRow(w.work_order_id)).sla_breached_at, 'the scan stamped the breach');
  const count = async () => (await one("SELECT COUNT(*) AS n FROM crm_workflow_events WHERE workspace_id=? AND event_type='wo_sla_breached'", [t.workspaceId])).n;
  const before = await count();
  await tt.runTimeTriggers({ now: new Date() });
  assert.equal(await count(), before, 'a second scan does not raise it again');
});

test('#192 service: decideApprovalForWorkOrder resolves the work order, and refuses ambiguity', async () => {
  const t = await tenant();
  const { units } = await duplex(t, [50, 50]); // two owners: a bare work-order decision is ambiguous
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Roof leak over the porch', category: 'roofing' });
  const crew = await wo.createCrew(t.scope, { name: 'Roof Crew' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, crew_id: crew.id, nte: '400' });
  assert.equal(w.approval, 'pending');
  assert.equal((await woRow(w.work_order_id)).approval, 'pending');
  await assert.rejects(wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' }), (e) => e.statusCode === 409);
  await assert.rejects(ap.decideApprovalForWorkOrder(t.scope, { work_order_id: w.work_order_id, decision: 'approve' }), (e) => e.statusCode === 409 && /owners are waiting/.test(e.message));
  const pending = await ap.listApprovals(t.scope, { status: 'pending' });
  assert.equal(pending.length, 2);
  const done = await ap.decideApprovalForWorkOrder(t.scope, { approval_id: pending[0].id, decision: 'approve', note: 'Go' });
  assert.equal(done.status, 'approved');
  assert.equal((await woRow(w.work_order_id)).approval, 'approved', 'the same decide() flipped the work order');
  assert.equal((await ap.listApprovals(t.scope, { status: 'pending' })).length, 0, 'the sibling expired');
  assert.equal((await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' })).status, 'dispatched', 'dispatchable after the recorded approval');
  await assert.rejects(ap.decideApprovalForWorkOrder(t.scope, { work_order_id: w.work_order_id, decision: 'approve' }), (e) => e.statusCode === 409, 'no longer pending');
  await assert.rejects(ap.decideApprovalForWorkOrder(t.scope, { work_order_id: 99999999, decision: 'approve' }), (e) => e.statusCode === 404);
});

test('#192 service: a decline by work order cancels the work order and frees the request', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Fence down', category: 'exteriors' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, nte: '900' });
  assert.equal(w.approval, 'pending');
  const done = await ap.decideApprovalForWorkOrder(t.scope, { work_order_id: w.work_order_id, decision: 'decline', note: 'Too much this year' });
  assert.equal(done.status, 'declined');
  const row = await woRow(w.work_order_id);
  assert.equal(row.approval, 'declined');
  assert.equal(row.status, 'canceled');
  assert.equal((await mr.readRequest(t.scope, r.id)).status, 'triaged');
});

test('#192 tool: with the PM app locked, the Field work-orders page records the decision (properties.edit + money.view)', async () => {
  const t = await tenant(['pm', 'field']);
  const { units } = await duplex(t);
  const r = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Water heater dead', category: 'plumbing' });
  const crew = await wo.createCrew(t.scope, { name: 'Plumb Crew' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: r.id, crew_id: crew.id, nte: '1,200' });
  assert.equal(w.approval, 'pending');
  const decider = await member(t, ['jobs.view', 'jobs.edit', 'properties.edit', 'money.view']);
  const helper = await member(t, ['jobs.view', 'jobs.edit']); // jobs.edit alone never records a money decision

  // Lock the Property Management app: its approvals page is gone.
  await setWorkspaceApps(t.workspaceId, ['field'], { source: 'owner' });
  assert.equal((await decider.b.get(`/pm/approvals?format=json&project=${t.projectId}`)).statusCode, 403);

  // The Field page shows the pending owner row to the login that may record the decision.
  const page = await decider.b.get(`/field/work-orders?format=json&project=${t.projectId}&wo=${w.work_order_id}`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 200));
  assert.equal(page.json().extra.wo.approval, 'pending');
  assert.equal(page.json().extra.wo.owner_approvals.length, 1);
  assert.equal(page.json().extra.wo.owner_approvals[0].amount_cents, 120000);
  // ... and not to the jobs-only login.
  const page2 = await helper.b.get(`/field/work-orders?format=json&project=${t.projectId}&wo=${w.work_order_id}`);
  assert.equal(page2.json().extra.wo.owner_approvals, undefined);

  // jobs.edit alone is refused; the decision is not recorded.
  let resp = await helper.b.post(`/field/work-orders?format=json&project=${t.projectId}`, { action: 'approve-wo-price', work_order_id: String(w.work_order_id) });
  assert.equal(resp.statusCode, 403, resp.body.slice(0, 200));
  assert.equal((await woRow(w.work_order_id)).approval, 'pending');

  // properties.edit + money.view records it through the same decide(): approval flips, dispatch unlocks.
  resp = await decider.b.post(`/field/work-orders?format=json&project=${t.projectId}`, { action: 'approve-wo-price', work_order_id: String(w.work_order_id), note: 'Owner said yes by phone' });
  assert.equal(resp.statusCode, 200, resp.body.slice(0, 200));
  assert.equal((await woRow(w.work_order_id)).approval, 'approved');
  assert.equal((await ap.listApprovals(t.scope, { status: 'pending' })).length, 0);
  assert.equal((await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' })).status, 'dispatched');

  // A second pending order declined from the Field side cancels, exactly like the PM page.
  const r2 = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Deck rot', category: 'exteriors' });
  const w2 = await mr.makeWorkOrder(t.scope, { request_id: r2.id, nte: '600' });
  assert.equal(w2.approval, 'pending');
  resp = await decider.b.post(`/field/work-orders?format=json&project=${t.projectId}`, { action: 'decline-wo-price', work_order_id: String(w2.work_order_id), note: 'Owner passed' });
  assert.equal(resp.statusCode, 200, resp.body.slice(0, 200));
  const row2 = await woRow(w2.work_order_id);
  assert.equal(row2.approval, 'declined');
  assert.equal(row2.status, 'canceled');
});
