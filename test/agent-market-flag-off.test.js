// W7 Stage 3 — Agent Market, flag-off parity (AGENT_MARKET unset, with
// AGENT_LIBRARY + AGENT_TEMPLATES on): the Agent Library behaves exactly as
// it did after Stage 2 — no market routes mount, neither shell renders a
// market section, and packages/templates are untouched.
//   TEST_DATABASE_URL=<redacted>
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { marketEnabled } = await import('../src/agents/market.js');
const { MCP_TOOLS } = await import('../src/api/mcp-tools.js');

const KNOWN_TOOL = MCP_TOOLS[0].name;
let app;
before(async () => {
  assert.ok(ok, 'test database must be available');
  config.agentLibrary = true;
  config.agentTemplates = true;
  config.agentMarket = false;
  app = await buildApp({ logger: false });
});
after(async () => { config.agentTemplates = false; config.agentLibrary = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const json = (res) => JSON.parse(res.body);

test('flag is off and stays off', () => {
  assert.equal(config.agentMarket, false);
  assert.equal(marketEnabled(), false);
});

test('no market routes exist and neither shell shows a market section', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'mkt-off@example.com', password: 'longenough123', workspaceName: 'WS Mkt Off' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Alpha', 'alpha-mktoff.example'])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  assert.equal((await b.get(`/api/agents/market/listings?project=${projectId}`)).statusCode, 404);
  assert.equal((await b.post(`/api/agents/market/listings?project=${projectId}`, { price_cents: 0 })).statusCode, 404);
  assert.equal((await b.get(`/api/agents/market/sales?project=${projectId}`)).statusCode, 404);
  const classic = await b.get(`/agents?project=${projectId}`);
  assert.equal(classic.statusCode, 200);
  assert.ok(!classic.body.includes('id="al-market"'), 'Classic page has no market section with the flag off');
  assert.ok(classic.body.includes('id="al-templates"'), 'Classic templates section (Stage 2) is untouched');
  const ros = await b.get(`/ros/agents?project=${projectId}`);
  assert.equal(ros.statusCode, 200);
  assert.ok(!ros.body.includes('id="agent-market"'), 'ROS page has no market section with the flag off');
});

test('the library and templates are untouched: packages still create, templates still export', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'mkt-off2@example.com', password: 'longenough123', workspaceName: 'WS Mkt Off 2' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Alpha', 'alpha-mktoff2.example'])).insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const created = await b.post(`/api/agents/packages?project=${projectId}`, {
    name: 'Plain Agent', role: 'r',
    brief: { job: 'Do the job.', facts_rule: 'Facts only.', anti_jobs: [], voice: '' },
    tool_allowlist: [KNOWN_TOOL], credential_scope: { mode: 'none', scopes: [] },
    done_conditions: { done_when: ['done'], does_not_count: ['a draft'] },
    kill_criteria: [], flow_bindings: [],
  });
  assert.equal(created.statusCode, 201);
  const exported = await b.post(`/api/agents/templates/export?project=${projectId}`, { name: 'Still Works', project_id: projectId });
  assert.equal(exported.statusCode, 201);
  assert.equal(json(await b.get(`/api/agents/templates?project=${projectId}`)).templates.length >= 3, true);
});
