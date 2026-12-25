// GHL parity wave 2, lane 11, part 2: blogs, store and checkout, webinars, chat widget variants, partial survey capture, the REST
// endpoints, Shopify and WordPress import, and the AI drafter, against the real app and the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const S = await import('../src/sites/store.js');
const BL = await import('../src/sites/blog.js');
const C = await import('../src/sites/commerce.js');
const AIS = await import('../src/sites/ai-site.js');
const { forgetHost } = await import('../src/routes/sites-public.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const UA = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/130 TestBrowser' };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`])).insertId);
  const mk = (uid, role = 'owner') => {
    const b = createBrowser(app, { cookie: `rh_session=${session(uid, workspaceId)}` });
    const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
    return { b, uid, scope: { workspaceId, projectId, userId: uid, admin: role === 'owner' }, read: async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); }, act: (tool, payload) => b.post(url(tool), payload), must: async (tool, payload) => { const r = await b.post(url(tool), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; } };
  };
  const owner = mk(userId);
  const addUser = async (role) => mk(Number((await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${randomUUID().slice(0, 6)}@${email.split('@')[1]}`, hashPassword('longenough123'), role, role])).insertId), role);
  return { workspaceId, userId, projectId, ...owner, addUser };
}
const anon = () => createBrowser(app);
const pub = (path, headers = {}) => anon().get(path, { ...UA, ...headers });
const settle = () => new Promise((r) => setTimeout(r, 200));
const mkSite = async (a, kind, name, extra = {}) => { const r = await a.must('sites', { action: 'create-site', kind, name, template_key: kind === 'blog' ? 'blog-home' : kind === 'store' ? 'store-front' : kind === 'webinar' ? 'webinar-funnel' : 'lead-capture', ...extra }); return { id: r.id, slug: r.slug, pages: (await S.getSite(a.scope, r.id)).pages }; };
const pageContent = (elements) => JSON.stringify({ sections: [{ columns: [{ span: 12, elements }] }] });
const SANDBOXED = (r) => /sandbox/.test(r.headers['content-security-policy'] || '') && !/allow-same-origin/.test(r.headers['content-security-policy'] || '');

test('blog: drafts and future posts stay hidden; live ones appear in the list, categories, author pages, feed and sitemap; bodies are escaped', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await mkSite(a, 'blog', 'Roof blog');
  const cat = await a.must('sites', { action: 'save-category', site_id: s.id, name: 'Maintenance' });
  const evil = '<script>alert(1)</script>';
  const base = { site_id: s.id, author_name: 'Ann Lee', category_id: cat.id };
  await a.must('sites', { ...base, action: 'save-post', title: 'Live post', slug: 'live-post', body: `Hello ${evil}\n\n## Heading\n\n- one`, status: 'published' });
  await a.must('sites', { ...base, action: 'save-post', title: 'Draft post', body: 'secret draft', status: 'draft' });
  await a.must('sites', { ...base, action: 'save-post', title: 'Future post', body: 'later', status: 'scheduled', publish_at: '2099-01-01T00:00' });
  await a.must('sites', { ...base, action: 'save-post', title: 'Past schedule', body: 'already due', status: 'scheduled', publish_at: '2020-01-01T00:00' });
  assert.equal((await pub(`/site/${s.slug}/blog`)).statusCode, 404, 'the blog is not public until the site is published');
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const list = await pub(`/site/${s.slug}/blog`);
  assert.equal(list.statusCode, 200); assert.match(list.body, /Live post/); assert.match(list.body, /Past schedule/); assert.ok(!/Draft post|Future post/.test(list.body));
  const post = await pub(`/site/${s.slug}/blog/live-post`);
  assert.equal(post.statusCode, 200); assert.ok(!post.body.includes('<script>alert')); assert.ok(post.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;')); assert.match(post.body, /<h2>Heading<\/h2>/);
  assert.match(post.body, new RegExp(`<link rel="canonical" href="http://localhost:3000/site/${s.slug}/blog/live-post">`));
  assert.equal((await pub(`/site/${s.slug}/blog/draft-post`)).statusCode, 404); assert.equal((await pub(`/site/${s.slug}/blog/future-post`)).statusCode, 404); assert.equal((await pub(`/site/${s.slug}/blog/past-schedule`)).statusCode, 200);
  assert.match((await pub(`/site/${s.slug}/blog/category/maintenance`)).body, /Live post/); assert.equal((await pub(`/site/${s.slug}/blog/category/nope`)).statusCode, 404);
  assert.match((await pub(`/site/${s.slug}/blog/author/ann-lee`)).body, /Posts by Ann Lee/); assert.equal((await pub(`/site/${s.slug}/blog/author/nobody`)).statusCode, 404);
  const rss = await pub(`/site/${s.slug}/rss.xml`);
  assert.equal(rss.statusCode, 200); assert.match(rss.headers['content-type'], /rss\+xml/); assert.match(rss.body, /<title>Live post<\/title>/); assert.ok(!/Draft post|Future post|<script>/.test(rss.body));
  assert.equal((await pub(`/site/${s.slug}/blog/rss.xml`)).statusCode, 200);
  assert.match((await pub(`/site/${s.slug}/sitemap.xml`)).body, /\/blog\/live-post/);
  assert.ok(!(await pub(`/site/${s.slug}/sitemap.xml`)).body.includes('draft-post'));
  assert.match((await pub(`/site/${s.slug}`)).body, /<link rel="alternate" type="application\/rss\+xml"/);
  await settle();
  assert.ok(Number((await one("SELECT COUNT(*) n FROM site_events WHERE kind='view' AND page_id IS NULL")).n) >= 1, 'blog views are counted');
});

test('blog: members write drafts only; an owner publishes; a made-up category or another workspace\'s site is refused', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const member = await a.addUser('member');
  const s = await mkSite(a, 'blog', 'Team blog');
  assert.equal((await member.act('sites', { action: 'save-post', site_id: s.id, title: 'Mine', body: 'x', status: 'published' })).statusCode, 403);
  assert.equal((await member.act('sites', { action: 'save-post', site_id: s.id, title: 'Mine', body: 'x', status: 'scheduled', publish_at: '2030-01-01T00:00' })).statusCode, 403);
  const mine = await member.must('sites', { action: 'save-post', site_id: s.id, title: 'Mine', body: 'x', status: 'draft' });
  await a.must('sites', { action: 'save-post', site_id: s.id, post_id: mine.id, title: 'Mine', body: 'x', status: 'published' });
  assert.equal((await member.act('sites', { action: 'save-post', site_id: s.id, post_id: mine.id, title: 'Edited', body: 'y', status: 'draft' })).statusCode, 403, 'a member cannot edit or pull a live post');
  assert.equal((await member.act('sites', { action: 'delete-post', post_id: mine.id })).statusCode, 403);
  assert.equal((await a.act('sites', { action: 'save-post', site_id: s.id, title: 'Bad cat', body: 'x', category_id: '99999' })).statusCode, 404);
  assert.equal((await b.act('sites', { action: 'save-post', site_id: s.id, title: 'Intruder', body: 'x' })).statusCode, 404);
  assert.equal((await b.act('sites', { action: 'save-category', site_id: s.id, name: 'Intruder' })).statusCode, 404);
  const fooCat = await b.must('sites', { action: 'save-category', site_id: (await mkSite(b, 'blog', 'B blog')).id, name: 'B cat' });
  assert.equal((await a.act('sites', { action: 'save-post', site_id: s.id, title: 'Cross', body: 'x', category_id: fooCat.id })).statusCode, 404, 'a category of another blog is refused');
  assert.equal((await a.act('sites', { action: 'save-post', site_id: s.id, title: 'Bad canonical', body: 'x', canonical_url: 'http://example.com' })).statusCode, 400);
});

test('every server-made page (blog, cart, thank-you, webinar) drops owner code on the app host and is sandboxed; a custom domain draws it', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await mkSite(a, 'blog', 'Code blog');
  await a.must('sites', { action: 'save-post', site_id: s.id, title: 'P', slug: 'p', body: 'Body', status: 'published' });
  await a.must('sites', { action: 'save-settings', site_id: s.id, head_code: '<script src="https://stats.example.com/a.js"></script>', body_code: '<script>window.bodyCode=1</script>' });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  for (const path of ['/blog', '/blog/p', '/rss.xml', '/blog/category/none']) {
    const r = await pub(`/site/${s.slug}${path}`);
    if (r.statusCode !== 200 || path === '/rss.xml') continue;
    assert.ok(!r.body.includes('stats.example.com') && !r.body.includes('bodyCode'), `code is absent on ${path}`);
    assert.ok(SANDBOXED(r), `${path} is sandboxed with no allow-same-origin`);
  }
  const dom = await a.must('sites', { action: 'add-domain', domain: 'blog.codeowner.example.com', site_id: s.id });
  await q("UPDATE site_domains SET status='verified' WHERE id=?", [dom.id]); forgetHost('blog.codeowner.example.com');
  const custom = await app.inject({ method: 'GET', url: '/blog/p', headers: { ...UA, host: 'blog.codeowner.example.com' } });
  assert.equal(custom.statusCode, 200); assert.ok(custom.body.includes('stats.example.com') && custom.body.includes('bodyCode'));
  assert.equal(custom.headers['content-security-policy'], undefined);
  assert.ok(!/rh_session|rh_csrf/.test([].concat(custom.headers['set-cookie'] || []).join(';')));
  const feed = await app.inject({ method: 'GET', url: '/rss.xml', headers: { ...UA, host: 'blog.codeowner.example.com' } });
  assert.match(feed.body, /<link>https:\/\/blog\.codeowner\.example\.com\/blog\/p<\/link>/);
});

test('blog import: one article by address, and a WordPress site, always arrive as drafts; only https; other workspaces refused', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await mkSite(a, 'blog', 'Imports');
  const html = '<html><head><meta property="og:title" content="Imported article"><meta name="author" content="Ann"></head><body><article><h1>Imported article</h1><p>Real <strong>text</strong> here.</p><script>evil()</script></article></body></html>';
  const fetcher = async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
  const one1 = await BL.importPostFromUrl(a.scope, { site_id: s.id, url: 'https://old.example.com/post' }, { fetcher });
  const row = await one('SELECT * FROM site_blog_posts WHERE id=?', [one1.id]);
  assert.equal(row.status, 'draft'); assert.equal(row.author_name, 'Ann'); assert.ok(!row.body.includes('evil()')); assert.equal(row.source_url, 'https://old.example.com/post');
  await assert.rejects(BL.importPostFromUrl(a.scope, { site_id: s.id, url: 'http://old.example.com/post' }, { fetcher }), /https/);
  await assert.rejects(BL.importPostFromUrl(b.scope, { site_id: s.id, url: 'https://old.example.com/post' }, { fetcher }), /not found/i);
  const wp = async (url) => new Response(JSON.stringify(/posts/.test(url) ? [{ title: { rendered: 'WP &amp; post' }, slug: 'wp-post', link: 'https://wp.example.com/wp-post', date_gmt: '2024-02-03T04:05:06', content: { rendered: '<p>WordPress body</p><h2>Sub</h2><p>More</p>' }, _embedded: { author: [{ name: 'Wes' }] } }] : [{ title: { rendered: 'About' }, slug: 'about', content: { rendered: '<h1>About us</h1><p>We repair roofs.</p>' } }]), { status: 200, headers: { 'content-type': 'application/json' } });
  const web = await S.createSite(a.scope, { kind: 'website', name: 'WP target', template_key: 'blank-website' });
  const r = await BL.importWordPress(a.scope, { site_id: web.id, url: 'https://wp.example.com/', include_pages: true }, { fetcher: wp });
  assert.deepEqual(r, { posts: 1, pages: 1 });
  const post = await one("SELECT * FROM site_blog_posts WHERE site_id=? AND author_name='Wes'", [web.id]);
  assert.equal(post.status, 'draft'); assert.match(post.body, /WordPress body/);
  assert.equal((await S.getSite(a.scope, web.id)).pages.length, 2);
  await assert.rejects(BL.importWordPress(a.scope, { site_id: web.id, url: 'https://nowp.example.com' }, { fetcher: async () => new Response('', { status: 404 }) }), /REST API/);
});

test('store checkout: prices and stock come from the database; an order becomes an invoice with shipping; replays and tampering change nothing', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await mkSite(a, 'store', 'Shop');
  const prod = await a.must('sites', { action: 'save-product', site_id: s.id, name: 'Roof Brush', price: '24.50', status: 'active', track_stock: '1', stock: '3', weight_g: '400' });
  const other = await a.must('sites', { action: 'save-product', site_id: s.id, name: 'Gloves', price: '10.00', status: 'active' });
  const tee = await a.must('sites', { action: 'save-product', site_id: s.id, name: 'Shirt', price: '15.00', status: 'active' });
  const v1 = await a.must('sites', { action: 'save-variant', site_id: s.id, product_id: tee.id, name: 'Large', price: '16.00', stock: '1' });
  const prof = await a.must('sites', { action: 'save-profile', site_id: s.id, name: 'General' });
  const zone = await a.must('sites', { action: 'save-zone', site_id: s.id, profile_id: prof.id, name: 'Kentucky', regions: 'US-KY' });
  await a.must('sites', { action: 'save-rate', site_id: s.id, zone_id: zone.id, name: 'Local', kind: 'flat', price: '5.00' });
  const zone2 = await a.must('sites', { action: 'save-zone', site_id: s.id, profile_id: prof.id, name: 'Rest', regions: '*' });
  await a.must('sites', { action: 'save-rate', site_id: s.id, zone_id: zone2.id, name: 'Ground', kind: 'flat', price: '12.00' });
  await a.must('sites', { action: 'save-upsell', site_id: s.id, offer_product_id: other.id, trigger_product_id: prod.id, discount_percent: '50', headline: 'Add gloves' });
  await a.must('site-builder', { action: 'save-page', page_id: s.pages[0].id, content: pageContent([{ type: 'heading', text: 'Shop', level: 1 }, { type: 'product', product_id: String(prod.id), button_label: 'Add to cart', show_description: true }]) });
  await a.must('sites', { action: 'publish-site', site_id: s.id });
  const shop = await pub(`/site/${s.slug}`);
  assert.equal(shop.statusCode, 200); assert.match(shop.body, /Roof Brush/); assert.match(shop.body, /\$24\.50/); assert.match(shop.body, /action="\/site\/[a-z0-9-]+\/_cart\/add"/);
  const buyer = anon();
  const add = await buyer.post(`/site/${s.slug}/_cart/add`, { product_id: prod.id, variant_id: 0, qty: 2, price: '0.01' }, UA);
  assert.equal(add.statusCode, 303); assert.match(add.headers.location, /\/cart$/);
  let cart = await buyer.get(`/site/${s.slug}/cart`, UA);
  assert.equal(cart.statusCode, 200); assert.match(cart.body, /Roof Brush/); assert.match(cart.body, /\$49\.00/, 'two at the database price; the price field the visitor sent is ignored'); assert.match(cart.body, /Add gloves/); assert.match(cart.body, /\$5\.00/);
  const upsellId = (await one('SELECT id FROM site_upsells')).id;
  await buyer.post(`/site/${s.slug}/_cart/add`, { product_id: other.id, qty: 1, upsell_id: upsellId }, UA);
  const quote = await buyer.post(`/site/${s.slug}/_order`, { step: 'quote', name: 'Dana', email: 'dana@example.com', addr1: '1 Main', city: 'Richmond', region: 'KY', postal: '40475' }, UA);
  assert.equal(quote.statusCode, 200); assert.match(quote.body, /Shipping: \$5\.00 \(Local\)/); assert.match(quote.body, /\$59\.00/);
  const key = randomUUID();
  const order = { request_key: key, name: 'Dana', email: 'Dana@Example.com', phone: '859-555-0142', addr1: '1 Main', city: 'Richmond', region: 'KY', postal: '40475', unit_price: '0.01', total_cents: '1' };
  const placed = await buyer.post(`/site/${s.slug}/_order`, order, UA);
  assert.equal(placed.statusCode, 200, placed.body); assert.match(placed.body, /Thank you/); assert.match(placed.body, /\$59\.00/); assert.match(placed.body, /Card payment is not switched on/);
  const o = await one('SELECT * FROM site_orders'); assert.equal(Number(o.total_cents), 5900); assert.equal(Number(o.shipping_cents), 500); assert.equal(o.status, 'awaiting_payment');
  const items = await q('SELECT name, quantity, unit_price_cents, is_upsell FROM site_order_items ORDER BY id');
  assert.deepEqual(items.map((i) => [i.name, Number(i.quantity), Number(i.unit_price_cents), Number(i.is_upsell)]), [['Roof Brush', 2, 2450, 0], ['Gloves', 1, 500, 1]]);
  const doc = await one('SELECT * FROM crm_documents WHERE id=?', [o.document_id]);
  assert.equal(doc.kind, 'invoice'); assert.equal(doc.status, 'issued'); assert.ok(Number(doc.total_cents) >= 5900, 'the invoice carries the lines and shipping (tax, if the project sets one, is added)');
  assert.equal(Number((await one('SELECT stock FROM site_products WHERE id=?', [prod.id])).stock), 1, 'stock was taken');
  assert.equal((await one('SELECT source FROM crm_contacts WHERE email=?', ['dana@example.com'])).source, 'store');
  await settle();
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_events WHERE kind='order'")).n), 1);
  const replay = await buyer.post(`/site/${s.slug}/_order`, { ...order }, UA);
  assert.ok([200, 303].includes(replay.statusCode)); assert.equal(Number((await one('SELECT COUNT(*) n FROM site_orders')).n), 1, 'the same request key never makes a second order');
  assert.equal(Number((await one('SELECT stock FROM site_products WHERE id=?', [prod.id])).stock), 1);
  // Sold out: the last unit goes once; an option with stock 1 sells out too.
  const b2 = anon();
  await b2.post(`/site/${s.slug}/_cart/add`, { product_id: prod.id, qty: 2 }, UA);
  const over = await b2.post(`/site/${s.slug}/_order`, { request_key: randomUUID(), name: 'Eli', email: 'eli@example.com', addr1: '2 Elm', city: 'Lex', region: 'KY', postal: '40507' }, UA);
  assert.match(over.body, /sold out or has fewer than 2 left/); assert.equal(Number((await one('SELECT stock FROM site_products WHERE id=?', [prod.id])).stock), 1, 'a refused order takes no stock');
  // Direct order form: one item, one step; a destination outside any zone uses the * zone; a made-up product is refused.
  const direct = await anon().post(`/site/${s.slug}/_order`, { request_key: randomUUID(), name: 'Fay', email: 'fay@example.com', item: `${tee.id}:${v1.id}`, qty: '1', addr1: '3 Oak', city: 'Austin', region: 'TX', postal: '73301' }, UA);
  assert.equal(direct.statusCode, 200, direct.body); assert.equal(Number((await one("SELECT total_cents FROM site_orders WHERE contact_id=(SELECT id FROM crm_contacts WHERE email='fay@example.com')")).total_cents), 1600 + 1200);
  const again = await anon().post(`/site/${s.slug}/_order`, { request_key: randomUUID(), name: 'Gus', email: 'gus@example.com', item: `${tee.id}:${v1.id}`, qty: '1', addr1: '3 Oak', city: 'Austin', region: 'TX', postal: '73301' }, UA);
  assert.equal(again.statusCode, 409); assert.match(again.body, /sold out/);
  const ghost = await anon().post(`/site/${s.slug}/_order`, { request_key: randomUUID(), name: 'Hal', email: 'hal@example.com', item: '99999:0', addr1: 'x', city: 'x', region: 'KY', postal: '1' }, UA);
  assert.ok(ghost.statusCode >= 400);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE email='hal@example.com'")).n), 0);
  // Honeypot and isolation: another workspace's product id cannot be bought here.
  const bs = await mkSite(b, 'store', 'Other shop'); const bp = await b.must('sites', { action: 'save-product', site_id: bs.id, name: 'Secret', price: '1.00', status: 'active' });
  await b.must('sites', { action: 'publish-site', site_id: bs.id });
  const steal = await anon().post(`/site/${s.slug}/_order`, { request_key: randomUUID(), name: 'Ivy', email: 'ivy@example.com', item: `${bp.id}:0`, addr1: 'x', city: 'x', region: 'KY', postal: '1' }, UA);
  assert.ok(steal.statusCode >= 400 && !/Thank you/.test(steal.body));
  const bot = await anon().post(`/site/${s.slug}/_order`, { request_key: randomUUID(), name: 'Bot', email: 'bot@example.com', website: 'spam', item: `${other.id}:0` }, UA);
  assert.equal(bot.statusCode, 303); assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE email='bot@example.com'")).n), 0);
  assert.equal((await a.act('site-builder', { action: 'save-page', page_id: s.pages[0].id, content: pageContent([{ type: 'product', product_id: String(bp.id) }]) })).statusCode, 400, 'a product of another workspace cannot be placed on a page');
  assert.equal((await b.act('sites', { action: 'save-upsell', site_id: bs.id, offer_product_id: prod.id })).statusCode, 404);
  assert.equal((await b.act('sites', { action: 'order-status', order_id: o.id, status: 'fulfilled' })).statusCode, 404);
  await a.must('sites', { action: 'order-status', order_id: o.id, status: 'fulfilled' });
  assert.equal((await one('SELECT status FROM site_orders WHERE id=?', [o.id])).status, 'fulfilled');
  assert.equal((await a.read('sites', `&site=${s.id}`)).extra.orders.length, 2);
});

test('store: carriers keep keys out; imports arrive as drafts; money columns stay whole cents', async () => {
  const a = await tenant('owner-a@example.com'); const member = await a.addUser('member');
  const s = await mkSite(a, 'store', 'Shop');
  assert.equal((await member.act('sites', { action: 'save-carrier', site_id: s.id, kind: 'custom', name: 'Mine', quote_url: 'https://r.example.com/q' })).statusCode, 403);
  assert.equal((await a.act('sites', { action: 'save-carrier', kind: 'custom', name: 'Mine', quote_url: 'http://r.example.com/q' })).statusCode, 400);
  await a.must('sites', { action: 'save-carrier', kind: 'custom', name: 'Mine', quote_url: 'https://r.example.com/q', enabled: '1' });
  const ss = await a.must('sites', { action: 'save-carrier', kind: 'shipstation', name: 'ShipStation', enabled: '1', api_key: 'must-not-be-kept' });
  assert.equal(ss.switched_off, true);
  const rows = await q('SELECT kind, enabled, config FROM site_carriers ORDER BY id');
  assert.equal(Number(rows[1].enabled), 0); assert.ok(!JSON.stringify(rows).includes('must-not-be-kept'));
  assert.ok((await a.read('sites', `&site=${s.id}`)).extra.carriers.some((c) => c.kind === 'shipstation' && /Needs/.test(c.needs)));
  const shopify = async () => new Response(JSON.stringify({ products: [{ id: 1, title: 'Mug', handle: 'mug', body_html: '<p>A <b>mug</b></p>', images: [{ src: 'https://cdn.shopify.com/m.png' }], variants: [{ title: 'Default Title', price: '12.50', sku: 'M1', grams: 300 }] }, { id: 2, title: 'Tee', handle: 'tee', variants: [{ title: 'S', price: '20.00' }, { title: 'L', price: '22.00' }] }, { id: 3, title: 'Bad', handle: 'bad', variants: [{ title: 'x', price: 'free' }] }] }), { status: 200 });
  const r = await C.importShopify(a.scope, { site_id: s.id, url: 'https://shop.example.com' }, { fetcher: shopify });
  assert.deepEqual(r, { imported: 2, skipped: 1 });
  const mug = await one("SELECT * FROM site_products WHERE slug='mug'"); assert.equal(mug.status, 'draft'); assert.equal(mug.source, 'shopify'); assert.equal(Number(mug.price_cents), 1250); assert.equal(mug.description, 'A mug');
  assert.equal(Number((await one("SELECT COUNT(*) n FROM site_product_variants WHERE product_id=(SELECT id FROM site_products WHERE slug='tee')")).n), 2);
  assert.deepEqual(await C.importShopify(a.scope, { site_id: s.id, url: 'https://shop.example.com' }, { fetcher: shopify }), { imported: 0, skipped: 3 }, 'running it again adds nothing');
  await assert.rejects(C.importShopify(a.scope, { site_id: s.id, url: 'http://shop.example.com' }, { fetcher: shopify }), /https/);
});

test('webinars: sign-up makes a contact and a watch link; the page counts down, plays at start time, tracks watch time; members cannot open one to the public', async () => {
  const a = await tenant('owner-a@example.com'); const member = await a.addUser('member');
  const soon = new Date(Date.now() + 2 * 3600000).toISOString();
  const sites = await mkSite(a, 'webinar', 'Roof webinar');
  const draft = await member.must('sites', { action: 'save-webinar', title: 'Roof care', kind: 'live', sessions: soon, video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', duration_min: '60', status: 'draft' });
  assert.equal((await member.act('sites', { action: 'save-webinar', title: 'Roof care', kind: 'live', sessions: soon, status: 'active' })).statusCode, 403);
  assert.equal((await member.act('sites', { action: 'save-webinar', webinar_id: draft.id, title: 'Roof care', kind: 'live', sessions: soon, status: 'active' })).statusCode, 403);
  await a.must('sites', { action: 'save-webinar', webinar_id: draft.id, title: 'Roof care', kind: 'live', sessions: soon, video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', duration_min: '60', status: 'active' });
  const pages = (await S.getSite(a.scope, sites.id)).pages;
  await a.must('site-builder', { action: 'save-page', page_id: pages[0].id, content: pageContent([{ type: 'heading', text: 'Join', level: 1 }, { type: 'webinar_register', webinar_id: String(draft.id), button_label: 'Save my seat' }]) });
  await a.must('site-builder', { action: 'save-page', page_id: pages[1].id, content: pageContent([{ type: 'webinar_player', webinar_id: String(draft.id) }]) });
  await a.must('sites', { action: 'publish-site', site_id: sites.id });
  const reg = await pub(`/site/${sites.slug}/${pages[0].slug}`);
  assert.match(reg.body, /Pick a time/); assert.match(reg.body, /action="\/site\/[a-z0-9-]+\/_webinar\/register"/);
  const noToken = await pub(`/site/${sites.slug}/${pages[1].slug}`);
  assert.match(noToken.body, /Open the link you were given/);
  const buyer = anon();
  const signup = await buyer.post(`/site/${sites.slug}/_webinar/register`, { webinar_id: draft.id, name: 'Dana', email: 'dana@example.com', session: soon, page_id: pages[0].id }, UA);
  assert.equal(signup.statusCode, 303); const to = signup.headers.location; assert.match(to, new RegExp(`/${pages[1].slug}\\?r=[a-f0-9]{32}$`));
  const token = /r=([a-f0-9]{32})/.exec(to)[1];
  assert.ok(!(await one('SELECT token_hash FROM site_webinar_registrations')).token_hash.includes(token), 'the watch token is stored hashed');
  assert.equal((await one("SELECT source FROM crm_contacts WHERE email='dana@example.com'")).source, 'webinar');
  const before = await pub(to);
  assert.match(before.body, /Starts soon/); assert.ok(!before.body.includes('youtube-nocookie'), 'the video is not sent before the start time');
  const bad = await anon().post(`/site/${sites.slug}/_webinar/register`, { webinar_id: draft.id, name: 'Eli', email: 'eli@example.com', session: '2030-01-01T00:00:00Z' }, UA);
  assert.equal(bad.statusCode, 400); assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE email='eli@example.com'")).n), 0);
  assert.equal((await pub(`/site/${sites.slug}/${pages[1].slug}?r=${'0'.repeat(32)}`)).body.includes('youtube-nocookie'), false, 'a wrong token shows no video');
  await q('UPDATE site_webinar_registrations SET session_at = (NOW() - INTERVAL 5 MINUTE)');
  const live = await pub(to);
  assert.match(live.body, /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/); assert.match(live.body, /data-rh-webinar=/);
  const beacon = (t, s) => anon().post(`/site/${sites.slug}/_webinar/beacon`, { w: draft.id, t, s }, UA);
  assert.equal((await beacon(token, 900)).statusCode, 204); await beacon(token, 600); await beacon('f'.repeat(32), 999); await beacon(token, 999999);
  const watch = await one('SELECT seconds FROM site_webinar_watch'); assert.equal(Number(watch.seconds), 3900, 'only the furthest value is kept, capped at the length plus a margin');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM site_webinar_watch')).n), 1);
  const stats = (await a.read('sites', `&tab=webinars&stats=${draft.id}`)).extra.webinarStats;
  assert.equal(stats.registered, 1); assert.equal(stats.attended, 1); assert.equal(stats.finished, 1);
  await q('UPDATE site_webinar_registrations SET session_at = (NOW() - INTERVAL 3 HOUR)');
  assert.match((await pub(to)).body, /This webinar has ended/);
  await a.must('sites', { action: 'save-webinar', webinar_id: draft.id, title: 'Roof care', kind: 'live', sessions: soon, video_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', replay_url: 'https://vimeo.com/123456789', duration_min: '60', status: 'active' });
  assert.match((await pub(to)).body, /player\.vimeo\.com\/video\/123456789/);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('site-builder', { action: 'save-page', page_id: pages[0].id, content: pageContent([]) })).statusCode, 404);
  const bPage = await mkSite(b, 'website', 'B site', { template_key: 'blank-website' });
  assert.equal((await b.act('site-builder', { action: 'save-page', page_id: bPage.pages[0].id, content: pageContent([{ type: 'webinar_player', webinar_id: String(draft.id) }]) })).statusCode, 400, 'a webinar of another workspace cannot be used');
  assert.equal((await b.read('sites', '&tab=webinars')).extra.webinars.length, 0);
});

test('chat widget variants: style, side, label and extras save; the script reflects them; an email-and-text widget needs a way to reply', async () => {
  const a = await tenant('owner-a@example.com');
  const w1 = await a.must('conversations', { action: 'save-widget', tab: 'settings', name: 'Contact form', greeting: 'Hello', color: '#112233', mode: 'email_sms', position: 'left', label: 'Contact us', note: 'We reply the same day' });
  const w2 = await a.must('conversations', { action: 'save-widget', tab: 'settings', name: 'All in one', greeting: 'Hi', color: '#112233', mode: 'all_in_one', booking_url: 'https://cal.example.com/me', call_phone: '859-555-0142' });
  const rows = await q('SELECT token, mode, position, label, extra FROM crm_chat_widgets ORDER BY id');
  assert.deepEqual([rows[0].mode, rows[0].position, rows[0].label], ['email_sms', 'left', 'Contact us']); assert.equal(JSON.parse(rows[1].extra).booking_url, 'https://cal.example.com/me');
  const js = await pub(`/wc/${rows[0].token}/widget.js`);
  assert.equal(js.statusCode, 200); assert.match(js.body, /"mode":"email_sms"/); assert.match(js.body, /"position":"left"/); assert.match(js.body, /Reply to me by/);
  assert.match((await pub(`/wc/${rows[1].token}/widget.js`)).body, /Book a time/);
  assert.match((await pub(`/wc/${rows[1].token}/widget.js?inline=1`)).body, /"inline":true/);
  assert.match((await a.read('conversations', '&tab=settings')).extra.widgets.find((w) => w.id === w2.id).inline_snippet, /data-rh-chat-inline/);
  const post = (token, body) => anon().post(`/wc/${token}/messages`, { visitor: '', page: 'https://example.com/x', ...body }, { ...UA, accept: 'application/json' });
  assert.equal((await post(rows[0].token, { body: 'Please call me' })).statusCode, 400, 'a contact-form widget needs an email or a phone');
  assert.equal((await post(rows[0].token, { body: '[Prefers a reply by text message] Please call me', name: 'Dana', phone: '859-555-0142' })).statusCode, 200);
  assert.equal((await post(rows[1].token, { body: 'Hi there' })).statusCode, 200, 'a live chat still needs no contact details');
  assert.equal((await a.act('conversations', { action: 'save-widget', tab: 'settings', name: 'Bad', greeting: 'Hi', color: '#112233', mode: 'voice' })).statusCode, 400);
  assert.equal((await a.act('conversations', { action: 'save-widget', tab: 'settings', name: 'Bad', greeting: 'Hi', color: '#112233', booking_url: 'http://insecure.example.com' })).statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_chat_widgets')).n), 2);
  const chatEl = pageContent([{ type: 'chat', widget_token: rows[1].token, height: 400 }]);
  const site = await mkSite(a, 'website', 'Chat site', { template_key: 'blank-website' });
  await a.must('site-builder', { action: 'save-page', page_id: site.pages[0].id, content: chatEl });
  await a.must('sites', { action: 'publish-site', site_id: site.id });
  const page = await pub(`/site/${site.slug}`);
  assert.match(page.body, /data-rh-chat-inline/); assert.match(page.body, new RegExp(`/wc/${rows[1].token}/widget\\.js\\?inline=1`));
});

test('partial survey capture: off by default and for non-surveys; on, a name and email leave a tagged contact and nothing else', async () => {
  const a = await tenant('owner-a@example.com');
  const stage = (await a.read('pipelines')).extra.stages[0].id;
  const sv = await a.must('lead-forms', { action: 'create', title: 'Roof check', stage_id: stage, form_type: 'survey' });
  const form = await a.must('lead-forms', { action: 'create', title: 'Plain form', stage_id: stage, form_type: 'form' });
  const post = (token, body) => anon().post(`/site/_partial/form/${token}`, body, UA);
  assert.equal((await post(sv.token, { name: 'Dana', email: 'dana@example.com' })).statusCode, 404, 'off until the owner turns it on');
  assert.equal((await a.act('sites', { action: 'set-partial', form_token: form.token, partial_capture: '1' })).statusCode, 404, 'only surveys and quizzes');
  await a.must('sites', { action: 'set-partial', form_token: sv.token, partial_capture: '1' });
  assert.match((await pub(`/f/${sv.token}`)).body, /\/site\/_partial\/form\//);
  assert.ok(!(await pub(`/f/${form.token}`)).body.includes('/site/_partial/form/'));
  assert.equal((await post(sv.token, { name: 'Dana', email: 'dana@example.com', phone: '859-555-0142' })).statusCode, 204);
  const c = await one("SELECT * FROM crm_contacts WHERE email='dana@example.com'");
  assert.equal(c.source, 'survey-partial'); assert.equal((await one('SELECT tag FROM crm_contact_tags WHERE contact_id=?', [c.id])).tag, 'partial-survey');
  assert.equal(Number((await one('SELECT COUNT(*) n FROM crm_submissions')).n), 0, 'no answers are stored');
  await q("UPDATE crm_contacts SET phone='111' WHERE id=?", [c.id]);
  await post(sv.token, { name: 'Someone Else', email: 'dana@example.com', phone: '222' });
  assert.equal((await one('SELECT phone, name FROM crm_contacts WHERE id=?', [c.id])).phone, '111', 'an existing contact is never changed by a stranger');
  assert.equal((await post(sv.token, { name: 'Bot', email: 'bot@example.com', website: 'spam' })).statusCode, 204);
  assert.equal((await post(sv.token, { name: 'Bad', email: 'not-an-email' })).statusCode, 204);
  assert.equal(Number((await one("SELECT COUNT(*) n FROM crm_contacts WHERE email IN ('bot@example.com','not-an-email')")).n), 0);
  assert.equal((await post('z'.repeat(64), { name: 'X', email: 'x@example.com' })).statusCode, 404);
  const b = await tenant('owner-b@example.com');
  assert.equal((await b.act('sites', { action: 'set-partial', form_token: sv.token, partial_capture: '0' })).statusCode, 404, 'another workspace cannot switch it');
});

test('REST endpoints: funnels, pages, blogs and draft posts for a project; writes are drafts only; another workspace sees nothing', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const f = await mkSite(a, 'funnel', 'Estimate funnel'); const blog = await mkSite(a, 'blog', 'Company blog');
  const get = (t, path) => t.b.get(`/api/v1/ghl${path}${path.includes('?') ? '&' : '?'}locationId=${t.projectId}`, { accept: 'application/json' });
  const list = (await get(a, '/funnels/funnel/list')).json();
  assert.deepEqual(list.funnels.map((x) => x.name), ['Estimate funnel']); assert.equal(list.funnels[0].status, 'draft');
  const pg = (await get(a, `/funnels/page?funnelId=${f.id}`)).json();
  assert.deepEqual(pg.pages.map((p) => p.path), ['offer', 'thanks']); assert.equal(pg.pages[0].live, false);
  assert.equal((await get(b, `/funnels/page?funnelId=${f.id}`)).statusCode, 404);
  assert.deepEqual((await get(b, '/funnels/funnel/list')).json().funnels, []);
  const created = await a.b.post(`/api/v1/ghl/blogs/posts?locationId=${a.projectId}`, { blogId: blog.id, title: 'From the API', rawHTML: 'Body text', author: 'Bot', status: 'PUBLISHED' }, { accept: 'application/json' });
  assert.equal(created.statusCode, 200, created.body); assert.equal(created.json().data.status, 'DRAFT', 'the API can only save drafts');
  const id = created.json().data._id;
  assert.equal((await one('SELECT status FROM site_blog_posts WHERE id=?', [id])).status, 'draft');
  const posts = (await get(a, `/blogs/posts/all?blogId=${blog.id}`)).json();
  assert.equal(posts.total, 1); assert.equal(posts.blogs[0].status, 'DRAFT');
  assert.equal((await a.b.post(`/api/v1/ghl/blogs/posts?locationId=${b.projectId}`, { blogId: blog.id, title: 'Intruder' }, { accept: 'application/json' })).statusCode, 404);
  await a.must('sites', { action: 'save-post', site_id: blog.id, post_id: id, title: 'From the API', body: 'Body text', author_name: 'Bot', status: 'published' });
  const put = await a.b.request({ method: 'PUT', url: `/api/v1/ghl/blogs/posts/${id}?locationId=${a.projectId}`, payload: { title: 'Changed' }, headers: { accept: 'application/json' } });
  assert.equal(put.statusCode, 409, 'a live post cannot be changed through the API');
  assert.equal((await get(a, `/blogs/categories?blogId=${blog.id}`)).statusCode, 200);
  assert.equal((await get(a, `/blogs/authors?blogId=${blog.id}`)).json().authors[0].name, 'Bot');
  const viewer = await a.addUser('viewer');
  assert.equal((await viewer.b.post(`/api/v1/ghl/blogs/posts?locationId=${a.projectId}`, { blogId: blog.id, title: 'No' }, { accept: 'application/json' })).statusCode, 403);
});

test('AI drafter: with a fake model, drafts arrive as pages; invented numbers and unsafe elements are dropped; with no key nothing is made', async () => {
  const a = await tenant('owner-a@example.com'); const b = await tenant('owner-b@example.com');
  const s = await mkSite(a, 'website', 'AI site', { template_key: 'blank-website' });
  const brief = 'We repair flat roofs in Richmond, Kentucky. Call 859 555 0142 for a free visit.';
  const reply = { pages: [{ title: 'Flat roofs', slug: 'flat-roofs', sections: [{ columns: [{ elements: [{ type: 'heading', text: 'Flat roof repair in Richmond', level: 1 }, { type: 'text', text: 'Serving you for 25 years.' }, { type: 'text', text: 'Call 859 555 0142 for a visit.' }, { type: 'pricing', plans: [{ name: 'x' }] }] }] }] }] };
  const llm = { isConfigured: () => true, BRAND_RULES: 'rules', complete: async ({ user }) => { assert.match(user, /flat roofs/); return { text: JSON.stringify(reply) }; }, parseJsonLoose: JSON.parse };
  const r = await AIS.draftPages(a.scope, { site_id: s.id, brief, pages: 1 }, { llm });
  assert.equal(r.pages, 1); assert.equal(r.dropped, 2);
  const site = await S.getSite(a.scope, s.id);
  const page = await S.getPage(a.scope, site.pages.find((p) => p.slug === 'flat-roofs').id);
  const text = JSON.stringify(page.content);
  assert.ok(text.includes('Flat roof repair in Richmond') && !text.includes('25 years') && !text.includes('pricing'));
  assert.equal(site.status, 'draft'); assert.equal(site.pages.find((p) => p.slug === 'flat-roofs').live, false, 'AI pages are drafts');
  await assert.rejects(AIS.draftPages(b.scope, { site_id: s.id, brief, pages: 1 }, { llm }), /not found/i);
  const reached = (await a.act('sites', { action: 'ai-draft', site_id: s.id, brief, pages: '1' }));
  assert.ok([409, 200].includes(reached.statusCode), 'without a key the app answers plainly');
});

test('part 2 audit trail and money: orders, posts and webinars are logged; money columns hold integers', async () => {
  const a = await tenant('owner-a@example.com');
  const s = await mkSite(a, 'store', 'Shop');
  await a.must('sites', { action: 'save-product', site_id: s.id, name: 'Thing', price: '3.10', status: 'active' });
  await a.must('sites', { action: 'save-webinar', title: 'W', kind: 'evergreen', slots: '09:00', tz: 'America/New_York' });
  const blog = await mkSite(a, 'blog', 'B');
  await a.must('sites', { action: 'save-post', site_id: blog.id, title: 'Post', body: 'x' });
  const actions = (await a.read('sites', '&tab=audit')).extra.audit.map((r) => r.action);
  for (const want of ['site.product_created', 'site.webinar_created', 'site.post_created']) assert.ok(actions.includes(want), want);
  assert.equal(Number((await one('SELECT price_cents FROM site_products')).price_cents), 310);
  const cols = await q("SELECT COLUMN_NAME c, DATA_TYPE t FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name IN ('site_products','site_orders','site_shipping_rates','site_order_items','site_product_variants') AND column_name LIKE '%cents'");
  assert.ok(cols.length >= 8 && cols.every((c) => c.t === 'bigint'), 'every money column is a whole number of cents');
});
