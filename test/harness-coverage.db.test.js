// Harness coverage (2026-12-19): the two surfaces this lane adds — the owner scorecard
// read (GET /api/v1/projects/:id/scorecard) and the Flows list/read/draft routes — proven
// against a real database: owner gate, workspace scoping, draft-never-activates, and the
// MCP tools riding the same routes (confirm gate included).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.RANKHUB_FLOWS = '1';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, getPool } = await import('../src/db.js');
const { resetRateLimits } = await import('../src/api/keys.js');
const { createFlowStore } = await import('../src/flows/flow-store.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

async function account(email, domain) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain, name: 'P', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'key minted');
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  await q('UPDATE api_keys SET rate_per_min = 1000 WHERE workspace_id = ?', [user.workspace_id]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 1', [user.workspace_id]);
  return { key, H: { authorization: `Bearer ${key}` }, user, project };
}
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
async function mcp(H, name, args = {}) {
  const res = await app.inject({ method: 'POST', url: '/mcp', headers: { ...H, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } } });
  const r = res.json().result;
  return { isError: !!r.isError, body: JSON.parse(r.content[0].text) };
}
const get = (H, url) => app.inject({ method: 'GET', url, headers: H });
const post = (H, url, payload) => app.inject({ method: 'POST', url, headers: H, payload });

test('scorecard: owner key reads it, member key is refused, foreign project is 404, no key is 401', async () => {
  const a = await account('cov-owner@example.com', 'cov-owner.example.com');
  const b = await account('cov-member@example.com', 'cov-member.example.com');

  assert.equal((await get({}, `/api/v1/projects/${a.project.id}/scorecard`)).statusCode, 401);

  const mine = await get(a.H, `/api/v1/projects/${a.project.id}/scorecard`);
  assert.equal(mine.statusCode, 200, mine.body);
  const body = mine.json();
  assert.ok(Array.isArray(body.scorecard.metrics) && body.scorecard.metrics.length > 0, 'scorecard carries its measures');
  assert.ok(Array.isArray(body.scorecard.attention), 'scorecard carries the attention list');

  const foreign = await get(a.H, `/api/v1/projects/${b.project.id}/scorecard`);
  assert.equal(foreign.statusCode, 404, 'a project in another workspace is not found, not leaked');

  // Move B's user + key into A's workspace as a member: the owner gate must refuse.
  await q('UPDATE users SET workspace_id = ?, role = ? WHERE id = ?', [a.user.workspace_id, 'member', b.user.id]);
  await q('UPDATE api_keys SET workspace_id = ? WHERE workspace_id = ?', [a.user.workspace_id, b.user.workspace_id]);
  const member = await get(b.H, `/api/v1/projects/${a.project.id}/scorecard`);
  assert.equal(member.statusCode, 403, member.body);
  assert.equal(member.json().error, 'owner_required');

  const viaMcp = await mcp(a.H, 'owner_scorecard', { project: a.project.id });
  assert.equal(viaMcp.isError, false, JSON.stringify(viaMcp.body).slice(0, 200));
  assert.ok(viaMcp.body.scorecard, 'the MCP tool returns the scorecard');
});

test('flows: list/read/draft round-trip, draft never changes status, scoping holds, MCP confirm gate holds', async () => {
  const a = await account('cov-flows@example.com', 'cov-flows.example.com');
  const b = await account('cov-other@example.com', 'cov-other.example.com');
  const store = createFlowStore({ pool: getPool() });
  const scope = { workspaceId: a.user.workspace_id, projectId: a.project.id, userId: a.user.id };
  const { workflow } = await store.createWorkflow(scope, { name: 'ZZ Coverage Flow', graph: { nodes: [{ id: 'n1' }], connections: {} } });
  assert.equal(workflow.status, 'draft');

  const list = await get(a.H, `/api/v1/projects/${a.project.id}/flows`);
  assert.equal(list.statusCode, 200, list.body);
  const listed = list.json().flows;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].name, 'ZZ Coverage Flow');
  assert.equal(listed[0].graph, undefined, 'the list does not carry graphs');

  const one1 = await get(a.H, `/api/v1/projects/${a.project.id}/flows/${workflow.id}`);
  assert.equal(one1.statusCode, 200);
  assert.deepEqual(one1.json().flow.graph, { nodes: [{ id: 'n1' }], connections: {} });

  const renamed = await post(a.H, `/api/v1/projects/${a.project.id}/flows/${workflow.id}/draft`, { name: 'ZZ Renamed' });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(renamed.json().flow.name, 'ZZ Renamed');
  assert.equal(renamed.json().flow.status, 'draft', 'a draft save never activates the flow');

  const statusOnly = await post(a.H, `/api/v1/projects/${a.project.id}/flows/${workflow.id}/draft`, { status: 'active' });
  assert.equal(statusOnly.statusCode, 400, 'status is not a draft field — publishing stays an owner UI action');

  assert.equal((await get(b.H, `/api/v1/projects/${a.project.id}/flows`)).statusCode, 404);
  assert.equal((await get(a.H, `/api/v1/projects/${a.project.id}/flows/999999`)).statusCode, 404);

  const viaMcp = await mcp(a.H, 'flows_list', { project: a.project.id });
  assert.equal(viaMcp.isError, false);
  assert.equal(viaMcp.body.flows[0].name, 'ZZ Renamed');

  const refused = await mcp(a.H, 'flows_save_draft', { project: a.project.id, flow_id: workflow.id, name: 'Nope' });
  assert.equal(refused.isError, true, 'MCP draft save without confirm=true is refused before any REST call');
  const after1 = await store.getWorkflow(scope, workflow.id);
  assert.equal(after1.name, 'ZZ Renamed', 'the refused call changed nothing');

  const saved = await mcp(a.H, 'flows_save_draft', { project: a.project.id, flow_id: workflow.id, confirm: true, name: 'ZZ Final' });
  assert.equal(saved.isError, false, JSON.stringify(saved.body).slice(0, 200));
  assert.equal(saved.body.flow.name, 'ZZ Final');
  assert.equal(saved.body.flow.status, 'draft');
});
