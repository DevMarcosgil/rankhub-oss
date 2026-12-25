// test/entitlements.routes.test.js — program P1: a locked app is 403 on pages, REST and MCP; the switcher locks it;
// existing three-app workspaces see no change.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test-login';
process.env.DATAFORSEO_PASSWORD = 'test-password';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const ent = await import('../src/entitlements.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, plan = 'pro') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan });
  // Signup seeds the legacy bundle (seo, crm, field) for every non-internal plan; a 'free' tenant here stands for a
  // workspace whose CRM and Field were turned off (canceled rows), the state a locked app is in after billing.
  if (plan === 'free') await setWorkspaceApps(workspaceId, ['crm', 'field'], { status: 'canceled', source: 'legacy' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'P', `${email.split('@')[0]}.example`])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { workspaceId, userId, projectId, b };
}

test('a pro workspace keeps seo, crm and field: pages 200, Concierge and Books show as locked', async () => {
  const t = await tenant('pro@example.com');
  for (const p of ['/seo/dashboard', '/crm/contacts', '/field/board']) {
    const r = await t.b.get(`${p}?project=${t.projectId}`);
    assert.equal(r.statusCode, 200, `${p}: ${r.body.slice(0, 200)}`);
    assert.doesNotMatch(r.body, /app-link locked[^>]*>(SEO|CRM|Field)</, `${p}: none of the three is locked`);
    assert.match(r.body, /<a class="app-link locked" href="\/settings\/apps"[^>]*>Concierge/, `${p}: Concierge is built (Plan A) and not entitled: a lock to Settings › Apps`);
    assert.match(r.body, /<a class="app-link locked" href="\/settings\/apps"[^>]*>Books/, `${p}: Books is built (Books P1) and not enabled, so it is a lock`);
    assert.match(r.body, /<a class="app-link locked" href="\/settings\/apps"[^>]*>Property Management/, `${p}: Property Management is built and not enabled, so it is a lock`);
    assert.doesNotMatch(r.body, /href="\/(concierge|books|pm)\//, `${p}: no link into /concierge or /books`);
  }
});

test('a free workspace: /crm page is the locked page (403), the switcher locks CRM and Field, SEO still opens', async () => {
  const t = await tenant('free@example.com', 'free');
  let r = await t.b.get(`/crm/contacts?project=${t.projectId}`);
  assert.equal(r.statusCode, 403);
  assert.match(r.body, /CRM is not enabled/);
  assert.match(r.body, /href="\/settings\/apps"/);
  r = await t.b.get(`/crm?project=${t.projectId}`);
  assert.equal(r.statusCode, 403, 'the app entry route is gated too');
  r = await t.b.post(`/crm/contacts?project=${t.projectId}`, { action: 'create', name: 'Nope' });
  assert.equal(r.statusCode, 403, 'POST is gated before any write');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contacts')).n), 0);
  r = await t.b.get(`/seo/dashboard?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  const links = [...r.body.matchAll(/<a class="app-link([^"]*)" href="([^"]+)"[^>]*>([^<]+)</g)].map((m) => [m[3].trim(), m[1].includes('locked'), m[2]]);
  assert.deepEqual(links.find((l) => l[0] === 'CRM').slice(1), [true, '/settings/apps']);
  assert.deepEqual(links.find((l) => l[0] === 'Field').slice(1), [true, '/settings/apps']);
  assert.equal(links.find((l) => l[0] === 'SEO')[1], false);
  assert.ok(!links.some((l) => l[2].startsWith('/concierge') || l[2].startsWith('/books')), 'no link into an app that has no pages yet (review focus 5)');
});

test('a JSON page request for a locked app gets 403 JSON', async () => {
  const t = await tenant('json@example.com', 'free');
  const r = await t.b.get(`/crm/contacts?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 403);
  assert.deepEqual(r.json(), { error: 'app_not_enabled', app: 'crm', message: 'CRM is not enabled for this workspace. Settings › Apps lists what is on.' });
});

test('REST and MCP: a locked toolkit is 403 app_not_enabled and the tool never runs (review focus 4)', async () => {
  const t = await tenant('api@example.com', 'free');
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'k', scopes: ['read', 'run', 'write', 'publish'] });
  const h = { authorization: `Bearer ${raw}`, 'content-type': 'application/json' };
  let r = await app.inject({ method: 'POST', url: '/api/v1/tools/crm/contacts', headers: h, payload: JSON.stringify({ project: t.projectId }) });
  assert.equal(r.statusCode, 403, r.body);
  assert.equal(r.json().error, 'app_not_enabled'); assert.equal(r.json().app, 'crm');
  r = await app.inject({ method: 'GET', url: `/api/v1/tools/seo/dashboard?project=${t.projectId}`, headers: h });
  assert.notEqual(r.statusCode, 403, 'seo stays open on free');
  r = await app.inject({ method: 'GET', url: '/api/v1/tools', headers: h });
  assert.ok(r.json().tools.every((x) => x.toolkit !== 'crm' && x.app !== 'crm'), 'the tool list omits locked apps');
  // The /mcp call shape copied from test/api.v1.test.js mcp(): MCP_HEADERS + a JSON-RPC object payload.
  r = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${raw}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_tool', arguments: { tool: 'field/board', args: { project: t.projectId } } } } });
  const text = JSON.stringify(r.json());
  assert.match(text, /app_not_enabled/, `MCP re-enters the REST gate: ${text.slice(0, 300)}`);
});

test('an internal workspace has all six; Concierge, Books and Property Management are real links', async () => {
  const t = await tenant('int@example.com', 'internal');
  const r = await t.b.get(`/seo/dashboard?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /<a class="app-link" href="\/concierge\/home"[^>]*>Concierge/);
  assert.match(r.body, /<a class="app-link" href="\/books\/home"[^>]*>Books/);
  assert.match(r.body, /<a class="app-link" href="\/pm\/home"[^>]*>Property Management/);
});

test('/settings/apps: five cards, status per app, checkout link only from env; member sees it read-only', async () => {
  process.env.BILLING_BOOKS_CHECKOUT_URL = 'https://pay.example.com/books';
  delete process.env.BILLING_CONCIERGE_CHECKOUT_URL;
  const t = await tenant('cards@example.com', 'pro');
  await setWorkspaceApps(t.workspaceId, ['crm'], { status: 'active', source: 'billing', provider: 'stripe', subscriptionId: 'sub-test123' });
  let r = await t.b.get('/settings/apps');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /sub-test123/, 'the owner sees the subscription id');
  for (const l of ['SEO', 'CRM', 'Field', 'Concierge', 'Books', 'Property Management']) assert.match(r.body, new RegExp(`<h3[^>]*>${l}</h3>`), `${l} card`);
  assert.match(r.body, /Books[\s\S]{0,400}href="https:\/\/pay\.example\.com\/books"/, 'the env link shows on the Books card');
  assert.match(r.body, /Concierge[\s\S]{0,400}No checkout link is set/, 'an unset variable says so');
  assert.doesNotMatch(r.body, /name="toggle"/, 'a pro workspace has no toggle');
  const uid = (await q('INSERT INTO users (workspace_id, email, password_hash, role) VALUES (?,?,?,?)', [t.workspaceId, 'm@example.com', 'x', 'member'])).insertId;
  r = await createBrowser(app, { cookie: `rh_session=${session(uid, t.workspaceId)}` }).get('/settings/apps');
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /sub-test123/, 'a member never sees a subscription id'); // was /sub-/, which also matched the /field/sub-bids link
  assert.doesNotMatch(r.body, /pay\.example\.com/, 'a member never sees a checkout link');
  assert.match(r.body, /Ask the workspace owner/);
});

test('/settings/apps: an internal owner may toggle an app; anyone else is refused; an API key is refused', async () => {
  const t = await tenant('toggle@example.com', 'internal');
  let r = await t.b.post('/settings/apps', { toggle: 'books', on: '0' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 200));
  assert.equal((await ent.appRows(t.workspaceId)).find((x) => x.app === 'books').status, 'canceled');
  assert.equal((await ent.appRows(t.workspaceId)).find((x) => x.app === 'books').source, 'owner');
  r = await t.b.post('/settings/apps', { toggle: 'books', on: '1' });
  assert.equal((await ent.appRows(t.workspaceId)).find((x) => x.app === 'books').status, 'active');
  r = await t.b.post('/settings/apps', { toggle: 'payroll', on: '1' });
  assert.equal(r.statusCode, 400);
  const pro = await tenant('notint@example.com', 'pro');
  r = await pro.b.post('/settings/apps', { toggle: 'books', on: '1' });
  assert.equal(r.statusCode, 403, 'only an internal workspace toggles by hand');
  assert.ok(!(await ent.appRows(pro.workspaceId)).some((x) => x.app === 'books'));
  const { raw } = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'k', scopes: ['read', 'run', 'write', 'publish'] });
  r = await app.inject({ method: 'POST', url: '/api/v1/actions/settings/apps', headers: { authorization: `Bearer ${raw}`, 'content-type': 'application/json' }, payload: JSON.stringify({ toggle: 'books', on: '0' }) });
  assert.equal(r.statusCode, 403, 'a key never changes entitlements');
  assert.equal((await ent.appRows(t.workspaceId)).find((x) => x.app === 'books').status, 'active');
});
