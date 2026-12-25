import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

const { buildApp } = await import('../src/app.js');
const { closePool, one, q } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { getSite } = await import('../src/sites/store.js');
const { config } = await import('../src/config.js');

let app;
before(async () => {
  assert.ok(await dbAvailable(), 'test database must be available');
  await resetTables();
  app = await buildApp({ logger: false });
});
after(async () => { await app?.close(); await closePool(); });

test('native agent documents follow publish, noindex and verified host boundaries', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'agent-docs@example.com', password: 'fixture-password', workspaceName: 'Agent document fixture' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'fixture-agents.example'])).insertId;
  const scope = { workspaceId, projectId, userId, admin: true };
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  const browser = createBrowser(app, { cookie });
  const get = (path, headers) => app.inject({ method: 'GET', url: path, headers });
  const action = async (tool, body) => {
    const response = await browser.post(`/crm/${tool}?format=json&project=${projectId}`, body);
    assert.equal(response.statusCode, 200, response.body);
    return response.json().result;
  };
  const { id, slug } = await action('sites', { action: 'create-site', kind: 'website', name: 'Agent Fixture', template_key: 'blank-website' });
  const { pages } = await getSite(scope, id);
  const root = `/site/${slug}`;
  const save = (pageId, text, seo = {}) => action('site-builder', { action: 'save-page', page_id: pageId, content: JSON.stringify({ seo, sections: [{ columns: [{ span: 12, elements: [{ type: 'text', text }] }] }] }) });
  const publish = () => action('sites', { action: 'publish-site', site_id: id });
  const visibility = (enabled, noindex) => action('sites', { action: 'save-settings', site_id: id, agent_documents_present: '1', agent_documents: enabled ? '1' : '0', seo_noindex: noindex ? '1' : '0' });
  await save(pages[0].id, 'Public text for agents');
  assert.equal((await get(`${root}/llms.txt`)).statusCode, 404);
  await publish();
  assert.equal((await get(`${root}/llms.txt`)).statusCode, 404, 'existing live sites require opt-in');
  await visibility(true, false);
  assert.equal((await get(`${root}/llms.txt`)).statusCode, 404, 'draft settings cannot enable the public route');
  const hidden = await action('sites', { action: 'create-page', site_id: id, title: 'Unlisted', slug: 'unlisted' });
  await save(hidden.id, 'Do not mirror this page', { noindex: true });
  await publish();
  await save(pages[0].id, 'Draft content remains private');

  const origin = new URL(config.appUrl).origin;
  const index = await get(`${root}/llms.txt`);
  assert.equal(index.statusCode, 200);
  assert.match(index.headers['content-type'], /^text\/plain/);
  assert.equal(index.headers['cache-control'], 'no-store');
  assert.ok(index.body.includes(`${origin}${root}/index.md`));
  assert.doesNotMatch(index.body, /unlisted/i);
  const mirror = await get(`${root}/index.md`);
  assert.equal(mirror.statusCode, 200);
  assert.match(mirror.headers['content-type'], /^text\/markdown/);
  assert.equal(mirror.headers['x-robots-tag'], 'noindex');
  assert.equal(mirror.headers.link, `<${origin}${root}/>; rel="canonical"`);
  assert.match(mirror.body, /Public text for agents/);
  const full = await get(`${root}/llms-full.txt`);
  assert.match(full.body, /Public text for agents/);
  assert.doesNotMatch(full.body, /Draft content|Do not mirror/);
  assert.equal((await get(`${root}/unlisted/index.md`)).statusCode, 404);
  const map = await get(`${root}/sitemap.xml`);
  assert.ok(map.body.includes(`<loc>${origin}${root}/</loc>`));
  assert.doesNotMatch(map.body, /<lastmod>/, 'draft modification is not public freshness evidence');

  const domain = 'fixture-agents.example.com';
  const added = await action('sites', { action: 'add-domain', domain, site_id: id });
  assert.ok(added.id);
  await q("UPDATE site_domains SET status='verified' WHERE id=? AND workspace_id=? AND project_id=?", [added.id, workspaceId, projectId]);
  assert.equal((await one('SELECT status FROM site_domains WHERE id=?', [added.id])).status, 'verified');
  const onDomain = await get('/index.md', { host: domain });
  assert.equal(onDomain.statusCode, 200);
  assert.match(onDomain.body, /Public text for agents/);
  assert.equal(onDomain.headers.link, `<https://${domain}/>; rel="canonical"`);

  await visibility(true, true);
  await publish();
  assert.equal((await get(`${root}/llms.txt`)).statusCode, 404, 'site-wide noindex disables the agent documents');
  await visibility(false, false);
  await publish();
  assert.equal((await get(`${root}/index.md`)).statusCode, 404, 'published opt-out withdraws the mirror');
});
