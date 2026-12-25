// W7 Stage 2 — Company Templates, flag-off parity (AGENT_TEMPLATES unset): the
// Agent Library behaves exactly as it lives today — no template routes mount,
// neither shell renders a templates section, and packages/hires are untouched.
// The built-in template documents still validate in code (they are data, not
// routes), but nothing can reach them through the app.
//   TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { templatesEnabled } = await import('../src/agents/templates.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  config.agentLibrary = true;
  config.agentTemplates = false;
  app = await buildApp({ logger: false });
});
after(async () => { config.agentLibrary = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const json = (res) => JSON.parse(res.body);

test('flag is off and stays off', () => {
  assert.equal(config.agentTemplates, false);
  assert.equal(templatesEnabled(), false);
});

test('no template routes exist and neither shell shows a templates section', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'tpl-off@example.com', password: 'longenough123', workspaceName: 'WS Off' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Alpha', 'alpha-off.example'])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  assert.equal((await b.get(`/api/agents/templates?project=${projectId}`)).statusCode, 404);
  assert.equal((await b.post(`/api/agents/templates/import?project=${projectId}`, { slug: 'home-services-company-v1', project_id: projectId })).statusCode, 404);
  assert.equal((await b.post(`/api/agents/templates/export?project=${projectId}`, { name: 'Nope', project_id: projectId })).statusCode, 404);
  const classic = await b.get(`/agents?project=${projectId}`);
  assert.equal(classic.statusCode, 200);
  assert.ok(!classic.body.includes('id="al-templates"'), 'Classic page has no templates section with the flag off');
  const ros = await b.get(`/ros/agents?project=${projectId}`);
  assert.equal(ros.statusCode, 200);
  assert.ok(!ros.body.includes('id="company-templates"'), 'ROS page has no templates section with the flag off');
});

test('the library itself is untouched: packages still create and list', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'tpl-off2@example.com', password: 'longenough123', workspaceName: 'WS Off 2' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Alpha', 'alpha-off2.example'])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const created = await b.post(`/api/agents/packages?project=${projectId}`, {
    name: 'Plain Agent', role: 'r',
    brief: { job: 'Do the job.', facts_rule: 'Facts only.', anti_jobs: [], voice: '' },
    tool_allowlist: [KNOWN_TOOL], credential_scope: { mode: 'none', scopes: [] },
    done_conditions: { done_when: ['done'], does_not_count: ['a draft'] },
    kill_criteria: [], flow_bindings: [],
  });
  assert.equal(created.statusCode, 201);
  const list = json(await b.get(`/api/agents/packages?project=${projectId}`)).packages;
  assert.equal(list.length, 1);
});
