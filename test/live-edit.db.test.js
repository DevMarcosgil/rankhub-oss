// Live Edit + Annotate (Dec 25, 2026; migration 941) — DB + HTTP tests.
//   (a) override lifecycle over the owner-session API: save → the rule is
//       served in the page <style data-rh-live-edit> → edit bumps the
//       version → rollback restores the earlier CSS as a NEW version →
//       deactivate removes it from the served page;
//   (b) scoping: a page override does not leak onto other pages, a
//       site-wide one does;
//   (c) sanitizer refusals surface as 400 invalid_css over HTTP;
//   (d) the panel API refuses API keys (owner session only);
//   (e) annotations: panel create (draft) → send → the harness tool lists
//       and resolves it (Tier 2 write), statuses enforced;
//   (f) policy classification: reads Tier 0, resolve Tier 2.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_liveedit node --test test/live-edit.db.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.LIVE_EDIT = '1';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const P = await import('../src/harness/policy.js');
const LE = await import('../src/live-edit/store.js');

test('live-edit policy: annotation reads are Tier 0, resolve is Tier 2', () => {
  assert.equal(P.classifyCall({ tool: 'harness/live-edit', action: 'listannotations', run: false }).tier, 0);
  assert.equal(P.classifyCall({ tool: 'harness/live-edit', action: 'getannotation', run: false }).tier, 0);
  assert.equal(P.classifyCall({ tool: 'harness/live-edit', action: 'resolveannotation', run: true }).tier, 2);
});

test('live-edit store: sanitizer refuses at the store boundary too', async () => {
  assert.ok(await dbAvailable());
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'le-store@example.com', password: 'longenough123', workspaceName: 'LE store', plan: 'agency' });
  await assert.rejects(
    () => LE.saveOverride(workspaceId, { scope: 'page', pagePath: '/overview', selector: '.x', cssText: 'width: expression(alert(1))', userId }),
    (e) => e.code === 'invalid_css',
  );
  await assert.rejects(
    () => LE.createAnnotation(workspaceId, { pagePath: '/overview', note: 'x', screenshot: 'data:text/html;base64,AAAA', userId }),
    (e) => e.code === 'invalid_args',
  );
});

test('live-edit: override lifecycle, scoping, panel API and annotation flow over HTTP', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'le@example.com', password: 'longenough123', workspaceName: 'LE test', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const projectId = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sandbox-le.example')", [workspaceId])).insertId);

  const browser = createBrowser(app);
  const login = await browser.post('/login', { email: 'le@example.com', password: 'longenough123' });
  assert.ok([200, 302, 303].includes(login.statusCode), `login status ${login.statusCode}`);

  const post = (url, payload) => browser.post(url, payload);
  const getJson = async (url) => { const r = await browser.get(url); return { status: r.statusCode, body: r.json() }; };

  // (d) an API key is refused by the panel API even with full scopes.
  const key = await K.createKey({ workspaceId, userId, name: 'le-key', scopes: K.composeKeyScopes({ scopes: ['read', 'run', 'write'], toolkits: ['harness'], projects: [projectId] }), maxSpendUsdMonth: 5 });
  const keyRes = await app.inject({ method: 'GET', url: '/api/live-edit/overrides?path=/overview', headers: { authorization: 'Bearer ' + key.raw } });
  assert.equal(keyRes.statusCode, 403);
  assert.equal(keyRes.json().error, 'owner_session_required');

  // (a) save a page-scoped override.
  let r = await post('/api/live-edit/overrides', { scope: 'page', page_path: '/overview', selector: '.brand-kit img', css: 'max-width: 72px; height: auto' });
  assert.equal(r.statusCode, 200, r.body);
  let ov = r.json().override;
  assert.equal(ov.current_version, 1);
  assert.equal(ov.css_text, 'max-width:72px;height:auto');

  // served on the page it was saved for…
  let page = await browser.get('/overview');
  assert.match(page.body, /data-rh-live-edit/);
  assert.match(page.body, /\.brand-kit img\{max-width:72px;height:auto\}/);
  // …and the panel assets ride owner pages.
  assert.match(page.body, /\/static\/live-edit\.js/);

  // (b) not on another page; a site-wide override is. (/settings redirects
  // to its default tab — follow it like a browser would.)
  const getFollow = async (url) => {
    let res = await browser.get(url);
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) res = await browser.get(res.headers.location);
    return res;
  };
  page = await getFollow('/settings');
  assert.ok(page.body.length > 0);
  assert.doesNotMatch(page.body, /\.brand-kit img\{/);
  r = await post('/api/live-edit/overrides', { scope: 'site', selector: '.topbar', css: 'border-bottom-width: 3px' });
  assert.equal(r.statusCode, 200, r.body);
  page = await getFollow('/settings');
  assert.match(page.body, /\.topbar\{border-bottom-width:3px\}/);

  // (a) edit bumps the version; rollback restores v1 as a new version.
  r = await post('/api/live-edit/overrides', { scope: 'page', page_path: '/overview', selector: '.brand-kit img', css: 'max-width: 96px' });
  assert.equal(r.json().override.current_version, 2);
  page = await browser.get('/overview');
  assert.match(page.body, /\.brand-kit img\{max-width:96px\}/);
  r = await post(`/api/live-edit/overrides/${ov.id}/rollback`, { version: 1 });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().override.current_version, 3);
  assert.equal(r.json().override.css_text, 'max-width:72px;height:auto');
  page = await browser.get('/overview');
  assert.match(page.body, /\.brand-kit img\{max-width:72px;height:auto\}/);

  // deactivate removes it from the served page.
  r = await post(`/api/live-edit/overrides/${ov.id}/deactivate`, {});
  assert.equal(r.statusCode, 200, r.body);
  page = await browser.get('/overview');
  assert.doesNotMatch(page.body, /\.brand-kit img\{/);

  // (c) sanitizer refusal over HTTP.
  r = await post('/api/live-edit/overrides', { scope: 'page', page_path: '/overview', selector: '.x', css: 'width: expression(alert(1))' });
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error, 'invalid_css');

  // versions are listed for the panel.
  const list = await getJson('/api/live-edit/overrides?path=/overview');
  assert.equal(list.status, 200);
  const found = list.body.overrides.find((o) => o.id === ov.id);
  assert.ok(found);
  assert.deepEqual(found.versions.map((v) => v.version), [1, 2, 3]);

  // (e) annotations: create a draft, send it, resolve it through the tool.
  r = await post('/api/live-edit/annotations', {
    page_path: '/overview', project_id: projectId, selector: '.brand-kit img',
    note: 'This image is way too big — make it logo size, like 64px.',
    marks: [{ type: 'circle', x: 0.12, y: 0.3, w: 0.2, h: 0.18 }],
    screenshot: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
  });
  assert.equal(r.statusCode, 200, r.body);
  const ann = r.json().annotation;
  assert.equal(ann.status, 'draft');
  assert.equal(ann.has_screenshot, true);

  r = await post(`/api/live-edit/annotations/${ann.id}/status`, { status: 'sent' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().annotation.status, 'sent');

  // illegal jump sent → draft is refused.
  r = await post(`/api/live-edit/annotations/${ann.id}/status`, { status: 'draft' });
  assert.equal(r.statusCode, 409);

  // the harness tool (same dispatch an MCP call rides) lists and resolves it.
  const tool = (payload) => browser.post('/api/v1/tools/harness/live-edit', payload);
  r = await tool({ project: projectId, action: 'listannotations' });
  assert.equal(r.statusCode, 200, r.body);
  const listed = r.json().result ? r.json().result : r.json();
  const rows = listed.annotations || listed.output?.annotations || [];
  assert.ok(rows.some((a) => a.id === ann.id && a.status === 'sent'), JSON.stringify(listed).slice(0, 400));

  r = await tool({ project: projectId, action: 'resolveannotation', annotation_id: ann.id, status: 'done', resolution_note: 'Generator now stamps width/height 64.', run: true });
  assert.equal(r.statusCode, 200, r.body);
  const after = await LE.getAnnotation(workspaceId, ann.id);
  assert.equal(after.status, 'done');
  assert.match(after.resolution_note, /width\/height 64/);
});
