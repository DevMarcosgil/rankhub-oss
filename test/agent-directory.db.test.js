// G-04 (Dec 27, 2026): agent-directory listings, flag ON — the directory
// package is served as anonymous-readable documents and the /directories
// status page renders with honest states. Run with its own database
// (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.AGENT_DIRECTORY = '1';
const { ensureTestDb, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');

let app, browser;
before(async () => {
  assert.equal(config.agentDirectory, true, 'flag must be on in this process');
  app = await buildApp({ logger: false });
  browser = createBrowser(app);
});
after(async () => { await app?.close(); await closePool(); });

test('GET /.well-known/agent-directory.json serves the full package with a passing validation', async () => {
  const res = await browser.get('/.well-known/agent-directory.json');
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const pkg = JSON.parse(res.body);
  assert.equal(pkg.name, 'RankHub');
  assert.equal(pkg.validation.ok, true, `validation problems: ${pkg.validation.problems.join('; ')}`);
  assert.deepEqual(pkg.validation.problems, []);
  for (const id of ['chatgpt', 'claude', 'copilot']) {
    assert.equal(pkg.listings[id].submission.state, 'package-ready', `${id} state is honest`);
    assert.ok(pkg.listings[id].privacyPolicyUrl.endsWith('/privacy'), `${id} privacy URL`);
  }
  assert.equal(pkg.mcp.endpoint, `${config.appUrl}/mcp`);
});

test('GET /.well-known/mcp/server-card.json serves the MCP server card', async () => {
  const res = await browser.get('/.well-known/mcp/server-card.json');
  assert.equal(res.statusCode, 200, `got ${res.statusCode}`);
  const card = JSON.parse(res.body);
  assert.equal(card.serverInfo.name, 'rankhub');
  assert.equal(card.transport.endpoint, `${config.appUrl}/mcp`);
  assert.deepEqual(card.authentication.schemes.map((s) => s.type), ['oauth2', 'apiKey']);
});

test('GET /copilot-manifest.json and /copilot-plugin.json serve the Copilot package pair', async () => {
  const m = await browser.get('/copilot-manifest.json');
  assert.equal(m.statusCode, 200, `manifest got ${m.statusCode}`);
  const manifest = JSON.parse(m.body);
  assert.equal(manifest.name.short, 'RankHub');
  assert.equal(manifest.copilotAgents.declarativeAgents[0].actions[0].url, `${config.appUrl}/copilot-plugin.json`);
  const p = await browser.get('/copilot-plugin.json');
  assert.equal(p.statusCode, 200, `plugin got ${p.statusCode}`);
  const plugin = JSON.parse(p.body);
  assert.equal(plugin.runtimes[0].spec.url, `${config.appUrl}/api/v1/openapi.json`);
});

test('GET /directories is public and states package-ready, never listed', async () => {
  const res = await browser.get('/directories');
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  assert.match(res.body, /RankHub in the AI directories/);
  assert.match(res.body, /ChatGPT Apps/);
  assert.match(res.body, /Claude Connectors/);
  assert.match(res.body, /Microsoft Copilot/);
  assert.match(res.body, /Package check: passed/);
  assert.ok(!/now listed|listed in the directory/i.test(res.body), 'the page never claims a listing exists');
});
