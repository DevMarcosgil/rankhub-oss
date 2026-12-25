// Project context for agents (GET /api/v1/projects/:id/context), with config.seo.projectContext ON.
// Checks the shape, that no credential or connector value leaves the server, and tenant isolation: another
// workspace gets 404, and a second project in the same workspace never leaks its keywords or competitors.
// The Google connection is seeded with a fake refresh token; no network is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.SEO_PROJECT_CONTEXT = '1';
process.env.GOOGLE_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { tenant } = await import('./r13-seo.fixture.js');
const { createKey } = await import('../src/api/keys.js');
const { seal } = await import('../src/vault.js');

const SECRET = 'fixture-refresh-token-0001';
let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

const get = (key, url) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${key}` } });

async function seedProject(t) {
  await q('UPDATE projects SET settings = ? WHERE id = ?', [JSON.stringify({ service_areas: { cities: ['Berea KY'], zips: ['40475'] } }), t.projectId]);
  await q('INSERT INTO keywords (project_id, keyword) VALUES (?, ?)', [t.projectId, 'roof repair richmond']);
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, ?)', [t.projectId, 'rival.example']);
  await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, finished_at, pages_crawled, page_limit, health_score) VALUES (?, ?, "done", NOW(), NOW(), 12, 100, 87.5)', [t.projectId, t.workspaceId]);
  const r = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [t.workspaceId, 'Second site', 'second.example']);
  await q('INSERT INTO keywords (project_id, keyword) VALUES (?, ?)', [r.insertId, 'other project keyword']);
  await q('INSERT INTO competitor_watch (project_id, domain) VALUES (?, ?)', [r.insertId, 'other-rival.example']);
  return r.insertId;
}

test('context for one project: shape, own rows only, and sources that are not connected', async () => {
  const t = await tenant(app, 'ctx-owner@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  await seedProject(t);
  const r = await get(key, `/api/v1/projects/${t.projectId}/context`);
  assert.equal(r.statusCode, 200, r.body);
  const c = JSON.parse(r.body);
  assert.equal(c.project.id, t.projectId);
  assert.equal(c.project.domain, 'acmeroofing.example');
  assert.deepEqual(c.locations, { cities: ['Berea KY'], zips: ['40475'] });
  assert.deepEqual(c.keywords, { tracked: 1 }, 'the other project keyword is not counted');
  assert.deepEqual(c.competitors, [{ domain: 'rival.example' }], 'the other project competitor is not listed');
  assert.equal(c.last_audit.health_score, 87.5);
  assert.equal(c.last_audit.pages_crawled, 12);
  assert.deepEqual(c.sources, { google: false, search_console: false, ga4: false, missing: ['google'] });
});

test('a connected Google account with the project picked is listed as connected, and no credential leaves the server', async () => {
  const t = await tenant(app, 'ctx-google@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  await seedProject(t);
  const cfg = { refresh_token: SECRET, access_token: 'fixture-access-token-0002', scopes: [] };
  await q('INSERT INTO connectors (workspace_id, kind, config, status) VALUES (?, "google", ?, ?)', [t.workspaceId, JSON.stringify(seal(cfg, `${t.workspaceId}:google`)), 'connected']);
  await q('INSERT INTO google_project_targets (workspace_id, project_id, property_id, site_url) VALUES (?, ?, ?, ?)', [t.workspaceId, t.projectId, 'properties/123456', 'sc-domain:acmeroofing.example']);
  const r = await get(key, `/api/v1/projects/${t.projectId}/context`);
  assert.equal(r.statusCode, 200, r.body);
  const c = JSON.parse(r.body);
  assert.deepEqual(c.sources, { google: true, search_console: true, ga4: true, missing: [] });
  for (const leak of [SECRET, 'fixture-access-token-0002', 'refresh_token', 'access_token', 'client_secret', 'properties/123456', 'sc-domain:']) {
    assert.equal(r.body.includes(leak), false, `response must not contain ${leak}`);
  }
});

test('tenant isolation: another workspace gets 404, and an unknown project is 404', async () => {
  const t = await tenant(app, 'ctx-iso@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const o = await tenant(app, 'ctx-iso-other@example.com');
  const otherKey = (await createKey({ workspaceId: o.workspaceId, userId: o.userId, scopes: ['read'] })).raw;
  assert.equal((await get(otherKey, `/api/v1/projects/${t.projectId}/context`)).statusCode, 404, 'another workspace');
  assert.equal((await get(key, '/api/v1/projects/999999/context')).statusCode, 404, 'no such project');
  assert.equal((await get(key, `/api/v1/projects/${o.projectId}/context`)).statusCode, 404, 'another workspace project id');
});

test('tenant isolation: a second project in the same workspace reads only its own rows', async () => {
  const t = await tenant(app, 'ctx-same@example.com');
  const key = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const secondId = await seedProject(t);
  const r = await get(key, `/api/v1/projects/${secondId}/context`);
  assert.equal(r.statusCode, 200, r.body);
  const c = JSON.parse(r.body);
  assert.equal(c.project.id, secondId);
  assert.deepEqual(c.keywords, { tracked: 1 });
  assert.deepEqual(c.competitors, [{ domain: 'other-rival.example' }]);
  assert.equal(c.last_audit, null, 'the audit belongs to the first project');
  assert.equal(r.body.includes('roof repair richmond'), false);
});
