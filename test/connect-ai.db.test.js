// G-24 (Dec 27, 2026): the public /connect-ai page renders for a signed-out
// visitor with the real per-client configs, and a per-agent key template
// chosen on the Classic key screen mints a key carrying the template's
// scopes, default name and agent label — through the existing owner flow,
// nothing new. Run with its own database (repo AGENTS.md rule 12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_KEYS = '1';
const { ensureTestDb, resetTables, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { parseKeyScopes } = await import('../src/api/keys.js');

let app, browser, workspaceId;
const EMAIL = 'g24-owner@example.com';
const PASSWORD = 'temporary1!test';

before(async () => {
  await resetTables();
  ({ workspaceId } = await createWorkspaceWithOwner({ email: EMAIL, password: PASSWORD, workspaceName: 'G24 Co', plan: 'internal' }));
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'G24 Roofing', 'g24.example']);
  app = await buildApp({ logger: false });
  browser = createBrowser(app);
});
after(async () => { await app?.close(); await closePool(); });

test('GET /connect-ai is public and carries the templates, the client configs and the brief', async () => {
  const res = await browser.get('/connect-ai');
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const html = res.body;
  assert.match(html, /Connect your AI/);
  assert.match(html, /AI Analyst — read-only/);
  assert.match(html, /AI Operator — read \+ run/);
  assert.match(html, /Cherry Studio/);
  assert.match(html, /Cline/);
  assert.match(html, /PASTE_YOUR_RANKHUB_KEY/);
  assert.match(html, /\/mcp/);
  assert.match(html, /\/api\/v1\/me/, 'the paste-brief fallback is on the page');
  assert.ok(!/rh_[A-Za-z0-9_-]{16,}/.test(html), 'the public page never prints a real-looking key');
});

test('template mint: preset=operator with blank name/label mints the template key', async () => {
  const login = await browser.post('/login', { email: EMAIL, password: PASSWORD });
  assert.ok([200, 302, 303].includes(login.statusCode), `login got ${login.statusCode}`);
  const res = await browser.post('/settings/api-keys', { preset: 'operator', scopes: 'read', expires_days: '90' });
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const row = await one('SELECT * FROM api_keys WHERE workspace_id = ? ORDER BY id DESC LIMIT 1', [workspaceId]);
  assert.ok(row, 'key row stored');
  assert.equal(row.name, 'AI Operator', 'template prefills the key name');
  const parsed = parseKeyScopes(row.scopes);
  assert.deepEqual(parsed.capabilities, ['read', 'run'], 'template scopes replace the form scopes');
  assert.equal(parsed.label, 'AI operator', 'template prefills the agent label');
});

test('template mint: an explicit name and label from the owner win over the template', async () => {
  const res = await browser.post('/settings/api-keys', { preset: 'operator', name: 'DeepSeek scout', agent_label: 'DeepSeek (owner-named)', scopes: 'read', expires_days: '90' });
  assert.equal(res.statusCode, 200, `got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  const row = await one('SELECT * FROM api_keys WHERE workspace_id = ? ORDER BY id DESC LIMIT 1', [workspaceId]);
  assert.equal(row.name, 'DeepSeek scout');
  assert.equal(parseKeyScopes(row.scopes).label, 'DeepSeek (owner-named)');
  assert.deepEqual(parseKeyScopes(row.scopes).capabilities, ['read', 'run']);
});

test('template mint: the analyst template is the read-only preset under its new name', async () => {
  const res = await browser.post('/settings/api-keys', { preset: 'analyst', scopes: 'read', expires_days: '30' });
  assert.equal(res.statusCode, 200, `got ${res.statusCode}`);
  const row = await one('SELECT * FROM api_keys WHERE workspace_id = ? ORDER BY id DESC LIMIT 1', [workspaceId]);
  assert.equal(row.name, 'AI Analyst (read-only)');
  assert.deepEqual(parseKeyScopes(row.scopes).capabilities, ['read']);
});
