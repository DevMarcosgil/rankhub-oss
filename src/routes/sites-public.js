// Public routes for native sites (GHL parity wave 2, lane 11).
//   GET  /site/<slug>[/<page>]                  a published site (also /_go /_q /sitemap.xml and, with the second half, /blog /store ...)
//   GET  /site/<slug>/_share/<token>[/<page>]   the draft, through a private share link (never indexed, never counted)
//   POST /site/<slug>/_e, /_partial, /_order ...  visitor beacons and forms (no session: src/security.js allow-lists exactly these)
//   GET  /site/timer/<timer token>/<key>.png    the countdown as an email image
//   GET  /site/_domain-ok?domain=<name>         "may I get a certificate for this name?" for the web server (200 or 404, nothing else)
// A verified custom domain serves the same site at its root. GET goes through installHostRouting() (an onRequest hook, since
// a domain's "/" is also the app's own "/"); the POST endpoints live at the root too (/_e, /_order ...) and find their site
// from the Host header.
import net from 'node:net';
import { config } from '../config.js';
import { consumeRateLimit } from '../security.js';
import { siteBySlug, siteForShare, dispatch, makeEnv, notFound } from '../sites/serve.js';
import { siteForHost, domainAllowed, appHost } from '../sites/domains.js';
import { timerByToken, deadlineFor, contactOfKey, contactKnown } from '../sites/timers.js';
import { timerPng } from '../sites/timer-png.js';
import { clockParts } from '../sites/blocks.js';
import { embedJs, TOKEN as FORM_TOKEN } from '../sites/embed.js';
import { publicForm } from '../crm/store.js';
import { capturePartial } from '../sites/partial.js';

const POSTS = ['_e', '_partial', '_order', '_cart/add', '_webinar/register', '_webinar/beacon', '_comment', '_subscribe'];
// W6.5 (D-A4-040): registered always, but read the flag per request and answer as an unknown route (reply.callNotFound, the same as on main) while it is off.
const FLAGGED_POSTS = { _review: () => config.crm?.storeReviews === true };
const missCache = new Map(); // host -> time until which it is known not to be a site
const MISS_MS = 30000;

function queryOf(req) { return Object.fromEntries(new URL(req.url, 'http://x').searchParams); }

async function hostSite(req) {
  const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
  if (!host || host === appHost() || host === 'localhost' || net.isIP(host)) return null;
  const until = missCache.get(host);
  if (until && until > Date.now()) return null;
  const site = await siteForHost(host).catch(() => null);
  if (!site) { missCache.set(host, Date.now() + MISS_MS); if (missCache.size > 500) missCache.clear(); return null; }
  return { site, host };
}
export const forgetHost = (host) => missCache.delete(String(host).toLowerCase());

// Registered once, before the session and CSRF hooks: a custom domain never sees the app's own pages.
export function installHostRouting(app) {
  app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return undefined;
    const found = await hostSite(req);
    if (!found) return undefined;
    const u = new URL(req.url, 'http://x');
    const env = makeEnv(req, reply, { mode: 'live', base: '', origin: `https://${found.host}`, customDomain: true });
    env.query = Object.fromEntries(u.searchParams);
    env.ownHosts = [found.host];
    await dispatch(req, reply, found.site, u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''), env);
    return reply;
  });
}

export default async function siteRoutes(app) {
  const serve = async (req, reply, slug, rest) => {
    let site; let mode = 'live'; let base = `/site/${slug}`; let r = rest;
    const share = /^\/_share\/([a-f0-9]{32})(\/.*)?$/.exec(rest);
    if (share) {
      site = await siteForShare(slug, share[1]);
      if (!site) return notFound(reply);
      mode = 'preview'; base = `/site/${slug}/_share/${share[1]}`; r = share[2] || '';
    } else {
      site = await siteBySlug(slug);
      if (!site) return notFound(reply, 'site');
    }
    const env = makeEnv(req, reply, { mode, base, origin: '' });
    env.query = queryOf(req);
    return dispatch(req, reply, site, r === '/' ? '' : r.replace(/\/+$/, ''), env);
  };
  app.get('/site/:slug', async (req, reply) => serve(req, reply, req.params.slug, ''));
  app.get('/site/:slug/*', async (req, reply) => serve(req, reply, req.params.slug, `/${req.params['*']}`));
  for (const p of [...POSTS, ...Object.keys(FLAGGED_POSTS)]) {
    app.post(`/site/:slug/${p}`, { bodyLimit: 16 * 1024 }, async (req, reply) => {
      if (FLAGGED_POSTS[p] && !FLAGGED_POSTS[p]()) return reply.callNotFound();
      const site = await siteBySlug(req.params.slug);
      if (!site) return notFound(reply, 'site');
      const env = makeEnv(req, reply, { mode: 'live', base: `/site/${req.params.slug}` });
      env.query = queryOf(req);
      return dispatch(req, reply, site, `/${p}`, env);
    });
    app.post(`/${p}`, { bodyLimit: 16 * 1024 }, async (req, reply) => {
      if (FLAGGED_POSTS[p] && !FLAGGED_POSTS[p]()) return reply.callNotFound();
      const found = await hostSite(req);
      if (!found) return notFound(reply, 'site');
      reply.removeHeader('set-cookie'); // the app's csrf cookie must never be set on a customer's domain
      const env = makeEnv(req, reply, { mode: 'live', base: '', origin: `https://${found.host}`, customDomain: true });
      env.query = queryOf(req);
      env.ownHosts = [found.host];
      return dispatch(req, reply, found.site, `/${p}`, env);
    });
  }

  // The countdown as an email image. <key> is "<contact id>.<signature>.png" (made for one contact) or "x.png" (not personal).
  app.get('/site/timer/:token/:file', async (req, reply) => {
    if (!await consumeRateLimit(`site-timer-img:${req.ip}`, { limit: 120, seconds: 60 })) return reply.code(429).send();
    const timer = await timerByToken(req.params.token);
    const m = /^([0-9]{1,15}\.[a-f0-9]{20}|x)\.png$/.exec(String(req.params.file));
    if (!timer || !m) return reply.code(404).send();
    let who = null;
    if (m[1] !== 'x') {
      const contact = contactOfKey(timer, m[1]);
      if (!contact || !await contactKnown(timer, contact)) return reply.code(404).send();
      who = `c:${contact}`;
    }
    if (timer.kind === 'evergreen' && !who) return reply.code(404).send(); // an evergreen clock belongs to one person
    const deadline = await deadlineFor(timer, who || 'x');
    const left = deadline == null ? 0 : Math.max(0, deadline - Date.now());
    const png = timerPng(clockParts(left));
    return reply.type('image/png').header('Cache-Control', 'no-store, max-age=0').header('X-Content-Type-Options', 'nosniff').send(png);
  });

  // Form embed script with a layout and a trigger (popup, slide-in, bar, inline). Any site may load it; it carries no data.
  app.get('/site/_embed/:file', async (req, reply) => {
    const m = /^([a-f0-9]{64})[.]js$/.exec(String(req.params.file));
    if (!m || !FORM_TOKEN.test(m[1])) return reply.code(404).send();
    if (!await consumeRateLimit(`site-embed:${req.ip}`, { limit: 600, seconds: 600 })) return reply.code(429).send();
    if (!await publicForm(m[1])) return reply.code(404).type('application/javascript; charset=utf-8').send('/* form not found */');
    return reply.type('application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('Access-Control-Allow-Origin', '*').header('X-Content-Type-Options', 'nosniff').send(embedJs(m[1], req.query || {}));
  });

  // Partial survey capture: name and email only, for a survey whose owner switched it on.
  app.post('/site/_partial/form/:token', { bodyLimit: 4 * 1024 }, async (req, reply) => {
    const res = await capturePartial(req.params.token, req.body && typeof req.body === 'object' ? req.body : {}, { ip: req.ip });
    return reply.code(res.status).send();
  });

  // Caddy on_demand_tls "ask": a certificate is requested only for a domain someone verified here.
  app.get('/site/_domain-ok', async (req, reply) => {
    if (!await consumeRateLimit(`site-domain-ok:${req.ip}`, { limit: 600, seconds: 60 })) return reply.code(429).send();
    return (await domainAllowed(req.query?.domain)) ? reply.code(200).send('ok') : reply.code(404).send('no');
  });
}
