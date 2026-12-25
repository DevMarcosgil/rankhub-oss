// Project context with config.seo.projectContext OFF (the default): the route is not registered, so the answer is
// the same 404 as any unknown path on main, and the MCP tool is neither listed nor callable. This file runs with
// the flag unset.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { tenant } = await import('./r13-seo.fixture.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };

test('flag off: the context route does not exist (404) for a real project of the caller', async () => {
  assert.equal(config.seo.projectContext, false, 'this file must run with SEO_PROJECT_CONTEXT unset');
  const t = await tenant(app, 'ctx-off@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const off = await app.inject({ method: 'GET', url: `/api/v1/projects/${t.projectId}/context`, headers: { authorization: `Bearer ${key}` } });
  const unknown = await app.inject({ method: 'GET', url: `/api/v1/projects/${t.projectId}/no-such-route`, headers: { authorization: `Bearer ${key}` } });
  assert.equal(off.statusCode, 404);
  assert.equal(off.statusCode, unknown.statusCode, 'same answer as any unknown path');
});

test('flag off: project_context is not listed, and a call is refused as an unknown tool', async () => {
  const t = await tenant(app, 'ctx-off-mcp@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const list = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${key}`, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
  assert.equal(list.statusCode, 200, list.body);
  const names = list.json().result.tools.map((x) => x.name);
  assert.equal(names.includes('project_context'), false);
  const call = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${key}`, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_context', arguments: { project: t.projectId } } } });
  assert.equal(call.statusCode, 200, call.body);
  assert.equal(call.json().result.isError, true);
  assert.match(call.json().result.content[0].text, /Unknown tool project_context/);
});
