// test/data-router.flag-off.db.test.js — Data Router Phase 1: with DATA_ROUTER unset (the default),
// the datarouter toolkit does not exist at all. The API answers 404 unknown_tool for its tools,
// the tool list carries no datarouter entries, and the MCP tool list has none of the router names.
// This process never sets DATA_ROUTER, so config.dataRouter is false at import time.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

delete process.env.DATA_ROUTER;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function account(email) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'router-off.example.com', name: 'Router Off Co', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  return { H: { authorization: `Bearer ${key}` }, user, project };
}

test('flag off: datarouter tools are indistinguishable from tools that do not exist', async () => {
  const a = await account('routeroff@example.com');
  for (const slug of ['competitor-ads', 'seo-state', 'aeo-check', 'local-business-search', 'business-diagnosis']) {
    const r = await app.inject({ method: 'GET', url: `/api/v1/tools/datarouter/${slug}?project=${a.project.id}`, headers: a.H });
    assert.equal(r.statusCode, 404, `${slug}: got ${r.statusCode}: ${r.body.slice(0, 160)}`);
    assert.equal(r.json().error, 'unknown_tool');
  }
  const list = await app.inject({ method: 'GET', url: '/api/v1/tools', headers: a.H });
  assert.equal(list.statusCode, 200);
  assert.ok(!list.body.includes('datarouter'), 'tool list carries no datarouter entries while the flag is off');
  const names = MCP_TOOLS.map((t) => t.name);
  for (const name of ['competitor_ads', 'seo_state', 'aeo_check', 'local_business_search', 'business_diagnosis']) {
    assert.ok(!names.includes(name), `MCP list must not include ${name} while the flag is off`);
  }
});
