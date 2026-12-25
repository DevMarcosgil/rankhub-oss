// Public blog, store and webinar routes for native sites (GHL parity wave 2, lane 11), and the extra data page elements need.
// Every page here goes out through the same gate as an ordinary site page (src/sites/http.js sendHtml): owner tracking code is
// drawn only on a verified custom domain, and on the app's own host the page is sandboxed to an opaque origin.
// Orders, sign-ups and cart changes are POSTs with a honeypot and per-address limits; prices always come from the database.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { consumeRateLimit } from '../security.js';
import { fail, createContact } from '../crm/store.js';
import { notFound, sendHtml, codeAllowed, withoutCode } from './http.js';
import { renderPage, cleanSection, cspFor, pageHasCode, walkElements } from './blocks.js';
import { parseSettings } from './store.js';
import { esc } from './rules.js';
import * as BL from './blog.js';
import { renderPostBody, rssXml, summarize } from './blog-rules.js';
import * as C from './commerce.js';
import { encodeCart, decodeCart, dollars } from './store-rules.js';
import * as WB from './webinars.js';
import { recordEvent, visitorHash, deviceOf, isBot, refHostOf } from './analytics.js';
import { projectPixel, pixelSnippet } from '../ads/pixel.js'; // Batch T D-A5-112
import { trafficOf } from './analytics-rules.js';
import * as BX from './blog-w54.js';
import { cleanBlogLayout, tocOf, tocHtml, addHeadingIds, commentsHtml, authorHtml, searchTerm } from './blog-w54-rules.js';
import { igMedia } from './ig-feed.js';
import { siteReviews, sitePhotos } from './site-trust.js'; // RX-w7-06: Google reviews and project photos the owner chose
import * as RW from './store-w65-rules.js';
import * as SW from './store-w65.js';

const secret = () => config.sessionSecret || 'dev-only-secret';
const cartCookie = (site) => `rhc_${site.id}`;
const hasType = (content, type) => { let found = false; walkElements(content.sections, (e) => { if (e.type === type) found = true; }); return found; };
const money = (c) => `$${(Number(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dateText = (d) => (d ? new Date(d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' }) : '');

// ---- data for page elements (called while a normal page is built) ----
export async function loadExtraCtx(site, content, refs, ctx, env) {
  if (refs.products?.length) ctx.products = await C.storeCtx(site, refs.products);
  if (refs.webinars?.length) {
    const r = /^[a-f0-9]{32}$/.test(String(env.query?.r || '')) ? String(env.query.r) : '';
    ctx.webinars = await WB.webinarCtx(site, refs.webinars, r);
    if (env.mode === 'live') { ctx.webinarBeacon = `${env.base}/_webinar/beacon`; ctx.regToken = r; }
  }
  // Latest-posts elements: one query per distinct category/author filter (W5.4 GHL-691), so a page can carry several lists.
  const lists = new Map();
  walkElements(content.sections, (e) => { if (e.type === 'blog_list') lists.set(`${e.category || ''}|${e.author || ''}`, { category: e.category || '', author: e.author || '', n: Math.max(Number(lists.get(`${e.category || ''}|${e.author || ''}`)?.n) || 0, Number(e.count) || 6) }); });
  if (lists.size) {
    ctx.postsBy = new Map();
    for (const [key, f] of [...lists].slice(0, 6)) {
      const { rows } = await BL.livePosts(site, { categorySlug: f.category, authorSlug: f.author, limit: f.n });
      ctx.postsBy.set(key, rows.map((p) => ({ title: p.title, slug: p.slug, excerpt: p.excerpt, featured: Number(p.featured) === 1, date: dateText(p.publish_at || p.created_at) })));
    }
    ctx.posts = ctx.postsBy.get('|') || [...ctx.postsBy.values()][0];
  }
  if (hasType(content, 'instagram_feed')) ctx.igMedia = await igMedia(site);
  if (hasType(content, 'google_reviews')) ctx.googleReviews = await siteReviews(site);
  if (hasType(content, 'photo_showcase')) ctx.showcasePhotos = await sitePhotos(site, env.appOrigin || '');
}

// ---- a page made by the server (blog, cart, thank-you), dressed in the site's own theme and menu ----
// systemPage builds the page; sendSystem sends it; the staff post preview uses systemPage directly and sandboxes it itself.
async function systemPage(site, env, page) {
  const live = env.mode === 'live';
  let settings = parseSettings(live ? (site.published_settings || site.settings) : site.settings);
  if (!codeAllowed(env)) settings = withoutCode(settings, {}).settings;
  if (live && codeAllowed(env) && config.crm?.adsPixel) { // Batch T D-A5-112: same pixel, same gate as servePage
    const px = await projectPixel({ workspaceId: site.workspace_id, projectId: site.project_id }).catch(() => null);
    if (px) settings = { ...settings, head_code: [settings.head_code, pixelSnippet(px)].filter(Boolean).join('\n') };
  }
  const section = cleanSection({ columns: [{ span: 12, elements: [] }], width: 'normal' });
  section.columns[0].elements = [{ id: '00000000', type: 'raw', html: page.html }];
  const content = { sections: [section], popup: { enabled: false, sections: [] }, seo: { title: page.title, description: page.description || '', canonical: page.canonical || '', noindex: !!page.noindex || env.mode === 'preview', og_image: page.image || '', meta_tags: page.pixelEvent === 'Purchase' ? [{ name: 'rh-pixel-event', content: 'Purchase' }] : [] }, css: '', head_code: '' };
  const ctx = { base: env.base, origin: env.origin, appOrigin: env.appOrigin, nonce: env.nonce, preview: env.mode === 'preview', rssUrl: site.kind === 'blog' ? `${env.origin}${env.base}/rss.xml` : '', nextUrl: '', track: null, eventUrl: page.postId && live ? `${env.base}/_e` : '', postId: page.postId && live ? page.postId : '' };
  const html = renderPage({ site: { name: site.name, settings }, page: { title: page.title }, content, ctx });
  return { html, csp: cspFor(env.nonce, { hasCode: pageHasCode(settings, content), appOrigin: env.appOrigin }) };
}
async function sendSystem(reply, site, env, page, status = 200) {
  const out = await systemPage(site, env, page);
  return sendHtml(reply, env, out.html, out.csp, status);
}
// Count a blog or cart view. extra: { postId } for one post, { refId } for an author page.
const countView = (site, req, env, extra = {}) => {
  if (env.mode === 'live' && req.method !== 'HEAD' && !isBot(env.ua)) {
    recordEvent(site, { pageId: null, kind: 'view', visitor: visitorHash(env.ip, env.ua), device: deviceOf(env.ua), refHost: refHostOf(env.referer, env.ownHosts), ...trafficOf(req, env), ...extra }).catch(() => {});
  }
};
const live = (site, env) => env.mode === 'preview' || site.status === 'published';
const layoutOf = (site, env) => cleanBlogLayout(parseSettings(env.mode === 'live' ? (site.published_settings || site.settings) : site.settings).blog);

// ---------------- blog ----------------
const postMeta = (env, p) => `<p class="muted">${esc(dateText(p.publish_at || p.created_at))}${p.author_name ? ` by <a href="${esc(env.base)}/blog/author/${esc(p.author_slug)}">${esc(p.author_name)}</a>` : ''}${p.category_name ? ` in <a href="${esc(env.base)}/blog/category/${esc(p.category_slug)}">${esc(p.category_name)}</a>` : ''}</p>`;
const postCard = (env, p, cls = '') => `<article class="post-card${cls}">${p.image_url ? `<a href="${esc(env.base)}/blog/${esc(p.slug)}"><img src="${esc(p.image_url)}" alt="" loading="lazy"></a>` : ''}<h2><a href="${esc(env.base)}/blog/${esc(p.slug)}">${esc(p.title)}</a></h2>${postMeta(env, p)}${p.excerpt ? `<p>${esc(p.excerpt)}</p>` : ''}</article>`;
const pager = (env, path, r, q = '') => (r.pages > 1 ? `<nav class="pager" aria-label="Pages">${r.page > 1 ? `<a href="${esc(env.base)}${path}?${q}page=${r.page - 1}">Newer</a> ` : ''}Page ${r.page} of ${r.pages}${r.page < r.pages ? ` <a href="${esc(env.base)}${path}?${q}page=${r.page + 1}">Older</a>` : ''}</nav>` : '');
// The list of posts in the blog's chosen template. `hero` (the featured post) is drawn large above the list.
function postList(env, layout, rows, hero) {
  if (!rows.length && !hero) return '<p class="muted">No posts yet.</p>';
  const cards = (list) => (layout.template === 'list' ? list.map((p) => postCard(env, p)).join('') : `<div class="post-grid">${list.map((p) => postCard(env, p)).join('')}</div>`);
  if (layout.template === 'magazine' && !hero && rows.length) return postCard(env, rows[0], ' hero') + cards(rows.slice(1));
  return (hero ? postCard(env, hero, ' hero') : '') + cards(rows);
}
const catNav = (env, cats, current = '') => (cats.length ? `<nav class="catnav" aria-label="Categories"><a href="${esc(env.base)}/blog"${current ? '' : ' aria-current="page"'}>All</a>${cats.map((c) => `<a href="${esc(env.base)}/blog/category/${esc(c.slug)}"${current === c.slug ? ' aria-current="page"' : ''}>${esc(c.name)} (${Number(c.posts)})</a>`).join('')}</nav>` : '');
const searchBox = (env, q = '') => `<form class="blog-search" method="get" action="${esc(env.base)}/blog" role="search"><label>Search the blog<input type="search" name="q" maxlength="60" value="${esc(q)}"></label> <button class="btn btn-outline" type="submit">Search</button></form>`;
const subscribeBox = (env, notice = '') => `<form class="sub-box" method="post" action="${esc(env.base)}/_subscribe"><h2>Get new posts by email</h2>${notice ? `<p role="status"><strong>${esc(notice)}</strong></p>` : ''}<label>Email<input type="email" name="email" required maxlength="254" autocomplete="email"></label><div class="hp" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div><button class="btn btn-solid" type="submit">Subscribe</button></form>`;

// The page of one post, drawn from a post row. Used by the public page and by the staff preview (which passes a draft or its auto-saved text).
export async function postPageHtml(site, env, p, { layout, comments = true } = {}) {
  const toc = layout.toc ? tocOf(p.body || '') : [];
  const body = addHeadingIds(renderPostBody(p.body || ''), toc);
  const profile = layout.author_box && p.author_slug ? await BX.liveAuthorProfile(site, p.author_slug) : null;
  const cm = layout.comments && comments ? commentsHtml(await BX.liveComments(site, p.id), { base: env.base, postSlug: p.slug, notice: env.query?.commented ? 'Thank you. Your comment will show after the site team has read it.' : '' }) : '';
  let related = '';
  if (layout.related) {
    const r = await BL.livePosts(site, { categorySlug: p.category_slug || '', exclude: p.id, limit: 3 });
    if (r.rows.length) related = `<section class="related"><h2>More to read</h2><div class="post-grid">${r.rows.map((x) => postCard(env, x)).join('')}</div></section>`;
  }
  return `<article><h1>${esc(p.title)}</h1>${postMeta(env, p)}${p.image_url ? `<figure><img src="${esc(p.image_url)}" alt="${esc(p.title)}"></figure>` : ''}${tocHtml(toc)}${body}</article>${authorHtml(profile, env.base)}${layout.subscribe ? subscribeBox(env) : ''}${cm}${related}<p><a href="${esc(env.base)}/blog">All posts</a></p>`;
}
// The staff preview of a post that is not live: a draft as saved, or the auto-saved text. Returns { html, csp } for the caller to sandbox.
export async function renderPostPreview(site, post, env, { autosave = null } = {}) {
  const base = { ...post, ...(autosave || {}) };
  const penv = { ...env, mode: 'preview', base: '#' };
  const layout = layoutOf(site, penv);
  const p = { ...base, category_slug: '', category_name: '', slug: base.slug || post.slug };
  const html = await postPageHtml(site, penv, p, { layout, comments: false });
  return systemPage(site, penv, { title: p.title || 'Preview', html: `<p role="note"><strong>Preview.</strong> Only you can see this. It is ${autosave ? 'the auto-saved text' : 'the saved post'}.</p>${html}`, noindex: true });
}

async function serveBlog(req, reply, site, path, env) {
  if (!live(site, env)) return notFound(reply);
  let m; const page = Number(env.query?.page) || 1;
  const layout = layoutOf(site, env);
  const cats = layout.cat_nav === 'none' ? [] : await BL.liveCategories(site);
  const send = (title, html, extra = {}, count = {}) => { countView(site, req, env, count); return sendSystem(reply, site, env, { title, html, ...extra }); };
  if (path === '/blog') {
    const q = layout.search ? searchTerm(env.query?.q) : '';
    const r = await BL.livePosts(site, { page, search: q });
    const hero = !q && page === 1 ? await BL.liveFeatured(site) : null;
    const rows = hero ? r.rows.filter((p) => p.id !== hero.id) : r.rows;
    const head = `<h1>${esc(site.name)}</h1>${layout.search ? searchBox(env, q) : ''}${catNav(env, cats)}${q ? `<p class="muted">${r.total} result${r.total === 1 ? '' : 's'} for "${esc(q)}"</p>` : ''}`;
    return send(site.name, `${head}${postList(env, layout, rows, hero)}${pager(env, '/blog', r, q ? `q=${encodeURIComponent(q)}&` : '')}${layout.subscribe ? subscribeBox(env, env.query?.subscribed ? 'Thank you. You are on the list.' : '') : ''}`, { canonical: `${env.origin}${env.base}/blog`, noindex: !!q });
  }
  if ((m = /^\/blog\/category\/([a-z0-9-]{1,60})$/.exec(path))) {
    const cat = await BL.liveCategory(site, m[1]); if (!cat) return notFound(reply);
    const r = await BL.livePosts(site, { categorySlug: cat.slug, page });
    return send(cat.name, `<h1>${esc(cat.name)}</h1>${cat.description ? `<p>${esc(cat.description)}</p>` : ''}${catNav(env, cats, cat.slug)}${r.rows.length ? postList(env, { ...layout, template: layout.template === 'magazine' ? 'grid' : layout.template }, r.rows, null) : '<p class="muted">No posts in this category yet.</p>'}${pager(env, `/blog/category/${cat.slug}`, r)}<p><a href="${esc(env.base)}/blog">All posts</a></p>`, { description: cat.description, canonical: `${env.origin}${env.base}/blog/category/${cat.slug}` });
  }
  if ((m = /^\/blog\/author\/([a-z0-9-]{1,60})$/.exec(path))) {
    const a = await BL.liveAuthor(site, m[1]); if (!a) return notFound(reply);
    const profile = await BX.liveAuthorProfile(site, a.author_slug);
    const r = await BL.livePosts(site, { authorSlug: a.author_slug, page });
    return send(a.author_name, `<h1>Posts by ${esc(a.author_name)}</h1>${authorHtml(profile, env.base)}${postList(env, { ...layout, template: layout.template === 'magazine' ? 'grid' : layout.template }, r.rows, null)}${pager(env, `/blog/author/${a.author_slug}`, r)}<p><a href="${esc(env.base)}/blog">All posts</a></p>`, { canonical: `${env.origin}${env.base}/blog/author/${a.author_slug}`, image: profile?.photo_url || '' }, profile ? { refId: `a${profile.id}` } : {});
  }
  if (path === '/blog/rss.xml') return serveRss(reply, site, env);
  if ((m = /^\/blog\/([a-z0-9][a-z0-9-]{0,79})$/.exec(path))) {
    const p = await BL.livePost(site, m[1]); if (!p) return notFound(reply);
    const html = await postPageHtml(site, env, p, { layout });
    return send(p.meta_title || p.title, html, { description: p.meta_description || p.excerpt || summarize(p.body || ''), canonical: p.canonical_url || `${env.origin}${env.base}/blog/${p.slug}`, noindex: !!Number(p.noindex) || !!env.query?.commented, image: p.image_url, postId: Number(p.id) }, { postId: Number(p.id) });
  }
  return notFound(reply);
}
async function serveRss(reply, site, env) {
  if (!live(site, env) || env.mode === 'preview') return notFound(reply);
  const r = await BL.livePosts(site, { page: 1 });
  const full = [];
  for (const p of r.rows.slice(0, 20)) full.push({ ...p, body: '' });
  const siteUrl = `${env.origin}${env.base}`;
  const xml = rssXml({ title: site.name, description: site.name, siteUrl, feedUrl: `${siteUrl}/rss.xml`, posts: full });
  return reply.type('application/rss+xml; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff').send(xml);
}

// Reader comment and blog subscribe forms: honeypot, per-address limits, and the comment waits in the moderation queue.
async function commentPost(req, reply, site, env) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (!await consumeRateLimit(`site-comment:${env.ip}`, { limit: 10, seconds: 3600 })) return reply.code(429).header('Retry-After', '600').send({ error: 'rate_limited' });
  const slug = /^[a-z0-9][a-z0-9-]{0,79}$/.test(String(b.post)) ? String(b.post) : '';
  try {
    const r = await BX.submitComment(site, b, { ip: env.ip, ua: env.ua, settings: parseSettings(site.published_settings || site.settings) });
    if (r.honeypot) return reply.redirect(`${env.base}/blog`, 303);
    return reply.redirect(`${env.base}/blog/${slug}?commented=1#comments`, 303);
  } catch (e) {
    if (!e.crm) throw e;
    return sendSystem(reply, site, env, { title: 'Comment not posted', html: `<h1>We could not post your comment</h1><p role="alert"><strong>${esc(e.message)}</strong></p><p><a href="${esc(env.base)}/blog${slug ? `/${esc(slug)}` : ''}">Back</a></p>`, noindex: true }, e.statusCode || 400);
  }
}
async function subscribePost(req, reply, site, env) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (!await consumeRateLimit(`site-subscribe:${env.ip}`, { limit: 10, seconds: 3600 })) return reply.code(429).header('Retry-After', '600').send({ error: 'rate_limited' });
  try {
    const r = await BX.subscribeReader(site, b, { settings: parseSettings(site.published_settings || site.settings) });
    return reply.redirect(`${env.base}/blog${r.honeypot ? '' : '?subscribed=1'}`, 303);
  } catch (e) {
    if (!e.crm) throw e;
    return sendSystem(reply, site, env, { title: 'Could not subscribe', html: `<h1>We could not sign you up</h1><p role="alert"><strong>${esc(e.message)}</strong></p><p><a href="${esc(env.base)}/blog">Back</a></p>`, noindex: true }, e.statusCode || 400);
  }
}

// ---------------- store ----------------
function cartOf(req, site) { return decodeCart(secret(), site.id, req.cookies?.[cartCookie(site)]); }
function setCart(reply, site, items, env) {
  env.setCookie(cartCookie(site), encodeCart(secret(), site.id, items), { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 7 * 86400 });
}
const field = (name, label, extra = '') => `<label>${label}<input name="${name}" ${extra}></label>`;
async function cartPage(req, reply, site, env, { dest = {}, message = '', form = {} } = {}) {
  const items = cartOf(req, site);
  const quote = items.length ? await C.quoteCart(site, items, dest) : { lines: [], subtotal_cents: 0, offers: [] };
  // W6.5 D-A4-050 (flag CRM_STORE_PICKUP): with pickup chosen there is no shipping, only the store's pickup charge.
  const pk = config.crm.storePickup ? RW.pickupOf(parseSettings(site.settings)) : null;
  // An item that needs shipping (its requires_shipping flag) cannot be picked up, so the choice is not offered for that cart.
  const pickupOn = !!(pk && pk.enabled) && !quote.lines.some((l) => l.requires_shipping);
  const wantPickup = pickupOn && String(form.delivery || '') === 'pickup';
  const ship = wantPickup ? { cents: pk.charge_cents, label: `Pickup at ${pk.address}` } : quote.shipping && quote.shipping.cents != null ? quote.shipping : null;
  const total = quote.subtotal_cents + (ship?.cents || 0);
  const rows = quote.lines.map((l) => `<tr><td>${esc(l.name)}${l.is_upsell ? ' <span class="muted">(offer)</span>' : ''}</td><td>${l.qty}</td><td>${esc(money(l.unit_price_cents))}</td><td>${esc(money(l.line_total_cents))}</td><td><form method="post" action="${esc(env.base)}/_cart/add"><input type="hidden" name="product_id" value="${l.product_id}"><input type="hidden" name="variant_id" value="${l.variant_id}"><input type="hidden" name="qty" value="0"><button class="btn btn-outline" type="submit">Remove</button></form></td></tr>`).join('');
  const offers = quote.offers.map((o) => `<div class="prod"><h3>${esc(o.headline || `Add ${o.name}`)}</h3><p>${esc(o.name)}: <s>${esc(money(o.regular_cents))}</s> ${esc(money(o.price_cents))}</p><form method="post" action="${esc(env.base)}/_cart/add"><input type="hidden" name="product_id" value="${o.product_id}"><input type="hidden" name="qty" value="1"><input type="hidden" name="upsell_id" value="${o.upsell_id}"><button class="btn btn-solid" type="submit">Add this offer</button></form></div>`).join('');
  const needShip = !wantPickup && quote.lines.some((l) => l.requires_shipping);
  const deliveryPick = pickupOn ? `<label>Delivery<select name="delivery"><option value="ship"${wantPickup ? '' : ' selected'}>Ship to me</option><option value="pickup"${wantPickup ? ' selected' : ''}>Pick up at the store</option></select></label>${wantPickup ? `<p class="note">Pick up at ${esc(pk.address)}.${pk.instructions ? ` ${esc(pk.instructions)}` : ''}</p>` : ''}` : '';
  const v = (k) => esc(form[k] ?? dest[k] ?? '');
  const html = `<h1>Your cart</h1>${message ? `<p role="alert"><strong>${esc(message)}</strong></p>` : ''}${items.length && quote.lines.length ? `<table class="plans" style="display:table;width:100%"><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Total</th><th></th></tr></thead><tbody>${rows}</tbody></table>${offers}
<form class="order" method="post" action="${esc(env.base)}/_order"><input type="hidden" name="request_key" value="${esc(crypto.randomUUID())}">
${field('name', 'Name', `required maxlength="160" autocomplete="name" value="${v('name')}"`)}${field('email', 'Email', `type="email" required maxlength="254" autocomplete="email" value="${v('email')}"`)}${field('phone', 'Phone', `maxlength="40" autocomplete="tel" value="${v('phone')}"`)}
${deliveryPick}${needShip ? `${field('addr1', 'Street address', `maxlength="120" autocomplete="address-line1" value="${v('addr1')}"`)}${field('city', 'City', `maxlength="80" autocomplete="address-level2" value="${v('city')}"`)}${field('region', 'State', `maxlength="3" autocomplete="address-level1" value="${v('region')}"`)}${field('postal', 'ZIP code', `maxlength="12" autocomplete="postal-code" value="${v('postal')}"`)}` : ''}
<div class="hp" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div>
<p>Subtotal: <strong>${esc(money(quote.subtotal_cents))}</strong>${needShip ? `<br>Shipping: ${quote.shipping?.error ? `<strong>${esc(quote.shipping.error)}</strong>` : ship ? `${esc(money(ship.cents))}${ship.label ? ` (${esc(ship.label)})` : ''}` : 'enter your address and press Update'}` : ''}${wantPickup ? `<br>Pickup charge: <strong>${esc(money(pk.charge_cents))}</strong>` : ''}<br>Total${ship || !needShip ? '' : ' before shipping'}: <strong>${esc(money(total))}</strong>. Tax, if any, is added on the invoice.</p>
<button class="btn btn-outline" type="submit" name="step" value="quote">Update shipping</button> <button class="btn btn-solid" type="submit">Place order</button></form>` : '<p>Your cart is empty.</p>'}<p><a href="${esc(env.base)}/">Keep shopping</a></p>`;
  return sendSystem(reply, site, env, { title: 'Your cart', html, noindex: true });
}
function cartAdd(req, reply, site, env) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const pid = Number(b.product_id); const vid = Number(b.variant_id) || 0; const qty = Math.trunc(Number(b.qty));
  if (!(pid > 0) || !Number.isFinite(qty) || qty < 0 || qty > 20) return reply.code(400).send({ error: 'bad_request' });
  let items = cartOf(req, site).filter((i) => !(i.product_id === pid && i.variant_id === vid));
  if (qty > 0) items = [...items, { product_id: pid, variant_id: vid, qty, upsell_id: Number(b.upsell_id) || 0 }];
  setCart(reply, site, items, env);
  return reply.redirect(`${env.base}/cart`, 303);
}
async function nextStepUrl(site, env, pageId, thanksTo) {
  const t = String(thanksTo || '');
  if (/^page:[a-z0-9-]{1,60}$/.test(t)) return `${env.base}/${t.slice(5)}`;
  if (t === 'next:' && Number(pageId) > 0) {
    const cur = await one('SELECT position FROM site_pages WHERE id=? AND site_id=? AND workspace_id=? AND project_id=?', [Number(pageId), site.id, site.workspace_id, site.project_id]);
    if (cur) { const n = await one('SELECT slug FROM site_pages WHERE site_id=? AND workspace_id=? AND project_id=? AND position>? AND published_content IS NOT NULL ORDER BY position, id LIMIT 1', [site.id, site.workspace_id, site.project_id, cur.position]); if (n) return `${env.base}/${n.slug}`; }
  }
  return '';
}
async function orderPost(req, reply, site, env) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (!await consumeRateLimit(`site-order:${env.ip}`, { limit: 30, seconds: 3600 })) return reply.code(429).header('Retry-After', '600').send({ error: 'rate_limited' });
  const direct = typeof b.item === 'string' && /^\d{1,15}:\d{0,15}$/.test(b.item);
  const items = direct ? [{ product_id: Number(b.item.split(':')[0]), variant_id: Number(b.item.split(':')[1]) || 0, qty: Number(b.qty) || 1 }] : cartOf(req, site);
  const ship_to = { addr1: b.addr1, city: b.city, region: b.region, postal: b.postal, country: b.country || 'US' };
  if (b.step === 'quote') {
    if (direct) return reply.redirect(`${env.base}/cart`, 303);
    return cartPage(req, reply, site, env, { dest: ship_to, form: b });
  }
  try {
    const r = await C.placeOrder(site, { name: b.name, email: b.email, phone: b.phone, website: b.website, request_key: b.request_key || (direct ? crypto.randomUUID() : ''), items, ship_to, page_id: b.page_id, variant: b.variant, delivery: b.delivery }, { ip: env.ip, ua: env.ua });
    if (!direct) env.setCookie(cartCookie(site), '', { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 0 });
    if (r.honeypot) return reply.redirect(`${env.base}/`, 303);
    if (r.pay_url) return reply.redirect(r.pay_url, 303);
    const next = await nextStepUrl(site, env, b.page_id, b.thanks_to);
    if (next) return reply.redirect(next, 303);
    const html = `<h1>Thank you</h1><p>We received your order for <strong>${esc(money(r.total_cents))}</strong>${r.invoice ? ` (invoice ${esc(r.invoice)})` : ''}.</p><p>Card payment is not switched on for this store yet, so the business will contact you at the email you gave to arrange payment.</p>${config.crm.storeReviews ? `<p>Your order number is <strong>${esc(r.order_id)}</strong>. Once the order is paid you can <a href="${esc(env.base)}/review">leave a review</a> for a product you bought.</p>` : ''}<p><a href="${esc(env.base)}/">Back to the store</a></p>`;
    return sendSystem(reply, site, env, { title: 'Order received', html, noindex: true, pixelEvent: 'Purchase' }); // Batch T D-A5-112: the paid page fires Purchase
  } catch (e) {
    if (!e.crm) throw e;
    if (direct) return sendSystem(reply, site, env, { title: 'Order not placed', html: `<h1>We could not place the order</h1><p role="alert"><strong>${esc(e.message)}</strong></p><p><a href="${esc(env.base)}/">Back to the store</a></p>`, noindex: true }, e.statusCode || 400);
    return cartPage(req, reply, site, env, { dest: ship_to, message: e.message, form: b });
  }
}

// ---------------- reviews (W6.5 D-A4-040, flag CRM_STORE_REVIEWS) ----------------
async function reviewPage(req, reply, site, env, { message = '', form = {}, done = false } = {}) {
  if (done) return sendSystem(reply, site, env, { title: 'Thank you for your review', html: `<h1>Thank you</h1><p>Your review is in. The store owner publishes reviews once they have been read.</p><p><a href="${esc(env.base)}/">Back to the store</a></p>`, noindex: true });
  const products = await q("SELECT id, name FROM site_products WHERE site_id=? AND workspace_id=? AND project_id=? AND status='active' AND archived_at IS NULL ORDER BY name LIMIT 200", [site.id, site.workspace_id, site.project_id]);
  const opts = products.map((p) => `<option value="${Number(p.id)}"${String(form.product_id) === String(p.id) ? ' selected' : ''}>${esc(p.name)}</option>`).join('');
  const stars = [5, 4, 3, 2, 1].map((n) => `<option value="${n}"${String(form.rating) === String(n) ? ' selected' : ''}>${n} star${n === 1 ? '' : 's'}</option>`).join('');
  const html = `<h1>Leave a review</h1><p class="note">Only a customer with a paid order can review. Use the order number and the email from that order.</p>${message ? `<p role="alert"><strong>${esc(message)}</strong></p>` : ''}
<form class="order" method="post" action="${esc(env.base)}/_review">
${field('order_number', 'Order number', `required inputmode="numeric" maxlength="15" value="${esc(form.order_number || '')}"`)}${field('email', 'Email on the order', `type="email" required maxlength="254" autocomplete="email" value="${esc(form.email || '')}"`)}
<label>Product<select name="product_id" required>${opts}</select></label><label>Rating<select name="rating" required>${stars}</select></label>
${field('name', 'Your name (shown with the review)', `maxlength="80" autocomplete="name" value="${esc(form.name || '')}"`)}${field('title', 'Title', `maxlength="120" value="${esc(form.title || '')}"`)}
<label>Review<textarea name="body" rows="5" maxlength="2000">${esc(form.body || '')}</textarea></label>
<div class="hp" aria-hidden="true"><label>Leave empty<input name="website" tabindex="-1" autocomplete="off"></label></div>
<button class="btn btn-solid" type="submit">Send review</button></form>`;
  return sendSystem(reply, site, env, { title: 'Leave a review', html, noindex: true });
}
async function reviewPost(req, reply, site, env) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (!await consumeRateLimit(`site-review:${env.ip}`, { limit: 10, seconds: 3600 })) return reply.code(429).header('Retry-After', '600').send({ error: 'rate_limited' });
  try {
    const r = await SW.submitReview(site, { order_number: b.order_number, email: b.email, product_id: b.product_id, rating: b.rating, name: b.name, title: b.title, body: b.body, website: b.website });
    if (r.honeypot) return reply.redirect(`${env.base}/`, 303);
    return reviewPage(req, reply, site, env, { done: true });
  } catch (e) {
    if (!e.crm) throw e;
    return reviewPage(req, reply, site, env, { message: e.message, form: b });
  }
}

// ---------------- webinar ----------------
async function webinarRegister(req, reply, site, env) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (!await consumeRateLimit(`site-webinar:${env.ip}`, { limit: 30, seconds: 3600 })) return reply.code(429).send({ error: 'rate_limited' });
  try {
    const r = await WB.register(site, b, { ip: env.ip, ua: env.ua });
    if (r.honeypot) return reply.redirect(`${env.base}/`, 303);
    const room = await one("SELECT slug FROM site_pages WHERE site_id=? AND workspace_id=? AND project_id=? AND step_kind='webinar_room' AND published_content IS NOT NULL ORDER BY position LIMIT 1", [site.id, site.workspace_id, site.project_id]);
    if (room) return reply.redirect(`${env.base}/${room.slug}?r=${r.token}`, 303);
    const url = `${env.base}/`;
    return sendSystem(reply, site, env, { title: 'You are signed up', html: `<h1>You are signed up</h1><p>Your session starts ${esc(new Date(r.session_at).toUTCString())}. Keep this page address to watch: <a href="${esc(url)}">${esc(url)}</a></p>`, noindex: true });
  } catch (e) {
    if (!e.crm) throw e;
    return sendSystem(reply, site, env, { title: 'Could not sign you up', html: `<h1>Could not sign you up</h1><p role="alert"><strong>${esc(e.message)}</strong></p>`, noindex: true }, e.statusCode || 400);
  }
}

// Visitors' quick contact capture from step 1 of a two-step order form: a name and an email, nothing else, no consent implied.
async function partialLead(req, reply, site, env) {
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  if (b.website || !await consumeRateLimit(`site-partial:${env.ip}`, { limit: 10, seconds: 60 })) return reply.code(204).send();
  const email = String(b.email || '').trim().toLowerCase().slice(0, 254);
  const name = String(b.name || '').trim().slice(0, 160);
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply.code(204).send();
  const sc = { workspaceId: site.workspace_id, projectId: site.project_id, userId: null };
  const { tx } = await import('../crm/store.js');
  await tx(async (db) => {
    let c = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND workspace_id=? AND deleted_at IS NULL', [site.project_id, email, site.workspace_id]);
    if (!c) c = await createContact(db, sc, { name, email, phone: String(b.phone || '').slice(0, 40), source: 'store-partial' });
    await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [site.workspace_id, c.id, 'partial-order']);
  }).catch(() => {});
  return reply.code(204).send();
}

// ---------------- entry points ----------------
export async function serveExtra(req, reply, site, path, env) {
  if (req.method === 'POST') {
    if (site.status !== 'published' || env.mode !== 'live') return notFound(reply);
    if (path === '/_cart/add') return cartAdd(req, reply, site, env);
    if (path === '/_order') return orderPost(req, reply, site, env);
    if (path === '/_partial') return partialLead(req, reply, site, env);
    if (path === '/_comment') return commentPost(req, reply, site, env);
    if (path === '/_subscribe') return subscribePost(req, reply, site, env);
    if (path === '/_webinar/register') return webinarRegister(req, reply, site, env);
    if (path === '/_review' && config.crm.storeReviews) return reviewPost(req, reply, site, env);
    if (path === '/_webinar/beacon') {
      if (!await consumeRateLimit(`site-wbeacon:${env.ip}`, { limit: 30, seconds: 60 })) return reply.code(429).send();
      const body = req.body && typeof req.body === 'object' ? req.body : (() => { try { return JSON.parse(String(req.body || '')); } catch { return {}; } })();
      await WB.watchBeacon(site, body);
      return reply.code(204).send();
    }
    return notFound(reply);
  }
  if (path === '/rss.xml') return serveRss(reply, site, env);
  if (path === '/blog' || path.startsWith('/blog/')) return serveBlog(req, reply, site, path, env);
  if (path === '/cart' && live(site, env)) { countView(site, req, env); return cartPage(req, reply, site, env, {}); }
  if (path === '/review' && config.crm.storeReviews && live(site, env)) return reviewPage(req, reply, site, env, {});
  return notFound(reply);
}
// Blog addresses for the sitemap: only live, public posts (not deleted, not marked noindex), with their last change, and the category pages that have posts.
export async function extraSitemapPaths(site) {
  const out = [];
  if (site.kind === 'blog' || site.kind === 'website') {
    const r = await BL.livePosts(site, {});
    if (r.total) out.push({ path: '/blog' });
    for (const c of await BL.liveCategories(site)) out.push({ path: `/blog/category/${c.slug}` });
    const all = await q(`SELECT p.slug, p.updated_at FROM site_blog_posts p WHERE p.workspace_id=? AND p.project_id=? AND p.site_id=? AND p.noindex=0 AND ${BL.LIVE_SQL} ORDER BY p.id DESC LIMIT 2000`, [site.workspace_id, site.project_id, site.id]);
    for (const p of all) out.push({ path: `/blog/${p.slug}`, lastmod: p.updated_at });
  }
  return out;
}
void fail; void dollars;
