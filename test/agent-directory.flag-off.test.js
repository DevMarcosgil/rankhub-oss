// G-04 (Dec 27, 2026): agent-directory listings, flag OFF — AGENT_DIRECTORY
// unset, so the routes are never registered and the paths are not public:
// exactly the main-branch behavior. Run with its own database
// (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.AGENT_DIRECTORY;
const { ensureTestDb, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { isPublicPath } = await import('../src/security.js');

let app, browser;
before(async () => {
  assert.equal(config.agentDirectory, false, 'flag must start off in this process');
  app = await buildApp({ logger: false });
  browser = createBrowser(app);
});
after(async () => { await app?.close(); await closePool(); });

test('flag off: the directory documents do not exist', async () => {
  for (const path of ['/.well-known/agent-directory.json', '/.well-known/mcp/server-card.json', '/copilot-manifest.json', '/copilot-plugin.json']) {
    const res = await browser.get(path);
    assert.notEqual(res.statusCode, 200, `${path} must not serve with the flag off (got ${res.statusCode})`);
  }
});

test('flag off: none of the G-04 paths are public', () => {
  for (const path of ['/directories', '/.well-known/agent-directory.json', '/.well-known/mcp/server-card.json', '/copilot-manifest.json', '/copilot-plugin.json']) {
    assert.equal(isPublicPath(path), false, `${path} must not be public with the flag off`);
  }
});

test('flag off: the G-02 discovery documents are untouched', async () => {
  const res = await browser.get('/.well-known/oauth-protected-resource');
  assert.equal(res.statusCode, 200, 'the OAuth PRM document still serves — G-04 changed nothing there');
});
