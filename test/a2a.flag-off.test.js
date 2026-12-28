// G-03 (Dec 28, 2026): A2A delegation surface, flag OFF — A2A unset, so
// the routes are never registered and the paths are not public: exactly
// the main-branch behavior. The per-project /pros/<domain>/agent.json
// card (SEO_FIELD_2029, a different surface) is untouched. Run with its
// own database (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.A2A;
const { ensureTestDb, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { isPublicPath } = await import('../src/security.js');

let app, browser;
before(async () => {
  assert.equal(config.a2a, false, 'flag must start off in this process');
  app = await buildApp({ logger: false });
  browser = createBrowser(app);
});
after(async () => { await app?.close(); await closePool(); });

test('flag off: the agent card and status page do not exist', async () => {
  for (const path of ['/.well-known/agent-card.json', '/a2a-agent']) {
    const res = await browser.get(path);
    assert.notEqual(res.statusCode, 200, `${path} must not serve with the flag off (got ${res.statusCode})`);
  }
  const rpc = await app.inject({
    method: 'POST', url: '/a2a',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tasks/list', params: {} },
  });
  assert.notEqual(rpc.statusCode, 200, `/a2a must not answer with the flag off (got ${rpc.statusCode})`);
});

test('flag off: none of the G-03 paths are public', () => {
  for (const path of ['/.well-known/agent-card.json', '/a2a-agent', '/a2a']) {
    assert.equal(isPublicPath(path), false, `${path} must not be public with the flag off`);
  }
});

test('flag off: the G-04 directory documents and G-02 discovery are untouched', async () => {
  const res = await browser.get('/.well-known/oauth-protected-resource');
  assert.equal(res.statusCode, 200, 'the OAuth PRM document still serves — G-03 changed nothing there');
});
