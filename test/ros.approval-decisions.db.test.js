import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.ROS_APPROVAL_DECISIONS = '1';
process.env.UI_APP_LIBRARY = '1';
const ok = await dbAvailable();
const { config } = await import('../src/config.js');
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
async function waiting(t) {
  const { units } = await duplex(t);
  const crew = await wo.createCrew(t.scope, { name: 'Example crew' });
  const request = await mr.createRequest(t.scope, { unit_id: units[0].id, description: 'Replace damaged shingles', category: 'roofing' });
  const order = await mr.makeWorkOrder(t.scope, { request_id: request.id, crew_id: crew.id, nte: '750.01' });
  const row = (await ap.listApprovals(t.scope, { status: 'pending' })).find(a => a.work_order_id === order.work_order_id);
  assert.equal(row.amount_cents, 75001);
  return row;
}
function link(t, status = 'pending') { return '/ros/approvals?project=' + t.projectId + '&status=' + status; }
function action(row) { return '/ros/approvals/' + row.id + '/decide'; }
function form(t, row, change = {}) {
  return { project: String(t.projectId), revision: String(row.revision), decision: 'approve', note: 'By phone <test>', ...change };
}

test('native review shows named owner, amount, selected status and records one staff decision', async () => {
  const t = await tenant();
  const row = await waiting(t);
  const page = await t.b.get(link(t));
  assert.equal(page.statusCode, 200);
  assert.ok(page.body.includes('action="' + action(row) + '"'));
  assert.match(page.body, /name="_csrf"/);
  assert.match(page.body, /Olive Owner/);
  assert.match(page.body, /Sample Duplex/);
  assert.match(page.body, /\$750\.01/);
  const posted = await t.b.post(action(row), form(t, row));
  assert.equal(posted.statusCode, 303);
  const saved = await ap.readApproval(t.scope, row.id);
  assert.equal(saved.status, 'approved');
  assert.equal(saved.via, 'staff');
  assert.equal(saved.decided_note, 'By phone <test>');
  assert.ok(saved.decided_at);
  assert.equal(saved.revision, row.revision + 1);
  const history = await t.b.get(posted.headers.location);
  assert.equal(history.statusCode, 200);
  assert.match(history.body, /Approved/);
  assert.match(history.body, /By phone &lt;test&gt;/);
  assert.match(history.body, /Recorded by staff/);
  assert.doesNotMatch(history.body, /By phone <test>/);
  assert.ok(!history.body.includes('action="' + action(row) + '"'));
  const classic = await t.b.get('/pm/approvals?project=' + t.projectId + '&status=approved');
  assert.equal(classic.statusCode, 200);
  assert.match(classic.body, /Olive Owner/);
  assert.equal((await t.b.post(action(row), form(t, row, { decision: 'decline' }))).statusCode, 409);
  assert.equal((await ap.readApproval(t.scope, row.id)).status, 'approved');
});

test('decline cancels the associated work order, just like Classic, and keeps the reason', async () => {
  const t = await tenant();
  const row = await waiting(t);
  const result = await t.b.post(action(row), form(t, row, { decision: 'decline', note: 'Owner requested a second bid' }));
  assert.equal(result.statusCode, 303);
  const saved = await ap.readApproval(t.scope, row.id);
  assert.deepEqual([saved.status, saved.wo_status], ['declined', 'canceled']);
  assert.match((await t.b.get(link(t, 'all'))).body, /Owner requested a second bid/);
  const history = await t.b.get(link(t, 'declined') + '&format=json');
  assert.equal(history.json().rows[0].decision, 'declined');
  assert.equal(history.json().rows[0].workOrderId, row.work_order_id);
});

test('stale revisions, malformed decisions, cross-project attempts and CSRF failures never decide', async () => {
  const t = await tenant();
  const row = await waiting(t);
  const other = await tenant('foreign@example.com');
  const next = await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,'Other','another.example')", [t.workspaceId]);
  assert.equal((await other.b.post(action(row), form(other, row))).statusCode, 404);
  assert.equal((await t.b.post(action(row), form(t, row, { project: next.insertId }))).statusCode, 404);
  const cookie = 'rh_session=' + session(t.userId, t.workspaceId);
  assert.equal((await app.inject({ method: 'POST', url: action(row), headers: { cookie }, payload: form(t, row) })).statusCode, 403);
  assert.equal((await t.b.post(action(row), form(t, row, { decision: 'send' }))).statusCode, 400);
  assert.equal((await t.b.post(action(row), form(t, row, { revision: '' }))).statusCode, 400);
  assert.equal((await t.b.post(action(row), form(t, row, { note: 'x'.repeat(501) }))).statusCode, 400);
  assert.equal((await t.b.post(action(row), form(t, row, { project: '' }))).statusCode, 404);
  assert.equal((await t.b.post(action(row), form(t, row, { project: undefined }))).statusCode, 404);
  await q('UPDATE pm_owner_approvals SET revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [row.id, t.workspaceId, t.projectId]);
  assert.equal((await t.b.post(action(row), form(t, row))).statusCode, 409);
  assert.equal((await ap.readApproval(t.scope, row.id)).status, 'pending');
});

test('read-only roles never receive a form, and money, PM entitlement and edit gates apply to direct writes', async () => {
  const t = await tenant();
  const row = await waiting(t);
  const viewer = await member(t, 'view@example.com', ['properties.view', 'money.view']);
  const restricted = await member(t, 'no-money@example.com', ['properties.view', 'properties.edit']);
  const page = await viewer.b.get(link(t));
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /\/decide"/);
  assert.equal((await viewer.b.post(action(row), form(t, row))).statusCode, 403);
  assert.equal((await restricted.b.get(link(t))).statusCode, 403);
  assert.equal((await restricted.b.post(action(row), form(t, row))).statusCode, 403);
  await setWorkspaceApps(t.workspaceId, ['pm'], { status: 'canceled', source: 'owner' });
  assert.equal((await t.b.post(action(row), form(t, row))).statusCode, 403);
  assert.equal((await ap.readApproval(t.scope, row.id)).status, 'pending');
});

test('flag off leaves the original read page, Classic link and no write route', async () => {
  const t = await tenant();
  const row = await waiting(t);
  config.rosFullSuite.approvalDecisions = false;
  const old = await buildApp({ logger: false });
  try {
    const b = createBrowser(old, { cookie: 'rh_session=' + session(t.userId, t.workspaceId) });
    const page = await b.get(link(t));
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Review in Classic/);
    assert.ok(!page.body.includes('action="' + action(row) + '"'));
    assert.equal(old.hasRoute({ method: 'POST', url: '/ros/approvals/:id/decide' }), false);
  } finally { await old.close(); config.rosFullSuite.approvalDecisions = true; }
});

test('another price needs a fresh request even if its revision did not change', async () => {
  const t = await tenant();
  const row = await waiting(t);
  await q('UPDATE field_work_orders SET nte_cents=nte_cents-1 WHERE workspace_id=? AND project_id=? AND id=?',
    [t.workspaceId, t.projectId, row.work_order_id]);
  assert.equal((await t.b.post(action(row), form(t, row))).statusCode, 409);
  assert.equal((await ap.readApproval(t.scope, row.id)).status, 'pending');
});

test('competing answers produce one durable decision under the same work order lock', async () => {
  const t = await tenant();
  const row = await waiting(t);
  await t.b.get(link(t));
  const responses = await Promise.all(['approve', 'decline'].map((decision) =>
    t.b.post(action(row), form(t, row, { decision, note: decision }))));
  assert.deepEqual(responses.map(r => r.statusCode).sort(), [303, 409]);
  const saved = await ap.readApproval(t.scope, row.id);
  const approved = responses[0].statusCode === 303;
  assert.equal(saved.status, approved ? 'approved' : 'declined');
  assert.equal(saved.decided_note, approved ? 'approve' : 'decline');
  assert.equal(saved.revision, row.revision + 1);
});
