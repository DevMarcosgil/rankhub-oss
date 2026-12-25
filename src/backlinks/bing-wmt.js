// Round 13 track 2, item 1: Bing Webmaster Tools inbound links for OUR verified sites, stored beside the Search Console
// import (backlink_imports, source 'bing'). Free API, but it is an outside call, so it runs only on an explicit POST
// ("Import from Bing"); a page GET never calls it. Key: BING_WEBMASTER_API_KEY, read here as an optional value. When it
// is absent the pages show a "not configured" card and make no request (the key is on PENDING-MARCOS #16/#19).
//
// SSRF guard: the host is fixed. Only the two read methods below can be called, the URL is built from a constant base,
// and the request is refused unless the built URL still points at https://ssl.bing.com/webmaster/api.svc/json/.
// The site URL sent is always https://<our project domain>/ (or www.), never user input.
//   GetLinkCounts(siteUrl, page)        -> { d: { Links: [{ Url, Count }], TotalPages } }   pages of OUR site with inbound counts
//   GetUrlLinks(siteUrl, link, page)    -> { d: { Details: [{ AnchorText, Url }], TotalPages } }  linking pages for one URL
import { rootDomain } from '../data/bridge.js';

export const BING_HOST = 'ssl.bing.com';
const BASE = `https://${BING_HOST}/webmaster/api.svc/json/`;
const METHODS = new Set(['GetLinkCounts', 'GetUrlLinks']);
export const ENV = 'BING_WEBMASTER_API_KEY';
export const LIMITS = { countPages: 5, targets: 25, linkPages: 5 };
// Tests swap the transport here (never globalThis); production uses fetch.
export const bingDeps = { http: null };

export function configured(env = process.env) { return !!(env && env[ENV]); }

export function notConfigured() {
  return { state: 'needs', what: 'Bing Webmaster Tools API key', envVar: ENV, how: 'Parked on PENDING-MARCOS (#16, #19): add and verify the site in Bing Webmaster Tools, create an API key under Settings > API access, set BING_WEBMASTER_API_KEY and restart. Until then nothing is requested from Bing.' };
}

export function buildUrl(method, params, key) {
  if (!METHODS.has(method)) throw Object.assign(new Error(`Bing method not allowed: ${method}`), { code: 'bad_method' });
  const u = new URL(method, BASE);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, String(v));
  u.searchParams.set('apikey', key);
  if (u.protocol !== 'https:' || u.hostname !== BING_HOST || !u.pathname.startsWith('/webmaster/api.svc/json/')) throw Object.assign(new Error('Refused: the Bing request left its fixed host.'), { code: 'ssrf' });
  return u;
}

async function call(method, params, { env, http }) {
  const u = buildUrl(method, params, env[ENV]);
  const res = await http(u.toString(), { headers: { Accept: 'application/json' }, redirect: 'error' });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = body.Message || body.message || body.ErrorCode || `HTTP ${res.status}`;
    throw Object.assign(new Error(`Bing Webmaster ${res.status}: ${String(why).slice(0, 160)}`), { status: res.status });
  }
  return body?.d || {};
}

// Pulls inbound links for one of our domains. Returns { rows, site, calls, targets } where rows are import rows
// (kind 'link', with targetUrl and anchor). Throws needs_credentials without a key (and makes no request).
export async function bingLinks(domain, { env = process.env, http = null } = {}) {
  if (!configured(env)) throw Object.assign(new Error('BING_WEBMASTER_API_KEY is not set'), { code: 'needs_credentials', needs: notConfigured() });
  const send = http || bingDeps.http || ((...a) => globalThis.fetch(...a));
  const own = rootDomain(domain);
  if (!own || !own.includes('.')) throw Object.assign(new Error('Not a domain'), { code: 'bad_domain' });
  let calls = 0; let lastErr = null;
  for (const site of [`https://${own}/`, `https://www.${own}/`]) {
    const targets = [];
    try {
      for (let page = 0; page < LIMITS.countPages; page++) {
        const d = await call('GetLinkCounts', { siteUrl: site, page }, { env, http: send }); calls++;
        for (const l of d.Links || []) if (l.Url) targets.push({ url: String(l.Url), count: Number(l.Count) || 0 });
        if (!(d.Links || []).length || page + 1 >= Number(d.TotalPages ?? 0)) break;
      }
    } catch (e) { lastErr = e; continue; }
    if (!targets.length) targets.push({ url: site, count: null });
    targets.sort((a, b) => (b.count || 0) - (a.count || 0));
    const rows = [];
    for (const t of targets.slice(0, LIMITS.targets)) {
      if (rootDomain(new URL(t.url, site).hostname) !== own) continue; // only links to OUR pages
      for (let page = 0; page < LIMITS.linkPages; page++) {
        const d = await call('GetUrlLinks', { siteUrl: site, link: t.url, page }, { env, http: send }); calls++;
        for (const x of d.Details || []) {
          let host = '';
          try { host = new URL(x.Url).hostname.toLowerCase().replace(/^www\./, ''); } catch { continue; }
          if (!host || rootDomain(host) === own) continue;
          rows.push({ kind: 'link', linkingUrl: new URL(x.Url).toString(), linkingDomain: host, rootDomain: rootDomain(host), targetUrl: t.url, anchor: x.AnchorText ? String(x.AnchorText).slice(0, 255) : null, links: null, lastCrawled: null });
        }
        if (!(d.Details || []).length || page + 1 >= Number(d.TotalPages ?? 0)) break;
      }
    }
    return { rows, site, calls, targets: targets.length };
  }
  throw lastErr || new Error('Bing Webmaster returned nothing.');
}
