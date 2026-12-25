import { grantTestApps } from './helpers.js';
// test/crm.redirects-api.test.js - GHL-726 (partial): the URL redirect list through MCP (crm_redirects, read only) and a
// redirect changed by its id. Saving stays in the app: save-redirect is owner or admin only and an API key never holds admin.
// Covers change by redirect_id, the unique source path, and tenant isolation (another project of the same workspace and
// another workspace cannot list or change a redirect). Needs MariaDB. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const sites = await import('../src/crm/sites.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
let seq = 0;
async function account() {
  seq += 1;
  const email = `redirect-api${seq}@example.com`;
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: `Rae ${seq}`, workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await grantTestApps(user.workspace_id, ['crm']);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  const other = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [user.workspace_id, 'Sister site', 'mgr-redirect.example'])).insertId);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  const H = { authorization: `Bearer ${key}` };
  const mcp = async (name, args = {}) => {
    const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
    const r = res.json().result;
    return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
  };
  const scope = (projectId) => ({ workspaceId: user.workspace_id, projectId, userId: user.id });
  return { user, project: project.id, other, mcp, scope, auth: H.authorization };
}
const rows = (projectId) => q('SELECT id, source_path, target_url, status_code FROM crm_redirects WHERE project_id=? ORDER BY id', [projectId]);

test('the redirect list reads through MCP in its own project, and there is no save tool for an API key', async () => {
  const a = await account();
  await sites.saveRedirect(a.scope(a.project), { source_path: '/old-roof', target_url: '/roof-repair', status_code: 301 });
  const saved = await rows(a.project);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status_code, 301);

  const listed = await a.mcp('crm_redirects', { project: a.project });
  assert.equal(listed.isError, false, JSON.stringify(listed.body).slice(-300));
  assert.deepEqual(listed.body.extra.rows.map((r) => r.source_path), ['/old-roof']);
  const sister = await a.mcp('crm_redirects', { project: a.other });
  assert.deepEqual(sister.body.extra.rows, [], 'the other project of the workspace sees none of it');

  // The page button is owner or admin only, and a key never holds admin: pressing it through the API changes nothing.
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...MCP_HEADERS, authorization: a.auth }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_tool', arguments: { tool: 'crm/url-redirects', run: true, confirm: true, args: { project: a.project, action: 'save-redirect', params: { source_path: '/by-key', target_url: '/roof-repair' } } } } } });
  assert.equal(res.json().result.isError, true, 'a key cannot press save-redirect');
  assert.equal((await rows(a.project)).length, 1, 'nothing was saved by the key');
});

test('a redirect is changed by redirect_id; the source path stays unique', async () => {
  const a = await account();
  const roof = await sites.saveRedirect(a.scope(a.project), { source_path: '/old-roof', target_url: '/roof-repair' });
  const gutters = await sites.saveRedirect(a.scope(a.project), { source_path: '/old-gutters', target_url: '/gutters' });
  assert.ok(roof.id && gutters.id);

  await sites.saveRedirect(a.scope(a.project), { redirect_id: roof.id, source_path: '/old-roof', target_url: '/roofing/repair', status_code: 302 });
  const after1 = (await rows(a.project)).find((r) => Number(r.id) === Number(roof.id));
  assert.equal(after1.target_url, '/roofing/repair');
  assert.equal(after1.status_code, 302);

  await assert.rejects(() => sites.saveRedirect(a.scope(a.project), { redirect_id: roof.id, source_path: '/old-gutters', target_url: '/roof-repair' }), (e) => e.crm && e.statusCode === 409, 'a second redirect from the same page is refused');
  assert.equal((await rows(a.project)).find((r) => Number(r.id) === Number(gutters.id)).target_url, '/gutters', 'the other redirect is unchanged');
});

test('a redirect cannot be changed from another project or workspace, and the other workspace lists none of it', async () => {
  const a = await account();
  const b = await account();
  const theirs = await sites.saveRedirect(a.scope(a.project), { source_path: '/old-roof', target_url: '/roof-repair' });

  await assert.rejects(() => sites.saveRedirect(a.scope(a.other), { redirect_id: theirs.id, source_path: '/old-roof', target_url: '/hijacked' }), (e) => e.crm && e.statusCode === 404, 'same workspace, other project: refused');
  await assert.rejects(() => sites.saveRedirect(b.scope(b.project), { redirect_id: theirs.id, source_path: '/old-roof', target_url: '/hijacked' }), (e) => e.crm && e.statusCode === 404, 'other workspace: refused');
  const otherWorkspaceList = await b.mcp('crm_redirects', { project: b.project });
  assert.deepEqual(otherWorkspaceList.body.extra.rows, [], 'other workspace lists none of it');

  const still = (await rows(a.project))[0];
  assert.equal(still.target_url, '/roof-repair');
  assert.equal((await rows(a.other)).length, 0);
  assert.equal((await rows(b.project)).length, 0);
});
