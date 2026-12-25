// SITE_LIVE_EDIT: MCP + REST live-edit of a native site's design tokens, custom CSS layer and feature
// toggles. Writes land on the DRAFT instantly (the preview render shows them with no deploy and no cache
// step); the live page changes only through the existing publish path, and the API publish is
// confirm-gated. Every write is versioned in site_style_versions and rolls back exactly.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_liveedit
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const S = await import('../src/sites/store.js');
const LE = await import('../src/sites/live-edit.js');
const { renderPage } = await import('../src/sites/blocks.js');
const { parseContent } = await import('../src/sites/blocks.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.siteLiveEdit = true; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function tenant() {
  seq += 1;
  const email = `le-${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `LE ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `le-${seq}.example`]);
  const t = { workspaceId, userId, projectId: Number(p.insertId) };
  t.scope = { workspaceId, projectId: t.projectId, userId, admin: true };
  t.b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const site = await S.createSite(t.scope, { kind: 'website', name: 'Live Edit Site', template_key: 'blank-website' });
  t.siteId = site.id; t.slug = site.slug;
  return t;
}
// Session calls go through createBrowser: it carries the rh_csrf cookie/token the app's CSRF hook
// demands on POSTs (a raw app.inject session POST is refused csrf_invalid before any route runs).
const get = (t, path) => t.b.get(path);
const post = (t, path, payload) => t.b.post(path, payload);
const themeUrl = (t) => `/api/v1/sites/live-edit/theme?project=${t.projectId}&site_id=${t.siteId}`;

test('flag off: every live-edit route is a plain 404', async () => {
  const t = await tenant();
  config.crm.siteLiveEdit = false;
  assert.equal((await get(t, themeUrl(t))).statusCode, 404);
  assert.equal((await post(t, '/api/v1/sites/live-edit/theme', { project: t.projectId, site_id: t.siteId, theme: { primary: '#112233' } })).statusCode, 404);
  assert.equal((await get(t, `/api/v1/sites/live-edit/history?project=${t.projectId}&site_id=${t.siteId}`)).statusCode, 404);
});

test('theme: write validates, reads back, and the draft render carries the tokens while the live page does not move', async () => {
  const t = await tenant();
  const wrote = await post(t, '/api/v1/sites/live-edit/theme', { project: t.projectId, site_id: t.siteId, theme: { primary: '#0A4D8C', accent: '#ff8800', mode: 'dark', spacing: 'roomy', radius: 'round', font: 'serif' } });
  assert.equal(wrote.statusCode, 200, wrote.body.slice(0, 300));
  const got = await get(t, themeUrl(t));
  assert.equal(got.statusCode, 200);
  const theme = got.json().theme;
  assert.equal(theme.primary, '#0a4d8c');
  assert.equal(theme.accent, '#ff8800');
  assert.equal(theme.mode, 'dark');
  assert.equal(theme.spacing, 'roomy');
  assert.equal(theme.radius, 'round');
  assert.equal(theme.font, 'serif');
  // The draft render (what the preview serves) carries the tokens immediately.
  const site = await S.getSite(t.scope, t.siteId);
  const page = site.pages[0];
  const html = renderPage({ site: { name: site.name, settings: site.settings }, page: { title: page.title }, content: parseContent(page.content) });
  assert.match(html, /--primary:#0a4d8c/);
  assert.match(html, /--accent:#ff8800/);
  assert.match(html, /color-scheme:dark/);
  // Nothing is live: the site was never published, so the public page is still a 404.
  const pub = await app.inject({ method: 'GET', url: `/site/${t.slug}` });
  assert.equal(pub.statusCode, 404);
  // Garbage is refused with a useful error, not silently defaulted.
  const badColor = await post(t, '/api/v1/sites/live-edit/theme', { project: t.projectId, site_id: t.siteId, theme: { primary: 'navy' } });
  assert.equal(badColor.statusCode, 400);
  assert.match(badColor.json().message, /#1f6feb|written like/i);
  const badFont = await post(t, '/api/v1/sites/live-edit/theme', { project: t.projectId, site_id: t.siteId, theme: { font: 'Comic Sans' } });
  assert.equal(badFont.statusCode, 400);
  assert.match(badFont.json().message, /system/);
});

test('css: the live-edit layer round-trips, renders LAST, and the sanitizer refuses the bad payloads', async () => {
  const t = await tenant();
  const css = '.hero { color: #123456; }';
  const wrote = await post(t, '/api/v1/sites/live-edit/css', { project: t.projectId, site_id: t.siteId, css });
  assert.equal(wrote.statusCode, 200, wrote.body.slice(0, 200));
  const got = await get(t, `/api/v1/sites/live-edit/css?project=${t.projectId}&site_id=${t.siteId}`);
  assert.equal(got.json().css, css);
  // Draft render: the live-edit CSS comes after the page's own CSS, so it wins on equal specificity.
  const site = await S.getSite(t.scope, t.siteId);
  const page = site.pages[0];
  const content = parseContent(page.content); content.css = '.hero { color: red; }';
  const html = renderPage({ site: { name: site.name, settings: site.settings }, page: { title: page.title }, content });
  assert.ok(html.indexOf('.hero { color: #123456; }') > html.indexOf('.hero { color: red; }'), 'live-edit CSS renders last');
  for (const badCss of [
    '@import url("https://evil.example/x.css");',
    'a { background: url(javascript:alert(1)) }',
    'a { width: expression(alert(1)) }',
    'a { color: red } </style><script>alert(1)</script>',
    'a { behavior: url(x.htc) }',
  ]) {
    const r = await post(t, '/api/v1/sites/live-edit/css', { project: t.projectId, site_id: t.siteId, css: badCss });
    assert.equal(r.statusCode, 400, badCss);
  }
  const big = await post(t, '/api/v1/sites/live-edit/css', { project: t.projectId, site_id: t.siteId, css: 'a{color:red}'.repeat(3000) });
  assert.equal(big.statusCode, 400, 'size cap');
  // Empty string clears the layer.
  await post(t, '/api/v1/sites/live-edit/css', { project: t.projectId, site_id: t.siteId, css: '' });
  assert.equal((await get(t, `/api/v1/sites/live-edit/css?project=${t.projectId}&site_id=${t.siteId}`)).json().css, '');
});

test('features: list shows the real toggles, a flip lands on the draft only, an unknown name names the valid ones', async () => {
  const t = await tenant();
  const list = await get(t, `/api/v1/sites/live-edit/features?project=${t.projectId}&site_id=${t.siteId}`);
  assert.equal(list.statusCode, 200);
  const names = list.json().features.map((f) => f.name);
  for (const n of ['white_label', 'agent_documents', 'hide_from_search', 'cookie_banner', 'business_schema', 'blog_search', 'blog_comments']) assert.ok(names.includes(n), n);
  const before = list.json().features.find((f) => f.name === 'white_label');
  assert.equal(before.enabled, false);
  const flip = await post(t, '/api/v1/sites/live-edit/feature', { project: t.projectId, site_id: t.siteId, feature: 'white_label', enabled: true });
  assert.equal(flip.statusCode, 200, flip.body.slice(0, 200));
  const after = await get(t, `/api/v1/sites/live-edit/features?project=${t.projectId}&site_id=${t.siteId}`);
  assert.equal(after.json().features.find((f) => f.name === 'white_label').enabled, true);
  const unknown = await post(t, '/api/v1/sites/live-edit/feature', { project: t.projectId, site_id: t.siteId, feature: 'sparkles', enabled: true });
  assert.equal(unknown.statusCode, 400);
  assert.match(unknown.json().message, /white_label/);
});

test('history + rollback: two writes are both listed and rolling back restores the first exactly', async () => {
  const t = await tenant();
  await post(t, '/api/v1/sites/live-edit/theme', { project: t.projectId, site_id: t.siteId, theme: { primary: '#111111' } });
  await post(t, '/api/v1/sites/live-edit/css', { project: t.projectId, site_id: t.siteId, css: '.x{color:#111111}' });
  const hist = await get(t, `/api/v1/sites/live-edit/history?project=${t.projectId}&site_id=${t.siteId}`);
  assert.equal(hist.statusCode, 200);
  const versions = hist.json().versions;
  assert.ok(versions.length >= 2, 'both writes versioned');
  assert.equal(versions[0].kind, 'css');
  assert.equal(versions[1].kind, 'theme');
  assert.ok(versions[0].actor, 'actor recorded');
  const v1 = versions[1];
  const rb = await post(t, '/api/v1/sites/live-edit/rollback', { project: t.projectId, site_id: t.siteId, version_id: v1.id });
  assert.equal(rb.statusCode, 200, rb.body.slice(0, 200));
  const theme = (await get(t, themeUrl(t))).json().theme;
  assert.equal(theme.primary, '#111111');
  assert.equal((await get(t, `/api/v1/sites/live-edit/css?project=${t.projectId}&site_id=${t.siteId}`)).json().css, '', 'css written after v1 is gone again');
  const hist2 = (await get(t, `/api/v1/sites/live-edit/history?project=${t.projectId}&site_id=${t.siteId}`)).json().versions;
  assert.equal(hist2[0].kind, 'rollback');
});

test('publish: confirm-gated thin call into the existing publish path', async () => {
  const t = await tenant();
  await post(t, '/api/v1/sites/live-edit/theme', { project: t.projectId, site_id: t.siteId, theme: { primary: '#224466' } });
  const noConfirm = await post(t, '/api/v1/sites/live-edit/publish', { project: t.projectId, site_id: t.siteId });
  assert.equal(noConfirm.statusCode, 409);
  assert.equal(noConfirm.json().error, 'confirm_required');
  assert.equal((await app.inject({ method: 'GET', url: `/site/${t.slug}` })).statusCode, 404, 'still not live');
  const yes = await post(t, '/api/v1/sites/live-edit/publish', { project: t.projectId, site_id: t.siteId, confirm: true });
  assert.equal(yes.statusCode, 200, yes.body.slice(0, 200));
  const live = await app.inject({ method: 'GET', url: `/site/${t.slug}` });
  assert.equal(live.statusCode, 200);
  assert.match(live.body, /--primary:#224466/);
});

test('scoping: malformed project is a 400, an unresolved or foreign project is a 404, writes need an owner/admin', async () => {
  const t = await tenant();
  assert.equal((await get(t, `/api/v1/sites/live-edit/theme?site_id=${t.siteId}`)).statusCode, 400, 'missing project');
  assert.equal((await get(t, `/api/v1/sites/live-edit/theme?project=abc&site_id=${t.siteId}`)).statusCode, 400, 'malformed project');
  assert.equal((await get(t, `/api/v1/sites/live-edit/theme?project=999999&site_id=${t.siteId}`)).statusCode, 404, 'unresolved project');
  const stranger = await tenant();
  assert.equal((await get(t, `/api/v1/sites/live-edit/theme?project=${stranger.projectId}&site_id=${stranger.siteId}`)).statusCode, 404, 'foreign project');
  assert.equal((await get(t, `/api/v1/sites/live-edit/theme?project=${t.projectId}&site_id=${stranger.siteId}`)).statusCode, 404, 'foreign site');
  // An API key never holds admin: reads work, writes refuse.
  const ro = await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'ro', scopes: ['read'], expiresDays: 30 });
  const H = { authorization: `Bearer ${ro.raw}`, 'content-type': 'application/json' };
  assert.equal((await app.inject({ method: 'GET', url: themeUrl(t), headers: H })).statusCode, 200);
  const denied = await app.inject({ method: 'POST', url: '/api/v1/sites/live-edit/theme', headers: H, payload: JSON.stringify({ project: t.projectId, site_id: t.siteId, theme: { primary: '#000000' } }) });
  assert.equal(denied.statusCode, 403);
  // A non-admin member session is refused on writes too.
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `member-${randomUUID().slice(0, 6)}@example.com`, hashPassword('longenough123'), 'Member', 'member']);
  const memberBrowser = createBrowser(app, { cookie: `rh_session=${session(Number(u.insertId), t.workspaceId)}` });
  const memberWrite = await memberBrowser.post('/api/v1/sites/live-edit/theme', { project: t.projectId, site_id: t.siteId, theme: { primary: '#000000' } });
  assert.equal(memberWrite.statusCode, 403);
});

test('service layer: the same handlers back the REST surface (used directly, no HTTP)', async () => {
  const t = await tenant();
  const r = await LE.setTheme(t.scope, { site_id: t.siteId, theme: { primary: '#334455' } });
  assert.equal(r.theme.primary, '#334455');
  const got = await LE.getTheme(t.scope, { site_id: t.siteId });
  assert.equal(got.theme.primary, '#334455');
  const feats = await LE.listFeatures(t.scope, { site_id: t.siteId });
  assert.ok(feats.features.length >= 7);
});
