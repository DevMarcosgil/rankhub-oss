// Google goto links (D-471, D-473). From about 2026-10-30, Google wraps organic and local-pack links in
// https://google.com/goto?url=<opaque>&gsessionid=<new every call>, and DataForSEO then reports domain "google.com".
// Maps results are not wrapped. This module has two halves:
//
// 1. Sync, pure (resolveGotoItem / resolveGotoItems, run by extractResult on live and cached reads): the real site is
//    read from the breadcrumb ("https://host › path" or "https://host · Oct 19, 2025"), else from website_name
//    ("Facebook · Business Name" or a bare host such as "roofcat.com"). The url becomes the site root with
//    url_exact = false, because the breadcrumb path is shortened by Google and cannot be rebuilt. With no site known,
//    domain is null (never "google.com", which would count Google as a competitor) and url is null. The goto link is
//    kept as goto_url, and the original domain as goto_domain. A goto link is never left in url.
//    The site root is a stand-in, never a page: exactPageUrl() returns null for it and shownPageUrl() shows
//    "<site> · page hidden by Google", so no reader stores, links, fetches or credits the home page as the result.
//
// 2. Async (resolveGotoUrl / resolveGotoUrlsFor): one GET to https://www.google.com/goto?url=<param> without
//    following redirects answers 302 with Location = the exact page (measured 2026-11-14 with curl; a link ~3 hours
//    old still resolved). Called only where an exact page pays for one request: our own hit in a rank check, the
//    listing pages of the NAP checker, backlink candidates, and competitor pages a tool is about to fetch anyway.
//    Never on page render of stored data and never for all 100 results of a SERP (one server IP must not hammer
//    Google). Never throws: a failure leaves the site root in place. Requests are sent only with GOTO_RESOLVE=on (default off).
//    Safety: honest RankHubBot user agent, the body is never read, the Location must be a public host on the default
//    port (no IP, no internal name, no Google page) and on the same site as the breadcrumb said, and a breaker pauses
//    every request for 30 minutes after 3 answers in a row that look like Google pushing back.
import { isIP } from 'node:net';

const GOTO_URL = /^https?:\/\/(?:www\.)?google\.com\/goto\b/i;
const HOST_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
// google.com, google.co.uk, google.com.br, consent.google.de ... (any Google country site and its subdomains).
const GOOGLE_HOST = /(?:^|\.)google\.[a-z]{2,3}(?:\.[a-z]{2})?$/;

// Social and marketplace names that DataForSEO puts in website_name when the breadcrumb is a follower count.
export const SITE_NAMES = {
  facebook: 'facebook.com', instagram: 'instagram.com', linkedin: 'linkedin.com', youtube: 'youtube.com',
  yelp: 'yelp.com', nextdoor: 'nextdoor.com', tiktok: 'tiktok.com', pinterest: 'pinterest.com', reddit: 'reddit.com',
  x: 'x.com', twitter: 'x.com', threads: 'threads.net', bbb: 'bbb.org', angi: 'angi.com',
  etsy: 'etsy.com', amazon: 'amazon.com', zillow: 'zillow.com', ebay: 'ebay.com',
};

export function isGotoUrl(u) {
  return typeof u === 'string' && GOTO_URL.test(u);
}

function cleanHost(h) {
  const host = String(h || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
  return HOST_RE.test(host) && !GOOGLE_HOST.test(host) ? host : null;
}

// The leading link of a breadcrumb, as shown: "https://www.host.com › a" or "https://host · Oct 19, 2025".
function crumbHead(breadcrumb) {
  const m = String(breadcrumb || '').trim().match(/^(https?:\/\/[^\s›·>]+)/i);
  return m ? m[1].replace(/\/+$/, '') : null;
}

export function breadcrumbHost(breadcrumb) {
  const first = String(breadcrumb || '').trim().split(/\s+|›|·/)[0] || '';
  return cleanHost(first);
}

// "Facebook · Business Name" -> facebook.com; "roofcat.com" -> roofcat.com; an unknown name -> null.
export function websiteNameHost(name) {
  const head = String(name || '').replace(/ /g, ' ').split(/\s*·\s*/)[0].trim().toLowerCase();
  if (!head) return null;
  if (head.includes('.')) return cleanHost(head);
  return SITE_NAMES[head] || null;
}

export function resolveGotoItem(it) {
  if (!it || typeof it !== 'object' || !isGotoUrl(it.url)) return it;
  const head = crumbHead(it.breadcrumb);
  const host = (head && cleanHost(head)) || breadcrumbHost(it.breadcrumb) || websiteNameHost(it.website_name);
  it.goto_url = it.url;
  it.goto_domain = it.domain ?? null;
  it.domain = host;
  it.url = host ? (head && cleanHost(head) === host ? `${head}/` : `https://${host}/`) : null;
  it.url_exact = false;
  return it;
}

export function resolveGotoItems(items) {
  for (const it of items || []) {
    resolveGotoItem(it);
    if (it && Array.isArray(it.items)) for (const sub of it.items) resolveGotoItem(sub);
  }
  return items;
}

// ---------- display: a stand-in is never shown or used as a page ----------
export const HIDDEN_PAGE = 'page hidden by Google';

// The page a result links to, or null when only the site is known: a goto link that was not resolved (url_exact false
// on an item, exact false on a stored top-10 entry) or a goto link stored before D-473.
export function exactPageUrl(it) {
  if (!it || !it.url || it.url_exact === false || it.exact === false || isGotoUrl(it.url)) return null;
  return it.url;
}

// What a URL cell shows: the page, or "<site> · page hidden by Google" (plain text, never a link that looks like the
// result page). null when the item has no link at all.
export function shownPageUrl(it) {
  const page = exactPageUrl(it);
  if (page) return page;
  if (!it || !(it.url || it.goto_url)) return null;
  const site = it.domain || (it.url && !isGotoUrl(it.url) ? cleanHost(it.url) : null);
  return site ? `${site} · ${HIDDEN_PAGE}` : HIDDEN_PAGE;
}

// ---------- async: the goto link answers 302 with the exact page ----------
// google.com/robots.txt disallows /goto? for every agent (D-474). The request is sent anyway, as RankHubBot with its
// honest user agent (it gets the same 302 as a browser), only where one exact page pays for it, and only when
// GOTO_RESOLVE=on. Default is off because robots.txt disallows the path; Marcos decides (PENDING-MARCOS #31).
// On only when the environment says GOTO_RESOLVE=on. Unset or anything else sends no goto request.
export function gotoEnabled() { return String(process.env.GOTO_RESOLVE || '').toLowerCase() === 'on'; }
export const BOT_UA = 'Mozilla/5.0 (compatible; RankHubBot/1.0; +https://ops.example.com/bot)';
const CACHE_MAX = 2000;
const cache = new Map(); // url param -> exact page (successes only; a failure may be a passing block)

// Breaker for the whole process: after BREAKER_FAILS answers in a row that look like Google pushing back (429, 403,
// 503, a redirect to a Google page such as /sorry or consent, a timeout or a network error), no goto request is sent for
// BREAKER_PAUSE_MS. Logged once per pause. Any other answer resets the count.
export const BREAKER_FAILS = 3;
export const BREAKER_PAUSE_MS = 30 * 60 * 1000;
const breaker = { fails: 0, openUntil: 0 };
export function gotoPaused(now = Date.now()) { return now < breaker.openUntil; }
function pushedBack() {
  breaker.fails++;
  if (breaker.fails < BREAKER_FAILS) return;
  breaker.fails = 0;
  breaker.openUntil = Date.now() + BREAKER_PAUSE_MS;
  console.warn(`[goto-links] Google pushed back ${BREAKER_FAILS} times in a row (429, block page or timeout): goto requests paused for ${Math.round(BREAKER_PAUSE_MS / 60000)} minutes`);
}
function answered() { breaker.fails = 0; }

export function gotoParam(gotoUrl) {
  if (!isGotoUrl(gotoUrl)) return null;
  try { return new URL(gotoUrl).searchParams.get('url') || null; } catch { return null; }
}

// Test seam and restart: forget resolved links and close the breaker.
export function clearGotoCache() { cache.clear(); breaker.fails = 0; breaker.openUntil = 0; }

function remember(param, url) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(param, url);
}

// A redirect target worth keeping: http(s) on the default port, no credentials, a public host name (never an IP
// address, a local or internal name, or any Google site: google.<tld> and its subdomains are block or consent pages).
function publicTarget(target) {
  if (!/^https?:$/.test(target.protocol) || target.username || target.password || target.port !== '') return false;
  const host = target.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.startsWith('[') || isIP(host) || !HOST_RE.test(host)) return false;
  if (/^\d+$/.test(host.split('.').pop())) return false;
  if (/(?:^|\.)(?:localhost|local|internal|lan|home|corp|intranet|arpa)$/.test(host)) return false;
  return !GOOGLE_HOST.test(host);
}

// One goto link -> { url, fetched } (url null when it did not resolve; fetched = a request was sent). Never throws.
// cacheOnly: answer from this process's cache, never send a request (for page renders of stored data).
export async function resolveGotoLink(gotoUrl, { fetchImpl, timeoutMs = 5000, cacheOnly = false } = {}) {
  const param = gotoParam(gotoUrl);
  if (!param) return { url: null, fetched: false };
  if (cache.has(param)) return { url: cache.get(param), fetched: false };
  if (cacheOnly || !gotoEnabled() || gotoPaused()) return { url: null, fetched: false };
  const doFetch = fetchImpl || globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await doFetch(`https://www.google.com/goto?url=${encodeURIComponent(param)}`, {
      method: 'GET', redirect: 'manual', signal: ctrl.signal,
      headers: { 'user-agent': BOT_UA, accept: 'text/html,application/xhtml+xml', 'accept-language': 'en-US,en;q=0.9' },
    });
    const status = Number(res?.status);
    if (status === 429 || status === 403 || status === 503) { pushedBack(); return { url: null, fetched: true }; }
    const loc = status >= 300 && status < 400 ? res.headers?.get?.('location') : null;
    if (!loc) { answered(); return { url: null, fetched: true }; }
    let target;
    try { target = new URL(loc, 'https://www.google.com/'); } catch { answered(); return { url: null, fetched: true }; }
    if (GOOGLE_HOST.test(target.hostname.toLowerCase().replace(/\.$/, ''))) { pushedBack(); return { url: null, fetched: true }; }
    answered();
    if (!publicTarget(target)) return { url: null, fetched: true };
    remember(param, target.href);
    return { url: target.href, fetched: true };
  } catch {
    pushedBack(); // timeout or network error
    return { url: null, fetched: true };
  } finally {
    clearTimeout(timer);
    // Never leave the body open: a large block page would otherwise hold its socket until garbage collection.
    try { res?.body?.cancel?.()?.catch?.(() => {}); } catch { /* already closed */ }
  }
}

// The exact page behind a goto link, or null. Accepts only a public http(s) Location off Google.
export async function resolveGotoUrl(gotoUrl, opts = {}) {
  return (await resolveGotoLink(gotoUrl, opts)).url;
}

// Same site: equal registrable domain (last two labels, three for co.uk / com.au style names), so www., m. and other
// subdomains match while a different site or a Google country site does not.
function siteOf(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  const parts = h.split('.');
  if (parts.length < 2) return h;
  const n = parts.length >= 3 && parts[parts.length - 1].length === 2 && parts[parts.length - 2].length <= 3 ? 3 : 2;
  return parts.slice(-n).join('.');
}
export function sameSite(a, b) { return !!a && !!b && siteOf(a) === siteOf(b); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resolves up to `limit` items that carry a goto link and only a site root. On success: url = the exact page,
// url_exact = true, domain = its host (without www.). A page on another site than the item's known domain is refused
// (counted in mismatched and failed). On failure the site root stays. Never throws.
// spacingMs: at least this long between two requests (cache answers wait for nothing). cacheOnly: no request at all.
// Returns { tried, resolved, failed, skipped, mismatched, requests } (skipped = over the limit).
export async function resolveGotoUrlsFor(items, { limit = 10, concurrency = 3, fetchImpl, timeoutMs, spacingMs = 0, cacheOnly = false } = {}) {
  const todo = (items || []).filter((it) => it && isGotoUrl(it.goto_url) && it.url_exact !== true);
  const work = todo.slice(0, Math.max(0, limit));
  const out = { tried: work.length, resolved: 0, failed: 0, skipped: todo.length - work.length, mismatched: 0, requests: 0 };
  let next = 0;
  let nextAt = 0;
  const worker = async () => {
    for (;;) {
      const it = work[next++];
      if (!it) return;
      if (spacingMs > 0 && !cacheOnly && !cache.has(gotoParam(it.goto_url)) && !gotoPaused()) {
        const now = Date.now();
        const wait = Math.max(0, nextAt - now);
        nextAt = Math.max(now, nextAt) + spacingMs;
        if (wait) await sleep(wait);
      }
      const r = await resolveGotoLink(it.goto_url, { fetchImpl, timeoutMs, cacheOnly });
      if (r.fetched) out.requests++;
      if (!r.url) { out.failed++; continue; }
      const host = new URL(r.url).hostname.toLowerCase().replace(/^www\./, '');
      if (it.domain && !sameSite(host, it.domain)) { out.failed++; out.mismatched++; continue; }
      it.url = r.url;
      it.url_exact = true;
      it.domain = host;
      out.resolved++;
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), work.length) }, worker));
  return out;
}
