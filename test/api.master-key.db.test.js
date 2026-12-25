// Settings > API & MCP + the owner MASTER key (migration 840, 2026-12-15).
// Part A regression (app level): a valid key authenticates, a revoked one does not — the
// verticalagent.app 401 was NOT an app bug (see the branch report); these tests pin the app's
// side of that contract. Part C: one master key per owner, full scopes, acting in any workspace
// the owner owns (workspace_members role='owner'), selected with the x-rankhub-workspace header
// or ?workspace=, defaulting to the key's home workspace — and NEVER in a workspace owned by
// somebody else (the External User isolation rule). Part B: the API & MCP settings area renders in
// Classic (/settings/api-keys) and ROS (/ros/settings/api-mcp); only an owner session sees the
// master-key controls.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, q, closePool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

// A signed-up owner with one project and a browser session.
async function account(email, domain) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain, name: domain, location_code: '2840' });
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  return { browser, user, project, ws: user.workspace_id };
}

async function mintMaster(browser, fields = {}) {
  const res = await browser.post('/settings/api-keys/master', { name: 'Master key', ...fields });
  const key = (res.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const row = key ? await one('SELECT * FROM api_keys WHERE prefix = ?', [key.slice(0, 10)]) : null;
  return { res, key, row, H: key ? { authorization: `Bearer ${key}` } : null };
}

async function mintNormal(browser, fields = {}) {
  const res = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90', ...fields });
  const key = (res.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  return { res, key, H: key ? { authorization: `Bearer ${key}` } : null };
}

// A second workspace the SAME owner owns (membership row), with its own project.
async function secondWorkspace(ownerUser, name, domain) {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, ?)', [name, `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Math.floor(Math.random() * 1e6)}`, 'free']);
  await q('INSERT INTO workspace_members (user_id, workspace_id, role) VALUES (?, ?, ?)', [ownerUser.id, ws.insertId, 'owner']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [ws.insertId, domain, domain]);
  return { id: Number(ws.insertId), projectId: Number(p.insertId) };
}

test('Part A regression: a valid key authenticates; a revoked key is refused', async () => {
  const a = await account('parta@example.com', 'parta.example.com');
  const { key, H } = await mintNormal(a.browser);
  assert.ok(key);
  const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: H });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().workspace.id, a.ws);
  const row = await one('SELECT id FROM api_keys WHERE prefix = ?', [key.slice(0, 10)]);
  await q('UPDATE api_keys SET revoked_at = NOW() WHERE id = ?', [row.id]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: H })).statusCode, 401);
});

test('master key: created by the owner from Settings, shown once, full scopes, flagged master', async () => {
  const a = await account('master1@example.com', 'master1.example.com');
  const { res, key, row } = await mintMaster(a.browser);
  assert.equal(res.statusCode, 200);
  assert.ok(key, 'raw master key shown once on the settings page');
  assert.equal(Number(row.is_master), 1);
  assert.deepEqual(typeof row.scopes === 'string' ? JSON.parse(row.scopes) : row.scopes, ['read', 'run', 'write', 'publish']);
  assert.equal(row.expires_at, null, 'master key has no expiry by default (revocation is the lifecycle)');
  const me = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${key}` } });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().key.master, true);
  assert.equal(me.json().workspace.id, a.ws, 'defaults to the home workspace');
});

test('master key reaches a second owned workspace by header or query, and lists owned workspaces', async () => {
  const a = await account('master2@example.com', 'master2.example.com');
  const ws2 = await secondWorkspace(a.user, 'Second Co', 'second.example.com');
  const { H } = await mintMaster(a.browser);
  const byHeader = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { ...H, 'x-rankhub-workspace': String(ws2.id) } });
  assert.equal(byHeader.statusCode, 200, byHeader.body);
  assert.equal(byHeader.json().workspace.id, ws2.id);
  assert.equal(byHeader.json().user.role, 'owner');
  const byQuery = await app.inject({ method: 'GET', url: `/api/v1/me?workspace=${ws2.id}`, headers: H });
  assert.equal(byQuery.json().workspace.id, ws2.id);
  const projects = await app.inject({ method: 'GET', url: '/api/v1/projects', headers: { ...H, 'x-rankhub-workspace': String(ws2.id) } });
  assert.deepEqual(projects.json().projects.map((p) => p.id), [ws2.projectId], 'sees only the target workspace projects');
  const list = await app.inject({ method: 'GET', url: '/api/v1/workspaces', headers: H });
  assert.deepEqual(list.json().workspaces.map((w) => w.id).sort(), [a.ws, ws2.id].sort(), 'master key lists every owned workspace');
});

test('ISOLATION: a master key never reaches a workspace owned by somebody else', async () => {
  const a = await account('master3@example.com', 'master3.example.com');
  const extuser = await account('extuser@example.com', 'extuser.example.com');
  const { H } = await mintMaster(a.browser);
  for (const headers of [
    { ...H, 'x-rankhub-workspace': String(extuser.ws) },
    { ...H, 'x-rankhub-workspace': 'extuser' },
  ]) {
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers })).statusCode, 401, 'foreign workspace id/slug refused');
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/projects', headers })).statusCode, 401, 'no foreign project data');
  }
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/me?workspace=${extuser.ws}`, headers: H })).statusCode, 401);
  const list = await app.inject({ method: 'GET', url: '/api/v1/workspaces', headers: H });
  assert.deepEqual(list.json().workspaces.map((w) => w.id), [a.ws], 'foreign workspace is not even listed');
  // And the reverse: the other owner's master key cannot reach back.
  const g = await mintMaster(extuser.browser);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: { ...g.H, 'x-rankhub-workspace': String(a.ws) } })).statusCode, 401);
});

test('rotating the master key revokes the previous one; exactly one active master per owner', async () => {
  const a = await account('master4@example.com', 'master4.example.com');
  const first = await mintMaster(a.browser);
  const second = await mintMaster(a.browser, { name: 'Master key v2' });
  assert.notEqual(first.key, second.key);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: first.H })).statusCode, 401, 'old master stops working');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: second.H })).statusCode, 200);
  const active = await q('SELECT id FROM api_keys WHERE created_by = ? AND is_master = 1 AND revoked_at IS NULL', [a.user.id]);
  assert.equal(active.length, 1);
});

test('only an owner session can create a master key — not a member, not an API key', async () => {
  const a = await account('master5@example.com', 'master5.example.com');
  const m = await q("INSERT INTO users (workspace_id, email, name, role, password_hash) VALUES (?, 'member5@example.com', 'Member', 'member', 'x')", [a.ws]);
  const memberCookie = 'rh_session=' + signSession({ uid: Number(m.insertId), wid: a.ws, sv: 0, exp: Date.now() + 3600000 });
  const memberBrowser = createBrowser(app, { cookie: memberCookie });
  const asMember = await memberBrowser.post('/settings/api-keys/master', { name: 'nope' });
  assert.equal(asMember.statusCode, 403);
  const { H } = await mintNormal(a.browser);
  const asKey = await app.inject({ method: 'POST', url: '/settings/api-keys/master', headers: H, payload: { name: 'nope' } });
  assert.equal(asKey.statusCode, 401, 'an API key cannot mint keys (keys authenticate on /api and /mcp only, never on settings posts)');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM api_keys WHERE is_master = 1')).n), 0);
});

test('master key works over MCP into the second owned workspace, and not into a foreign one', async () => {
  const a = await account('master6@example.com', 'master6.example.com');
  const ws2 = await secondWorkspace(a.user, 'MCP Co', 'mcp-second.example.com');
  const extuser = await account('extuser6@example.com', 'extuser6.example.com');
  const { H } = await mintMaster(a.browser);
  const list = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS, 'x-rankhub-workspace': String(ws2.id) }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  assert.equal(list.statusCode, 200, list.body.slice(0, 200));
  assert.ok(list.json().result.tools.length > 0);
  const call = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS, 'x-rankhub-workspace': String(ws2.id) }, payload: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_projects', arguments: {} } } });
  assert.equal(call.statusCode, 200, call.body.slice(0, 200));
  assert.ok(JSON.stringify(call.json()).includes('mcp-second.example.com'), 'MCP call answers with the target workspace projects');
  assert.ok(!JSON.stringify(call.json()).includes('master6.example.com'), 'and not the home workspace projects');
  const foreign = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS, 'x-rankhub-workspace': String(extuser.ws) }, payload: { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} } });
  assert.equal(foreign.statusCode, 401, 'MCP refuses a foreign workspace too');
});

test('Settings > API & MCP renders in Classic (owner sees master controls; a non-owner does not)', async () => {
  const a = await account('master7@example.com', 'master7.example.com');
  const page = await a.browser.get('/settings/api-keys');
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /API &amp; MCP|API & MCP/, 'the settings section is labeled API & MCP');
  assert.match(page.body, /Master key/);
  assert.match(page.body, /\/settings\/api-keys\/master/, 'owner sees the master create form');
  assert.match(page.body, /\/mcp/, 'the MCP endpoint is shown');
  // An admin session can open Settings (the standing /settings gate is the 'admin' permission)
  // but is not the owner: the page renders WITHOUT the master-key panel or its form.
  const adm = await q("INSERT INTO users (workspace_id, email, name, role, password_hash) VALUES (?, 'admin7@example.com', 'Admin', 'admin', 'x')", [a.ws]);
  const adminCookie = 'rh_session=' + signSession({ uid: Number(adm.insertId), wid: a.ws, sv: 0, exp: Date.now() + 3600000 });
  const adminPage = await createBrowser(app, { cookie: adminCookie }).get('/settings/api-keys');
  assert.equal(adminPage.statusCode, 200, 'an admin session can open the settings page');
  assert.doesNotMatch(adminPage.body, /\/settings\/api-keys\/master/, 'a non-owner never sees master-key controls');
  assert.doesNotMatch(adminPage.body, /Master key/, 'a non-owner never sees the master panel');
  // A plain member is refused by the standing settings gate, like every other settings page.
  const m = await q("INSERT INTO users (workspace_id, email, name, role, password_hash) VALUES (?, 'member7@example.com', 'Member', 'member', 'x')", [a.ws]);
  const memberCookie = 'rh_session=' + signSession({ uid: Number(m.insertId), wid: a.ws, sv: 0, exp: Date.now() + 3600000 });
  const memberPage = await createBrowser(app, { cookie: memberCookie }).get('/settings/api-keys');
  assert.equal(memberPage.statusCode, 403, 'members are refused by the standing /settings admin gate');
});

test('Settings > API & MCP renders in ROS with the same panels', async () => {
  // The ROS policy layer requires the 'field' app; the agency plan carries it (as in pros-profiles).
  const { createWorkspaceWithOwner } = await import('../src/auth.js');
  const a = await createWorkspaceWithOwner({ name: 'M Eight', email: 'master8@example.com', password: 'owner-secret-123', workspaceName: 'Master Eight', plan: 'agency' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Master Eight', 'master8.example.com']);
  const cookie = 'rh_session=' + signSession({ uid: a.userId, wid: a.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const res = await app.inject({ method: 'GET', url: `/ros/settings/api-mcp?project=${Number(p.insertId)}`, headers: { cookie } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  assert.match(res.body, /API &amp; MCP|API & MCP/);
  assert.match(res.body, /Master key/);
  assert.match(res.body, /\/mcp/);
});
