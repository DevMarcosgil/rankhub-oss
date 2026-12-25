// "API" button on every tool page (api-parity, Ahrefs inventory item 30): the REST and MCP call for the view on
// screen, built from its query string, with the gate fields left out so the call shown never spends.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { APPS, allTools } = await import('../src/ia.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { q } = await import('../src/db.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const unescape = (s) => s.replace(/&#34;/g, '"').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

test('every tool page shows an API button with its REST and MCP call', async () => {
  const res0 = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'btn@example.com', password: 'longenough123', name: 'Btn', workspace: 'Btn Co' } });
  const cookie = cookieFrom(res0);
  await q('UPDATE workspaces SET plan = "internal"');
  const [workspace] = await q('SELECT id FROM workspaces LIMIT 1');
  await setWorkspaceApps(workspace.id, APPS, { status: 'active', source: 'owner' });
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  const project = (await q('SELECT id FROM projects LIMIT 1'))[0];
  for (const t of allTools()) {
    const res = await app.inject({ method: 'GET', url: t.path, headers: { cookie } });
    assert.equal(res.statusCode, 200, t.path);
    const body = unescape(res.body);
    const key = `${t.toolkit}/${t.slug}`;
    assert.match(body, /class="api-call/, `${t.path} has no API button`);
    assert.ok(body.includes(`href="/api/v1/tools/${key}/schema"`), `${t.path} schema link`);
    assert.ok(body.includes(`/api/v1/tools/${key}`), `${t.path} REST call`);
    assert.ok(body.includes(`"tool": "${key}"`), `${t.path} MCP call`);
    assert.ok(body.includes(`"project": ${project.id}`), `${t.path} carries the project`);
  }
  // Params of the current view are carried; run/action/confirm never are.
  const r = await app.inject({ method: 'GET', url: '/seo/domain-overview?domain=foo.com&location=1017818&run=1&action=start&confirm=1&competitors=a.com,b.com', headers: { cookie } });
  const b = unescape(r.body);
  const block = b.slice(b.indexOf('class="api-call'), b.indexOf('</details>', b.indexOf('class="api-call')));
  const menu = [...block.matchAll(/<pre class="mono">([\s\S]*?)<\/pre>/g)].map((m) => m[1]).join('\n');
  assert.ok(menu.includes('domain=foo.com') && menu.includes('"domain": "foo.com"'));
  assert.ok(menu.includes('"location": 1017818'));
  assert.ok(menu.includes('"competitors": [\n') || menu.includes('"competitors":["a.com","b.com"]'), 'competitors as a list');
  assert.ok(!/run=1|"run": true|"action"|"confirm"/.test(menu), 'gate fields are never in the call shown');
  assert.ok(menu.includes('"dry_run": true'), 'the quote call is offered');
});
