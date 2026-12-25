// test/data-router.flag-on.db.test.js — Data Router Phase 1: with DATA_ROUTER=1 (set below before
// any app import, so config.dataRouter is true in this process), the datarouter toolkit exists:
// its tools are listed, the MCP names appear, and a read without run=true stops at the spend gate
// (cached-only DataForSEO client, empty cache -> needs_run -> spend_gate with the blocked call
// listed). No live upstream is ever reached in this suite.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATA_ROUTER = '1';
const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function account(email) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'router-on.example.com', name: 'Router On Co', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await setWorkspaceApps(user.workspace_id, ['seo', 'crm', 'field', 'books'], { source: 'owner' });
  return { H: { authorization: `Bearer ${key}` }, user, project };
}

test('flag on: the five datarouter tools are listed and MCP names exist', async () => {
  const a = await account('routeron@example.com');
  const list = await app.inject({ method: 'GET', url: '/api/v1/tools', headers: a.H });
  assert.equal(list.statusCode, 200);
  const tools = list.json().tools || list.json();
  const keys = (Array.isArray(tools) ? tools : []).map((t) => t.key);
  for (const slug of ['competitor-ads', 'seo-state', 'aeo-check', 'local-business-search', 'business-diagnosis']) {
    assert.ok(keys.includes(`datarouter/${slug}`), `datarouter/${slug} listed; got ${keys.filter((k) => k.startsWith('datarouter')).join(',') || 'none'}`);
  }
  const names = MCP_TOOLS.map((t) => t.name);
  for (const name of ['competitor_ads', 'seo_state', 'aeo_check', 'local_business_search', 'business_diagnosis']) {
    assert.ok(names.includes(name), `MCP list includes ${name}`);
  }
});

test('flag on: a read without run=true stops at the spend gate and spends nothing', async () => {
  const a = await account('routergate@example.com');
  const r = await app.inject({ method: 'GET', url: `/api/v1/tools/datarouter/seo-state?project=${a.project.id}`, headers: a.H });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200));
  const body = r.json();
  assert.equal(body.state, 'spend_gate', JSON.stringify(body).slice(0, 300));
  assert.ok(Array.isArray(body.spend?.blocked) && body.spend.blocked.length >= 1, 'the refused paid call is listed');
  assert.equal(body.spend.blocked[0].endpoint, 'dataforseo_labs/google/ranked_keywords/live');
});
