// GHL parity wave 2, lane 11 (Sites): native funnels and websites against the real app and the test database. Covers the draft/
// publish gate, escaping in the served page, workspace isolation, roles, page events and the lead hook, split tests, custom
// domains, countdown timers, QR extras, page import/export. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const D = await import('../src/sites/domains.js');
const T = await import('../src/sites/timers.js');
const S = await import('../src/sites/store.js');
const { renderLinks } = await import('../src/crm/sites.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const settle = () => new Promise((r) => setTimeout(r, 200));
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const mk = (uid, role = 'owner') => {
    const b = createBrowser(app, { cookie: `rh_session=${session(uid, workspaceId)}` });
    const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
    return {
      b, uid, scope: { workspaceId, projectId, userId: uid, admin: role === 'owner' },
      read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
      act: (tool, payload) => b.post(url(tool), payload),
      must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
    };
  };
  const owner = mk(userId);
  const addUser = async (role) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${randomUUID().slice(0, 6)}@${email.split('@')[1]}`, hashPassword('longenough123'), `${role} person`, role]);
    return mk(Number(r.insertId), role);
  };
  return { workspaceId, userId, projectId, ...owner, addUser };
}
const pub = (path, headers = {}) => createBrowser(app).get(path, { ...UA, ...headers });
async function makeSite(a, kind = 'funnel', extra = {}) {
  const r = await a.must('sites', { action: 'create-site', kind, name: extra.name || 'Free estimate', template_key: extra.template_key || (kind === 'funnel' ? 'lead-capture' : 'blank-website'), ...extra });
  return { id: r.id, slug: r.slug, pages: (await S.getSite(a.scope, r.id)).pages };
}
async function makeForm(a, title = 'Estimate') {
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const f = await a.must('lead-forms', { action: 'create', title, stage_id: stage, form_type: 'form' });
  assert.match(f.token, /^[a-f0-9]{64}$/);
  return f.token;
}
const heading = (text, extra = {}) => ({ type: 'heading', text, level: 1, ...extra });
async function setContent(a, pageId, elements, extra = {}) {
  return a.must('site-builder', { action: 'save-page', page_id: pageId, content: JSON.stringify({ sections: [{ columns: [{ span: 12, elements }] }], ...extra }) });
}

test('draft first: nothing is public until an admin publishes, editing never changes the live page, unpublish takes it down', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  assert.equal((await pub(`/site/${s.slug}`)).statusCode, 404, 'a new site is a draft');
  await setContent(a, s.pages[0].id, [heading('Version one')]);
  assert.equal((await pub(`/site/${s.slug}`)).statusCode, 404, 'saving a page does not publish');
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const live = await pub(`/site/${s.slug}`);
  assert.equal(live.statusCode, 200); assert.match(live.body, /<h1 class="ta-left">Version one<\/h1>/);
  await setContent(a, s.pages[0].id, [heading('Version two')]);
  assert.match((await pub(`/site/${s.slug}`)).body, /Version one/, 'the live page keeps the published copy');
  assert.ok(!(await pub(`/site/${s.slug}`)).body.includes('Version two'));
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  assert.match((await pub(`/site/${s.slug}`)).body, /Version two/);
  assert.equal((await pub(`/site/${s.slug}/does-not-exist`)).statusCode, 404);
  await a.must('sites', { action: 'unpublish-site', site_id: s.id });
  assert.equal((await pub(`/site/${s.slug}`)).statusCode, 404);
});

test('funnel steps: pages are ordered, next: goes to the following step, a new page is live only after the next publish', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  assert.deepEqual(s.pages.map((p) => p.slug), ['offer', 'thanks']);
  await setContent(a, s.pages[0].id, [heading('Offer'), { type: 'button', label: 'Next step', href: 'next:' }]);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const home = await pub(`/site/${s.slug}`);
  assert.ok(home.body.includes(`href="/site/${s.slug}/thanks"`), 'next: resolves to the second step');
  const added = await a.must('sites', { action: 'create-page', site_id: s.id, title: 'Upsell', step_kind: 'upsell' });
  assert.equal((await pub(`/site/${s.slug}/${added.slug}`)).statusCode, 404, 'a page added after publishing is a draft');
  await a.must('sites', { action: 'move-page', site_id: s.id, page_id: added.id, dir: 'up' });
  assert.deepEqual((await S.getSite(a.scope, s.id)).pages.map((p) => p.slug), ['offer', 'upsell', 'thanks']);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  assert.equal((await pub(`/site/${s.slug}/upsell`)).statusCode, 200);
  assert.equal((await a.act('sites', { action: 'create-page', site_id: s.id, title: 'Blog', slug: 'blog' })).statusCode, 400, 'a reserved address is refused');
  await a.must('sites', { action: 'delete-page', site_id: s.id, page_id: added.id });
  const only = await makeSite(a, 'website', { name: 'One page' });
  assert.equal((await a.act('sites', { action: 'delete-page', site_id: only.id, page_id: only.pages[0].id })).statusCode, 409, 'the last page cannot be deleted');
});

test('the share link shows the draft, is never indexed or counted, and can be turned off', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  await setContent(a, s.pages[0].id, [heading('Secret draft')]);
  const link = await a.must('sites', { action: 'share-link', site_id: s.id });
  assert.match(link.path, new RegExp(`^/site/${s.slug}/_share/[a-f0-9]{32}$`));
  const draft = await pub(link.path);
  assert.equal(draft.statusCode, 200); assert.match(draft.body, /Secret draft/); assert.match(draft.body, /noindex,nofollow/);
  assert.match((await pub(`${link.path}/thanks`)).body, /Thank you/);
  assert.equal((await pub(`/site/${s.slug}/_share/${'0'.repeat(32)}`)).statusCode, 404, 'a wrong token shows nothing');
  const row = await one('SELECT share_hash FROM site_sites WHERE id=?', [s.id]);
  assert.ok(row.share_hash && !row.share_hash.includes(link.token), 'only a hash is stored');
  await settle();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_events WHERE kind='view'")).n), 0, 'preview views are not counted');
  await a.must('sites', { action: 'share-link', site_id: s.id, revoke: '1' });
  assert.equal((await pub(link.path)).statusCode, 404);
});

test('escaping: stored markup and script text is drawn as text, the page carries a nonce policy, tracking code removes it', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  const evil = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  await setContent(a, s.pages[0].id, [heading(evil), { type: 'text', text: `${evil} [x](javascript:alert(3))` }, { type: 'button', label: evil, href: 'https://example.com' }], { seo: { title: evil, description: evil } });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const r = await pub(`/site/${s.slug}`);
  assert.equal(r.statusCode, 200);
  assert.ok(!/<img src=x|<script>alert|javascript:alert/.test(r.body));
  assert.ok(r.body.includes('&lt;script&gt;alert(2)&lt;/script&gt;'));
  const csp = r.headers['content-security-policy'];
  assert.match(csp, /script-src 'nonce-([A-Za-z0-9+/=]+)'/);
  const nonce = /nonce-([A-Za-z0-9+/=]+)'/.exec(csp)[1];
  assert.ok(r.body.includes(`<script nonce="${nonce}">`));
  assert.equal(r.headers['cache-control'], 'no-store'); assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['set-cookie'] && /rht=/.test(String(r.headers['set-cookie'])), true, 'a random visitor id cookie');
  assert.match(csp, /sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox/);
  assert.ok(!/allow-same-origin/.test(csp), 'the app-origin page runs in an opaque origin');
  // Tracking code: saved by an admin, but NEVER drawn on the app's own host (path, share link or staff preview).
  await a.must('sites', { action: 'save-settings', site_id: s.id, theme_primary: '#112233', head_code: '<script src="https://stats.example.com/a.js"></script>', body_code: '<script>window.bodyCode=1</script>' });
  await setContent(a, s.pages[0].id, [heading('With code')], { head_code: '<script>window.pageCode=1</script>' });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const onApp = await pub(`/site/${s.slug}`);
  assert.ok(!onApp.body.includes('stats.example.com') && !onApp.body.includes('bodyCode') && !onApp.body.includes('pageCode'), 'owner code is not drawn on the app host');
  assert.match(onApp.headers['content-security-policy'], /sandbox/); assert.ok(!/allow-same-origin/.test(onApp.headers['content-security-policy']));
  const share = await a.must('sites', { action: 'share-link', site_id: s.id });
  const sh = await pub(share.path);
  assert.ok(!sh.body.includes('stats.example.com') && !sh.body.includes('pageCode'));
  assert.ok(!/allow-same-origin/.test(sh.headers['content-security-policy']) && /sandbox/.test(sh.headers['content-security-policy']));
  const prev = await a.b.get(`/crm/sites/preview/${s.pages[0].id}?project=${a.projectId}`);
  assert.ok(!prev.body.includes('stats.example.com') && !prev.body.includes('pageCode'));
  assert.ok(/sandbox/.test(prev.headers['content-security-policy']) && !/allow-same-origin/.test(prev.headers['content-security-policy']));
  // On a verified custom domain (a different origin) the owner's code is drawn, and no app cookie is set there.
  const dom = await a.must('sites', { action: 'add-domain', domain: 'www.codeowner.example.com', site_id: s.id });
  await q("UPDATE site_domains SET status='verified' WHERE id=?", [dom.id]);
  const { forgetHost } = await import('../src/routes/sites-public.js'); forgetHost('www.codeowner.example.com');
  const custom = await app.inject({ method: 'GET', url: '/', headers: { ...UA, host: 'www.codeowner.example.com' } });
  assert.equal(custom.statusCode, 200);
  assert.ok(custom.body.includes('https://stats.example.com/a.js') && custom.body.includes('bodyCode') && custom.body.includes('pageCode'), 'code is drawn on the custom domain');
  assert.equal(custom.headers['content-security-policy'], undefined);
  const cookies = [].concat(custom.headers['set-cookie'] || []).join(';');
  assert.ok(!/rh_session|rh_csrf/.test(cookies), 'no app cookie on a customer domain');
  const post = await app.inject({ method: 'POST', url: '/_e', headers: { ...UA, host: 'www.codeowner.example.com', 'content-type': 'application/json' }, payload: JSON.stringify({ k: 'rating', v: 4, p: s.pages[0].id }) });
  assert.ok(!/rh_session|rh_csrf/.test([].concat(post.headers['set-cookie'] || []).join(';')), 'no app cookie on a customer-domain POST');
});

test('isolation: another workspace cannot read, edit, publish or use anything of this one, and ids from elsewhere are refused', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await makeSite(a);
  assert.equal((await b.act('sites', { action: 'publish-site', site_id: s.id })).statusCode, 404);
  assert.equal((await b.b.get(`/crm/sites?format=json&project=${b.projectId}&site=${s.id}`)).statusCode, 404);
  assert.equal((await b.b.get(`/crm/site-builder?format=json&project=${b.projectId}&page=${s.pages[0].id}`)).statusCode, 404);
  assert.equal((await b.act('site-builder', { action: 'save-page', page_id: s.pages[0].id, content: JSON.stringify({ sections: [] }) })).statusCode, 404);
  assert.equal((await b.act('sites', { action: 'delete-page', site_id: s.id, page_id: s.pages[0].id })).statusCode, 404);
  assert.equal((await b.b.get(`/crm/sites/preview/${s.pages[0].id}?project=${b.projectId}`)).statusCode, 404, 'the draft preview is project-checked');
  // A's form cannot be placed on B's page; neither can A's timer or chat widget.
  const aToken = await makeForm(a, 'A form');
  const mine = await makeSite(b, 'website', { name: 'B site' });
  const bad = await b.act('site-builder', { action: 'save-page', page_id: mine.pages[0].id, content: JSON.stringify({ sections: [{ columns: [{ elements: [{ type: 'form', form_token: aToken }] }] }] }) });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error, /not in this project/);
  const timer = await a.must('sites', { action: 'save-timer', name: 'A timer', kind: 'evergreen', minutes: '30' });
  const badTimer = await b.act('site-builder', { action: 'save-page', page_id: mine.pages[0].id, content: JSON.stringify({ sections: [{ columns: [{ elements: [{ type: 'countdown', timer_id: String(timer.id) }] }] }] }) });
  assert.equal(badTimer.statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM site_sites WHERE workspace_id=?', [b.workspaceId])).n), 1);
  // The same workspace in another project is also separate.
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId);
  const r = await a.b.get(`/crm/sites?format=json&project=${p2}&site=${s.id}`);
  assert.equal(r.statusCode, 404, 'a site belongs to one project');
});

test('roles: a member builds drafts but cannot publish, share, connect a domain or add tracking code; a viewer only reads', async () => {
  const a = await tenant('owner-a@example.com');
  const member = await a.addUser('member'); const viewer = await a.addUser('viewer');
  const s = await makeSite(member, 'funnel', { name: 'Member funnel' });
  await setContent(member, s.pages[0].id, [heading('Built by a member')]);
  for (const action of ['publish-site', 'unpublish-site', 'share-link', 'archive-site']) assert.equal((await member.act('sites', { action, site_id: s.id })).statusCode, 403, action);
  assert.equal((await member.act('sites', { action: 'add-domain', domain: 'www.example.org' })).statusCode, 403);
  assert.equal((await member.act('sites', { action: 'save-settings', site_id: s.id, head_code: '<script>1</script>' })).statusCode, 403);
  const withCode = await member.act('site-builder', { action: 'save-page', page_id: s.pages[0].id, content: JSON.stringify({ sections: [], head_code: '<script>x</script>' }) });
  assert.equal(withCode.statusCode, 403);
  assert.equal((await member.act('sites', { action: 'save-settings', site_id: s.id, theme_primary: '#445566' })).statusCode, 200, 'settings without code are fine');
  assert.equal((await viewer.act('sites', { action: 'create-site', kind: 'website', name: 'No' })).statusCode, 403);
  assert.equal((await viewer.b.get(`/crm/sites?format=json&project=${a.projectId}&site=${s.id}`)).statusCode, 200);
  await a.must('sites', { action: 'save-settings', site_id: s.id, head_code: '<script>stats()</script>' });
  await member.must('sites', { action: 'save-settings', site_id: s.id, head_code: '<script>stats()</script>', theme_primary: '#445566' });
  assert.equal(S.parseSettings((await one('SELECT settings FROM site_sites WHERE id=?', [s.id])).settings).head_code, '<script>stats()</script>', 'a member saving other settings keeps the admin\'s code');
  await member.must('site-builder', { action: 'save-page', page_id: s.pages[0].id, content: JSON.stringify({ sections: [] }) });
});

test('analytics: views are counted once per request from real browsers, bots and previews are not, clicks redirect to the stored target only', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  await setContent(a, s.pages[0].id, [heading('Offer'), { id: 'abcdef01', type: 'button', label: 'Call', href: 'https://example.com/book', track: true }, { id: 'abcdef02', type: 'button', label: 'Go on', href: 'next:', track: true }]);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  await pub(`/site/${s.slug}`, { referer: 'https://www.google.com/search?q=roof' });
  await pub(`/site/${s.slug}`, { 'user-agent': 'Googlebot/2.1' });
  await settle();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_events WHERE kind='view'")).n), 1, 'a bot view is not counted');
  const ev = await one("SELECT * FROM site_events WHERE kind='view'");
  assert.equal(ev.ref_host, 'google.com'); assert.equal(ev.device, 'desktop'); assert.match(ev.visitor_hash, /^[a-f0-9]{32}$/);
  assert.ok(!JSON.stringify(ev).includes('127.0.0.1') && !JSON.stringify(ev).includes('Mozilla') && !JSON.stringify(ev).includes('Chrome/'), 'no raw IP or user agent is stored (W5.4 keeps only the browser family name, for the browser report)');
  const go = await pub(`/site/${s.slug}/_go/${s.pages[0].id}/abcdef01`);
  assert.equal(go.statusCode, 302); assert.equal(go.headers.location, 'https://example.com/book');
  const next = await pub(`/site/${s.slug}/_go/${s.pages[0].id}/abcdef02`);
  assert.equal(next.headers.location, `/site/${s.slug}/thanks`);
  assert.equal((await pub(`/site/${s.slug}/_go/${s.pages[0].id}/abcdef99`)).statusCode, 404, 'an element that does not exist redirects nowhere');
  assert.equal((await pub(`/site/${s.slug}/_go/${s.pages[0].id}/abcdef01?to=https://evil.example`)).headers.location, 'https://example.com/book', 'the target never comes from the request');
  await settle();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_events WHERE kind='click'")).n), 3);
  const page = (await a.read('sites', '&tab=analytics&range=7')).extra.data;
  assert.equal(page.totals.views, 1); assert.equal(page.totals.clicks, 3);
  assert.equal(page.pages[0].page_title, 'Offer'); assert.equal(page.referrers[0].source, 'google.com');
  // Another workspace's analytics never include these rows.
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.read('sites', '&tab=analytics')).extra.data.totals.views, 0);
});

test('beacon: visitors can send ratings, popup and video events only; anything else, or a page that is not live, is refused', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const post = (body, path = `/site/${s.slug}/_e`) => createBrowser(app).post(path, body, UA);
  assert.equal((await post({ k: 'rating', v: 5, p: s.pages[0].id })).statusCode, 204);
  assert.equal((await post({ k: 'lead', v: 1, p: s.pages[0].id })).statusCode, 400, 'a visitor cannot invent a lead');
  assert.equal((await post({ k: 'order', p: s.pages[0].id })).statusCode, 400);
  assert.equal((await post({ k: 'rating', v: 9, p: s.pages[0].id })).statusCode, 400);
  assert.equal((await post({ k: 'video', v: -1, p: s.pages[0].id })).statusCode, 400);
  assert.equal((await post({ k: 'rating', v: 3, p: 999999 })).statusCode, 204, 'a page that is not on this site records nothing');
  const other = await tenant('owner-b@example.com'); const o = await makeSite(other); await other.must('sites', { action: 'publish-site', site_id: o.id });
  assert.equal((await post({ k: 'rating', v: 3, p: o.pages[0].id })).statusCode, 204);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM site_events WHERE site_id=?', [o.id])).n), 0, 'a page of another site cannot be written through this one');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_events WHERE kind='rating'")).n), 1);
  assert.equal((await post({ k: 'rating', v: 5, p: s.pages[0].id }, '/site/zzz-unknown/_e')).statusCode, 404);
});

test('lead hook: a form submitted inside a published page counts as that page\'s lead; a made-up reference counts nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const token = await makeForm(a);
  const s = await makeSite(a, 'funnel', { form_token: token });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const page = await pub(`/site/${s.slug}`);
  const m = new RegExp(`/f/${token}\\?embed=1&amp;rhs=(\\d+\\.\\d+\\.A)`).exec(page.body);
  assert.ok(m, 'the form is framed with a site/page/variant reference');
  const rhs = m[1];
  const submit = (ref, email) => createBrowser(app).post(`/f/${token}`, { request_key: randomUUID(), name: 'Dana', email, answers: {} }, { ...UA, accept: 'application/json', referer: `http://localhost:3000/f/${token}?embed=1&rhs=${ref}` });
  assert.equal((await submit(rhs, 'dana@example.com')).statusCode, 200);
  assert.equal((await submit('99999.99999.A', 'eli@example.com')).statusCode, 200);
  assert.equal((await submit(`${rhs.split('.')[0]}.99999.A`, 'fay@example.com')).statusCode, 200);
  await settle();
  const leads = await q("SELECT page_id, variant FROM site_events WHERE kind='lead'");
  assert.equal(leads.length, 1); assert.equal(Number(leads[0].page_id), Number(rhs.split('.')[1]));
  const stats = (await a.read('sites', '&tab=analytics')).extra.data.pages[0];
  assert.equal(stats.leads, 1); assert.equal(stats.visitors, 1);
});

test('split test: a visitor keeps one version, results count per version, stopping with a winner copies it, only an admin may stop', async () => {
  const a = await tenant('owner-a@example.com');
  const member = await a.addUser('member');
  const s = await makeSite(a);
  const pageId = s.pages[0].id;
  await setContent(a, pageId, [heading('Original headline')]);
  await a.must('sites', { action: 'ab-start', site_id: s.id, page_id: pageId, goal: 'click' });
  assert.equal((await a.act('sites', { action: 'ab-start', site_id: s.id, page_id: pageId })).statusCode, 409, 'one test per page at a time');
  await member.must('site-builder', { action: 'save-page', page_id: pageId, variant: 'B', content: JSON.stringify({ sections: [{ columns: [{ elements: [heading('Better headline')] }] }] }) });
  await a.must('sites', { action: 'ab-weights', site_id: s.id, page_id: pageId, w_B: '100' });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const first = await pub(`/site/${s.slug}`);
  assert.equal(first.statusCode, 200);
  const cookie = /rhv_\d+=([A-D])/.exec(String(first.headers['set-cookie']));
  assert.ok(cookie, 'the version is remembered in a cookie');
  const seen = /Better headline|Original headline/.exec(first.body)[0];
  const again = await createBrowser(app, { cookie: String(first.headers['set-cookie']).split(',').map((c) => c.split(';')[0].trim()).join('; ') }).get(`/site/${s.slug}`, UA);
  assert.ok(again.body.includes(seen), 'a returning visitor sees the same version');
  const res = await a.read('sites', `&site=${s.id}`);
  assert.equal(res.extra.tests.find((t) => t.page_id === pageId).test.status, 'running');
  assert.equal((await member.act('sites', { action: 'stop-test', site_id: s.id, page_id: pageId, winner: 'B' })).statusCode, 403);
  await a.must('sites', { action: 'stop-test', site_id: s.id, page_id: pageId, winner: 'B' });
  assert.match((await pub(`/site/${s.slug}`)).body, /Better headline/, 'the winner is now the live page');
  assert.equal((await a.act('sites', { action: 'stop-test', site_id: s.id, page_id: pageId })).statusCode, 409);
  assert.equal(S.parseSettings(JSON.stringify({ x: 1 })).x, 1);
});

test('split test: unpublished or foreign variations are never served, and variant results use only that page\'s events', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  const pageId = s.pages[0].id;
  await a.must('sites', { action: 'ab-start', site_id: s.id, page_id: pageId, goal: 'lead' });
  await a.must('site-builder', { action: 'save-page', page_id: pageId, variant: 'B', content: JSON.stringify({ sections: [{ columns: [{ elements: [heading('Unpublished B')] }] }] }) });
  await a.must('sites', { action: 'ab-weights', site_id: s.id, page_id: pageId, w_B: '100' });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  await a.must('site-builder', { action: 'save-page', page_id: pageId, variant: 'B', content: JSON.stringify({ sections: [{ columns: [{ elements: [heading('Edited after publish')] }] }] }) });
  for (let i = 0; i < 6; i++) { const r = await pub(`/site/${s.slug}`); assert.ok(!r.body.includes('Edited after publish'), 'a variation edit is a draft until the next publish'); }
  const results = (await a.read('sites', `&site=${s.id}`)).extra.tests.find((t) => t.page_id === pageId).results;
  assert.deepEqual(results.rows.map((r) => r.variant), ['A', 'B']);
  assert.ok(results.rows.every((r) => r.verdict === 'baseline' || r.verdict === 'not enough data yet'));
});

test('domains: a TXT record proves ownership, an unverified or foreign host serves nothing, a verified host serves its site at /', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await makeSite(a);
  await setContent(a, s.pages[0].id, [heading('On my domain')]);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  assert.equal((await a.act('sites', { action: 'add-domain', domain: '127.0.0.1' })).statusCode, 400);
  assert.equal((await a.act('sites', { action: 'add-domain', domain: 'not a domain' })).statusCode, 400);
  const added = await a.must('sites', { action: 'add-domain', domain: 'WWW.Customer-Roofing.example.com', site_id: s.id });
  assert.equal(added.domain, 'www.customer-roofing.example.com');
  assert.equal((await b.act('sites', { action: 'add-domain', domain: 'www.customer-roofing.example.com' })).statusCode, 409, 'a domain belongs to one account');
  const host = { host: 'www.customer-roofing.example.com' };
  assert.notEqual((await app.inject({ method: 'GET', url: '/', headers: { ...UA, ...host } })).body.includes('On my domain'), true, 'not verified, not served');
  assert.equal((await pub('/site/_domain-ok?domain=www.customer-roofing.example.com')).statusCode, 404, 'no certificate for an unverified name');
  const row = await one('SELECT * FROM site_domains WHERE id=?', [added.id]);
  const wrong = await D.verifyDomain(a.scope, { domain_id: added.id }, { resolver: { resolveTxt: async () => [['rankhub-verify=wrong']] }, tlsProbe: async () => ({ ok: false }) });
  assert.equal(wrong.status, 'pending'); assert.match(wrong.detail, /different value/);
  const none = await D.verifyDomain(a.scope, { domain_id: added.id }, { resolver: { resolveTxt: async () => { throw Object.assign(new Error('x'), { code: 'ENODATA' }); } }, tlsProbe: async () => ({ ok: false }) });
  assert.equal(none.status, 'pending');
  await assert.rejects(D.verifyDomain(b.scope, { domain_id: added.id }), /not found/i, 'another workspace cannot check it');
  const good = await D.verifyDomain(a.scope, { domain_id: added.id }, { resolver: { resolveTxt: async () => [[`rankhub-verify=${row.verify_token}`]] }, tlsProbe: async () => ({ ok: false, reason: 'no certificate yet' }) });
  assert.equal(good.status, 'verified'); assert.equal(good.ssl_status, 'pending'); assert.match(good.detail, /HTTPS not ready/);
  const { forgetHost } = await import('../src/routes/sites-public.js'); forgetHost('www.customer-roofing.example.com');
  const home = await app.inject({ method: 'GET', url: '/', headers: { ...UA, ...host } });
  assert.equal(home.statusCode, 200); assert.match(home.body, /On my domain/);
  assert.equal((await app.inject({ method: 'GET', url: '/thanks', headers: { ...UA, ...host } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/login', headers: { ...UA, ...host } })).statusCode, 404, 'the app\'s own pages are not reachable on a customer domain');
  assert.equal((await app.inject({ method: 'GET', url: '/crm/sites', headers: { ...UA, ...host } })).statusCode, 404);
  assert.equal((await pub('/site/_domain-ok?domain=www.customer-roofing.example.com')).statusCode, 200);
  assert.equal((await pub('/site/_domain-ok?domain=evil.example.com')).statusCode, 404);
  const robots = await app.inject({ method: 'GET', url: '/robots.txt', headers: { ...UA, ...host } });
  assert.match(robots.body, /Sitemap: https:\/\/www\.customer-roofing\.example\.com\/sitemap\.xml/);
  const map = await app.inject({ method: 'GET', url: '/sitemap.xml', headers: { ...UA, ...host } });
  assert.match(map.body, /<loc>https:\/\/www\.customer-roofing\.example\.com\/<\/loc>/);
  // Domain events count for the owner's site, and the page's canonical link uses the domain.
  assert.match(home.body, /<link rel="canonical" href="https:\/\/www\.customer-roofing\.example\.com\/">/);
  // POST endpoints exist at the root of a verified domain, and on an unknown host they do not.
  assert.equal((await app.inject({ method: 'POST', url: '/_e', headers: { ...UA, ...host, 'content-type': 'application/json' }, payload: JSON.stringify({ k: 'rating', v: 4, p: s.pages[0].id }) })).statusCode, 204);
  assert.equal((await app.inject({ method: 'POST', url: '/_e', headers: { ...UA, host: 'unknown.example.net', 'content-type': 'application/json' }, payload: '{}' })).statusCode, 404);
  // Removing the domain stops serving it.
  await a.must('sites', { action: 'remove-domain', domain_id: added.id }); forgetHost('www.customer-roofing.example.com');
  assert.notEqual((await app.inject({ method: 'GET', url: '/', headers: { ...UA, ...host } })).body.includes('On my domain'), true);
});

test('timers: evergreen starts per person and is shared by the email image and the page; keys cannot be forged or reused across contacts', async () => {
  const a = await tenant('owner-a@example.com');
  const t = await a.must('sites', { action: 'save-timer', name: 'Offer clock', kind: 'evergreen', minutes: '90', expiry_redirect: 'https://example.com/expired' });
  const timer = (await T.listTimers(a.scope))[0];
  const c1 = Number((await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,'One','one@example.com')", [a.workspaceId, a.projectId])).insertId);
  const c2 = Number((await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,'Two','two@example.com')", [a.workspaceId, a.projectId])).insertId);
  const full = await T.timerByToken(timer.token);
  const k1 = T.emailKey(full, c1);
  const img = await pub(`/site/timer/${timer.token}/${k1}.png`);
  assert.equal(img.statusCode, 200); assert.equal(img.headers['content-type'], 'image/png');
  assert.equal(img.headers['cache-control'], 'no-store, max-age=0');
  assert.equal((await pub(`/site/timer/${timer.token}/${k1.replace(/^\d+/, String(c2))}.png`)).statusCode, 404, 'another contact\'s id with this signature is refused');
  assert.equal((await pub(`/site/timer/${timer.token}/x.png`)).statusCode, 404, 'an evergreen clock belongs to one person');
  assert.equal((await pub(`/site/timer/${'0'.repeat(32)}/${k1}.png`)).statusCode, 404);
  const start = await one('SELECT who_hash, started_at FROM site_timer_starts WHERE timer_id=?', [t.id]);
  assert.ok(start && !start.who_hash.includes(String(c1)) && start.who_hash.length === 32, 'the start is stored under a hash');
  const d1 = await T.deadlineFor(full, `c:${c1}`); const d1b = await T.deadlineFor(full, `c:${c1}`);
  assert.equal(d1, d1b, 'asking again does not restart the clock');
  assert.equal(d1 - new Date(start.started_at).getTime(), 90 * 60000);
  assert.notEqual(await T.deadlineFor(full, `c:${c2}`) === d1, true, 'each contact has a clock of their own');
  // The email draft merge produces the personal image address; a timer from another project produces nothing.
  const merged = await renderLinks({ workspaceId: a.workspaceId, projectId: a.projectId }, `<img src="{{timer.${timer.token}}}"> {{timer.${'1'.repeat(32)}}}`, c1);
  assert.ok(merged.includes(`/site/timer/${timer.token}/${k1}.png`)); assert.ok(!merged.includes('{{timer.'));
  const b = await tenant('owner-b@example.com');
  assert.ok(!(await renderLinks({ workspaceId: b.workspaceId, projectId: b.projectId }, `{{timer.${timer.token}}}`, 1)).includes(timer.token), 'another workspace cannot use this timer');
  // On a page: past the deadline a countdown with a redirect sends the visitor on.
  const s = await makeSite(a, 'funnel');
  await setContent(a, s.pages[0].id, [heading('Hurry'), { type: 'countdown', timer_id: String(t.id), label: 'Ends in' }]);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const live = await pub(`/site/${s.slug}?k=${k1}`);
  assert.equal(live.statusCode, 200); assert.match(live.body, /class="cd" data-deadline="/);
  await q('UPDATE site_timer_starts SET started_at = (NOW() - INTERVAL 5 HOUR) WHERE timer_id=?', [t.id]);
  const gone = await pub(`/site/${s.slug}?k=${k1}`);
  assert.equal(gone.statusCode, 302); assert.equal(gone.headers.location, 'https://example.com/expired');
});

test('timers: fixed and recurring kinds save, and a bad value is a plain 400', async () => {
  const a = await tenant('owner-a@example.com');
  await a.must('sites', { action: 'save-timer', name: 'Black out', kind: 'fixed', at: '2030-01-01T00:00:00Z' });
  await a.must('sites', { action: 'save-timer', name: 'Weekly', kind: 'recurring', weekday: '3', time: '18:00', tz: 'America/New_York' });
  assert.equal((await a.act('sites', { action: 'save-timer', name: 'Bad', kind: 'fixed', at: 'tomorrow' })).statusCode, 400);
  assert.equal((await a.act('sites', { action: 'save-timer', name: 'Bad', kind: 'recurring', weekday: '3', time: '18:00', tz: 'Nowhere/Land' })).statusCode, 400);
  assert.equal((await T.listTimers(a.scope)).length, 2);
});

test('QR: contact card and bulk creation, scans counted from the trigger link, and a download of the image', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const v = await a.must('qr-codes', { action: 'save-qr', kind: 'vcard', name: 'Card', card_name: 'Ann Lee', card_phone: '859-555-0142', card_email: 'ann@example.com', card_org: 'Roofing LLC', card_url: 'https://example.com' });
  const row = await one('SELECT * FROM crm_qr_codes WHERE id=?', [v.id]);
  assert.equal(row.kind, 'vcard'); assert.match(row.payload, /^BEGIN:VCARD\r\nVERSION:3\.0\r\nFN:Ann Lee/);
  assert.equal((await a.act('qr-codes', { action: 'save-qr', kind: 'vcard', name: 'X', card_name: 'A', card_email: 'nope' })).statusCode, 400);
  const bulk = await a.must('qr-codes', { action: 'save-qr-bulk', bulk: 'Sign one | https://example.com/one\nSign two | https://example.com/two', track: '1' });
  assert.equal(bulk.created, 2);
  assert.equal((await a.act('qr-codes', { action: 'save-qr-bulk', bulk: 'Good | https://example.com/ok\nBad line no address' })).statusCode, 400);
  assert.equal((await a.act('qr-codes', { action: 'save-qr-bulk', bulk: 'Bad | javascript:alert(1)' })).statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_qr_codes WHERE workspace_id=?', [a.workspaceId])).n), 3, 'a bulk with one bad line makes none of them');
  const link = await one("SELECT code FROM crm_trigger_links WHERE name='QR: Sign one'");
  await pub(`/l/${link.code}`);
  const list = (await a.read('qr-codes')).extra.codes;
  assert.equal(Number(list.find((c) => c.name === 'Sign one').scans), 1);
  const png = await a.b.get(`/crm/qr/${v.id}.png?project=${a.projectId}`);
  assert.equal(png.statusCode, 200); assert.equal(png.headers['content-type'], 'image/png');
  assert.equal((await b.b.get(`/crm/qr/${v.id}.png?project=${b.projectId}`)).statusCode, 404, 'another workspace cannot download it');
  assert.equal((await createBrowser(app).get(`/crm/qr/${v.id}.png?project=${a.projectId}`)).statusCode, 302, 'signed-out visitors are sent to log in');
});

test('page files: export and import between sites; elements that point outside the project are dropped, not trusted', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const token = await makeForm(a, 'Form');
  const s = await makeSite(a, 'funnel', { form_token: token });
  const doc = JSON.stringify(await S.exportPage(a.scope, s.pages[0].id));
  const copy = await makeSite(a, 'website', { name: 'Second' });
  const imp = await a.must('sites', { action: 'import-page', site_id: copy.id, document: doc });
  assert.equal(imp.dropped, 0);
  assert.ok(JSON.stringify((await S.getPage(a.scope, imp.id)).content).includes(token), 'the same project keeps its form');
  const foreign = await makeSite(b, 'website', { name: 'Elsewhere' });
  const imp2 = await b.must('sites', { action: 'import-page', site_id: foreign.id, document: doc });
  assert.ok(imp2.dropped >= 1, 'a form from another workspace is dropped on import');
  assert.ok(!JSON.stringify((await S.getPage(b.scope, imp2.id)).content).includes(token));
  assert.equal((await b.act('sites', { action: 'import-page', site_id: foreign.id, document: '{"format":"other"}' })).statusCode, 400);
  assert.equal((await b.act('sites', { action: 'import-page', site_id: copy.id, document: doc })).statusCode, 404, 'cannot import into someone else\'s site');
  const url = await b.act('sites', { action: 'import-url', site_id: foreign.id, url: 'http://127.0.0.1/secret' });
  assert.equal(url.statusCode, 400, 'only https addresses are fetched');
});

test('saved sections: a global one follows edits, a saved one is copied, workspace-wide ones reach other projects, others do not', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await makeSite(a, 'website', { name: 'Main' });
  await setContent(a, s.pages[0].id, [heading('Footer promise')]);
  const page = await S.getPage(a.scope, s.pages[0].id);
  const secId = page.content.sections[0].id;
  const glob = await a.must('site-builder', { action: 'save-section', page_id: s.pages[0].id, section_id: secId, name: 'Shared footer', kind: 'global' });
  const copy = await a.must('site-builder', { action: 'save-section', page_id: s.pages[0].id, section_id: secId, name: 'Copied footer', kind: 'saved', workspace_wide: '1' });
  const second = await makeSite(a, 'website', { name: 'Other' });
  await a.must('site-builder', { action: 'insert-saved', page_id: second.pages[0].id, saved_id: glob.id });
  await a.must('site-builder', { action: 'insert-saved', page_id: second.pages[0].id, saved_id: copy.id });
  await a.must('sites', { action: 'publish-site', site_id: second.id });
  assert.match((await pub(`/site/${second.slug}`)).body, /Footer promise/);
  // Edit the global section: the page that points at it changes with no change to the page itself.
  const sections = (await S.getSaved(a.scope, glob.id)).sections; sections[0].columns[0].elements[0].text = 'Updated promise';
  await a.must('site-builder', { action: 'save-section', saved_id: glob.id, name: 'Shared footer', kind: 'global', content: JSON.stringify({ sections }) });
  const after = (await pub(`/site/${second.slug}`)).body;
  assert.match(after, /Updated promise/); assert.match(after, /Footer promise/, 'the copied section kept its own text');
  // Another workspace sees none of it.
  assert.equal((await b.read('sites', '&tab=sections')).extra.saved.length, 0);
  assert.equal((await b.act('site-builder', { action: 'insert-saved', page_id: 1, saved_id: glob.id })).statusCode, 404);
  // Workspace-wide: visible from a second project of the same workspace.
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId);
  const list = (await a.b.get(`/crm/sites?format=json&project=${p2}&tab=sections`)).json().extra.saved;
  assert.deepEqual(list.map((x) => x.name), ['Copied footer']);
});

test('settings and nav: the menu text becomes a drop-down and a mega menu on the live site; bad links are refused', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a, 'website', { name: 'Menu site', template_key: 'service-site' });
  await a.must('sites', { action: 'save-settings', site_id: s.id, nav_text: 'Home | page:home\nServices | page:services\n  Roof repair | page:services\nMore\n  [Guides]\n    Read | https://example.com/read', footer: 'Footer words', seo_description: 'Default words', meta_name_0: 'author', meta_content_0: 'Ann', css: 'h1{letter-spacing:1px}' });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const r = await pub(`/site/${s.slug}`);
  assert.match(r.body, /<nav class="site-nav"/); assert.match(r.body, /class="sub mega"/); assert.match(r.body, /Footer words/);
  assert.match(r.body, /<meta name="author" content="Ann">/); assert.match(r.body, /letter-spacing:1px/);
  assert.match(r.body, /<meta name="description" content="Default words">/);
  assert.equal((await a.act('sites', { action: 'save-settings', site_id: s.id, nav_text: 'Bad | javascript:alert(1)' })).statusCode, 400);
  assert.equal((await a.act('sites', { action: 'save-settings', site_id: s.id, css: '@import url(https://evil.example/x.css);' })).statusCode, 400);
  assert.equal((await a.act('sites', { action: 'update-site', site_id: s.id, slug: 'static' })).statusCode, 400);
  const other = await makeSite(a, 'website', { name: 'Taken' });
  assert.equal((await a.act('sites', { action: 'update-site', site_id: other.id, slug: s.slug })).statusCode, 409, 'a site address is unique');
});

test('audit log: creating, saving, publishing, domains and tests are recorded with who did them', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  await setContent(a, s.pages[0].id, [heading('Audit me')]);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  await a.must('sites', { action: 'add-domain', domain: 'audit.example.org' });
  const rows = (await a.read('sites', '&tab=audit')).extra.audit;
  const actions = rows.map((r) => r.action);
  for (const want of ['site.created', 'site.page_saved', 'site.published', 'site.domain_added']) assert.ok(actions.includes(want), want);
  assert.ok(rows.every((r) => r.actor === 'owner-a@example.com'));
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.read('sites', '&tab=audit')).extra.audit.length, 0, 'another workspace\'s log is separate');
});

test('limits and validation on every public surface: unknown sites, odd paths and oversized bodies answer plainly', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await makeSite(a);
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  for (const path of ['/site/nope-nope', '/site/ab', `/site/${s.slug}/..%2f..%2fetc`, `/site/${s.slug}/UPPER`, `/site/${s.slug}/a/b/c`, `/site/${s.slug}/_go/abc/def`, `/site/${s.slug}/_share/short`, '/site/timer/zzz/x.png']) {
    const r = await pub(path); assert.ok([404, 400].includes(r.statusCode), `${path} -> ${r.statusCode}`);
  }
  const big = await createBrowser(app).post(`/site/${s.slug}/_e`, { k: 'rating', v: 3, pad: 'x'.repeat(40000) }, UA);
  assert.equal(big.statusCode, 413);
  assert.equal((await pub(`/site/${s.slug}/sitemap.xml`)).statusCode, 200);
  assert.match((await pub(`/site/${s.slug}/sitemap.xml`)).body, /<loc>/);
});
