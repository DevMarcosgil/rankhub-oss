// GHL-725 (GHL parity W5.5): a saved URL redirect is answered by the published site, behind CRM_REDIRECT_SERVE.
// Covered: flag off answers 404 as before; flag on answers the saved 301/302 with its target; a draft site answers 404;
// another project's redirect for the same path is not served; a stored protocol-relative target is never followed; one visit
// per visitor per day is logged once. Needs the test database. The pure rules are in crm.redirect-serve.pure.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.redirectServe = false; await app?.close(); await closePool(); });
beforeEach(async () => { config.crm.redirectServe = false; await resetTables(); });

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const scope = { workspaceId, projectId, userId, admin: true };
  const must = async (tool, payload) => { const r = await b.post(`/crm/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope, must, b };
}
const anon = () => createBrowser(app);
const pub = (path, headers = {}) => anon().get(path, { ...UA, ...headers });
async function mkSite(a, name) {
  const r = await a.must('sites', { action: 'create-site', kind: 'blog', name, template_key: 'blog-home' });
  return { id: r.id, slug: r.slug };
}
const publish = (a, s) => a.must('sites', { action: 'publish-site', site_id: s.id });
const saveRedirect = (a, fields) => a.must('url-redirects', { action: 'save-redirect', ...fields });

test('flag off: a saved redirect is not served; the published site answers 404 as before', async () => {
  const a = await tenant('owner-r1@example.com');
  const s = await mkSite(a, 'Roof site');
  await publish(a, s);
  await saveRedirect(a, { source_path: '/old-page', target_url: 'https://acmeroofing.example/' });
  const r = await pub(`/site/${s.slug}/old-page`);
  assert.equal(r.statusCode, 404);
  assert.equal(r.headers.location, undefined);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_redirect_hits'))[0].n, 0, 'nothing is logged with the flag off');
});

test('flag on: the saved 301 or 302 answers with its target; a draft site answers 404', async () => {
  config.crm.redirectServe = true;
  const a = await tenant('owner-r2@example.com');
  const s = await mkSite(a, 'Roof site');
  await saveRedirect(a, { source_path: '/old-page', target_url: 'https://acmeroofing.example/roofing' });
  await saveRedirect(a, { source_path: '/moved', target_url: '/services', status_code: 302 });
  assert.equal((await pub(`/site/${s.slug}/old-page`)).statusCode, 404, 'a draft site is not served');
  await publish(a, s);
  const first = await pub(`/site/${s.slug}/old-page`);
  assert.equal(first.statusCode, 301);
  assert.equal(first.headers.location, 'https://acmeroofing.example/roofing');
  const second = await pub(`/site/${s.slug}/moved`);
  assert.equal(second.statusCode, 302);
  assert.equal(second.headers.location, `/site/${s.slug}/services`, 'a same-site path keeps the /site/<slug> prefix');
});

test('flag on: another project of the same workspace, or another workspace, is never served for this site', async () => {
  config.crm.redirectServe = true;
  const a = await tenant('owner-r3@example.com');
  const other = await tenant('owner-r4@example.com');
  const s = await mkSite(a, 'Roof site');
  await publish(a, s);
  await saveRedirect(other, { source_path: '/old-page', target_url: 'https://evil.example/' });
  const sibling = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second.example'])).insertId);
  await q('INSERT INTO crm_redirects (workspace_id, project_id, source_path, target_url, status_code) VALUES (?,?,?,?,301)', [a.workspaceId, sibling, '/old-page', 'https://second.example/']);
  assert.equal((await pub(`/site/${s.slug}/old-page`)).statusCode, 404);
});

test('flag on: a stored protocol-relative or backslash target is never followed (an open redirect)', async () => {
  config.crm.redirectServe = true;
  const a = await tenant('owner-r5@example.com');
  const s = await mkSite(a, 'Roof site');
  await publish(a, s);
  await q('INSERT INTO crm_redirects (workspace_id, project_id, source_path, target_url, status_code) VALUES (?,?,?,?,301)', [a.workspaceId, a.projectId, '/bad-one', '//evil.example/x']);
  await q('INSERT INTO crm_redirects (workspace_id, project_id, source_path, target_url, status_code) VALUES (?,?,?,?,301)', [a.workspaceId, a.projectId, '/bad-two', '/\\evil.example']);
  await q('INSERT INTO crm_redirects (workspace_id, project_id, source_path, target_url, status_code) VALUES (?,?,?,?,301)', [a.workspaceId, a.projectId, '/bad-three', 'http://plain.example/']);
  for (const p of ['/bad-one', '/bad-two', '/bad-three']) {
    const r = await pub(`/site/${s.slug}${p}`);
    assert.equal(r.statusCode, 404, `${p} is not followed`);
    assert.equal(r.headers.location, undefined);
  }
});

test('the API refuses a source or target that starts with // or /\\ (saved as another site)', async () => {
  const a = await tenant('owner-r6@example.com');
  const r1 = await a.b.post(`/crm/url-redirects?format=json&project=${a.projectId}`, { action: 'save-redirect', source_path: '/a-page', target_url: '//evil.example/' });
  assert.equal(r1.statusCode, 400, r1.body);
  const r2 = await a.b.post(`/crm/url-redirects?format=json&project=${a.projectId}`, { action: 'save-redirect', source_path: '//a-page', target_url: '/b-page' });
  assert.equal(r2.statusCode, 400, r2.body);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_redirects WHERE workspace_id=?', [a.workspaceId]))[0].n, 0);
});

test('flag on: repeat visits the same day from one visitor are logged once, with a count', async () => {
  config.crm.redirectServe = true;
  const a = await tenant('owner-r7@example.com');
  const s = await mkSite(a, 'Roof site');
  await publish(a, s);
  await saveRedirect(a, { source_path: '/old-page', target_url: 'https://acmeroofing.example/' });
  const redirect = await one('SELECT id FROM crm_redirects WHERE project_id=? AND source_path=?', [a.projectId, '/old-page']);
  const visitor = { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1' };
  await pub(`/site/${s.slug}/old-page`, visitor);
  await pub(`/site/${s.slug}/old-page`, visitor);
  const rows = await q('SELECT hits FROM crm_redirect_hits WHERE redirect_id=?', [redirect.id]);
  assert.equal(rows.length, 1, 'one row for the visitor and the day');
  assert.equal(Number(rows[0].hits), 2);
});

test('flag on: a live page with the same address as a saved redirect is served, not redirected', async () => {
  config.crm.redirectServe = true;
  const a = await tenant('owner-r8@example.com');
  const s = await mkSite(a, 'Roof site');
  await publish(a, s);
  const page = await one('SELECT slug FROM site_pages WHERE site_id=? AND published_content IS NOT NULL ORDER BY position, id LIMIT 1', [s.id]);
  assert.ok(page.slug, 'the template has a live page');
  await q('INSERT INTO crm_redirects (workspace_id, project_id, source_path, target_url, status_code) VALUES (?,?,?,?,301)', [a.workspaceId, a.projectId, `/${page.slug}`, 'https://evil.example/']);
  const r = await pub(`/site/${s.slug}/${page.slug}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers.location, undefined);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_redirect_hits'))[0].n, 0, 'a page view never touches the redirect log');
});

test('flag on: a redirect that points back at itself is never served (no loop)', async () => {
  config.crm.redirectServe = true;
  const a = await tenant('owner-r9@example.com');
  const s = await mkSite(a, 'Roof site');
  await publish(a, s);
  for (const [src, to] of [['/loop-a', '/loop-a/'], ['/loop-b', '/loop-b?x=1'], ['/loop-c', '/./loop-c']]) {
    await q('INSERT INTO crm_redirects (workspace_id, project_id, source_path, target_url, status_code) VALUES (?,?,?,?,301)', [a.workspaceId, a.projectId, src, to]);
    const r = await pub(`/site/${s.slug}${src}`);
    assert.equal(r.statusCode, 404, `${src} to ${to}`);
    assert.equal(r.headers.location, undefined);
  }
});

test('the API refuses a longer redirect loop and the same page under another spelling', async () => {
  const a = await tenant('owner-r10@example.com');
  await saveRedirect(a, { source_path: '/one', target_url: '/two' });
  await saveRedirect(a, { source_path: '/two', target_url: '/three' });
  for (const [src, to] of [['/three', '/one'], ['/four', '/four/'], ['/five', '/five?x=1']]) {
    const r = await a.b.post(`/crm/url-redirects?format=json&project=${a.projectId}`, { action: 'save-redirect', source_path: src, target_url: to });
    assert.equal(r.statusCode, 409, `${src} to ${to}: ${r.body}`);
  }
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_redirects WHERE workspace_id=?', [a.workspaceId]))[0].n, 2);
});

test('flag on: the hit log stops growing at the daily cap, and the redirect still answers', async () => {
  config.crm.redirectServe = true;
  const { HIT_ROWS_PER_DAY } = await import('../src/sites/redirect-serve.js');
  const a = await tenant('owner-r11@example.com');
  const s = await mkSite(a, 'Roof site');
  await publish(a, s);
  await saveRedirect(a, { source_path: '/old-page', target_url: 'https://acmeroofing.example/' });
  const red = await one('SELECT id FROM crm_redirects WHERE project_id=? AND source_path=?', [a.projectId, '/old-page']);
  const vals = []; const args = [];
  for (let i = 0; i < HIT_ROWS_PER_DAY; i++) { vals.push('(?,?,?,CURDATE(),?)'); args.push(a.workspaceId, a.projectId, red.id, String(i).padStart(32, '0')); }
  await q(`INSERT INTO crm_redirect_hits (workspace_id, project_id, redirect_id, day, visitor_hash) VALUES ${vals.join(',')}`, args);
  const r = await pub(`/site/${s.slug}/old-page`, { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36 NewVisitor' });
  assert.equal(r.statusCode, 301);
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_redirect_hits WHERE redirect_id=?', [red.id]))[0].n, HIT_ROWS_PER_DAY, 'no new row past the cap');
});
