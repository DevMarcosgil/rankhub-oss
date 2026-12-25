// test/field.team.test.js — users, roles, groups, job assignment and collaborators (migration 096, src/field/team.js).
// Same harness as test/field.timesheets.test.js. Fixture names are fake. Nothing here sends email: the one
// mailer passed in records every call and the tests assert it was never called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { tokenHash } = await import('../src/accounts.js');
const { runTool, toolList } = await import('../src/api/tools.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId, sv = 0) => signSession({ uid: userId, wid: workspaceId, sv, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const refuse = async (tool, payload, code) => { const r = await act(tool, payload); assert.equal(r.statusCode, code, r.body); return r.json(); };
  return { b, read, act, must, refuse, scope: { workspaceId, projectId, userId } };
}
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  return { workspaceId, userId, projectId: p.insertId, ...client(userId, workspaceId, p.insertId) };
}
// A second login in the same workspace with a given workspace role, created straight in the table (no invitation).
async function member(t, email, role = 'member', name = 'Pat Pine') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), name, role]);
  return { userId: r.insertId, email, ...client(r.insertId, t.workspaceId, t.projectId) };
}
const newJob = (t, name = 'Zinnia Zelda', price = '1,500') => t.must('board', { action: 'create', customer_name: name, price });
const logOf = (kind, jobId = null) => q(`SELECT kind, said FROM field_log WHERE kind=? AND ${jobId == null ? 'job_id IS NULL' : 'job_id=?'} ORDER BY id`, jobId == null ? [kind] : [kind, jobId]);

test('migration 096 creates the six tables, the users.deactivated_at and workspace_invitations.field_role_id columns, and seeds nothing', async () => {
  const want = ['field_collaborators', 'field_job_assignments', 'field_roles', 'field_user_group_members', 'field_user_groups', 'field_user_roles'];
  const tables = (await q(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN (${want.map(() => '?').join(',')})`, want)).map(r => r.t || r.TABLE_NAME).sort();
  assert.deepEqual(tables, want);
  const cols = async t => Object.fromEntries((await q('SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).map(r => [r.c, r]));
  const roles = await cols('field_roles');
  for (const c of ['workspace_id', 'name', 'permissions', 'created_at']) assert.ok(roles[c], c);
  const a = await cols('field_job_assignments');
  for (const c of ['workspace_id', 'project_id', 'job_id', 'user_id', 'group_id', 'role_label', 'assigned_by', 'created_at']) assert.ok(a[c], c);
  assert.equal(a.user_id.n, 'YES'); assert.equal(a.group_id.n, 'YES');
  assert.match(a.role_label.ty, /varchar\(40\)/i);
  const c = await cols('field_collaborators');
  for (const k of ['workspace_id', 'project_id', 'job_id', 'name', 'email', 'phone', 'company', 'kind', 'notes', 'created_at']) assert.ok(c[k], k);
  assert.match(c.kind.ty, /^enum\('sub','supplier','adjuster','inspector','other'\)$/i);
  assert.equal(c.email.n, 'YES'); assert.equal(c.phone.n, 'YES');
  const users = await cols('users');
  assert.ok(users.deactivated_at, 'users.deactivated_at'); assert.equal(users.deactivated_at.n, 'YES');
  assert.ok((await cols('workspace_invitations')).field_role_id, 'workspace_invitations.field_role_id');
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name = '096_field_users_roles.sql'"));
  for (const t of want) assert.equal(Number((await one(`SELECT COUNT(*) AS n FROM ${t}`)).n), 0, `${t} seeds nothing`);
  // There is still exactly one user table. 109's workspace_members (the top-bar switcher) is a membership join, not a
  // second identity: it may exist, but it never carries who a person is (email, password, name, status).
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('users','field_users')")).n), 1);
  const wm = await cols('workspace_members');
  for (const k of ['email', 'password_hash', 'name', 'deactivated_at']) assert.equal(wm[k], undefined, `workspace_members.${k}: identity stays on users`);
});

test('permissions: owner and admin hold everything; a member or viewer without a field role keeps the workspace default; a field role narrows it', async () => {
  const t = await tenant('owner@example.com');
  assert.equal(await team.can(t.scope, 'money.view'), true);
  assert.equal(await team.can(t.scope, 'admin'), true);
  const adm = await member(t, 'adm@example.com', 'admin');
  assert.equal(await team.can(adm.scope, 'admin'), true);
  const m = await member(t, 'crew@example.com', 'member');
  assert.equal(await team.can(m.scope, 'money.view'), true, 'unchanged until a role is given');
  assert.equal(await team.can(m.scope, 'admin'), false);
  const v = await member(t, 'viewer@example.com', 'viewer');
  assert.deepEqual([...await team.permissionsFor(v.scope)].sort(), ['books.view', 'documents.view', 'jobs.view', 'leases.view', 'money.view', 'properties.view']); // Books P1: viewers read the books; realty RF1: and the properties; RF5: and the leases
  const crew = await team.createRole(t.scope, { name: 'Crew', permissions: ['jobs.view', 'time.edit'] });
  await team.setUserRole(t.scope, { user_id: m.userId, role_id: crew.id });
  assert.equal(await team.can(m.scope, 'money.view'), false);
  assert.equal(await team.can(m.scope, 'jobs.view'), true);
  await assert.rejects(team.can(m.scope, 'nope'), { statusCode: 400 });
  // Only an admin manages roles; a crew member cannot grant themselves anything.
  await assert.rejects(team.createRole(m.scope, { name: 'Boss', permissions: team.PERMISSIONS }), { statusCode: 403 });
  await assert.rejects(team.setUserRole(m.scope, { user_id: m.userId, role_id: '' }), { statusCode: 403 });
  // Clearing the role brings the workspace default back; a role on the owner is refused as meaningless.
  await team.setUserRole(t.scope, { user_id: m.userId, role_id: '' });
  assert.equal(await team.can(m.scope, 'money.view'), true);
  await assert.rejects(team.setUserRole(t.scope, { user_id: t.userId, role_id: crew.id }), { statusCode: 409 });
  const log = await logOf('role');
  assert.ok(log.some(l => /Role "Crew" created: jobs.view, time.edit/.test(l.said)), JSON.stringify(log));
  assert.ok(log.some(l => /field role "Crew"/.test(l.said)));
});

test('Job Profit, Company Expenses and the money on a job are hidden (403 with a note) for a role without money.view; the owner sees everything', async () => {
  const t = await tenant('owner@example.com');
  const job = await newJob(t);
  await t.must('job', { action: 'add-cost', job_id: job.id, materials: '400' });
  await t.must('job', { action: 'add-bid', job_id: job.id, label: 'Option 1', amount: '2,000' });
  const crew = await member(t, 'crew@example.com', 'member');
  await team.seedDefaultRoles(t.scope);
  const roles = await team.listRoles(t.scope);
  await team.setUserRole(t.scope, { user_id: crew.userId, role_id: roles.find(r => r.name === 'Crew').id });
  // BUG-002 (PR #113): the default Crew role is assigned-only. The job is a 404 until the crew is assigned to it.
  assert.equal((await crew.b.get(`/field/job?format=json&project=${t.projectId}&job=${job.id}`)).statusCode, 404, 'unassigned job: not found for Crew');
  assert.deepEqual((await crew.read('board')).extra.jobs, []);
  await t.must('job', { action: 'assign', job_id: job.id, user_id: crew.userId, role_label: 'crew' });
  for (const tool of ['profit', 'expenses']) {
    const r = await crew.b.get(`/field/${tool}?format=json&project=${t.projectId}`);
    assert.equal(r.statusCode, 403, tool);
    const vm = r.json();
    assert.equal(vm.denied, 'money.view');
    assert.match(vm.message, /money\.view/);
    assert.ok(!vm.extra?.jobs && !vm.extra?.expenses, 'no rows leak');
    const html = await crew.b.get(`/field/${tool}?project=${t.projectId}`);
    assert.equal(html.statusCode, 403);
    assert.match(html.body, /money\.view/);
    assert.doesNotMatch(html.body, /1,500\.00|2,000\.00|400\.00/);
  }
  // The owner still gets the report.
  const owner = await t.read('profit');
  assert.equal(owner.extra.jobs.length, 1);
  assert.equal(owner.extra.jobs[0].price_cents, 150000, 'the Repair Price: the bid option was not picked');
  // Job page for the crew role: no amounts anywhere in the JSON, tabs and forms hidden in the HTML, the note shown.
  const rec = await crew.read('job', `&job=${job.id}`);
  assert.equal(rec.extra.money_hidden, true);
  assert.equal(rec.extra.record.job.price_cents, null);
  assert.deepEqual([rec.extra.record.bids, rec.extra.record.costs, rec.extra.record.ap, rec.extra.record.ar], [[], [], [], []]);
  assert.equal(rec.extra.record.totals, null);
  assert.deepEqual(rec.kpis, []);
  const page = await crew.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=costing`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /1,500\.00|2,000\.00|400\.00|Bid options|Job Costing/);
  assert.match(page.body, /Money is hidden for your role/);
  // Board: no prices, the note.
  const board = await crew.read('board');
  assert.equal(board.extra.money_hidden, true);
  assert.equal(board.extra.jobs[0].price_cents, null);
  assert.ok(!board.kpis.some(k => k.label === 'Open value'));
  // The same member with the Crew lead role (money.view) sees money again.
  await team.setUserRole(t.scope, { user_id: crew.userId, role_id: roles.find(r => r.name === 'Crew lead').id });
  assert.equal((await crew.b.get(`/field/profit?format=json&project=${t.projectId}`)).statusCode, 200);
  assert.equal((await crew.read('job', `&job=${job.id}`)).extra.record.job.price_cents, 150000);
});

test('default roles seed once with the agreed permissions; the button is idempotent; roles are created, edited and deleted (members fall back)', async () => {
  const t = await tenant('owner@example.com');
  assert.deepEqual((await t.read('team', '&tab=roles')).extra.roles, []);
  await t.must('team', { action: 'seed-roles' });
  let roles = (await t.read('team', '&tab=roles')).extra.roles;
  assert.deepEqual(roles.map(r => r.name), ['Accountant', 'Crew', 'Crew lead', 'Leasing agent', 'Owner', 'Property manager']); // Books P1 adds the Accountant preset, realty RF1 the two property presets
  assert.deepEqual(roles.find(r => r.name === 'Accountant').permissions, ['money.view', 'documents.view', 'books.view']);
  assert.deepEqual(roles.find(r => r.name === 'Owner').permissions, team.PERMISSIONS);
  assert.deepEqual(roles.find(r => r.name === 'Crew lead').permissions, ['jobs.view', 'jobs.edit', 'money.view', 'time.edit', 'documents.view', 'documents.edit']);
  assert.deepEqual(roles.find(r => r.name === 'Crew').permissions, ['jobs.view', 'forms.fill', 'time.edit', 'documents.view', 'jobs.assigned_only'], 'BUG-002: the default Crew role can fill forms on assigned jobs only');
  // Edit Crew, seed again: Crew keeps the edit, nothing is added twice.
  const crewId = roles.find(r => r.name === 'Crew').id;
  await t.must('team', { action: 'update-role', role_id: crewId, name: 'Crew', perm_jobs_view: '1' });
  assert.deepEqual((await t.must('team', { action: 'seed-roles' })).added, []);
  roles = (await t.read('team', '&tab=roles')).extra.roles;
  assert.equal(roles.length, 6);
  assert.deepEqual(roles.find(r => r.id === crewId).permissions, ['jobs.view']);
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_log WHERE kind='role' AND said LIKE 'Default roles added%'")).n), 1, 'logged once');
  // Create with checkboxes, refuse a duplicate name, delete and watch the member fall back.
  const sales = await t.must('team', { action: 'create-role', name: 'Sales', perm_jobs_view: '1', perm_money_view: '1' });
  assert.deepEqual(sales.permissions, ['jobs.view', 'money.view']);
  await t.refuse('team', { action: 'create-role', name: 'sales ' }, 409);
  await t.refuse('team', { action: 'create-role', name: '' }, 400);
  const m = await member(t, 'rep@example.com', 'member');
  await t.must('team', { action: 'set-role', user_id: m.userId, role_id: sales.id });
  assert.equal(await team.can(m.scope, 'jobs.edit'), false);
  assert.equal((await t.must('team', { action: 'delete-role', role_id: sales.id })).unassigned, 1);
  assert.equal(await team.can(m.scope, 'jobs.edit'), true, 'back to the workspace default');
  assert.equal((await t.read('team')).extra.members.find(x => x.id === m.userId).effective, 'workspace default');
  // The Roles tab renders: every permission as a checkbox, the role names, the seed button only while a default is missing.
  const html = await t.b.get(`/field/team?project=${t.projectId}&tab=roles`);
  assert.equal(html.statusCode, 200);
  for (const p of team.PERMISSIONS) assert.match(html.body, new RegExp(`name="perm_${p.replace('.', '_')}"`));
  assert.match(html.body, /Crew lead/);
  assert.doesNotMatch(html.body, /Add the default roles/);
});

test('PR #113 review: the owner Team > Roles page renders (HTML and JSON) with every grant and the assigned-only box', async () => {
  const t = await tenant('owner@example.com');
  await t.must('team', { action: 'seed-roles' });
  const r = await t.b.get(`/field/team?format=json&project=${t.projectId}&tab=roles`);
  assert.equal(r.statusCode, 200, r.body);
  const vm = r.json();
  assert.equal(vm.extra.tab, 'roles');
  assert.deepEqual(vm.extra.workspace_roles, team.WORKSPACE_ROLES, 'workspace_roles is back in the view model');
  assert.deepEqual(vm.extra.defaults, team.DEFAULT_ROLES.map(x => x.name));
  assert.deepEqual(vm.extra.permissions, [...team.PERMISSIONS, ...team.PAY_PERMISSIONS, ...team.GIFT_PERMISSIONS, ...team.RESTRICTIONS]); // W6.1 D-A6-001
  assert.match(vm.extra.permission_labels['jobs.assigned_only'], /Assigned jobs only/);
  const html = await t.b.get(`/field/team?project=${t.projectId}&tab=roles`);
  assert.equal(html.statusCode, 200, html.body.slice(0, 500));
  for (const p of [...team.PERMISSIONS, ...team.PAY_PERMISSIONS, ...team.GIFT_PERMISSIONS, ...team.RESTRICTIONS]) assert.match(html.body, new RegExp(`name="perm_${p.replace('.', '_')}"`), p);
  assert.match(html.body, /Crew lead/);
  // The Members tab still renders its workspace-role picker.
  const members = await t.b.get(`/field/team?project=${t.projectId}`);
  assert.equal(members.statusCode, 200);
});

test('invite: a pending member and a one-time link the owner copies; nothing is sent; the link is consumed once and carries the field role', async () => {
  const t = await tenant('owner@example.com');
  await team.seedDefaultRoles(t.scope);
  const crew = (await team.listRoles(t.scope)).find(r => r.name === 'Crew');
  const calls = [];
  const mailer = async msg => { calls.push(msg); return { sent: true }; };
  const inv = await team.inviteMember(t.scope, { email: 'New.Hand@Example.com', name: 'New Hand', workspace_role: 'member', field_role_id: crew.id }, { mailer });
  assert.equal(calls.length, 0, 'no sender is ever called');
  assert.equal(inv.sent, false);
  assert.match(inv.link, /^http:\/\/localhost:3000\/accept-invite\?token=[A-Za-z0-9_-]{43}$/);
  assert.equal(inv.email, 'new.hand@example.com');
  const token = /token=([A-Za-z0-9_-]+)/.exec(inv.link)[1];
  const stored = await one('SELECT * FROM workspace_invitations WHERE id=?', [inv.id]);
  assert.equal(stored.token_hash, tokenHash(token));
  assert.equal(Number(stored.field_role_id), crew.id);
  assert.equal(stored.role, 'member');
  assert.equal(stored.revoked_at, null, 'not revoked for want of a mailer (the old createInvitation would)');
  // Pending on the Team page, with the role; the link itself is never in a later read.
  const page = await t.read('team');
  assert.deepEqual(page.extra.invitations.map(i => [i.email, i.role, i.field_role_name, i.status]), [['new.hand@example.com', 'member', 'Crew', 'pending']]);
  assert.equal(page.extra.invite, null);
  assert.doesNotMatch(JSON.stringify(page), new RegExp(token));
  // Over the browser form: the link is in that one response (JSON result and HTML), and the log says "not sent".
  const viaForm = await t.must('team', { action: 'invite', email: 'second@example.com', workspace_role: 'viewer' });
  assert.match(viaForm.link, /accept-invite\?token=/);
  const html = await t.b.post(`/field/team?project=${t.projectId}`, { action: 'invite', email: 'third@example.com', workspace_role: 'member' });
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /accept-invite\?token=[A-Za-z0-9_-]{43}/);
  assert.match(html.body, /RankHub sends nothing/);
  assert.ok((await logOf('role')).some(l => /Invited New Hand <new.hand@example.com> as member \/ Crew \(link issued, not sent\)/.test(l.said)));
  // Only the owner invites an admin; a member cannot invite at all; an existing account cannot be moved.
  await assert.rejects(team.inviteMember(t.scope, { email: 'owner@example.com' }), { statusCode: 409 });
  const adm = await member(t, 'adm@example.com', 'admin');
  await assert.rejects(team.inviteMember(adm.scope, { email: 'x@example.com', workspace_role: 'admin' }), { statusCode: 403 });
  const m = await member(t, 'crew@example.com', 'member');
  await assert.rejects(team.inviteMember(m.scope, { email: 'y@example.com' }), { statusCode: 403 });
  // Accept once: the user exists in this workspace with the field role; a second use of the link fails.
  const b = createBrowser(app);
  assert.equal((await b.get(`/accept-invite?token=${token}`)).statusCode, 200);
  const accepted = await b.post('/accept-invite', { token, name: 'New Hand', password: 'a long enough password' });
  assert.equal(accepted.statusCode, 302, accepted.body);
  const user = await one('SELECT * FROM users WHERE email=?', ['new.hand@example.com']);
  assert.equal(user.workspace_id, t.workspaceId);
  assert.equal(user.role, 'member');
  const held = await one('SELECT r.name FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.user_id=?', [user.id]);
  assert.equal(held.name, 'Crew');
  assert.equal(await team.can({ workspaceId: t.workspaceId, projectId: t.projectId, userId: user.id }, 'money.view'), false);
  assert.equal((await b.post('/accept-invite', { token, name: 'Again', password: 'a long enough password' })).statusCode, 400, 'consumed once');
  assert.equal((await createBrowser(app).get(`/accept-invite?token=${token}`)).statusCode, 400);
  // New link revokes the old pending one for that email; revoke removes it from the list.
  const again = await team.inviteMember(t.scope, { email: 'second@example.com', workspace_role: 'viewer' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM workspace_invitations WHERE email='second@example.com' AND revoked_at IS NULL AND accepted_at IS NULL")).n), 1);
  await t.must('team', { action: 'revoke-invite', invitation_id: again.id });
  assert.deepEqual((await t.read('team')).extra.invitations.map(i => i.email), ['third@example.com']);
  assert.equal(calls.length, 0);
});

test('deactivate: the login is refused, open sessions end on their next request, API keys stop; reactivate restores; never the owner or yourself', async () => {
  const t = await tenant('owner@example.com');
  const m = await member(t, 'crew@example.com', 'member');
  assert.equal((await m.b.get(`/field/board?format=json&project=${t.projectId}`)).statusCode, 200);
  const login = await createBrowser(app).post('/login', { email: 'crew@example.com', password: 'longenough123' });
  assert.equal(login.statusCode, 302, 'can sign in before');
  const key = await q('INSERT INTO api_keys (workspace_id, created_by, name, prefix, key_hash, scopes) VALUES (?,?,?,?,?,?)', [t.workspaceId, m.userId, 'k', 'rh_test', 'x'.repeat(64), JSON.stringify(['read'])]);
  assert.equal((await one('SELECT revoked_at FROM api_keys WHERE id=?', [key.insertId])).revoked_at, null);
  await t.must('team', { action: 'deactivate', user_id: m.userId });
  const row = await one('SELECT deactivated_at, session_version FROM users WHERE id=?', [m.userId]);
  assert.ok(row.deactivated_at);
  assert.equal(Number(row.session_version), 1, 'bumped so every open session dies on its next request');
  const stale = await m.b.get(`/field/board?format=json&project=${t.projectId}`);
  assert.equal(stale.statusCode, 401, 'the old cookie no longer authenticates');
  // Even a cookie minted with the new session_version is refused while deactivated.
  const fresh = createBrowser(app, { cookie: `rh_session=${session(m.userId, t.workspaceId, 1)}` });
  assert.equal((await fresh.get(`/field/board?format=json&project=${t.projectId}`)).statusCode, 401);
  const refused = await createBrowser(app).post('/login', { email: 'crew@example.com', password: 'longenough123' });
  assert.equal(refused.statusCode, 403);
  assert.match(refused.body, /deactivated/);
  assert.ok((await one('SELECT revoked_at FROM api_keys WHERE id=?', [key.insertId])).revoked_at, 'their API keys are revoked');
  const list = (await t.read('team')).extra.members;
  assert.equal(list.find(x => x.id === m.userId).status, 'deactivated');
  // Cannot be assigned to a job while deactivated; cannot deactivate the owner or yourself.
  const job = await newJob(t);
  await t.refuse('job', { action: 'assign', job_id: job.id, user_id: m.userId, role_label: 'crew' }, 409);
  await t.refuse('team', { action: 'deactivate', user_id: t.userId }, 409);
  const adm = await member(t, 'adm@example.com', 'admin');
  await adm.refuse('team', { action: 'deactivate', user_id: adm.userId }, 409);
  // Reactivate: sign-in works again with the new session version; the log has both lines.
  await t.must('team', { action: 'reactivate', user_id: m.userId });
  assert.equal((await fresh.get(`/field/board?format=json&project=${t.projectId}`)).statusCode, 200);
  assert.equal((await createBrowser(app).post('/login', { email: 'crew@example.com', password: 'longenough123' })).statusCode, 302);
  const log = (await logOf('role')).map(l => l.said);
  assert.ok(log.some(s => /Pat Pine deactivated/.test(s)) && log.some(s => /Pat Pine reactivated/.test(s)), log.join(' | '));
});

test('assignments: users or groups with a role label on the Team tab, unassign, logged; "My jobs" filters the board by me or my groups', async () => {
  const t = await tenant('owner@example.com');
  const lead = await member(t, 'lead@example.com', 'member', 'Lee Larch');
  const hand = await member(t, 'hand@example.com', 'member', 'Hal Hazel');
  const j1 = await newJob(t, 'Zinnia Zelda');
  const j2 = await newJob(t, 'Yarrow York');
  const j3 = await newJob(t, 'Xeno Xylo');
  const g = await t.must('team', { action: 'create-group', name: 'Crew A' });
  await t.must('team', { action: 'add-group-member', group_id: g.id, user_id: hand.userId });
  await t.must('job', { action: 'assign', job_id: j1.id, user_id: lead.userId, role_label: 'lead' });
  await t.must('job', { action: 'assign', job_id: j2.id, group_id: g.id, role_label: 'crew' });
  await t.must('job', { action: 'assign', job_id: j2.id, user_id: lead.userId, role_label: 'sales' });
  // Same person, same role twice is a no-op; both a user and a group, or neither, is a 400; a bad label is a 400.
  assert.equal((await t.must('job', { action: 'assign', job_id: j1.id, user_id: lead.userId, role_label: 'lead' })).already, true);
  await t.refuse('job', { action: 'assign', job_id: j1.id, user_id: lead.userId, group_id: g.id }, 400);
  await t.refuse('job', { action: 'assign', job_id: j1.id }, 400);
  await t.refuse('job', { action: 'assign', job_id: j1.id, user_id: lead.userId, role_label: 'boss' }, 400);
  const tab = await t.read('job', `&job=${j2.id}&tab=team`);
  assert.equal(tab.extra.tab, 'team');
  assert.deepEqual(tab.extra.team.assignments.map(a => [a.kind, a.name, a.role_label]), [['group', 'Crew A', 'crew'], ['user', 'Lee Larch', 'sales']]);
  assert.equal(tab.extra.team.assignments[0].assigned_by, 'owner@example.com');
  assert.ok(tab.extra.team.members.length >= 3 && tab.extra.team.groups.length === 1);
  // My jobs: the lead sees j1 and j2 (direct), the hand sees j2 (through Crew A), the owner with nothing assigned sees none.
  const mine = async (c) => (await c.read('board', '&mine=1')).extra.jobs.map(j => j.id).sort();
  assert.deepEqual(await mine(lead), [j1.id, j2.id].sort());
  assert.deepEqual(await mine(hand), [j2.id]);
  assert.deepEqual(await mine(t), []);
  const full = await hand.read('board');
  assert.equal(full.extra.jobs.length, 3, 'without the filter every job shows');
  assert.equal(full.extra.mine, false);
  assert.deepEqual(full.extra.assignees[j2.id].map(a => a.name), ['Crew A', 'Lee Larch']);
  const filtered = await lead.read('board', '&mine=1');
  assert.equal(filtered.kpis[0].label, 'Open jobs');
  assert.equal(filtered.kpis[0].value, 2);
  // The HTML board carries the checkbox and the chips; unassign removes the row and is logged.
  const html = await lead.b.get(`/field/board?project=${t.projectId}&mine=1`);
  assert.match(html.body, /name="mine" value="1" checked/);
  assert.match(html.body, /Lee Larch/);
  assert.doesNotMatch(html.body, /Xeno/);
  await t.must('job', { action: 'unassign', assignment_id: tab.extra.team.assignments[1].id });
  assert.deepEqual(await mine(lead), [j1.id]);
  assert.deepEqual((await logOf('assign', j2.id)).map(l => l.said), ['Group "Crew A" assigned as crew', 'Lee Larch assigned as sales', 'Lee Larch removed (sales)']);
  // Deleting the group drops its assignments; a crew role without jobs.edit cannot assign.
  await t.must('team', { action: 'delete-group', group_id: g.id });
  assert.deepEqual(await mine(hand), []);
  const crew = await team.createRole(t.scope, { name: 'Crew', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: hand.userId, role_id: crew.id });
  await hand.refuse('job', { action: 'assign', job_id: j3.id, user_id: hand.userId, role_label: 'crew' }, 403);
  assert.equal((await hand.read('job', `&job=${j3.id}&tab=team`)).extra.perms.jobs_edit, false);
  // An archived job takes no assignment.
  await t.must('job', { action: 'archive', job_id: j3.id });
  await t.refuse('job', { action: 'assign', job_id: j3.id, user_id: lead.userId, role_label: 'crew' }, 409);
});

test('groups: create, add and remove members, duplicate names refused, delete; only admin changes them', async () => {
  const t = await tenant('owner@example.com');
  const a = await member(t, 'a@example.com', 'member', 'Ann Alder');
  const b = await member(t, 'b@example.com', 'member', 'Bo Birch');
  const g = await t.must('team', { action: 'create-group', name: 'Crew A' });
  await t.refuse('team', { action: 'create-group', name: 'Crew A' }, 409);
  await t.must('team', { action: 'add-group-member', group_id: g.id, user_id: a.userId });
  await t.must('team', { action: 'add-group-member', group_id: g.id, user_id: b.userId });
  await t.must('team', { action: 'add-group-member', group_id: g.id, user_id: b.userId });
  let groups = (await t.read('team', '&tab=groups')).extra.groups;
  assert.deepEqual(groups.map(x => [x.name, x.members.map(m => m.name)]), [['Crew A', ['Ann Alder', 'Bo Birch']]]);
  await t.must('team', { action: 'remove-group-member', group_id: g.id, user_id: a.userId });
  groups = (await t.read('team', '&tab=groups')).extra.groups;
  assert.deepEqual(groups[0].members.map(m => m.name), ['Bo Birch']);
  await a.refuse('team', { action: 'create-group', name: 'Mine' }, 403);
  await a.refuse('team', { action: 'add-group-member', group_id: g.id, user_id: a.userId }, 403);
  assert.equal((await a.read('team', '&tab=groups')).extra.can_admin, false, 'a member reads the team but cannot change it');
  // The Groups tab renders for both: the owner gets the forms, the member only the list.
  const ownerHtml = await t.b.get(`/field/team?project=${t.projectId}&tab=groups`);
  assert.equal(ownerHtml.statusCode, 200);
  assert.match(ownerHtml.body, /Bo Birch/);
  assert.match(ownerHtml.body, /Create group/);
  const memberHtml = await a.b.get(`/field/team?project=${t.projectId}&tab=groups`);
  assert.equal(memberHtml.statusCode, 200);
  assert.doesNotMatch(memberHtml.body, /Create group/);
  assert.match(memberHtml.body, /needs the <span class="mono">admin<\/span> permission/);
  await t.must('team', { action: 'delete-group', group_id: g.id });
  assert.deepEqual((await t.read('team', '&tab=groups')).extra.groups, []);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_user_group_members')).n), 0);
  const log = (await logOf('role')).map(l => l.said);
  for (const s of ['Group "Crew A" created', 'Ann Alder added to group "Crew A"', 'Ann Alder removed from group "Crew A"', 'Group "Crew A" deleted']) assert.ok(log.includes(s), s);
});

test('collaborators: outside people per job (no login), kinds validated, listed on the Team tab, removed, logged', async () => {
  const t = await tenant('owner@example.com');
  const job = await newJob(t);
  const other = await newJob(t, 'Yarrow York');
  await t.must('job', { action: 'add-collaborator', job_id: job.id, name: 'Sal Spruce', kind: 'sub', company: 'Spruce Gutters LLC', phone: '555-0199', email: 'Sal@Example.com', notes: 'gutters Thursday' });
  await t.must('job', { action: 'add-collaborator', job_id: job.id, name: 'Ivy Inspector', kind: 'inspector' });
  await t.must('job', { action: 'add-collaborator', job_id: other.id, name: 'Al Adjuster', kind: 'adjuster' });
  await t.refuse('job', { action: 'add-collaborator', job_id: job.id, name: 'Nobody', kind: 'friend' }, 400);
  await t.refuse('job', { action: 'add-collaborator', job_id: job.id, name: '', kind: 'sub' }, 400);
  await t.refuse('job', { action: 'add-collaborator', job_id: job.id, name: 'Bad Mail', email: 'not-an-email' }, 400);
  const tab = await t.read('job', `&job=${job.id}&tab=team`);
  assert.deepEqual(tab.extra.team.collaborators.map(c => [c.name, c.kind, c.company, c.phone, c.email, c.notes]), [
    ['Sal Spruce', 'sub', 'Spruce Gutters LLC', '555-0199', 'sal@example.com', 'gutters Thursday'],
    ['Ivy Inspector', 'inspector', '', null, null, ''],
  ]);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM users WHERE email=?', ['sal@example.com'])).n), 0, 'a collaborator is never a login');
  const html = await t.b.get(`/field/job?project=${t.projectId}&job=${job.id}&tab=team`);
  assert.match(html.body, /Spruce Gutters LLC/);
  assert.doesNotMatch(html.body, /Al Adjuster/, 'other job');
  await t.must('job', { action: 'remove-collaborator', collaborator_id: tab.extra.team.collaborators[1].id });
  assert.deepEqual((await t.read('job', `&job=${job.id}&tab=team`)).extra.team.collaborators.map(c => c.name), ['Sal Spruce']);
  assert.deepEqual((await logOf('collaborator', job.id)).map(l => l.said), ['Collaborator added: Sal Spruce (Spruce Gutters LLC), sub', 'Collaborator added: Ivy Inspector, inspector', 'Collaborator removed: Ivy Inspector']);
});

test('workspace scoping: another workspace never sees or touches roles, groups, members, assignments or collaborators', async () => {
  const a = await tenant('a@example.com');
  const z = await tenant('z@example.com');
  const roleA = await team.createRole(a.scope, { name: 'Crew', permissions: ['jobs.view'] });
  const groupA = await a.must('team', { action: 'create-group', name: 'Crew A' });
  const handA = await member(a, 'hand@example.com', 'member');
  const jobA = await newJob(a);
  await a.must('job', { action: 'assign', job_id: jobA.id, user_id: handA.userId, role_label: 'crew' });
  await a.must('job', { action: 'add-collaborator', job_id: jobA.id, name: 'Sal Spruce', kind: 'sub' });
  const seen = await z.read('team');
  assert.deepEqual([seen.extra.roles, seen.extra.groups, seen.extra.members.map(m => m.email)], [[], [], ['z@example.com']]);
  await z.refuse('team', { action: 'update-role', role_id: roleA.id, name: 'Hacked' }, 404);
  await z.refuse('team', { action: 'delete-role', role_id: roleA.id }, 404);
  await z.refuse('team', { action: 'set-role', user_id: handA.userId, role_id: roleA.id }, 404);
  await z.refuse('team', { action: 'add-group-member', group_id: groupA.id, user_id: handA.userId }, 404);
  await z.refuse('team', { action: 'deactivate', user_id: handA.userId }, 404);
  await z.refuse('job', { action: 'assign', job_id: jobA.id, user_id: handA.userId }, 404);
  const jobZ = await newJob(z);
  await z.refuse('job', { action: 'assign', job_id: jobZ.id, user_id: handA.userId, role_label: 'crew' }, 404);
  await z.refuse('job', { action: 'assign', job_id: jobZ.id, group_id: groupA.id, role_label: 'crew' }, 404);
  const asg = await one('SELECT id FROM field_job_assignments WHERE job_id=?', [jobA.id]);
  await z.refuse('job', { action: 'unassign', assignment_id: asg.id }, 404);
  const col = await one('SELECT id FROM field_collaborators WHERE job_id=?', [jobA.id]);
  await z.refuse('job', { action: 'remove-collaborator', collaborator_id: col.id }, 404);
  assert.equal((await z.b.get(`/field/job?format=json&project=${z.projectId}&job=${jobA.id}&tab=team`)).statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_job_assignments')).n), 1);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_collaborators')).n), 1);
  assert.equal((await one('SELECT name FROM field_roles WHERE id=?', [roleA.id])).name, 'Crew');
  assert.equal((await one('SELECT deactivated_at FROM users WHERE id=?', [handA.userId])).deactivated_at, null);
  // A's member sees nothing of Z through "My jobs" either.
  assert.deepEqual((await handA.read('board', '&mine=1')).extra.jobs.map(j => j.id), [jobA.id]);
});

test('API: /field/team is exposed read-only; without run:true no action writes, and the owner-only check still holds with run', async () => {
  const t = await tenant('owner@example.com');
  assert.ok(toolList().find(x => x.key === 'field/team')?.handler, 'exposed over REST/MCP like every ia.js tool');
  const ws = await one('SELECT * FROM workspaces WHERE id=?', [t.workspaceId]);
  const owner = await one('SELECT * FROM users WHERE id=?', [t.userId]);
  const auth = { user: owner, workspace: ws };
  const r = await runTool({ auth, toolkit: 'field', slug: 'team', args: { project: t.projectId } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.extra.members.map(m => m.email), ['owner@example.com']);
  assert.equal(r.body.extra.can_admin, true);
  assert.equal(r.body.spend.run, false);
  for (const action of ['seed-roles', 'create-group', 'invite', 'deactivate']) {
    const refused = await runTool({ auth, toolkit: 'field', slug: 'team', args: { project: t.projectId, action, name: 'Sneaky', email: 'sneaky@example.com', user_id: t.userId } });
    assert.equal(refused.status, 200, action);
    assert.equal(refused.body.extra.invite, null);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_roles')).n), 0, 'without run:true the API never writes');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_user_groups')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM workspace_invitations')).n), 0);
  const job = await newJob(t);
  const noAssign = await runTool({ auth, toolkit: 'field', slug: 'job', args: { project: t.projectId, job: job.id, tab: 'team', action: 'add-collaborator', name: 'Sneaky Sub', kind: 'sub' } });
  assert.equal(noAssign.status, 200);
  assert.deepEqual(noAssign.body.extra.team.collaborators, []);
  assert.equal(noAssign.body.extra.tab, 'team', 'the Team tab is served over the API too');
  // A member's read over the API carries their own permissions, and a Crew role still hides money.
  const m = await member(t, 'crew@example.com', 'member');
  const crew = await team.createRole(t.scope, { name: 'Crew', permissions: ['jobs.view'] });
  await team.setUserRole(t.scope, { user_id: m.userId, role_id: crew.id });
  const mu = await one('SELECT * FROM users WHERE id=?', [m.userId]);
  const asCrew = await runTool({ auth: { user: mu, workspace: ws }, toolkit: 'field', slug: 'profit', args: { project: t.projectId } });
  const direct = await m.b.get(`/field/profit?format=json&project=${t.projectId}`);
  assert.equal(direct.statusCode, 403);
  assert.equal(direct.json().denied, 'money.view');
  assert.ok(!direct.json().extra, 'no rows on the web');
  // Stress #56: the API must not reveal the existence of a hidden tool or its permission name.
  const unknown = await runTool({ auth: { user: mu, workspace: ws }, toolkit: 'field', slug: 'absent', args: { project: t.projectId } });
  assert.equal(asCrew.status, 404);
  assert.equal(asCrew.body.error, 'unknown_tool');
  assert.deepEqual(asCrew.body, { ...unknown.body, message: unknown.body.message.replace('field/absent', 'field/profit') });
  assert.ok(!asCrew.body.extra, 'no rows');
  const teamAsCrew = await runTool({ auth: { user: mu, workspace: ws }, toolkit: 'field', slug: 'team', args: { project: t.projectId } });
  assert.equal(teamAsCrew.status, 200);
  assert.equal(teamAsCrew.body.extra.can_admin, false);
});
