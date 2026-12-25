// test/books-shell.test.js — Books P1 (shell): migration 170, the books toolkit and home behind requireApp('books'),
// the three Books permissions, the Accountant preset and its invitation.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { acceptInvitation } = await import('../src/accounts.js');
const team = await import('../src/field/team.js');
const { findToolkit, appOf } = await import('../src/ia.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, { books = true } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan: 'pro' });
  if (books) await setWorkspaceApps(workspaceId, ['books'], { source: 'owner' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Book', `${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function addUser(t, role, email) {
  const id = (await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), role])).insertId;
  return { userId: id, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: id } };
}

test('migration 170: users.is_accountant exists, NOT NULL, default 0', async () => {
  const c = await one("SELECT IS_NULLABLE AS n, COLUMN_DEFAULT AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='users' AND column_name='is_accountant'");
  assert.ok(c, 'column exists');
  assert.equal(c.n, 'NO');
  assert.equal(String(c.d), '0');
});

test('the books toolkit is app books; /books opens Books Home for an entitled workspace', async () => {
  assert.equal(findToolkit('books').app, 'books');
  assert.equal(appOf('/books/home'), 'books');
  const t = await tenant('home@example.com');
  let r = await t.b.get(`/books?project=${t.projectId}`);
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, '/books/home');
  r = await t.b.get(`/books/home?project=${t.projectId}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /Books Home/);
  r = await t.b.get(`/seo/dashboard?project=${t.projectId}`);
  assert.match(r.body, /<a class="app-link[^"]*" href="\/books\/home"/, 'the switcher shows Books as a real link to Books Home');
});

test('not entitled: /books, Books Home (page and JSON), an alias route and REST are 403 app_not_enabled', async () => {
  const t = await tenant('locked@example.com', { books: false });
  for (const p of ['/books', '/books/home', '/books/journal/new', '/books/accounts/1', '/books/reports/trial-balance']) {
    const r = await t.b.get(`${p}?project=${t.projectId}`);
    assert.equal(r.statusCode, 403, p);
    assert.match(r.body, /Books is not enabled/, p);
  }
  let r = await t.b.get(`/books/home?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 403);
  assert.deepEqual(r.json(), { error: 'app_not_enabled', app: 'books', message: 'Books is not enabled for this workspace. Settings › Apps lists what is on.' });
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'k', scopes: ['read', 'run', 'write', 'publish'] });
  r = await app.inject({ method: 'GET', url: `/api/v1/tools/books/home?project=${t.projectId}`, headers: { authorization: `Bearer ${raw}` } });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(r.json().error, 'app_not_enabled');
});

test('alias routes redirect to the tool pages for an entitled workspace', async () => {
  const t = await tenant('alias@example.com');
  const cases = [['/books/journal/new', '/books/journal-new'], ['/books/journal/7', '/books/journal-entry'], ['/books/accounts/9', '/books/account'], ['/books/reports/trial-balance', '/books/trial-balance'], ['/books/reports/journal', '/books/journal-report']];
  for (const [from, to] of cases) {
    const r = await t.b.get(`${from}?project=${t.projectId}`);
    assert.equal(r.statusCode, 302, from);
    assert.ok(r.headers.location.startsWith(to), `${from} -> ${r.headers.location}`);
  }
  assert.equal((await t.b.get(`/books/reports/nope?project=${t.projectId}`)).statusCode, 404);
});

test('permissions: owner and admin hold all three; member view+edit, not close; viewer view; fallback unchanged otherwise', async () => {
  const t = await tenant('perms@example.com');
  for (const p of ['books.view', 'books.edit', 'books.close']) assert.ok(team.PERMISSIONS.includes(p), p);
  const admin = await addUser(t, 'admin', 'admin@example.com');
  const member = await addUser(t, 'member', 'member@example.com');
  const viewer = await addUser(t, 'viewer', 'viewer@example.com');
  const has = async (s) => [...await team.permissionsFor(s)].filter((p) => p.startsWith('books.')).sort();
  assert.deepEqual(await has(t.scope), ['books.close', 'books.edit', 'books.view']);
  assert.deepEqual(await has(admin.scope), ['books.close', 'books.edit', 'books.view']);
  assert.deepEqual(await has(member.scope), ['books.edit', 'books.view']);
  assert.deepEqual(await has(viewer.scope), ['books.view']);
  assert.ok((await team.permissionsFor(member.scope)).has('money.edit'), 'member keeps every non-admin field permission');
});

test('Accountant preset: inviteAccountant issues a viewer link with the Accountant role (created once); accepting sets is_accountant', async () => {
  const t = await tenant('acct-owner@example.com');
  assert.deepEqual(team.DEFAULT_ROLES.find((r) => r.name === 'Accountant').permissions, ['books.view', 'money.view', 'documents.view']);
  const inv = await team.inviteAccountant(t.scope, { email: 'cpa@example.com', name: 'Casey CPA' });
  assert.equal(inv.sent, false);
  assert.equal(inv.workspace_role, 'viewer');
  assert.equal(inv.field_role_name, 'Accountant');
  await team.inviteAccountant(t.scope, { email: 'cpa2@example.com' });
  assert.equal(Number((await one("SELECT COUNT(*) AS n FROM field_roles WHERE workspace_id=? AND name='Accountant'", [t.workspaceId])).n), 1, 'role created once');
  const token = new URL(inv.link).searchParams.get('token');
  const user = await acceptInvitation(token, { name: 'Casey CPA', password: 'longenough123' });
  assert.ok(user?.id);
  const row = await one('SELECT role, is_accountant FROM users WHERE id=?', [user.id]);
  assert.equal(row.role, 'viewer');
  assert.equal(Number(row.is_accountant), 1);
  const perms = await team.permissionsFor({ workspaceId: t.workspaceId, projectId: t.projectId, userId: user.id });
  assert.deepEqual([...perms].sort(), ['books.view', 'documents.view', 'money.view']);
});

test('Books Home without books.view is the denied note (403), not the page', async () => {
  const t = await tenant('noview@example.com');
  const u = await addUser(t, 'member', 'crew@example.com');
  const role = (await q("INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?, 'Crew only', ?)", [t.workspaceId, JSON.stringify(['jobs.view'])])).insertId;
  await q('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [t.workspaceId, u.userId, role]);
  const b = createBrowser(app, { cookie: `rh_session=${session(u.userId, t.workspaceId)}` });
  const r = await b.get(`/books/home?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().denied, 'books.view');
});
