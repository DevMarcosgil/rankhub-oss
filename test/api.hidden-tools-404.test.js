// test/api.hidden-tools-404.test.js — Closeout 3c #56: a tool a role may not see at all must answer the
// API with a real HTTP 404, indistinguishable from an unknown tool — never HTTP 200 with an embedded
// statusCode 403 explaining the refusal (crm/audit-log and field/export did exactly that for an API key,
// which never holds admin). The web UI keeps its friendly denial note; runTool is the API/MCP surface only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

let app;
before(async () => { assert.ok(ok, 'test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function account(email) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: 'hidden404.example.com', name: 'Hidden 404 Co', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key shown once on the settings page');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  await setWorkspaceApps(user.workspace_id, ['books', 'field', 'crm'], { source: 'owner' });
  return { H: { authorization: `Bearer ${key}` }, user, project };
}

test('permission-hidden tools answer 404 unknown_tool, exactly like a tool that does not exist', async () => {
  const a = await account('hidden404@example.com');
  const get = (url) => app.inject({ method: 'GET', url, headers: a.H });

  const unknown = await get('/api/v1/tools/crm/no-such-tool');
  assert.equal(unknown.statusCode, 404);
  assert.equal(unknown.json().error, 'unknown_tool');

  for (const [toolkit, slug] of [['crm', 'audit-log'], ['field', 'export']]) {
    const r = await get(`/api/v1/tools/${toolkit}/${slug}?project=${a.project.id}`);
    assert.equal(r.statusCode, 404, `${toolkit}/${slug} must be a real 404, got ${r.statusCode}: ${r.body.slice(0, 200)}`);
    const body = r.json();
    assert.equal(body.error, 'unknown_tool', `${toolkit}/${slug} is indistinguishable from an unknown tool`);
    assert.equal(body.message, `No tool ${toolkit}/${slug}. GET /api/v1/tools lists them.`);
    assert.ok(!('statusCode' in body) && !('denied' in body), 'no embedded refusal details leak');
    assert.doesNotMatch(r.body, /owner and admins|hidden for your role|permission/i, 'no existence or reason disclosure');
  }

  // A tool the key may see still answers normally: the 404 is only for hidden pages.
  const board = await get(`/api/v1/tools/field/board?project=${a.project.id}`);
  assert.equal(board.statusCode, 200, board.body.slice(0, 200));
});
