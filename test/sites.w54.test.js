// GHL parity W5.4 (sites sitemap, site and blog analytics, QR codes, blog features, nested layouts) against the real app and the test database.
// Needs the test database. The pure rules are in sites.w54.pure.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const S = await import('../src/sites/store.js');
const { createContactTx } = await import('../src/crm/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const settle = () => new Promise((r) => setTimeout(r, 250));
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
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
  const addUser = async (role) => mk(Number((await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${randomUUID().slice(0, 6)}@${email.split('@')[1]}`, hashPassword('longenough123'), `${role} user`, role])).insertId), role);
  return { workspaceId, userId, projectId, ...owner, addUser };
}
const anon = () => createBrowser(app);
const pub = (path, headers = {}) => anon().get(path, { ...UA, ...headers });
const form = (path, fields, headers = {}) => app.inject({ method: 'POST', url: path, headers: { ...UA, 'content-type': 'application/x-www-form-urlencoded', ...headers }, payload: new URLSearchParams(fields).toString() }); // no session and no CSRF cookie, as a reader's browser sends it
const mkSite = async (a, kind, name) => { const r = await a.must('sites', { action: 'create-site', kind, name, template_key: kind === 'blog' ? 'blog-home' : kind === 'funnel' ? 'lead-capture' : 'blank-website' }); return { id: r.id, slug: r.slug, pages: (await S.getSite(a.scope, r.id)).pages }; };
const publish = (a, s) => a.must('sites', { action: 'publish-site', site_id: s.id });
const post = (a, s, extra) => a.must('sites', { action: 'save-post', site_id: s.id, body: 'Body text', status: 'draft', ...extra });
const setContent = (a, pageId, elements, extra = {}) => a.must('site-builder', { action: 'save-page', page_id: pageId, content: JSON.stringify({ sections: [{ columns: [{ span: 12, elements }] }], ...extra }) });
const SANDBOXED = (r) => /sandbox/.test(r.headers['content-security-policy'] || '') && !/allow-same-origin/.test(r.headers['content-security-policy'] || '');
const layout = (a, s, extra) => a.must('sites', { action: 'save-blog-layout', site_id: s.id, ...extra });

test('D-A1-160 sitemap: only published pages and live posts, with a last-change date; noindex, draft and deleted ones are left out', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await mkSite(a, 'blog', 'Roof blog');
  await post(a, s, { title: 'Live post', slug: 'live-post', status: 'published' });
  await post(a, s, { title: 'Hidden post', slug: 'hidden-post', status: 'published', noindex: '1' });
  await post(a, s, { title: 'Gone post', slug: 'gone-post', status: 'published' });
  await post(a, s, { title: 'Draft post', slug: 'draft-post' });
  await a.must('sites', { action: 'delete-post', post_id: (await one("SELECT id FROM site_blog_posts WHERE slug='gone-post'")).id });
  assert.equal((await pub(`/site/${s.slug}/sitemap.xml`)).statusCode, 404, 'a draft site has no sitemap');
  await publish(a, s);
  const map = await pub(`/site/${s.slug}/sitemap.xml`);
  assert.equal(map.statusCode, 200); assert.match(map.headers['content-type'], /application\/xml/);
  assert.match(map.body, /<loc>[^<]*\/blog\/live-post<\/loc><lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
  for (const slug of ['hidden-post', 'gone-post', 'draft-post']) assert.ok(!map.body.includes(slug), `${slug} is not listed`);
  const w = await mkSite(a, 'website', 'Plain site');
  await setContent(a, w.pages[0].id, [{ type: 'heading', text: 'Hi', level: 1 }], { seo: { noindex: true } });
  await publish(a, w);
  assert.ok(!(await pub(`/site/${w.slug}/sitemap.xml`)).body.includes(`/site/${w.slug}/</loc>`), 'a page that asks not to be listed is not in the sitemap');
});

test('D-A4-029/030/031, GHL-651: channels, browsers, places, time on page, revenue and filters; no address is stored', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await mkSite(a, 'funnel', 'Estimate funnel');
  await setContent(a, s.pages[0].id, [{ type: 'heading', text: 'Hello', level: 1 }]); await publish(a, s);
  const pageId = s.pages[0].id;
  assert.equal((await pub(`/site/${s.slug}`, { referer: 'https://www.google.com/search?q=roof', 'cf-ipcountry': 'US', 'cf-region-code': 'KY', 'cf-ipcity': 'Richmond' })).statusCode, 200);
  assert.equal((await pub(`/site/${s.slug}?utm_source=fb&utm_medium=cpc&utm_campaign=spring`, { 'user-agent': 'Mozilla/5.0 Gecko/20100101 Firefox/130.0' })).statusCode, 200);
  assert.equal((await pub(`/site/${s.slug}`)).statusCode, 200);
  await settle();
  const rows = await q("SELECT channel, utm_source, utm_campaign, country, region, city, browser, ref_host FROM site_events WHERE kind='view' ORDER BY id");
  assert.deepEqual(rows.map((r) => r.channel), ['organic', 'paid', 'direct']);
  assert.deepEqual([rows[0].country, rows[0].region, rows[0].city], ['US', 'KY', 'Richmond']);
  assert.deepEqual([rows[1].utm_source, rows[1].utm_campaign, rows[1].browser], ['fb', 'spring', 'Firefox']);
  assert.ok(!JSON.stringify(await q('SELECT * FROM site_events')).includes('127.0.0.1'), 'no address is kept');
  const beacon = (body, headers = UA) => anon().post(`/site/${s.slug}/_e`, body, headers);
  assert.equal((await beacon({ k: 'dwell', p: pageId, v: 12 })).statusCode, 204);
  assert.equal((await beacon({ k: 'dwell', p: pageId, v: 99999 })).statusCode, 204);
  assert.equal((await beacon({ k: 'dwell', p: pageId, v: 50 }, { 'user-agent': 'curl/8' })).statusCode, 204);
  await settle();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_events WHERE kind='dwell'")).n), 1, 'a bot and an impossible time are not counted');
  const contact = await createContactTx(a.scope, { name: 'Buyer', email: 'buyer@example.com' });
  await q("INSERT INTO site_orders (workspace_id, project_id, site_id, contact_id, request_key, status, subtotal_cents, total_cents) VALUES (?,?,?,?,?,?,?,?)", [a.workspaceId, a.projectId, s.id, contact.id, randomUUID(), 'paid', 25000, 25000]);
  await q("INSERT INTO site_orders (workspace_id, project_id, site_id, contact_id, request_key, status, subtotal_cents, total_cents) VALUES (?,?,?,?,?,?,?,?)", [a.workspaceId, a.projectId, s.id, contact.id, randomUUID(), 'cancelled', 99900, 99900]);
  const d = (await a.read('sites', '&tab=analytics&range=30')).extra.data;
  assert.equal(d.totals.views, 3);
  assert.deepEqual(d.channels.map((c) => c.label).sort(), ['direct', 'organic', 'paid']);
  assert.equal(d.geo.countries[0].label, 'US'); assert.equal(d.geo.cities[0].label, 'Richmond');
  assert.ok(d.browsers.some((x) => x.label === 'Firefox'));
  assert.equal(d.dwell.visits, 1); assert.equal(d.dwell.avg_seconds, 12); assert.equal(d.dwell.quick_exit_rate, 100);
  assert.equal(d.revenue.orders, 1, 'a cancelled order is not revenue'); assert.equal(d.revenue.revenue_cents, 25000); assert.equal(d.revenue.avg_cart_cents, 25000); assert.equal(d.revenue.earnings_per_view_cents, Math.round(25000 / 3));
  assert.equal((await a.read('sites', '&tab=analytics&channel=paid')).extra.data.totals.views, 1, 'channel filter');
  assert.equal((await a.read('sites', '&tab=analytics&country=US')).extra.data.totals.views, 1, 'country filter');
  assert.equal((await a.read('sites', '&tab=analytics&asset=blog')).extra.data.totals.views, 0, 'kind filter');
  assert.equal((await a.read('sites', `&tab=analytics&site_filter=${s.id}`)).extra.data.steps.length, 2, 'funnel steps are listed for one funnel');
  const other = (await b.read('sites', '&tab=analytics')).extra.data;
  assert.equal(other.totals.views, 0); assert.equal(other.revenue.orders, 0); assert.deepEqual(other.channels, []);
  const api = await a.b.get(`/api/v1/ghl/funnels/analytics?locationId=${a.projectId}&funnelId=${s.id}`, { accept: 'application/json' });
  assert.equal(api.statusCode, 200, api.body); assert.equal(api.json().totals.views, 3);
  assert.equal((await b.b.get(`/api/v1/ghl/funnels/analytics?locationId=${b.projectId}&funnelId=${s.id}`, { accept: 'application/json' })).json().totals.views, 0);
});

test('D-A4-058 blog analytics: views and time per post, devices, categories and author-page visits', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await mkSite(a, 'blog', 'Blog');
  const cat = await a.must('sites', { action: 'save-category', site_id: s.id, name: 'Tips' });
  const au = await a.must('sites', { action: 'save-author', site_id: s.id, name: 'Jane Doe', bio: 'Roofer' });
  await post(a, s, { title: 'One', slug: 'one', status: 'published', category_id: cat.id, author_id: au.id });
  await post(a, s, { title: 'Two', slug: 'two', status: 'published' });
  await publish(a, s);
  const one1 = await one("SELECT id FROM site_blog_posts WHERE slug='one'");
  await pub(`/site/${s.slug}/blog/one`); await pub(`/site/${s.slug}/blog/one`, { 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17) Mobile Safari' }); await pub(`/site/${s.slug}/blog/two`);
  await pub(`/site/${s.slug}/blog/author/jane-doe`);
  await anon().post(`/site/${s.slug}/_e`, { k: 'dwell', po: one1.id, v: 40 }, UA);
  await settle();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_events WHERE post_id=? AND kind='view'", [one1.id])).n), 2);
  const d = (await a.read('sites', '&tab=analytics')).extra.blogData;
  assert.equal(d.top_posts[0].title, 'One'); assert.equal(d.top_posts[0].views, 2); assert.equal(d.top_posts[0].avg_seconds, 40);
  assert.deepEqual(d.devices.map((x) => x.label).sort(), ['desktop', 'mobile']);
  assert.ok(d.categories.some((c) => c.label === 'Tips' && c.n === 2));
  assert.equal(d.author_clicks[0].label, 'Jane Doe');
  const api = await a.b.get(`/api/v1/ghl/blogs/analytics?locationId=${a.projectId}&blogId=${s.id}`, { accept: 'application/json' });
  assert.equal(api.statusCode, 200, api.body); assert.equal(api.json().top_posts[0].views, 2);
  const unpublishedDwell = await anon().post(`/site/${s.slug}/_e`, { k: 'dwell', po: 999999, v: 40 }, UA);
  assert.equal(unpublishedDwell.statusCode, 204);
});

test('D-A4-060 comments: held for approval, escaped, rate limited, honeypot and spam caught, owner replies; members and other workspaces cannot moderate', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a, 'blog', 'Blog');
  await post(a, s, { title: 'Live post', slug: 'live-post', status: 'published' });
  await publish(a, s);
  assert.equal((await form(`/site/${s.slug}/_comment`, { post: 'live-post', author_name: 'Sam', body: 'Before comments are switched on' })).statusCode, 404, 'comments are off until the layout turns them on');
  assert.equal((await member.act('sites', { action: 'save-blog-layout', site_id: s.id, comments: '1' })).statusCode, 403);
  await layout(a, s, { comments: '1', template: 'list' }); await publish(a, s);
  const res = await form(`/site/${s.slug}/_comment`, { post: 'live-post', author_name: 'Sam', body: 'Great read XYZ' });
  assert.equal(res.statusCode, 303); assert.match(res.headers.location, /\/blog\/live-post\?commented=1/);
  assert.ok(!(await pub(`/site/${s.slug}/blog/live-post`)).body.includes('Great read XYZ'), 'a new comment waits for approval');
  const list = (await a.read('sites', `&site=${s.id}`)).extra;
  assert.equal(list.pendingComments, 1);
  const c1 = list.comments[0];
  assert.equal((await member.act('sites', { action: 'moderate-comment', comment_id: c1.id, decision: 'approve' })).statusCode, 403);
  assert.equal((await b.act('sites', { action: 'moderate-comment', comment_id: c1.id, decision: 'approve' })).statusCode, 404);
  await a.must('sites', { action: 'moderate-comment', comment_id: c1.id, decision: 'approve' });
  assert.match((await pub(`/site/${s.slug}/blog/live-post`)).body, /Great read XYZ/);
  await form(`/site/${s.slug}/_comment`, { post: 'live-post', author_name: '<img src=x onerror=alert(1)>', body: '<script>alert(1)</script>\nsecond line' });
  const evil = await one("SELECT id FROM site_blog_comments WHERE author_name LIKE '<img%'"); await a.must('sites', { action: 'moderate-comment', comment_id: evil.id, decision: 'approve' });
  const page = (await pub(`/site/${s.slug}/blog/live-post`)).body;
  assert.ok(!/<script>alert\(1\)|<img src=x/.test(page), 'comment text is escaped'); assert.ok(page.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal((await form(`/site/${s.slug}/_comment`, { post: 'live-post', author_name: 'Bot', body: 'hello there', website: 'http://spam.example' })).statusCode, 303);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_blog_comments WHERE author_name='Bot'")).n), 0, 'a filled hidden field is dropped');
  await form(`/site/${s.slug}/_comment`, { post: 'live-post', author_name: 'Linker', body: 'see http://a.example http://b.example http://c.example' });
  assert.equal((await one("SELECT status FROM site_blog_comments WHERE author_name='Linker'")).status, 'spam');
  assert.ok(!(await pub(`/site/${s.slug}/blog/live-post`)).body.includes('Linker'));
  assert.equal((await form(`/site/${s.slug}/_comment`, { post: 'no-such-post', author_name: 'Sam', body: 'Hello there' })).statusCode, 404);
  assert.equal((await form(`/site/${s.slug}/_comment`, { post: 'live-post', author_name: '', body: 'Hello there' })).statusCode, 400);
  let last = 303; for (let i = 0; i < 6; i++) last = (await form(`/site/${s.slug}/_comment`, { post: 'live-post', author_name: 'Fan', body: `Comment number ${i} here` })).statusCode;
  assert.equal(last, 429, 'one visitor cannot flood a post');
  const reply = await a.must('sites', { action: 'reply-comment', comment_id: c1.id, body: 'Thanks, Sam.', author_name: 'Wes' });
  const row = await one('SELECT parent_id, is_staff, status FROM site_blog_comments WHERE id=?', [reply.id]);
  assert.deepEqual([Number(row.parent_id), Number(row.is_staff), row.status], [Number(c1.id), 1, 'approved']);
  assert.match((await pub(`/site/${s.slug}/blog/live-post`)).body, /Thanks, Sam\./);
  assert.equal((await member.act('sites', { action: 'reply-comment', comment_id: c1.id, body: 'Nope nope' })).statusCode, 403);
  const api = await a.b.get(`/api/v1/ghl/blogs/comments?locationId=${a.projectId}&blogId=${s.id}&status=approved`, { accept: 'application/json' });
  assert.equal(api.statusCode, 200, api.body); assert.ok(api.json().count >= 2);
  assert.equal((await b.b.get(`/api/v1/ghl/blogs/comments?locationId=${b.projectId}&blogId=${s.id}`, { accept: 'application/json' })).statusCode, 404);
  await a.must('sites', { action: 'moderate-comment', comment_id: c1.id, decision: 'delete' });
  assert.equal(Number((await one('SELECT COUNT(*) n FROM site_blog_comments WHERE id=? OR parent_id=?', [c1.id, c1.id])).n), 0, 'deleting a comment takes its replies');
});

test('D-A4-062 deleted posts: off the site at once, restorable as drafts, deleted for good only by an owner', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a, 'blog', 'Blog');
  const live = await post(a, s, { title: 'Live post', slug: 'live-post', status: 'published' });
  const draft = await post(a, s, { title: 'Mine', slug: 'mine' });
  await publish(a, s);
  assert.equal((await member.act('sites', { action: 'delete-post', post_id: live.id })).statusCode, 403);
  await a.must('sites', { action: 'delete-post', post_id: live.id });
  assert.equal((await pub(`/site/${s.slug}/blog/live-post`)).statusCode, 404);
  assert.ok(!(await pub(`/site/${s.slug}/sitemap.xml`)).body.includes('live-post')); assert.ok(!(await pub(`/site/${s.slug}/rss.xml`)).body.includes('Live post'));
  const x = (await a.read('sites', `&site=${s.id}`)).extra;
  assert.deepEqual(x.trash.map((p) => p.title), ['Live post']); assert.ok(!x.posts.some((p) => p.title === 'Live post'));
  assert.equal((await b.act('sites', { action: 'restore-post', post_id: live.id })).statusCode, 404);
  assert.equal((await member.act('sites', { action: 'restore-post', post_id: live.id })).statusCode, 403, 'a member cannot bring back a post that was live');
  assert.equal((await a.act('sites', { action: 'purge-post', post_id: live.id })).statusCode, 200, 'an owner may delete it for good');
  assert.equal(await one('SELECT id FROM site_blog_posts WHERE id=?', [live.id]), null);
  await member.must('sites', { action: 'delete-post', post_id: draft.id });
  assert.equal((await member.act('sites', { action: 'purge-post', post_id: draft.id })).statusCode, 403);
  const back = await member.must('sites', { action: 'restore-post', post_id: draft.id });
  assert.equal(back.status, 'draft'); assert.equal((await a.act('sites', { action: 'purge-post', post_id: draft.id })).statusCode, 409, 'only a deleted post can be purged');
  const gone = await post(a, s, { title: 'Again', slug: 'again', status: 'published' });
  await a.must('sites', { action: 'delete-post', post_id: gone.id });
  assert.ok(await one('SELECT id FROM site_blog_posts WHERE id=? AND deleted_at IS NOT NULL', [gone.id]), 'a deleted post is kept, marked');
  assert.equal((await a.must('sites', { action: 'restore-post', post_id: gone.id })).status, 'draft', 'a restored post comes back as a draft, not live');
});

test('D-A4-059 CSV import: preview first, drafts only for members, scheduling for owners, caps, one blog only, and a safe export', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a, 'blog', 'Blog');
  await a.must('sites', { action: 'save-category', site_id: s.id, name: 'Tips' });
  const csv = 'title,body,author,category,publish_at\n"First post","Hello\n\nWorld <b>bold</b>",Ann,Tips,2099-01-01T09:00\n"=cmd|calc","text",Ann,,\nNo body,,Ann,,\n';
  const pv = await a.must('sites', { action: 'preview-csv', site_id: s.id, csv });
  assert.equal(pv.valid, 2); assert.equal(pv.invalid, 1); assert.equal(Number((await one('SELECT COUNT(*) n FROM site_blog_posts')).n), 0, 'a preview saves nothing');
  const m = await member.must('sites', { action: 'import-csv', site_id: s.id, csv });
  assert.equal(m.imported, 2); assert.equal(m.scheduled, 0);
  assert.deepEqual((await q('SELECT status FROM site_blog_posts ORDER BY id')).map((r) => r.status), ['draft', 'draft'], 'a member cannot schedule');
  await q('DELETE FROM site_blog_posts');
  const o = await a.must('sites', { action: 'import-csv', site_id: s.id, csv });
  assert.equal(o.imported, 2); assert.equal(o.scheduled, 1);
  const first = await one("SELECT status, category_id, body FROM site_blog_posts WHERE title='First post'");
  assert.equal(first.status, 'scheduled'); assert.ok(first.category_id); assert.match(first.body, /<b>bold<\/b>/, 'stored as text; it is escaped when drawn');
  await publish(a, s);
  assert.ok(!(await pub(`/site/${s.slug}/blog/first-post`)).body.includes('<b>bold</b>'), 'and a scheduled post in the future is not public');
  assert.equal((await a.act('sites', { action: 'import-csv', site_id: s.id, csv: `title,body\n${Array.from({ length: 201 }, (_, i) => `t${i},b`).join('\n')}` })).statusCode, 400);
  assert.equal((await a.act('sites', { action: 'import-csv', site_id: s.id, csv: 'a,b\n1,2' })).statusCode, 400);
  assert.equal((await b.act('sites', { action: 'import-csv', site_id: s.id, csv })).statusCode, 404, 'another workspace cannot import into this blog');
  assert.equal((await a.act('sites', { action: 'import-csv', site_id: s.id, csv: 'title,body\nbad,' })).statusCode, 422);
  const ex = await a.must('sites', { action: 'export-csv', site_id: s.id });
  assert.ok(ex.csv.includes("'=cmd|calc"), 'a title that starts with = is exported as text');
});

test('D-A4-065 auto-save and preview: a separate slot, a draft is created for new work, previews are staff only and sandboxed', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a, 'blog', 'Blog');
  const created = await member.must('sites', { action: 'autosave-post', site_id: s.id, title: 'Typed so far', body: 'half a thought' });
  assert.equal(created.created, true);
  const row = await one('SELECT status, title FROM site_blog_posts WHERE id=?', [created.id]); assert.equal(row.status, 'draft'); assert.equal(row.title, 'Typed so far');
  const again = await member.must('sites', { action: 'autosave-post', site_id: s.id, post_id: created.id, title: 'Typed so far', body: 'a whole thought' });
  assert.equal(again.created, false);
  assert.equal((await one('SELECT body FROM site_blog_posts WHERE id=?', [created.id])).body, 'half a thought', 'the saved text is not touched by an auto-save');
  const edit = (await member.read('sites', `&site=${s.id}&post=${created.id}`)).extra;
  assert.equal(edit.autosave.fields.body, 'a whole thought');
  const prev = await member.b.get(`/crm/sites/post-preview/${created.id}?project=${a.projectId}&autosave=1`);
  assert.equal(prev.statusCode, 200); assert.ok(SANDBOXED(prev)); assert.match(prev.body, /a whole thought/); assert.match(prev.body, /noindex/);
  const saved = await member.b.get(`/crm/sites/post-preview/${created.id}?project=${a.projectId}`);
  assert.match(saved.body, /half a thought/);
  assert.equal((await b.b.get(`/crm/sites/post-preview/${created.id}?project=${b.projectId}`)).statusCode, 404, 'another workspace cannot preview it');
  assert.equal((await anon().get(`/crm/sites/post-preview/${created.id}?project=${a.projectId}`)).statusCode, 302, 'a signed-out visitor is sent to log in');
  await a.must('sites', { action: 'save-post', site_id: s.id, post_id: created.id, title: 'Final', body: 'final text', status: 'draft' });
  assert.equal((await one('SELECT autosave_json FROM site_blog_posts WHERE id=?', [created.id])).autosave_json, null, 'a real Save clears the auto-saved copy');
  const live = await post(a, s, { title: 'Live', slug: 'live', status: 'published' });
  assert.equal((await member.act('sites', { action: 'autosave-post', site_id: s.id, post_id: live.id, title: 'x', body: 'y' })).statusCode, 403);
  assert.equal((await b.act('sites', { action: 'autosave-post', site_id: s.id, post_id: live.id, title: 'x', body: 'y' })).statusCode, 404);
  assert.equal((await a.act('sites', { action: 'autosave-post', site_id: s.id, title: '', body: '' })).statusCode, 400);
});

test('D-A4-061/063/064 authors, layout extras, featured post, search and the subscribe box with its RSS email campaign', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a, 'blog', 'Blog');
  assert.equal((await a.act('sites', { action: 'save-author', site_id: s.id, name: 'Jane', photo_url: 'https://example.com/j.jpg' })).statusCode, 400, 'a photo needs a description');
  assert.equal((await b.act('sites', { action: 'save-author', site_id: s.id, name: 'Intruder' })).statusCode, 404);
  const au = await member.must('sites', { action: 'save-author', site_id: s.id, name: 'Jane Doe', bio: 'Roofer for <b>20</b> years', photo_url: 'https://example.com/j.jpg', photo_alt: 'Jane on a roof', links: 'Site | https://example.com' });
  const cat = await a.must('sites', { action: 'save-category', site_id: s.id, name: 'Tips' });
  const p1 = await post(a, s, { title: 'Roof care', slug: 'roof-care', status: 'published', author_id: au.id, category_id: cat.id, body: '## Why\n\ntext\n\n### How\n\nmore', featured: '1' });
  await post(a, s, { title: 'Gutters', slug: 'gutters', status: 'published', body: 'about gutters' });
  await post(a, s, { title: 'Siding', slug: 'siding', status: 'published', body: 'about siding' });
  assert.equal(Number((await one('SELECT featured FROM site_blog_posts WHERE id=?', [p1.id])).featured), 1);
  const m = await member.must('sites', { action: 'save-post', site_id: s.id, title: 'Member draft', body: 'x', featured: '1' });
  assert.equal(Number((await one('SELECT featured FROM site_blog_posts WHERE id=?', [m.id])).featured), 0, 'only an owner or admin can feature a post');
  await layout(a, s, { template: 'magazine', toc: '1', search: '1', author_box: '1', related: '1', subscribe: '1', cat_nav: 'top' });
  assert.equal((await member.act('sites', { action: 'save-blog-layout', site_id: s.id, template: 'grid' })).statusCode, 403);
  assert.equal((await a.act('sites', { action: 'save-blog-layout', site_id: s.id, template: 'evil' })).statusCode, 400);
  await publish(a, s);
  const list = (await pub(`/site/${s.slug}/blog`)).body;
  assert.match(list, /class="post-card hero"/); assert.match(list, /class="catnav"/); assert.match(list, /class="blog-search"/); assert.match(list, /class="sub-box"/);
  assert.ok(list.indexOf('Roof care') < list.indexOf('Gutters'), 'the featured post leads');
  const found = (await pub(`/site/${s.slug}/blog?q=siding`)).body; assert.match(found, /Siding/); assert.ok(!found.includes('Gutters')); assert.match(found, /noindex/);
  assert.ok((await pub(`/site/${s.slug}/blog?q=%25_%27%22`)).statusCode === 200, 'wildcards and quotes in a search are harmless');
  const page = (await pub(`/site/${s.slug}/blog/roof-care`)).body;
  assert.match(page, /class="toc"/); assert.match(page, /<h2 id="why">Why<\/h2>/); assert.match(page, /class="author-box"/); assert.match(page, /Jane on a roof/); assert.ok(!page.includes('<b>20</b>'), 'the bio is escaped');
  const authorPage = (await pub(`/site/${s.slug}/blog/author/jane-doe`)).body; assert.match(authorPage, /Roofer for/); assert.match(authorPage, /Posts by Jane Doe/);
  await a.must('sites', { action: 'save-author', site_id: s.id, author_id: au.id, name: 'Jane Smith', bio: 'New bio' });
  assert.equal((await one('SELECT author_name, author_slug FROM site_blog_posts WHERE id=?', [p1.id])).author_slug, 'jane-smith', 'posts follow their profile');
  assert.equal(Number((await a.read('sites', `&site=${s.id}`)).extra.authors[0].posts), 1);
  // subscribe
  const sub = await form(`/site/${s.slug}/_subscribe`, { email: 'Reader@Example.com', name: 'Reader' });
  assert.equal(sub.statusCode, 303); await form(`/site/${s.slug}/_subscribe`, { email: 'reader@example.com' });
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE email='reader@example.com' AND workspace_id=?", [a.workspaceId])).n), 1, 'the same reader twice is one contact');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_contact_tags WHERE tag=? AND workspace_id=?', [`blog-subscriber-${s.id}`, a.workspaceId])).n), 1);
  assert.equal((await form(`/site/${s.slug}/_subscribe`, { email: 'not-an-email' })).statusCode, 400);
  assert.equal((await form(`/site/${s.slug}/_subscribe`, { email: 'bot@example.com', website: 'x' })).statusCode, 303);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE email='bot@example.com'")).n), 0);
  assert.equal((await member.act('sites', { action: 'start-feed-campaign', site_id: s.id })).statusCode, 403);
  assert.equal((await b.act('sites', { action: 'start-feed-campaign', site_id: s.id })).statusCode, 404);
  const fc = await a.must('sites', { action: 'start-feed-campaign', site_id: s.id, subject: 'New: {title}' });
  const rss = await one('SELECT feed_url, list_id, auto_send, status FROM crm_rss_campaigns WHERE id=? AND workspace_id=?', [fc.rss_id, a.workspaceId]);
  assert.match(rss.feed_url, new RegExp(`/site/${s.slug}/blog/rss\\.xml$`)); assert.equal(Number(rss.auto_send), 0, 'drafts unless the owner turns automatic sending on'); assert.ok(rss.list_id);
  const again = await a.must('sites', { action: 'start-feed-campaign', site_id: s.id, subject: 'New: {title}' });
  assert.equal(again.rss_id, fc.rss_id, 'pressing it again updates the same feed campaign');
});

test('GHL-691: the latest-posts element can be limited to a category or an author, and it works inside a nested row', async () => {
  const a = await tenant('owner-a@example.com');
  const w = await mkSite(a, 'website', 'Site');
  const cat = await a.must('sites', { action: 'save-category', site_id: w.id, name: 'Tips' });
  await post(a, w, { title: 'In category', slug: 'in-cat', status: 'published', category_id: cat.id, author_name: 'Ann Lee' });
  await post(a, w, { title: 'Elsewhere', slug: 'elsewhere', status: 'published', author_name: 'Bo Chen' });
  const row = { type: 'row', columns: [{ span: 6, elements: [{ type: 'heading', text: 'Left side', level: 1 }, { type: 'blog_list', count: 5, category: 'tips' }] }, { span: 6, elements: [{ type: 'blog_list', count: 5, author: 'bo-chen' }] }] };
  await setContent(a, w.pages[0].id, [row]);
  await publish(a, w);
  const html = (await pub(`/site/${w.slug}`)).body;
  assert.match(html, /<div class="row inner">/); assert.match(html, /Left side/);
  const [left, right] = html.split('<div class="col" style="flex:6 1 0">').slice(1);
  assert.ok(left.includes('In category') && !left.includes('Elsewhere'), 'the left list is only the Tips category');
  assert.ok(right.includes('Elsewhere') && !right.includes('In category'), 'the right list is only Bo Chen');
});

test('GHL-721/724 QR codes: more kinds, a destination that can change after printing, unique scans, per-code numbers, and no open redirect', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const rev = await a.must('qr-codes', { action: 'save-qr', kind: 'review', name: 'Review us', target_url: 'https://g.page/r/abc/review', track: '1' });
  const row = await one('SELECT kind, link_id, target_url FROM crm_qr_codes WHERE id=?', [rev.id]);
  assert.equal(row.kind, 'review'); assert.ok(row.link_id); assert.match(row.target_url, /\/l\/[a-f0-9]{10}$/, 'a counted code points at the trigger link');
  const code = row.target_url.split('/l/')[1];
  const scan = (ua, ip = '10.0.0.1') => app.inject({ method: 'GET', url: `/l/${code}`, headers: { 'user-agent': ua }, remoteAddress: ip });
  const r1 = await scan('PhoneA/1'); assert.equal(r1.statusCode, 302); assert.equal(r1.headers.location, 'https://g.page/r/abc/review');
  await scan('PhoneA/1'); await scan('PhoneB/1', '10.0.0.2');
  const x = (await a.read('qr-codes', `&stats=${rev.id}`)).extra;
  const mine = x.codes.find((c) => Number(c.id) === Number(rev.id)); assert.equal(Number(mine.scans), 3); assert.equal(Number(mine.unique_scans), 2);
  assert.equal(x.stats.scans, 3); assert.equal(x.stats.unique_scans, 2); assert.ok(x.stats.series.length >= 1);
  await a.must('qr-codes', { action: 'update-qr', qr_id: rev.id, target_url: 'https://example.com/new-review' });
  assert.equal((await scan('PhoneC/1', '10.0.0.3')).headers.location, 'https://example.com/new-review', 'the printed code stays; the destination moves');
  assert.equal((await a.act('qr-codes', { action: 'update-qr', qr_id: rev.id, target_url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await a.act('qr-codes', { action: 'update-qr', qr_id: rev.id, target_url: '//evil.example' })).statusCode, 400, 'only a full http or https address');
  assert.equal((await b.act('qr-codes', { action: 'update-qr', qr_id: rev.id, target_url: 'https://evil.example' })).statusCode, 404);
  assert.equal((await b.read('qr-codes', `&stats=${rev.id}`)).extra.stats, null, 'another workspace sees no numbers');
  const plain = await a.must('qr-codes', { action: 'save-qr', kind: 'form', name: 'Form', target_url: 'https://example.com/form' });
  assert.equal((await a.act('qr-codes', { action: 'update-qr', qr_id: plain.id, target_url: 'https://example.com/other' })).statusCode, 409, 'an uncounted code has its address inside the picture');
  const pay = await a.must('qr-codes', { action: 'save-qr', kind: 'pay', name: 'Pay', target_url: 'https://buy.stripe.com/test', track: '1' }); assert.equal(pay.kind, 'pay');
  const call = await a.must('qr-codes', { action: 'save-qr', kind: 'call', name: 'Call', phone: '(859) 555-0100' });
  assert.equal((await one('SELECT payload, link_id FROM crm_qr_codes WHERE id=?', [call.id])).payload, 'tel:8595550100');
  const sms = await a.must('qr-codes', { action: 'save-qr', kind: 'sms', name: 'Text', phone: '+18595550100', message: 'Hi there' });
  assert.equal((await one('SELECT payload FROM crm_qr_codes WHERE id=?', [sms.id])).payload, 'sms:+18595550100?body=Hi%20there');
  const mail = await a.must('qr-codes', { action: 'save-qr', kind: 'email', name: 'Mail', email: 'a@example.com', message: 'Quote' });
  assert.equal((await one('SELECT payload FROM crm_qr_codes WHERE id=?', [mail.id])).payload, 'mailto:a@example.com?subject=Quote');
  assert.equal((await a.act('qr-codes', { action: 'save-qr', kind: 'call', name: 'Bad', phone: 'abc' })).statusCode, 400);
  assert.equal((await a.act('qr-codes', { action: 'save-qr', kind: 'email', name: 'Bad', email: 'nope' })).statusCode, 400);
  assert.equal((await a.act('qr-codes', { action: 'update-qr', qr_id: call.id, target_url: 'https://example.com' })).statusCode, 409);
  const png = await a.b.get(`/crm/qr/${call.id}.png?project=${a.projectId}`); assert.equal(png.statusCode, 200); assert.match(png.headers['content-type'], /image\/png/);
  // the QR element on a page: scans carry the element
  const w = await mkSite(a, 'website', 'Site');
  await setContent(a, w.pages[0].id, [{ type: 'row', columns: [{ span: 12, elements: [{ id: 'abcdef12', type: 'qr', kind: 'review', url: 'https://example.com/r', track: '1' }] }] }]);
  await publish(a, w);
  assert.match((await pub(`/site/${w.slug}`)).body, /class="qr"/, 'the QR element inside a nested row is drawn');
  const go = await pub(`/site/${w.slug}/_q/${w.pages[0].id}/abcdef12`); assert.equal(go.statusCode, 302); assert.equal(go.headers.location, 'https://example.com/r');
  await pub(`/site/${w.slug}/_q/${w.pages[0].id}/abcdef12`, { 'user-agent': 'Other/1' });
  await settle();
  const ev = await q("SELECT ref_id, visitor_hash FROM site_events WHERE kind='qr'"); assert.equal(ev.length, 2); assert.ok(ev.every((e) => e.ref_id === 'abcdef12'));
  const pageScans = (await a.read('qr-codes')).extra.pageScans;
  assert.equal(pageScans[0].element, 'abcdef12'); assert.equal(pageScans[0].scans, 2); assert.equal(pageScans[0].unique_scans, 2);
  assert.equal((await pub(`/site/${w.slug}/_q/${w.pages[0].id}/zzzzzzzz`)).statusCode, 404, 'the target is read from the saved page, never from the request');
});

test('D-A4-027 nested layout is validated on save: a row cannot hold a row, and a form inside it is still checked against the workspace', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const w = await mkSite(a, 'website', 'Site');
  const save = (content) => a.act('site-builder', { action: 'save-page', page_id: w.pages[0].id, content: JSON.stringify(content) });
  const heading = { type: 'heading', text: 'In a row', level: 1 };
  assert.equal((await save({ sections: [{ columns: [{ elements: [{ type: 'row', columns: [{ elements: [heading] }, { elements: [heading] }] }] }] }] })).statusCode, 200);
  assert.equal((await save({ sections: [{ columns: [{ elements: [{ type: 'row', columns: [{ elements: [{ type: 'row', columns: [{ elements: [] }] }] }] }] }] }] })).statusCode, 400);
  const bf = await b.must('lead-forms', { action: 'create', title: 'B form', stage_id: (await b.read('pipelines')).extra.stages[0].id, form_type: 'form' });
  assert.equal((await save({ sections: [{ columns: [{ elements: [{ type: 'row', columns: [{ elements: [{ type: 'form', form_token: bf.token }] }] }] }] }] })).statusCode, 400, "another workspace's form inside a row is refused");
  assert.equal((await save({ sections: [{ columns: [{ elements: [{ type: 'instagram_feed', count: 6, columns: 3 }] }] }] })).statusCode, 200);
  await publish(a, w);
  assert.ok(!(await pub(`/site/${w.slug}`)).body.includes('class="el el-instagram_feed'), 'the Instagram feed draws nothing while its flag is off');
});
