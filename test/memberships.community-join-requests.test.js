// GoHighLevel parity W8.2 (communities): a group that takes requests (D-A4-103). Questions, a request with answers, staff approve or
// reject, and an in-portal notice on rejection. Behind CRM_COMMUNITY_JOIN_REQUESTS (default off), checked both ways. A request is seen only
// by the member who sent it and by staff of the same project; nothing is emailed or texted. Runs against a real database. Every name,
// address and domain below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import { dbAvailable, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { config } = await import('../src/config.js');
const community = await import('../src/memberships/community.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.communityJoinRequests = false; await app?.close(); await closePool(); });
let wipe = null;
async function fastReset() {
  if (!wipe) {
    const rows = await q('SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()');
    wipe = rows.map((r) => r.t || r.TABLE_NAME).filter((t) => !['schema_migrations', 'schema_migration_runs'].includes(t)).map((t) => `DELETE FROM \`${t}\``).join(';');
  }
  const c = await mysql.createConnection({ uri: process.env.DATABASE_URL, multipleStatements: true });
  try { await c.query(wipe); } finally { await c.end(); }
}
beforeEach(async () => { await fastReset(); resetRateLimits(); config.crm.communityJoinRequests = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url('memberships'), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const read = async (tab, extra = '') => { const r = await b.get(url('memberships', `&tab=${tab}${extra}`)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, act, must, read };
}
const visitor = () => createBrowser(app);
const P = (token, path = '') => `/share/member/${token}${path}`;
const J = (path) => `${path}${path.includes('?') ? '&' : '?'}format=json`;

// A request group with two questions, and a member who is not in it yet.
async function setup(a, { access = 'request' } = {}) {
  const group = await a.must({ action: 'save-group', title: 'Shingle Pros', access, join_questions: 'Where do you live?\nWhat is your roof type?' });
  const mem = await a.must({ action: 'add-member', name: 'Nora Newcomer', email: 'nora@example.com' });
  const link = await a.must({ action: 'make-link', member_id: mem.id });
  return { group: group.id, memberId: mem.id, token: link.token, member: visitor() };
}
const ask = (c, answers) => c.member.post(J(P(c.token, `/group/${c.group}/request`)), answers);

test('with the flag off, request groups are refused and nothing about them shows', async () => {
  config.crm.communityJoinRequests = false;
  const a = await tenant('owner-a@example.com');
  const r = await a.act({ action: 'save-group', title: 'Off', access: 'request', join_questions: 'Q?' });
  assert.equal(r.statusCode, 400, r.body);
  const open = await a.must({ action: 'save-group', title: 'Open', access: 'open' });
  const mem = await a.must({ action: 'add-member', name: 'Ola Off', email: 'ola@example.com' });
  const link = await a.must({ action: 'make-link', member_id: mem.id });
  const member = visitor();
  const req = await member.post(J(P(link.token, `/group/${open.id}/request`)), { answer_0: 'x' });
  assert.equal(req.statusCode, 404, req.body);
  const admin = (await a.read('communities', `&group=${open.id}`)).extra.admin;
  assert.equal(Object.hasOwn(admin, 'joinRequests'), false);
  assert.equal(Object.hasOwn(admin.group, 'join_questions'), false);
  const list = await a.read('communities');
  assert.ok(list.extra.groups.every((g) => !('join_questions' in g)));
  const home = await member.get(J(P(link.token)));
  assert.equal(home.statusCode, 200);
  assert.ok(home.json().groups.joinable.every((g) => g.access !== 'request'));
});

test('a member asks with answers, sees the request pending, and cannot open the group before approval', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  const home = (await c.member.get(J(P(c.token)))).json();
  const asks = home.groups.joinable.find((g) => g.id === c.group);
  assert.deepEqual(asks.questions, ['Where do you live?', 'What is your roof type?']);
  assert.equal((await c.member.get(P(c.token))).statusCode, 200);
  // a missing answer is refused
  assert.equal((await ask(c, { answer_0: 'Richmond' })).statusCode, 400);
  const sent = await ask(c, { answer_0: 'Richmond', answer_1: 'Shingle' });
  assert.equal(sent.statusCode, 200, sent.body);
  const row = await one('SELECT status, answers FROM mem_join_requests WHERE group_id=?', [c.group]);
  assert.equal(row.status, 'pending');
  assert.deepEqual(JSON.parse(row.answers), [{ q: 'Where do you live?', a: 'Richmond' }, { q: 'What is your roof type?', a: 'Shingle' }]);
  // a second request while pending is refused
  assert.equal((await ask(c, { answer_0: 'Richmond', answer_1: 'Shingle' })).statusCode, 409);
  // the group is not open to the member yet
  assert.equal((await c.member.get(P(c.token, `/group/${c.group}`))).statusCode, 404);
  const pending = (await a.read('communities', `&group=${c.group}`)).extra.admin.joinRequests;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].display_name, 'Nora Newcomer');
  assert.equal(pending[0].answers[0].a, 'Richmond');
});

test('approve makes the member a member; reject leaves an in-portal notice and a new request can follow', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  await ask(c, { answer_0: 'Richmond', answer_1: 'Shingle' });
  const id = (await one('SELECT id FROM mem_join_requests WHERE group_id=?', [c.group])).id;
  await a.must({ action: 'decide-join', request_id: id, decision: 'reject' });
  assert.equal((await one('SELECT status FROM mem_join_requests WHERE id=?', [id])).status, 'rejected');
  assert.equal(await one("SELECT COUNT(*) AS n FROM mem_group_members WHERE member_id=? AND status='active'", [c.memberId]).then((r) => Number(r.n)), 0);
  const note = await one('SELECT title FROM mem_notifications WHERE member_id=?', [c.memberId]);
  assert.match(note.title, /not approved/);
  assert.equal((await a.act({ action: 'decide-join', request_id: id, decision: 'approve' })).statusCode, 409, 'a decided request cannot be decided again');
  // ask again, then approve
  assert.equal((await ask(c, { answer_0: 'Ashland', answer_1: 'Tile' })).statusCode, 200);
  await a.must({ action: 'decide-join', request_id: id, decision: 'approve' });
  assert.equal((await one('SELECT status FROM mem_join_requests WHERE id=?', [id])).status, 'approved');
  assert.equal(await one("SELECT COUNT(*) AS n FROM mem_group_members WHERE member_id=? AND group_id=? AND status='active'", [c.memberId, c.group]).then((r) => Number(r.n)), 1);
  assert.equal((await c.member.get(P(c.token, `/group/${c.group}`))).statusCode, 200);
});

test('another workspace and another project cannot see or decide a request', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  await ask(c, { answer_0: 'Richmond', answer_1: 'Shingle' });
  const id = (await one('SELECT id FROM mem_join_requests WHERE group_id=?', [c.group])).id;
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act({ action: 'decide-join', request_id: id, decision: 'approve' })).statusCode, 404);
  const other = await b.read('communities');
  assert.equal(other.extra.groups.length, 0);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example']);
  await assert.rejects(() => community.decideJoin({ workspaceId: a.workspaceId, projectId: p2.insertId, userId: a.userId }, { request_id: id, decision: 'approve' }), /not found/i);
  assert.equal((await one('SELECT status FROM mem_join_requests WHERE id=?', [id])).status, 'pending');
  assert.equal(await one("SELECT COUNT(*) AS n FROM mem_group_members WHERE member_id=? AND status='active'", [c.memberId]).then((r) => Number(r.n)), 0);
});

test('a question with markup is printed escaped on the member home page', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must({ action: 'save-group', title: 'Markup', access: 'request', join_questions: '<img src=x onerror=alert(1)> Your city?' });
  const mem = await a.must({ action: 'add-member', name: 'Pia Page', email: 'pia@example.com' });
  const link = await a.must({ action: 'make-link', member_id: mem.id });
  const html = await visitor().get(P(link.token));
  assert.equal(html.statusCode, 200);
  assert.ok(!html.body.includes('<img src=x'), 'raw markup must not reach the page');
  assert.ok(html.body.includes('&lt;img src=x'));
});

test('a request group stays a request group when its flag is turned off, even if staff save it again or the member tries to join', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  config.crm.communityJoinRequests = false;
  // saving again with no access field, or with the old value, cannot open the group
  await a.must({ action: 'save-group', id: c.group, title: 'Shingle Pros renamed' });
  assert.equal((await one('SELECT access FROM mem_groups WHERE id=?', [c.group])).access, 'request');
  await a.must({ action: 'save-group', id: c.group, title: 'Shingle Pros', access: 'request' });
  assert.equal((await one('SELECT access FROM mem_groups WHERE id=?', [c.group])).access, 'request');
  // a new request group still cannot be made while the flag is off
  assert.equal((await a.act({ action: 'save-group', title: 'New', access: 'request' })).statusCode, 400);
  // the member cannot walk in through the plain join route
  const j = await c.member.post(J(P(c.token, `/group/${c.group}/join`)), {});
  assert.notEqual(j.statusCode, 200, j.body);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM mem_group_members WHERE member_id=? AND status='active'", [c.memberId])).n), 0);
});

test('a member cannot decide a request through the portal, and a request is stored for the member whose link sent it', async () => {
  const a = await tenant('owner-a@example.com');
  const c = await setup(a);
  const other = await a.must({ action: 'add-member', name: 'Olive Other', email: 'olive@example.com' });
  await ask(c, { answer_0: 'Richmond', answer_1: 'Shingle', member_id: other.id });
  const rows = await q('SELECT member_id FROM mem_join_requests WHERE group_id=?', [c.group]);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].member_id), Number(c.memberId));
  const id = (await one('SELECT id FROM mem_join_requests WHERE group_id=?', [c.group])).id;
  for (const path of ['/decide-join', '/join-requests/approve', `/group/${c.group}/approve`, `/group/${c.group}/decide`]) {
    const r = await c.member.post(J(P(c.token, path)), { request_id: id, decision: 'approve' });
    assert.ok([400, 404, 405].includes(r.statusCode), `${path} ${r.statusCode}`);
  }
  assert.equal((await one('SELECT status FROM mem_join_requests WHERE id=?', [id])).status, 'pending');
});
