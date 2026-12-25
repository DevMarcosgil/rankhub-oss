// test/realty-field-approvals.test.js — realty field RF3 (spec "Tests", realty-field-approvals): a price over the
// property's approval limit (or any price when the limit is blank) puts the work order on hold and a pm_owner_approvals
// row on the owner portal; dispatch is refused while pending; approve unlocks; decline cancels the work order with the
// note; the Owner approvals page. Every name, address and email is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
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

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-appr@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // Property Management is its own app (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
// A member login with its own field role; scope() is a fresh object per call.
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, roleId: role.id, scope: () => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }), b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const contact = (t, name) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });
// A two-unit property (A, B) owned 100% by one contact owner, with the approval limit typed in dollars (blank = always ask).
async function duplex(t, { limit = '', name = 'Sample Duplex', ownerName = 'Olive Owner' } = {}) {
  const p = await pm.createProperty(t.scope, { name, unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY', ...(limit ? { approval_limit: limit } : {}) });
  const owner = await contact(t, ownerName);
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: owner.id, pct: '100' });
  return { p, owner, units: (await pm.readProperty(t.scope, p.id)).units };
}
const woRow = (id) => one('SELECT id, status, status_note, approval, nte_cents, crew_id, job_id FROM field_work_orders WHERE id=?', [id]);
const rowsOf = (woId) => q('SELECT owner_contact_id, amount_cents, status, via, decided_note FROM pm_owner_approvals WHERE work_order_id=? ORDER BY owner_contact_id', [woId]);

test('needsApproval: a price above the limit, or any price with a blank limit, needs the owner; no price never does; whole cents only', () => {
  assert.equal(ap.needsApproval(null, null), false, 'no price, blank limit');
  assert.equal(ap.needsApproval(50000, null), false, 'no price, a limit');
  assert.equal(ap.needsApproval(null, 1), true, 'blank limit = always ask (Decision 8)');
  assert.equal(ap.needsApproval(50000, 50000), false, 'at the limit is allowed');
  assert.equal(ap.needsApproval(50000, 50001), true, 'one cent over');
  assert.equal(ap.needsApproval(50000, 49999), false);
  assert.equal(ap.needsApproval(0, 1), true, 'a zero limit asks for every price');
  assert.equal(ap.needsApproval(10n, 11n), true);
  for (const bad of [[100, 0.5], [100, -1], [100, '12'], [100, NaN], [-1, 5], [1.5, 1]]) assert.throws(() => ap.needsApproval(...bad), TypeError, JSON.stringify(bad));
  assert.deepEqual(ap.APPROVAL_STATUSES, ['pending', 'approved', 'declined', 'expired']);
  assert.deepEqual(ap.VIA, ['portal', 'staff']);
});

test('over the limit: the work order waits (pending), the request is Waiting on owner, dispatch is refused; at or under the limit nothing waits; a blank limit asks for any price', async () => {
  const t = await tenant();
  const { owner, units } = await duplex(t, { limit: '500' });
  const crew = await wo.createCrew(t.scope, { name: 'Sample Roofing' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Shingles blown off', category: 'roofing' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '750' });
  assert.deepEqual([w.status, w.approval], ['waiting_owner', 'pending']);
  assert.deepEqual((await rowsOf(w.work_order_id)).map((r) => [Number(r.owner_contact_id), Number(r.amount_cents), r.status, r.via]), [[owner.id, 75000, 'pending', 'portal']]);
  assert.equal((await woRow(w.work_order_id)).approval, 'pending');
  await assert.rejects(wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' }), { statusCode: 409, message: /owner's approval/ });
  await assert.rejects(wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'accepted' }), { statusCode: 409 });
  assert.equal((await woRow(w.work_order_id)).status, 'draft');
  assert.equal((await mr.readRequest(t.scope, a.id)).status, 'waiting_owner');
  assert.deepEqual((await mr.listRequests(t.scope)).rows.map((r) => r.id), [a.id], 'waiting on the owner is still open');
  // At the limit: nothing waits; dispatch works.
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Gutter seam', category: 'roofing' });
  const wb = await mr.makeWorkOrder(t.scope, { request_id: b.id, crew_id: crew.id, nte: '500', dispatch: '1' });
  assert.deepEqual([wb.status, wb.approval], ['scheduled', 'none']);
  assert.deepEqual(await rowsOf(wb.work_order_id), []);
  // No price: nothing waits, even with a blank limit.
  const bare = await duplex(t, { name: 'Sample Triplex', ownerName: 'Otto Owner' });
  const c = await mr.createRequest(t.scope, { unit_id: bare.units[0].id, description: 'Door sticks' });
  const wc = await mr.makeWorkOrder(t.scope, { request_id: c.id });
  assert.deepEqual([wc.status, wc.approval], ['triaged', 'none']);
  // Blank limit with a price: waits. Dispatch now with such a price is refused and makes nothing.
  const d = await mr.createRequest(t.scope, { unit_id: bare.units[1].id, description: 'Deck board' });
  await assert.rejects(mr.makeWorkOrder(t.scope, { request_id: d.id, crew_id: crew.id, nte: '1', dispatch: '1' }), { statusCode: 409, message: /owner's approval/ });
  assert.equal((await mr.readRequest(t.scope, d.id)).work_order_id, null, 'refused = nothing made');
  const wd = await mr.makeWorkOrder(t.scope, { request_id: d.id, nte: '1' });
  assert.equal(wd.approval, 'pending');
  const log = await q("SELECT said FROM field_log WHERE project_id=? AND kind='maintenance'", [t.projectId]);
  assert.ok(log.some((l) => /waiting on the owner's approval/.test(l.said)));
  assert.ok(log.every((l) => !/\$|750|75000/.test(l.said)), 'no amount in the Job Log');
});

test('approve from staff unlocks the work order and the request follows it; decline cancels the work order with the note and sends the request back to Triaged', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const crew = await wo.createCrew(t.scope, { name: 'Sample Crew' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Water heater', category: 'plumbing' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '1,200' });
  const [row] = await ap.listApprovals(t.scope, { status: 'pending' });
  assert.deepEqual([row.work_order_id, row.amount_cents, row.status, row.request_id, row.property_name, row.owner_name, row.unit_label], [w.work_order_id, 120000, 'pending', a.id, 'Sample Duplex', 'Olive Owner', 'A']);
  await assert.rejects(ap.decideApproval(t.scope, { approval_id: row.id, decision: 'maybe' }), { statusCode: 400 });
  const ok = await ap.decideApproval(t.scope, { approval_id: row.id, decision: 'approve', note: 'Go ahead' });
  assert.deepEqual(ok, { id: row.id, work_order_id: w.work_order_id, status: 'approved' });
  assert.deepEqual((await rowsOf(w.work_order_id)).map((r) => [r.status, r.via, r.decided_note]), [['approved', 'staff', 'Go ahead']]);
  assert.equal((await woRow(w.work_order_id)).approval, 'approved');
  assert.equal((await mr.readRequest(t.scope, a.id)).status, 'triaged', 'back to where a Draft work order leaves it');
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' });
  assert.equal((await mr.readRequest(t.scope, a.id)).status, 'scheduled');
  await assert.rejects(ap.decideApproval(t.scope, { approval_id: row.id, decision: 'decline' }), { statusCode: 409 }, 'decided once');
  // Decline.
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Fence', category: 'electrical' });
  const wb = await mr.makeWorkOrder(t.scope, { request_id: b.id, nte: '300' });
  const [rb] = await ap.listApprovals(t.scope, { status: 'pending' });
  await ap.decideApproval(t.scope, { approval_id: rb.id, decision: 'decline', note: 'Too much for a fence' });
  const canceled = await woRow(wb.work_order_id);
  assert.deepEqual([canceled.status, canceled.approval, canceled.status_note], ['canceled', 'declined', 'Declined by the owner, recorded by staff: Too much for a fence']);
  const rb2 = await mr.readRequest(t.scope, b.id);
  assert.deepEqual([rb2.status, rb2.work_order_id], ['triaged', null]);
  assert.equal((await ap.listApprovals(t.scope)).find((x) => x.id === rb.id).status, 'declined');
  assert.deepEqual((await ap.listApprovals(t.scope)).map((x) => x.status), ['declined', 'approved'], 'pending first, then newest');
  const log = await q("SELECT said FROM field_log WHERE project_id=? AND kind='maintenance'", [t.projectId]);
  assert.ok(log.some((l) => /price approved by staff for Olive Owner \(Go ahead\)/.test(l.said)));
  assert.ok(log.some((l) => /price declined by staff for Olive Owner/.test(l.said)));
  assert.ok(log.every((l) => !/\$|1,200|120000|30000/.test(l.said)), 'no amount in the Job Log');
});

test('a changed price: raised above the approval asks again; lowered under the limit or cleared ends the wait; at or under the approved amount stays approved; past Draft a waiting price is refused', async () => {
  const t = await tenant();
  const { units } = await duplex(t, { limit: '200' });
  const crew = await wo.createCrew(t.scope, { name: 'Sample Crew' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Range hood', category: 'electrical' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '350' });
  assert.equal(w.approval, 'pending');
  // Lowered to the limit: the wait ends, the row expires, the request is Triaged again.
  let r = await mr.setNte(t.scope, { request_id: a.id, nte: '200' });
  assert.deepEqual([r.approval, r.status], ['none', 'triaged']);
  assert.deepEqual((await rowsOf(w.work_order_id)).map((x) => x.status), ['expired']);
  assert.equal((await woRow(w.work_order_id)).approval, 'none');
  // Raised again: the same row goes back to pending with the new amount.
  r = await mr.setNte(t.scope, { request_id: a.id, nte: '400' });
  assert.deepEqual([r.approval, r.status], ['pending', 'waiting_owner']);
  assert.deepEqual((await rowsOf(w.work_order_id)).map((x) => [Number(x.amount_cents), x.status]), [[40000, 'pending']]);
  assert.equal((await mr.setNte(t.scope, { request_id: a.id, nte: '400' })).unchanged, true, 'the same price changes nothing');
  // Approved at 400: 399 and 400 stay approved, 400.01 asks again with an empty note.
  const [row] = await ap.listApprovals(t.scope, { status: 'pending' });
  await ap.decideApproval(t.scope, { approval_id: row.id, decision: 'approve', note: 'Fine' });
  assert.equal((await mr.setNte(t.scope, { request_id: a.id, nte: '399' })).approval, 'approved');
  assert.equal((await mr.setNte(t.scope, { request_id: a.id, nte: '400' })).approval, 'approved');
  r = await mr.setNte(t.scope, { request_id: a.id, nte: '400.01' });
  assert.deepEqual([r.approval, r.status], ['pending', 'waiting_owner']);
  assert.deepEqual((await rowsOf(w.work_order_id)).map((x) => [Number(x.amount_cents), x.status, x.decided_note]), [[40001, 'pending', '']]);
  await ap.decideApproval(t.scope, { approval_id: row.id, decision: 'approve' });
  // Cleared: no price, no wait, and the work order is no longer marked approved.
  r = await mr.setNte(t.scope, { request_id: a.id, nte: '' });
  assert.deepEqual([r.approval, r.status], ['none', 'triaged']);
  assert.equal((await woRow(w.work_order_id)).approval, 'none');
  // Past Draft: a price above what the owner approved is refused; one the approval covers is fine; one under the limit needs nobody.
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' });
  await assert.rejects(mr.setNte(t.scope, { request_id: a.id, nte: '450' }), { statusCode: 409, message: /back to Draft/ });
  assert.equal((await woRow(w.work_order_id)).nte_cents, null, 'the refused price is not stored');
  assert.equal((await mr.setNte(t.scope, { request_id: a.id, nte: '250' })).approval, 'approved', 'covered by the 400.01 approval');
  assert.equal((await woRow(w.work_order_id)).approval, 'approved');
  assert.equal((await mr.setNte(t.scope, { request_id: a.id, nte: '150' })).approval, 'none');
  assert.equal((await mr.readRequest(t.scope, a.id)).status, 'scheduled');
});

test('two owners: one row each; the first decision wins and the other row expires; a canceled or removed work order ends every wait', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample Fourplex', unit_labels: '1\n2' });
  const olive = await contact(t, 'Olive Owner'); const oscar = await contact(t, 'Oscar Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: olive.id, pct: '60' });
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: oscar.id, pct: '40' });
  const units = (await pm.readProperty(t.scope, p.id)).units;
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Stair tread' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, nte: '90' });
  const rows = await ap.listApprovals(t.scope, { status: 'pending' });
  assert.deepEqual(rows.map((r) => r.owner_contact_id).sort((x, y) => x - y), [olive.id, oscar.id]);
  const oscars = rows.find((r) => r.owner_contact_id === oscar.id); const olives = rows.find((r) => r.owner_contact_id === olive.id);
  await ap.decideApproval(t.scope, { approval_id: oscars.id, decision: 'approve' });
  assert.deepEqual((await rowsOf(w.work_order_id)).map((r) => [Number(r.owner_contact_id), r.status]), [[olive.id, 'expired'], [oscar.id, 'approved']]);
  await assert.rejects(ap.decideApproval(t.scope, { approval_id: olives.id, decision: 'decline' }), { statusCode: 409 });
  assert.equal((await woRow(w.work_order_id)).approval, 'approved');
  // A canceled work order ends every pending wait and the request waits for a new work order.
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Mailbox post' });
  const wb = await mr.makeWorkOrder(t.scope, { request_id: b.id, nte: '45' });
  await wo.setWorkOrderStatus(t.scope, { work_order_id: wb.work_order_id, status: 'canceled' });
  assert.deepEqual((await rowsOf(wb.work_order_id)).map((r) => r.status), ['expired', 'expired']);
  assert.deepEqual([(await woRow(wb.work_order_id)).approval, (await mr.readRequest(t.scope, b.id)).status], ['none', 'triaged']);
  // A removed Draft work order too.
  const c = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Porch rail' });
  const wc = await mr.makeWorkOrder(t.scope, { request_id: c.id, nte: '45' });
  await wo.removeWorkOrder(t.scope, { work_order_id: wc.work_order_id });
  assert.deepEqual((await rowsOf(wc.work_order_id)).map((r) => r.status), ['expired', 'expired']);
  assert.equal((await mr.readRequest(t.scope, c.id)).status, 'triaged');
});

test('another workspace or a listed-properties role cannot read or decide an approval it may not see', async () => {
  const a = await tenant('pm-appr-a@example.com'); const b = await tenant('pm-appr-b@example.com');
  const { p, units } = await duplex(a);
  const cottage = await pm.createProperty(a.scope, { name: 'Sample Cottage' });
  const co = await contact(a, 'Cal Cottageowner');
  await pm.addOwner(a.scope, { property_id: cottage.id, contact_id: co.id, pct: '100' });
  const cu = (await pm.readProperty(a.scope, cottage.id)).units[0];
  const r1 = await mr.createRequest(a.scope, { unit_id: units[0].id, description: 'Duplex job' });
  const r2 = await mr.createRequest(a.scope, { unit_id: cu.id, description: 'Cottage job' });
  const w1 = await mr.makeWorkOrder(a.scope, { request_id: r1.id, nte: '10' });
  const w2 = await mr.makeWorkOrder(a.scope, { request_id: r2.id, nte: '10' });
  const all = await ap.listApprovals(a.scope);
  const d = all.find((x) => x.work_order_id === w1.work_order_id); const c = all.find((x) => x.work_order_id === w2.work_order_id);
  assert.deepEqual(await ap.listApprovals(b.scope), []);
  await assert.rejects(ap.readApproval(b.scope, d.id), { statusCode: 404 });
  await assert.rejects(ap.decideApproval(b.scope, { approval_id: d.id, decision: 'approve' }), { statusCode: 404 });
  await assert.rejects(ap.listApprovals(a.scope, { status: 'maybe' }), { statusCode: 400 });
  const m = await member(a, 'listed@example.com', ['properties.view', 'properties.edit', 'money.view', 'properties.assigned_only']);
  await pm.setRoleProperties(a.scope, { role_id: m.roleId, property_ids: [p.id] });
  assert.deepEqual((await ap.listApprovals(m.scope())).map((x) => x.id), [d.id]);
  await assert.rejects(ap.readApproval(m.scope(), c.id), { statusCode: 404, message: 'Approval not found' });
  await assert.rejects(ap.decideApproval(m.scope(), { approval_id: c.id, decision: 'approve' }), { statusCode: 404 });
  assert.equal((await ap.decideApproval(m.scope(), { approval_id: d.id, decision: 'approve' })).status, 'approved');
  assert.equal((await woRow(w2.work_order_id)).approval, 'pending', 'the cottage still waits');
});

test('pages: Owner approvals lists pending first, amounts for money.view only; approve and decline for the owner need properties.edit and money.view; the section and phone nav carry the page', async () => {
  const t = await tenant();
  const { units } = await duplex(t);
  const crew = await wo.createCrew(t.scope, { name: 'Sample Crew' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Boiler', category: 'plumbing' });
  const b = await mr.createRequest(t.scope, { unit_id: units[1].id, description: 'Gate', category: 'electrical' });
  const wa = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '640' });
  const wb = await mr.makeWorkOrder(t.scope, { request_id: b.id, nte: '55' });
  const json = `/pm/approvals?format=json&project=${t.projectId}`;
  let r = await t.b.get(json);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  let x = r.json();
  assert.equal(x.kpis.find((k) => k.label === 'Waiting on the owner').value, 2);
  assert.deepEqual(x.extra.approvals.map((q0) => [q0.work_order_id, q0.amount_cents, q0.status]), [[wb.work_order_id, 5500, 'pending'], [wa.work_order_id, 64000, 'pending']]);
  assert.ok(x.tables[0].columns.some((c) => c.key === 'amount'));
  r = await t.b.get(`/pm/approvals?project=${t.projectId}`);
  const approvalText = load(r.body)('body').text(); // Assert rendered text, including escaped translated apostrophes.
  for (const re of [/Record the owner's answer/, /Plumbing: Sample Duplex, unit A/, /640\.00/, /Approve for the owner/]) assert.match(approvalText, re);
  const rowA = x.extra.approvals.find((q0) => q0.work_order_id === wa.work_order_id);
  const rowB = x.extra.approvals.find((q0) => q0.work_order_id === wb.work_order_id);
  r = await t.b.post(json, { action: 'approve', id: String(rowA.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.deepEqual(r.json().result, { id: rowA.id, work_order_id: wa.work_order_id, status: 'approved' });
  r = await t.b.post(`/pm/approvals?project=${t.projectId}`, { action: 'decline', id: String(rowB.id), note: 'Not now' });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/pm/approvals?project=${t.projectId}&saved=decline`);
  assert.equal((await woRow(wb.work_order_id)).status, 'canceled');
  assert.deepEqual((await t.b.get(`${json}&status=pending`)).json().extra.approvals, []);
  assert.match((await t.b.get(`/pm/approvals?project=${t.projectId}&status=declined`)).body, /Not now/);
  assert.equal((await t.b.get(`${json}&status=lost`)).statusCode, 400);
  // Without money.view: no amount anywhere and no decision forms; a decision needs properties.edit AND money.view.
  const viewer = await member(t, 'appr-viewer@example.com', ['properties.view', 'properties.edit']);
  r = await viewer.b.get(json);
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().extra.approvals.every((q0) => q0.amount_cents === null));
  assert.ok(!r.json().tables[0].columns.some((c) => c.key === 'amount'));
  assert.equal(r.json().extra.can_decide, false);
  const viewerHtml = (await viewer.b.get(`/pm/approvals?project=${t.projectId}`)).body;
  assert.doesNotMatch(viewerHtml, /640\.00|55\.00/, 'hidden amounts must not reach the HTML');
  assert.doesNotMatch(load(viewerHtml)('body').text(), /Record the owner's answer|Approve for the owner/);
  const c = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Third', category: 'plumbing' });
  await mr.makeWorkOrder(t.scope, { request_id: c.id, nte: '70' });
  const [rowC] = await ap.listApprovals(t.scope, { status: 'pending' });
  r = await viewer.b.post(json, { action: 'approve', id: String(rowC.id) });
  assert.equal(r.statusCode, 403, 'a decision needs money.view');
  const money = await member(t, 'appr-money@example.com', ['properties.view', 'money.view']);
  r = await money.b.post(json, { action: 'approve', id: String(rowC.id) });
  assert.equal(r.statusCode, 403, 'a decision needs properties.edit');
  const none = await member(t, 'appr-none@example.com', ['jobs.view']);
  r = await none.b.get(json);
  assert.deepEqual([r.json().state, r.json().denied], ['empty', 'properties.view']);
  assert.equal((await ap.readApproval(t.scope, rowC.id)).status, 'pending', 'refused = unchanged');
  const { findToolkit } = await import('../src/ia.js');
  const { mobileNav } = await import('../src/ui/mobile-nav.js');
  assert.ok(findToolkit('pm').sections.flatMap((s0) => s0.tools).some((x0) => x0.slug === 'approvals'));
  assert.ok(!mobileNav({ app: 'field' }).groups.some((g0) => g0.links.some((l) => l.href === '/pm/approvals' || l.href === '/field/approvals')), 'approvals are a Property Management page now');
  const csv = await t.b.get(`/pm/approvals?format=csv&table=0&project=${t.projectId}`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Not now/);
});

test('an ended share: the former owner\'s pending row expires at once, a new price asks only the live owners, and a leftover row at an old price or of a former owner cannot be answered (RF3 review)', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample Halfplex', unit_labels: '1\n2', approval_limit: '500' });
  const olive = await contact(t, 'Olive Owner'); const oscar = await contact(t, 'Oscar Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: olive.id, pct: '50' });
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: oscar.id, pct: '50' });
  const units = (await pm.readProperty(t.scope, p.id)).units;
  const crew = await wo.createCrew(t.scope, { name: 'Sample Crew' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Roof patch' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '800' });
  const pairs = async () => (await rowsOf(w.work_order_id)).map((r) => [Number(r.owner_contact_id), Number(r.amount_cents), r.status]);
  assert.deepEqual(await pairs(), [[olive.id, 80000, 'pending'], [oscar.id, 80000, 'pending']]);
  const oscarShare = (await pm.readProperty(t.scope, p.id)).owners.find((o) => Number(o.contact_id) === oscar.id);
  await pm.endOwnership(t.scope, { property_id: p.id, ownership_id: oscarShare.id });
  assert.deepEqual(await pairs(), [[olive.id, 80000, 'pending'], [oscar.id, 80000, 'expired']], 'the ended owner\'s row expires with the share');
  assert.equal((await woRow(w.work_order_id)).approval, 'pending', 'the live owner still decides');
  const r = await mr.setNte(t.scope, { request_id: a.id, nte: '5,000' });
  assert.equal(r.approval, 'pending');
  assert.deepEqual(await pairs(), [[olive.id, 500000, 'pending'], [oscar.id, 80000, 'expired']], 'only the live owner is asked the new price');
  // A leftover pending row (made before this fix): neither a former owner nor an old price can unlock the work order.
  const oscarRow = await one('SELECT id FROM pm_owner_approvals WHERE work_order_id=? AND owner_contact_id=?', [w.work_order_id, oscar.id]);
  await q("UPDATE pm_owner_approvals SET status='pending' WHERE id=?", [oscarRow.id]);
  const oscarLink = { workspace_id: t.workspaceId, project_id: t.projectId, contact_id: oscar.id };
  await assert.rejects(ap.decideFromPortal(oscarLink, oscarRow.id, { decision: 'approve' }), { statusCode: 409, message: /no longer owns/ });
  await assert.rejects(ap.decideFromPortal(oscarLink, oscarRow.id, { decision: 'decline' }), { statusCode: 409, message: /no longer owns/ });
  await assert.rejects(ap.decideApproval(t.scope, { approval_id: oscarRow.id, decision: 'approve' }), { statusCode: 409, message: /no longer owns/ });
  // A live owner's row at an old price (a leftover): it cannot approve the higher price now on the work order.
  const oliveRow = await one('SELECT id FROM pm_owner_approvals WHERE work_order_id=? AND owner_contact_id=?', [w.work_order_id, olive.id]);
  const oliveLink = { workspace_id: t.workspaceId, project_id: t.projectId, contact_id: olive.id };
  await q('UPDATE pm_owner_approvals SET amount_cents=80000 WHERE id=?', [oliveRow.id]);
  await assert.rejects(ap.decideFromPortal(oliveLink, oliveRow.id, { decision: 'approve' }), { statusCode: 409, message: /price changed/ });
  await assert.rejects(ap.decideApproval(t.scope, { approval_id: oliveRow.id, decision: 'decline' }), { statusCode: 409, message: /price changed/ });
  const wr = await woRow(w.work_order_id);
  assert.deepEqual([wr.approval, Number(wr.nte_cents), wr.status], ['pending', 500000, 'draft'], 'nothing unlocked or canceled');
  await assert.rejects(wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' }), { statusCode: 409, message: /owner's approval/ });
  // The live owner at the current price still decides.
  await q('UPDATE pm_owner_approvals SET amount_cents=500000 WHERE id=?', [oliveRow.id]);
  await ap.decideFromPortal(oliveLink, oliveRow.id, { decision: 'approve' });
  assert.equal((await woRow(w.work_order_id)).approval, 'approved');
});

test('the sole owner\'s share ends while a price waits: the row expires and the work order stays on hold until a new owner is added, who is asked (RF3 review)', async () => {
  const t = await tenant();
  const { p, owner, units } = await duplex(t, { limit: '100' });
  const crew = await wo.createCrew(t.scope, { name: 'Sample Crew' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Furnace' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '300' });
  const share = (await pm.readProperty(t.scope, p.id)).owners[0];
  await pm.endOwnership(t.scope, { property_id: p.id, ownership_id: share.id });
  assert.deepEqual((await rowsOf(w.work_order_id)).map((r) => [Number(r.owner_contact_id), r.status]), [[owner.id, 'expired']]);
  assert.equal((await woRow(w.work_order_id)).approval, 'pending', 'still on hold: nobody approved');
  await assert.rejects(wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' }), { statusCode: 409, message: /owner's approval/ });
  const buyer = await contact(t, 'Bea Buyer');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: buyer.id, pct: '100' });
  assert.deepEqual((await rowsOf(w.work_order_id)).map((r) => [Number(r.owner_contact_id), Number(r.amount_cents), r.status]), [[owner.id, 30000, 'expired'], [buyer.id, 30000, 'pending']], 'the new owner is asked the waiting price');
  assert.equal((await mr.setNte(t.scope, { request_id: a.id, nte: '310' })).approval, 'pending');
  assert.deepEqual((await rowsOf(w.work_order_id)).map((r) => [Number(r.owner_contact_id), Number(r.amount_cents), r.status]), [[owner.id, 30000, 'expired'], [buyer.id, 31000, 'pending']]);
});

test('a raised price keeps the owner\'s earlier approval on record; lowered back to what they approved, it is approved again without asking (RF3 review)', async () => {
  const t = await tenant();
  const { owner, units } = await duplex(t, { limit: '500' });
  const crew = await wo.createCrew(t.scope, { name: 'Sample Crew' });
  const a = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Gutter run' });
  const w = await mr.makeWorkOrder(t.scope, { request_id: a.id, crew_id: crew.id, nte: '1,000' });
  const [row] = await ap.listApprovals(t.scope, { status: 'pending' });
  await ap.decideFromPortal({ workspace_id: t.workspaceId, project_id: t.projectId, contact_id: owner.id }, row.id, { decision: 'approve', note: 'ok at 1000' });
  const decidedAt = (await one('SELECT decided_at FROM pm_owner_approvals WHERE id=?', [row.id])).decided_at;
  assert.ok(decidedAt);
  // Raised: asked again, but the earlier consent stays on the row.
  let r = await mr.setNte(t.scope, { request_id: a.id, nte: '1,200' });
  assert.deepEqual([r.approval, r.status], ['pending', 'waiting_owner']);
  let x = await one('SELECT amount_cents, status, decided_note, approved_cents, approved_at, approved_note, approved_via FROM pm_owner_approvals WHERE id=?', [row.id]);
  assert.deepEqual([Number(x.amount_cents), x.status, x.decided_note, Number(x.approved_cents), x.approved_note, x.approved_via], [120000, 'pending', '', 100000, 'ok at 1000', 'portal']);
  assert.equal(new Date(x.approved_at).getTime(), new Date(decidedAt).getTime(), 'the date of the approval is kept');
  // Lowered back to the approved amount: approved again, the owner is not asked, the request is not waiting.
  r = await mr.setNte(t.scope, { request_id: a.id, nte: '1,000' });
  assert.deepEqual([r.approval, r.status], ['approved', 'triaged']);
  x = await one('SELECT amount_cents, status, decided_note, decided_at, via FROM pm_owner_approvals WHERE id=?', [row.id]);
  assert.deepEqual([Number(x.amount_cents), x.status, x.decided_note, x.via], [100000, 'approved', 'ok at 1000', 'portal'], 'the owner\'s answer is back');
  assert.equal(new Date(x.decided_at).getTime(), new Date(decidedAt).getTime());
  assert.equal((await woRow(w.work_order_id)).approval, 'approved');
  await wo.setWorkOrderStatus(t.scope, { work_order_id: w.work_order_id, status: 'dispatched' });
  // Under it: still approved.
  assert.equal((await mr.setNte(t.scope, { request_id: a.id, nte: '900' })).approval, 'approved');
});
