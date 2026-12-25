// Public side of native sites (GHL parity wave 2, lane 11): turns a request into a server-drawn page. Used by the /site/<slug>
// routes and by the custom-domain host hook (src/routes/sites-public.js). Rules this file keeps:
//   - a page is public only after an admin published the site; the share link shows the draft and is never indexed;
//   - everything drawn is escaped in src/sites/blocks.js; the Content-Security-Policy is nonce-based unless the owner added
//     tracking code (then the owner's code is the owner's responsibility and no policy is sent);
//   - no personal data in any URL we build; visitor ids are hashed and daily; cookies hold random ids only;
//   - an unpublished, archived or unknown site answers 404 and says nothing about whether it exists.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { consumeRateLimit } from '../security.js';
import { hashToken } from '../util/token-hash.js';
import { parseContent, cleanContent, renderPage, collectRefs, cspFor, pageHasCode, resolveHref, walkElements } from './blocks.js';
import { parseSettings } from './store.js';
import { recordEvent, visitorHash, deviceOf, isBot, refHostOf } from './analytics.js';
import { assignVariant } from './ab-rules.js';
import { sitemapXml, publishedPageEntries } from './sitemap.js';
import { agentDocumentsEnabled, agentIndex, agentFull, agentPage, markdownPath } from './agent-documents.js';
import { browserOf, geoFromHeaders, trafficOf } from './analytics-rules.js';
import { deadlineFor, contactOfKey, contactKnown } from './timers.js';
import { loadExtraCtx, serveExtra, extraSitemapPaths } from './serve-extra.js';
import { notFound, SANDBOX, codeAllowed, withoutCode, sendHtml } from './http.js';
import { serveFont, raisePageview, contactOfPageviewKey } from './w53.js';
import { projectPixel, pixelSnippet } from '../ads/pixel.js'; // Batch T D-A5-112: the project's Meta pixel on published pages
import { serveRedirect } from './redirect-serve.js'; // GHL-725 (W5.5)
export { notFound, SANDBOX, codeAllowed, withoutCode };

const SLUG = /^[a-z0-9][a-z0-9-]{0,59}(?:\/[a-z0-9][a-z0-9-]{0,59}){0,2}$/; // W5.3: a page address may be nested (services/roofing)
const PAGE_COLS = 'id, workspace_id, project_id, site_id, slug, title, step_kind, position, content, published_content, published_title';
const COOKIE = { path: '/', httpOnly: true, sameSite: 'lax', maxAge: 180 * 86400 };

export async function siteBySlug(slug) {
  if (!/^[a-z0-9][a-z0-9-]{2,49}$/.test(String(slug))) return null;
  return one('SELECT * FROM site_sites WHERE slug=? AND archived_at IS NULL', [slug]); // public address is globally unique; every later query scopes by this row's own workspace and project
}
async function liveCheck(site, mode) {
  if (mode === 'preview') return true;
  return site.status === 'published';
}
export async function siteForShare(slug, token) {
  const s = await siteBySlug(slug);
  if (!s || !s.share_hash || !/^[a-f0-9]{32}$/.test(String(token))) return null;
  const a = Buffer.from(hashToken(token)); const b = Buffer.from(String(s.share_hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? s : null;
}

async function pageBySlug(site, slug, live) {
  const live_ = live ? 'AND published_content IS NOT NULL ' : '';
  if (!slug) return one(`SELECT ${PAGE_COLS} FROM site_pages WHERE site_id=? AND workspace_id=? AND project_id=? ${live_}ORDER BY position, id LIMIT 1`, [site.id, site.workspace_id, site.project_id]);
  if (!SLUG.test(slug)) return null;
  return one(`SELECT ${PAGE_COLS} FROM site_pages WHERE site_id=? AND workspace_id=? AND project_id=? AND slug=? ${live_}LIMIT 1`, [site.id, site.workspace_id, site.project_id, slug]);
}
async function nextPage(site, page, live) {
  return one(`SELECT slug FROM site_pages WHERE site_id=? AND workspace_id=? AND project_id=? AND position>? ${live ? 'AND published_content IS NOT NULL ' : ''}ORDER BY position, id LIMIT 1`, [site.id, site.workspace_id, site.project_id, page.position]);
}

// The variant shown to this visitor. A running test splits by weight; the choice is kept in a cookie.
async function variantFor(page, env) {
  const test = await one("SELECT status FROM site_ab_tests WHERE page_id=? AND workspace_id=? AND project_id=? AND status='running'", [page.id, page.workspace_id, page.project_id]);
  if (!test) return { key: 'A', content: null };
  const rows = await q('SELECT variant, content, published_content, weight FROM site_page_variants WHERE page_id=? AND workspace_id=? AND project_id=?', [page.id, page.workspace_id, page.project_id]);
  const usable = rows.filter((r) => (env.mode === 'live' ? r.published_content : r.content));
  if (!usable.length) return { key: 'A', content: null };
  const weights = { A: 50, ...Object.fromEntries(usable.map((r) => [r.variant, Number(r.weight)])) };
  const name = `rhv_${page.id}`;
  let key = env.cookies?.[name];
  if (!(key && weights[key] > 0)) {
    key = assignVariant(weights, crypto.randomInt(0, 1e6) / 1e6);
    env.setCookie?.(name, key, COOKIE);
  }
  if (key === 'A') return { key: 'A', content: null };
  const row = usable.find((r) => r.variant === key);
  return row ? { key, content: env.mode === 'live' ? row.published_content : row.content } : { key: 'A', content: null };
}

// Everything a page points at, loaded in this site's own workspace and project.
async function buildCtx(site, page, content, env) {
  const scope = [site.workspace_id, site.project_id];
  const refs = collectRefs(content);
  const saved = new Map();
  if (refs.saved.length) {
    const rows = await q(`SELECT id, content FROM site_saved_sections WHERE workspace_id=? AND (project_id=? OR workspace_wide=1) AND archived_at IS NULL AND id IN (${refs.saved.map(() => '?').join(',')})`, [...scope, ...refs.saved.map(Number)]);
    for (const r of rows) {
      try { const c = cleanContent(parseContent(r.content), { canCode: true }); saved.set(String(r.id), { sections: c.sections }); const inner = collectRefs(c); for (const k of ['forms', 'timers', 'widgets', 'products', 'webinars']) refs[k] = [...new Set([...refs[k], ...inner[k]])]; } catch { /* a saved section that no longer validates is left out */ }
    }
  }
  const forms = new Map();
  if (refs.forms.length) for (const r of await q(`SELECT token, title FROM crm_forms WHERE workspace_id=? AND project_id=? AND active=1 AND token IN (${refs.forms.map(() => '?').join(',')})`, [...scope, ...refs.forms])) forms.set(r.token, r);
  const widgets = new Set();
  if (refs.widgets.length) for (const r of await q(`SELECT token FROM crm_chat_widgets WHERE workspace_id=? AND project_id=? AND enabled=1 AND token IN (${refs.widgets.map(() => '?').join(',')})`, [...scope, ...refs.widgets])) widgets.add(r.token);
  const timers = new Map(); const expired = [];
  if (refs.timers.length) {
    const rows = await q(`SELECT * FROM site_timers WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND id IN (${refs.timers.map(() => '?').join(',')})`, [...scope, ...refs.timers.map(Number)]);
    for (const t of rows) {
      let who = `v:${env.visitorId}`;
      const contact = env.query?.k ? contactOfKey(t, env.query.k) : null;
      if (contact && await contactKnown(t, contact)) who = `c:${contact}`;
      const deadline = env.mode === 'preview' && t.kind === 'evergreen' ? Date.now() + JSON.parse(t.config).minutes * 60000 : await deadlineFor(t, who);
      if (deadline == null) continue;
      timers.set(String(t.id), { deadline, redirect: t.expiry_redirect });
      if (t.expiry_redirect && deadline <= Date.now()) expired.push(t.expiry_redirect);
    }
  }
  const next = await nextPage(site, page, env.mode === 'live');
  const ctx = {
    base: env.base, origin: env.origin, appOrigin: env.appOrigin, nonce: env.nonce, forms, widgets, timers, saved, preview: env.mode === 'preview',
    nextUrl: next ? `${env.base}/${next.slug}${env.mode === 'preview' ? env.previewSuffix || '' : ''}` : '', now: Date.now(),
    track: env.mode === 'live' ? { siteId: site.id, pageId: page.id, variant: env.variant } : null,
    query: env.query || {}, country: env.country || '', fontUrl: (f) => `${env.appOrigin || ''}/site/${site.slug}/_font/${f.id}.${f.ext}`, // W5.3: address values fill text as escaped text only; consent region; custom fonts
    eventUrl: env.mode === 'live' ? `${env.base}/_e` : '', rssUrl: site.kind === 'blog' ? `${env.origin}${env.base}/rss.xml` : '',
  };
  await loadExtraCtx(site, content, refs, ctx, env);
  return { ctx, expired };
}

export async function servePage(req, reply, site, rawSlug, env) {
  if (!await liveCheck(site, env.mode)) return notFound(reply);
  const live = env.mode === 'live';
  const page = await pageBySlug(site, rawSlug, live);
  if (!page) {
    // GHL-725 (W5.5): only a path no live page uses can be a saved redirect, and only after the page lookup missed, so a normal page view costs nothing extra.
    if (config.crm.redirectServe && live && rawSlug && site.status === 'published' && await serveRedirect(req, reply, site, `/${rawSlug}`, env)) return reply;
    return notFound(reply);
  }
  if (!await consumeRateLimit(`site-view:${env.ip}`, { limit: 600, seconds: 60 })) return reply.code(429).header('Retry-After', '60').send('Too many requests');
  let settings = parseSettings(live ? (site.published_settings || site.settings) : site.settings);
  const variant = await variantFor(page, env);
  const raw = variant.content ?? (live ? page.published_content : page.content);
  let content;
  try { content = cleanContent(parseContent(raw), { canCode: true }); } catch { return notFound(reply); }
  if (!codeAllowed(env)) ({ settings, content } = withoutCode(settings, content)); // owner code runs only on a verified custom domain
  if (live && codeAllowed(env) && config.crm?.adsPixel) { // Batch T D-A5-112: the project's Meta pixel (Ad Manager) rides with the owner's own tracking code, same gate
    const px = await projectPixel({ workspaceId: site.workspace_id, projectId: site.project_id }).catch(() => null);
    if (px) settings = { ...settings, head_code: [settings.head_code, pixelSnippet(px)].filter(Boolean).join('\n') };
  }
  env.variant = variant.key;
  const { ctx, expired } = await buildCtx(site, page, content, env);
  if (live && expired.length) {
    const to = resolveHref(expired[0], ctx);
    if (/^https?:\/\//i.test(to) || /^\/(?!\/)/.test(to)) return reply.redirect(to, 302);
  }
  ctx.canonicalUrl = live ? `${env.origin}${env.base}${rawSlug ? `/${page.slug}` : '/'}` : '';
  const title = live ? (page.published_title || page.title) : page.title;
  const html = renderPage({ site: { name: site.name, settings }, page: { title }, content, ctx });
  if (live && req.method !== 'HEAD' && !isBot(env.ua)) {
    recordEvent(site, { pageId: page.id, variant: variant.key, kind: 'view', visitor: visitorHash(env.ip, env.ua), refHost: refHostOf(env.referer, env.ownHosts), device: deviceOf(env.ua), ...trafficOf(req, env) }).catch(() => {});
  }
  if (live && req.method !== 'HEAD' && !isBot(env.ua) && env.query?.rhc) {
    // W5.3 D-A4-024: the pageview trigger, only for a visitor who came through a link signed for a contact of THIS site's own project.
    const contactId = contactOfPageviewKey(site, env.query.rhc);
    if (contactId) raisePageview(site, { url: `${env.origin}${env.base}${rawSlug ? `/${page.slug}` : '/'}`, title, referrer: env.referer, query: env.query, contactId }).catch(() => {});
  }
  return sendHtml(reply, env, html, cspFor(env.nonce, { hasCode: pageHasCode(settings, content), appOrigin: env.appOrigin }));
}

const safeTarget = (t) => (/^https?:\/\/[^\s]+$/i.test(t) || /^\/(?!\/)[^\s]*$/.test(t) ? t : '');
function findElement(content, id, type) {
  let found = null;
  walkElements(content.sections, (e) => { if (!found && e.id === id && e.type === type) found = e; });
  return found;
}
// /_go/<page>/<element>: counts a click on a tracked button and sends the visitor on. The target is read from the saved page,
// never from the request, so this cannot be turned into an open redirect.
export async function serveGo(req, reply, site, pageId, elId, kind, env) {
  if (!await liveCheck(site, env.mode)) return notFound(reply);
  const live = env.mode === 'live';
  const page = await one(`SELECT ${PAGE_COLS} FROM site_pages WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? ${live ? 'AND published_content IS NOT NULL' : ''}`, [Number(pageId), site.id, site.workspace_id, site.project_id]);
  if (!page) return notFound(reply);
  let content;
  try { content = cleanContent(parseContent(live ? page.published_content : page.content), { canCode: true }); } catch { return notFound(reply); }
  let variantKey = /^[A-D]$/.test(String(env.query?.v)) ? String(env.query.v) : 'A';
  if (variantKey !== 'A') {
    const v = await one('SELECT content, published_content FROM site_page_variants WHERE page_id=? AND variant=? AND workspace_id=? AND project_id=?', [page.id, variantKey, site.workspace_id, site.project_id]);
    if (v && (live ? v.published_content : v.content)) { try { content = cleanContent(parseContent(live ? v.published_content : v.content), { canCode: true }); } catch { variantKey = 'A'; } } else variantKey = 'A';
  }
  const el = findElement(content, String(elId), kind === 'qr' ? 'qr' : 'button');
  if (!el) return notFound(reply);
  const next = await nextPage(site, page, live);
  const ctx = { base: env.base, nextUrl: next ? `${env.base}/${next.slug}` : '' };
  const target = safeTarget(resolveHref(kind === 'qr' ? el.url : el.href, ctx));
  if (!target) return notFound(reply);
  if (live && !isBot(env.ua)) recordEvent(site, { pageId: page.id, variant: variantKey, kind: kind === 'qr' ? 'qr' : 'click', visitor: visitorHash(env.ip, env.ua), refHost: refHostOf(env.referer, env.ownHosts), device: deviceOf(env.ua), refId: el.id, geo: geoFromHeaders(req.headers), browser: browserOf(env.ua) }).catch(() => {});
  return reply.redirect(target, 302);
}

// The small browser beacon: ratings, popup shown, video progress. Visitors can only send these three kinds; views, clicks,
// leads and orders are recorded by the server itself.
export async function serveBeacon(req, reply, site, env) {
  if (site.status !== 'published') return reply.code(204).send();
  if (!await consumeRateLimit(`site-beacon:${site.id}:${env.ip}`, { limit: 60, seconds: 60 })) return reply.code(429).send();
  const b = req.body && typeof req.body === 'object' ? req.body : (() => { try { return JSON.parse(String(req.body || '')); } catch { return {}; } })();
  const kind = String(b.k || '');
  if (!['rating', 'popup', 'video', 'dwell'].includes(kind)) return reply.code(400).send({ error: 'unknown event' });
  // W5.4: time on a blog post arrives with the post's id (b.po) instead of a page id; the post must be live on this site.
  let postId = null; let page = null;
  if (kind === 'dwell' && Number(b.po) > 0) {
    const post = await one("SELECT id FROM site_blog_posts WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND (status='published' OR (status='scheduled' AND publish_at <= CURRENT_TIMESTAMP(3)))", [Number(b.po), site.id, site.workspace_id, site.project_id]);
    if (!post) return reply.code(204).send();
    postId = post.id; page = { id: null };
  } else {
    page = await one('SELECT id FROM site_pages WHERE id=? AND site_id=? AND workspace_id=? AND project_id=? AND published_content IS NOT NULL', [Number(b.p), site.id, site.workspace_id, site.project_id]);
    if (!page) return reply.code(204).send();
  }
  if (kind === 'dwell' && isBot(env.ua)) return reply.code(204).send();
  let value = null;
  if (kind === 'rating') { value = Number(b.v); if (!Number.isInteger(value) || value < 1 || value > 5) return reply.code(400).send({ error: 'rating is 1 to 5' }); if (!await consumeRateLimit(`site-rating:${page.id}:${env.ip}`, { limit: 10, seconds: 3600 })) return reply.code(429).send(); }
  if (kind === 'video') { value = Number(b.v); if (!Number.isInteger(value) || value < 0 || value > 86400) return reply.code(400).send({ error: 'bad time' }); }
  if (kind === 'dwell') { value = Number(b.v); if (!Number.isInteger(value) || value < 1 || value > 3600) return reply.code(204).send(); if (!await consumeRateLimit(`site-dwell:${site.id}:${env.ip}`, { limit: 120, seconds: 60 })) return reply.code(429).send(); }
  const variant = /^[A-D]$/.test(String(b.vr)) ? String(b.vr) : 'A';
  await recordEvent(site, { pageId: page.id, variant, kind, visitor: visitorHash(env.ip, env.ua), refHost: refHostOf(env.referer, env.ownHosts), device: deviceOf(env.ua), value, postId, browser: browserOf(env.ua) });
  return reply.code(204).send();
}

export { sitemapXml };

async function listedPages(site) {
  const pages = await q('SELECT slug, published_content, published_title FROM site_pages WHERE site_id=? AND workspace_id=? AND project_id=? AND published_content IS NOT NULL ORDER BY position, id', [site.id, site.workspace_id, site.project_id]);
  return publishedPageEntries(pages);
}

async function serveAgentDocument(reply, site, path, env) {
  if (env.mode !== 'live' || !agentDocumentsEnabled(site, parseSettings(site.published_settings))) return notFound(reply);
  const entries = await listedPages(site);
  const { origin, base } = env;
  let content;
  let mime = 'text/plain';
  if (path === '/llms.txt') content = agentIndex(origin, base, entries);
  else if (path === '/llms-full.txt') content = agentFull(origin, base, entries);
  else {
    const entry = entries.find((page) => markdownPath(page) === path);
    if (!entry) return notFound(reply);
    mime = 'text/markdown';
    content = agentPage(origin, base, entry);
    reply.header('Link', `<${origin}${base}${entry.path}>; rel="canonical"`);
  }
  return reply.type(`${mime}; charset=utf-8`).header('Cache-Control', 'no-store')
    .header('X-Content-Type-Options', 'nosniff').header('X-Robots-Tag', 'noindex').send(content);
}

// Routes shared by the /site/<slug> prefix and the custom-domain host hook. `rest` is the path after the site root.
export async function dispatch(req, reply, site, rest, env) {
  const path = rest === '' ? '/' : rest;
  let m;
  if (req.method === 'POST') {
    if (path === '/_e') return serveBeacon(req, reply, site, env);
    return serveExtra(req, reply, site, path, env);
  }
  if (path === '/') return servePage(req, reply, site, '', env);
  if ((m = /^\/_font\/(\d{1,15})\.(woff2|woff|ttf|otf)$/.exec(path))) return serveFont(reply, site, m[1], m[2]);
  if ((m = /^\/_go\/(\d{1,15})\/([a-f0-9]{8})$/.exec(path))) return serveGo(req, reply, site, m[1], m[2], 'button', env);
  if ((m = /^\/_q\/(\d{1,15})\/([a-f0-9]{8})$/.exec(path))) return serveGo(req, reply, site, m[1], m[2], 'qr', env);
  if (path === '/sitemap.xml' && env.mode === 'live' && site.status === 'published') {
    const entries = await listedPages(site);
    return reply.type('application/xml; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('X-Content-Type-Options', 'nosniff').send(sitemapXml(env.origin, env.base, [...entries, ...await extraSitemapPaths(site)]));
  }
  if (path === '/llms.txt' || path === '/llms-full.txt' || path.endsWith('/index.md')) return serveAgentDocument(reply, site, path, env);
  if (path === '/robots.txt' && !env.base) return reply.type('text/plain; charset=utf-8').send(`User-agent: *\nAllow: /\nSitemap: ${env.origin}/sitemap.xml\n`);
  if (/^\/(blog|store|cart|checkout|webinar|rss\.xml)(\/|$)/.test(path) || (config.crm.storeReviews && path === '/review')) return serveExtra(req, reply, site, path, env); // W6.5: /review only with CRM_STORE_REVIEWS
  if ((m = /^\/([a-z0-9][a-z0-9-]{0,59}(?:\/[a-z0-9][a-z0-9-]{0,59}){0,2})$/.exec(path))) return servePage(req, reply, site, m[1], env);
  return notFound(reply);
}

export function makeEnv(req, reply, { mode = 'live', base = '', origin = '', previewSuffix = '', customDomain = false } = {}) {
  const cookies = req.cookies || {};
  let visitorId = /^[a-f0-9]{16}$/.test(cookies.rht || '') ? cookies.rht : '';
  const setCookie = (n, v, o) => reply.setCookie(n, v, { ...o, secure: config.isProd() });
  if (!visitorId) { visitorId = crypto.randomBytes(8).toString('hex'); setCookie('rht', visitorId, COOKIE); }
  let appOrigin = '';
  try { appOrigin = new URL(config.appUrl).origin; } catch { appOrigin = ''; }
  return {
    mode, customDomain, base, origin: origin || appOrigin, appOrigin, previewSuffix, ip: req.ip, ua: String(req.headers['user-agent'] || '').slice(0, 300), referer: req.headers.referer || '',
    ownHosts: [String(req.headers.host || '').replace(/:\d+$/, '')], cookies, setCookie, visitorId, country: geoFromHeaders(req.headers).country, query: req.query || {}, nonce: crypto.randomBytes(16).toString('base64'),
  };
}

// The staff draft preview inside the builder: the saved draft of one page (or one variation), drawn exactly as a visitor would
// see it, with links left inert. Called by src/routes/sites-staff.js after the page was checked to belong to the signed-in project.
export async function renderDraft(site, page, variantKey, env) {
  const key = /^[B-D]$/.test(String(variantKey)) ? String(variantKey) : 'A';
  let raw = page.content;
  if (key !== 'A') {
    const v = await one('SELECT content FROM site_page_variants WHERE page_id=? AND variant=? AND workspace_id=? AND project_id=?', [page.id, key, page.workspace_id, page.project_id]);
    if (!v?.content) return null;
    raw = v.content;
  }
  let content = cleanContent(parseContent(raw), { canCode: true });
  let settings = parseSettings(site.settings);
  ({ settings, content } = withoutCode(settings, content)); // the staff preview is on the app origin: no owner code
  const penv = { ...env, mode: 'preview', base: '#', variant: key };
  const { ctx } = await buildCtx(site, page, content, penv);
  ctx.base = '#'; ctx.canonicalUrl = '';
  return { html: renderPage({ site: { name: site.name, settings }, page: { title: page.title }, content, ctx }), csp: cspFor(env.nonce, { hasCode: pageHasCode(settings, content), appOrigin: env.appOrigin }) };
}
