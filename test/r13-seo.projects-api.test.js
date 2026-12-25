// r13-seo item 6 (API backlog #5): Projects API. PUT/DELETE /api/v1/projects/{id}, keyword delete, competitor
// list/add/delete as JSON over REST and MCP. Writes: owner/admin (403 member), the key's scopes apply (403 read-only),
// another workspace's project is 404. DELETE keeps the app's owner-only purge (session + typed name; a key is refused).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { tenant, member, guardFetch } = await import('./r13-seo.fixture.js');
const { createKey } = await import('../src/api/keys.js');
const { MCP_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');

let app;
before(async () => { assert.ok(ok, 'test DB required'); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

// No body, no content-type: Fastify answers 400 to an empty application/json body.
const api = (key, method, url, body) => app.inject({ method, url, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { payload: JSON.stringify(body) } : {}) });
const MCP_HEADERS = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const mcp = (key, name, args, id = 1) => app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${key}`, ...MCP_HEADERS }, payload: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } } });

test('PUT project, keyword delete, competitor CRUD: owner ok, member 403, read-only key 403, other workspace 404', async () => {
  const t = await tenant(app, 'papi@example.com');
  const owner = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;
  const readOnly = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read'] })).raw;
  const m = await member(app, t, 'papi-member@example.com', 'member');
  const memberKey = (await createKey({ workspaceId: t.workspaceId, userId: m.userId, scopes: ['read', 'run', 'write'] })).raw;
  const o = await tenant(app, 'papi-other@example.com');
  const otherKey = (await createKey({ workspaceId: o.workspaceId, userId: o.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;
  const g = guardFetch();
  try {
    // PUT
    let r = await api(owner, 'PUT', `/api/v1/projects/${t.projectId}`, { name: 'CRR Richmond', location_code: 1017818, service_areas: { cities: ['Berea KY', '<script>'], zips: ['40475', 'abc'] } });
    assert.equal(r.statusCode, 200, r.body);
    const p = JSON.parse(r.body).project;
    assert.equal(p.name, 'CRR Richmond');
    assert.equal(p.location_code, 1017818);
    assert.equal(p.location_name, 'Lexington, Kentucky, United States');
    assert.deepEqual(p.service_areas, { cities: ['Berea KY'], zips: ['40475'] }, 'invalid cities and ZIPs are dropped');
    assert.equal((await api(owner, 'PUT', `/api/v1/projects/${t.projectId}`, { location_code: 1019628 })).statusCode, 400, 'never a guessed location code');
    assert.equal((await api(owner, 'PUT', `/api/v1/projects/${t.projectId}`, { domain: 'x.com' })).statusCode, 400, 'the domain does not change');
    assert.equal((await api(memberKey, 'PUT', `/api/v1/projects/${t.projectId}`, { name: 'member edit' })).statusCode, 403, 'member: 403');
    assert.equal((await api(readOnly, 'PUT', `/api/v1/projects/${t.projectId}`, { name: 'read edit' })).statusCode, 403, 'read-only key: 403');
    assert.equal((await api(otherKey, 'PUT', `/api/v1/projects/${t.projectId}`, { name: 'other edit' })).statusCode, 404, 'other workspace: 404');
    assert.equal((await one('SELECT name FROM projects WHERE id = ?', [t.projectId])).name, 'CRR Richmond');

    // Keyword delete
    const kw = await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair", 1017874, "desktop")', [t.projectId]);
    assert.equal((await api(memberKey, 'DELETE', `/api/v1/projects/${t.projectId}/keywords/${kw.insertId}`)).statusCode, 403);
    assert.equal((await api(otherKey, 'DELETE', `/api/v1/projects/${t.projectId}/keywords/${kw.insertId}`)).statusCode, 404);
    assert.equal((await api(owner, 'DELETE', `/api/v1/projects/${t.projectId}/keywords/${kw.insertId}`)).statusCode, 200);
    assert.equal((await api(owner, 'DELETE', `/api/v1/projects/${t.projectId}/keywords/${kw.insertId}`)).statusCode, 404, 'already gone');
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM keywords')).n), 0);

    // Competitors
    r = await api(owner, 'POST', `/api/v1/projects/${t.projectId}/competitors`, { domains: ['https://www.Rival.com/page', 'kyroofers.org', 'acmeroofing.example', 'not a domain'] });
    assert.equal(r.statusCode, 201, r.body);
    let body = JSON.parse(r.body);
    assert.equal(body.added, 2);
    assert.deepEqual(body.competitors.map((c) => c.domain).sort(), ['kyroofers.org', 'rival.com']);
    assert.deepEqual(body.refused.sort(), ['acmeroofing.example', 'not a domain']);
    assert.equal((await api(memberKey, 'POST', `/api/v1/projects/${t.projectId}/competitors`, { domain: 'm.com' })).statusCode, 403);
    assert.equal((await api(readOnly, 'POST', `/api/v1/projects/${t.projectId}/competitors`, { domain: 'r.com' })).statusCode, 403);
    assert.equal((await api(otherKey, 'GET', `/api/v1/projects/${t.projectId}/competitors`)).statusCode, 404);
    r = await api(memberKey, 'GET', `/api/v1/projects/${t.projectId}/competitors`);
    assert.equal(r.statusCode, 200, 'reading the list is open to members');
    assert.equal(JSON.parse(r.body).count, 2);
    const rivalId = JSON.parse(r.body).competitors.find((c) => c.domain === 'rival.com').id;
    assert.equal((await api(memberKey, 'DELETE', `/api/v1/projects/${t.projectId}/competitors/${rivalId}`)).statusCode, 403);
    assert.equal((await api(owner, 'DELETE', `/api/v1/projects/${t.projectId}/competitors/${rivalId}`)).statusCode, 200);
    assert.equal((await api(owner, 'DELETE', `/api/v1/projects/${t.projectId}/competitors/kyroofers.org`)).statusCode, 200, 'by domain too');
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM competitor_watch')).n), 0);

    // MCP: same calls, same gates.
    for (const n of ['project_update', 'project_delete', 'keyword_delete', 'competitors_list', 'competitor_add', 'competitor_delete', 'tracking_alerts', 'tracking_share_of_voice', 'tracking_paid_positions']) assert.ok(MCP_TOOLS.some((x) => x.name === n), `MCP has ${n}`);
    assert.deepEqual(toRestCall('competitor_delete', { project: 7, competitor: 'rival.com' }), { method: 'DELETE', path: '/api/v1/projects/7/competitors/rival.com' });
    let res = await mcp(owner, 'competitor_add', { project: t.projectId, domain: 'bluegrassroofing.example' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().result.isError, false, res.body);
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM competitor_watch')).n), 1);
    res = await mcp(memberKey, 'project_update', { project: t.projectId, name: 'via member' }, 2);
    assert.equal(res.json().result.isError, true, 'member via MCP is refused');
    res = await mcp(otherKey, 'competitors_list', { project: t.projectId }, 3);
    assert.equal(res.json().result.isError, true);
    assert.match(res.json().result.content[0].text, /not_found/);
    assert.deepEqual(g.calls, [], 'no outside call');
  } finally { g.restore(); }
});

test('DELETE project: the owner-only purge (session + typed name); an API key and a member are refused', async () => {
  const t = await tenant(app, 'pdel@example.com');
  const owner = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, scopes: ['read', 'run', 'write', 'publish'] })).raw;
  const m = await member(app, t, 'pdel-member@example.com', 'member');
  const o = await tenant(app, 'pdel-other@example.com');
  assert.equal((await api(owner, 'DELETE', `/api/v1/projects/${t.projectId}`, { confirm_name: 'Acme Roofing' })).statusCode, 403, 'an API key never deletes a project');
  assert.equal((await m.b.request({ method: 'DELETE', url: `/api/v1/projects/${t.projectId}`, payload: { confirm_name: 'Acme Roofing' } })).statusCode, 403, 'member: 403');
  assert.equal((await o.b.request({ method: 'DELETE', url: `/api/v1/projects/${t.projectId}`, payload: { confirm_name: 'Acme Roofing' } })).statusCode, 404, 'other workspace: 404');
  assert.equal((await t.b.request({ method: 'DELETE', url: `/api/v1/projects/${t.projectId}`, payload: { confirm_name: 'wrong' } })).statusCode, 400, 'the name must be typed back');
  assert.ok(await one('SELECT id FROM projects WHERE id = ?', [t.projectId]), 'still there');
  const r = await t.b.request({ method: 'DELETE', url: `/api/v1/projects/${t.projectId}`, payload: { confirm_name: 'Acme Roofing' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(JSON.parse(r.body).deleted, t.projectId);
  assert.equal(await one('SELECT id FROM projects WHERE id = ?', [t.projectId]), null);
  assert.ok(await one('SELECT id FROM projects WHERE id = ?', [o.projectId]), 'the other workspace is untouched');
});
