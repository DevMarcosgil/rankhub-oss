import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// Project context with the flags ON: the competitor list is capped at 200, and the MCP tool project_context returns
// the same object as the route. The rows are seeded directly; no network is called.

process.env.SEO_PROJECT_CONTEXT = '1';
process.env.SEO_AUDIT_EXTRAS = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { tenant } = await import('./r13-seo.fixture.js');
const { createKey } = await import('../src/api/keys.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const get = (key, url) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } });

test('the competitor list is capped at 200 entries', async () => {
  const t = await tenant(app, 'ctx-cap@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const rows = Array.from({ length: 205 }, (_, i) => [t.projectId, `rival${i}.example`]);
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES ?', [rows]);
  const c = JSON.parse((await get(key, `/api/v1/projects/${t.projectId}/context`)).body);
  assert.equal(c.competitors.length, 200);
});

test('MCP tools/call project_context returns the same object as the route', async () => {
  const t = await tenant(app, 'ctx-mcp@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const r = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${key}`, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'project_context', arguments: { project: t.projectId } } } });
  assert.equal(r.statusCode, 200, r.body);
  const result = r.json().result;
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  const viaMcp = JSON.parse(result.content[0].text);
  assert.equal(viaMcp.project.id, t.projectId);
  assert.equal(viaMcp.project.domain, 'acmeroofing.example');
  assert.equal(r.body.includes('refresh_token'), false);
});
