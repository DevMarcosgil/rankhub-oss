import { safeFetch } from '../util/safe-fetch.js';
// Own site crawler for Site Audit. Robots-aware (RankHubBot/1.0), same host (www
// and bare host are one site), BFS from the homepage plus sitemap.xml discovery
// (sitemap index too). Chunked: crawlStep() fetches up to ~100 pages per job tick
// and keeps every bit of state in the crawl_* tables, so a crawl survives the
// request-time cap on shared hosting and a process restart.
//
// Pure helpers (fetchPage, parsePage, parseRobots, parseSitemap, normalizeUrl,
// sameSite) have no DB dependency and are what the tests exercise directly.
import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { q, one } from '../db.js';
import { probeTls } from './tls-probe.js';
import { extractExtras } from './page-extras.js';

export const USER_AGENT = 'Mozilla/5.0 (compatible; RankHubBot/1.0; +https://ops.example.com/bot)';
export const ROBOTS_AGENT = 'rankhubbot';
export const MAX_BYTES = 3 * 1024 * 1024; // 3MB body cap
export const TIMEOUT_MS = 15000;
export const CONCURRENCY = 8;
export const PAGES_PER_STEP = 100;
export const MAX_REDIRECTS = 5;
// The internal plan has no page cap; a crawl still needs a ceiling so one job
// cannot run for a week against a 200k-URL site.
export const INTERNAL_PAGE_CEILING = 2000;

const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|ico|css|js|mjs|json|xml|txt|zip|gz|tar|rar|7z|mp[34]|m4a|wav|avi|mov|mkv|webm|woff2?|ttf|eot|otf|docx?|xlsx?|pptx?|csv)$/i;

export function hashUrl(url) {
  return crypto.createHash('sha256').update(url).digest('hex');
}

export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

// Same site = same host ignoring a leading www. (scheme differences are still the same site;
// the http-on-https rule reports them separately).
export function sameSite(a, b) {
  const ha = hostOf(a);
  const hb = hostOf(b);
  return !!ha && ha === hb;
}

// Canonical string form used for dedupe: lowercase scheme+host, no fragment, no default port.
export function normalizeUrl(href, base) {
  let u;
  try { u = new URL(href, base); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.hash = '';
  u.hostname = u.hostname.toLowerCase();
  if ((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443')) u.port = '';
  return u.href;
}

export function looksLikeHtmlUrl(url) {
  try { return !SKIP_EXT.test(new URL(url).pathname); } catch { return false; }
}

// ---------- robots.txt ----------
// Returns { groups, sitemaps, isAllowed(path) }. Picks the RankHubBot group when present, else '*'.
export function parseRobots(text, agent = ROBOTS_AGENT) {
  const groups = [];
  const sitemaps = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (!lastWasAgent || !cur) { cur = { agents: [], allow: [], disallow: [] }; groups.push(cur); }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (field === 'sitemap') { sitemaps.push(value); continue; }
    if (!cur) continue;
    if (field === 'disallow') { if (value) cur.disallow.push(value); }
    else if (field === 'allow') { if (value) cur.allow.push(value); }
  }
  const mine = groups.find((g) => g.agents.some((a) => a.includes(agent)));
  const star = groups.find((g) => g.agents.includes('*'));
  const group = mine || star || { allow: [], disallow: [] };
  const toRe = (pattern) => new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
  const allow = group.allow.map((p) => ({ p, re: toRe(p) }));
  const disallow = group.disallow.map((p) => ({ p, re: toRe(p) }));
  function isAllowed(pathAndQuery) {
    return decide(pathAndQuery).allowed;
  }
  // ---- r13-links ---- (crawl log) the same decision with the rule that made it, for the per-URL crawl log
  function decide(pathAndQuery) {
    const path = String(pathAndQuery || '/');
    // Longest-match wins, allow beats disallow on a tie (Google's rule).
    let best = null;
    for (const r of allow) if (r.re.test(path) && (!best || r.p.length >= best.p.length)) best = { ...r, allow: true };
    for (const r of disallow) if (r.re.test(path) && (!best || r.p.length > best.p.length)) best = { ...r, allow: false };
    return best ? { allowed: best.allow, rule: `${best.allow ? 'Allow' : 'Disallow'}: ${best.p}` } : { allowed: true, rule: 'no rule matched (allowed)' };
  }
  return { groups, sitemaps, isAllowed, decide, matchedAgent: mine ? agent : star ? '*' : null };
}

// ---------- sitemap ----------
export function parseSitemap(xml) {
  const s = String(xml || '');
  const locs = [...s.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decodeXml(m[1]));
  const isIndex = /<sitemapindex[\s>]/i.test(s);
  return isIndex ? { urls: [], sitemaps: locs } : { urls: locs, sitemaps: [] };
}

function decodeXml(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

// ---------- fetch ----------
// One GET with manual redirects (so the chain is recorded), a hard timeout, and a body cap.
// Returns { url, finalUrl, status, ttfbMs, bytes, contentType, redirectChain, html, tooLarge, error }.
export async function fetchPage(url, { timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES, maxRedirects = MAX_REDIRECTS, fetchImpl = safeFetch } = {}) {
  const out = { url, finalUrl: url, status: null, ttfbMs: null, loadMs: null, bytes: 0, contentType: null, redirectChain: [], html: null, tooLarge: false, error: null, headers: {} };
  let current = url;
  const t0 = Date.now();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(current, { method: 'GET', redirect: 'manual', signal: ctrl.signal, headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' } });
    } catch (e) {
      clearTimeout(timer);
      out.error = e.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : String(e.cause?.code || e.message || e);
      return out;
    }
    if (out.ttfbMs == null) out.ttfbMs = Date.now() - t0;
    out.status = res.status;
    out.finalUrl = current;
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const next = normalizeUrl(res.headers.get('location'), current);
      clearTimeout(timer);
      try { await res.body?.cancel(); } catch { /* ignore */ }
      out.redirectChain.push({ url: current, status: res.status, to: next });
      if (!next) { out.error = 'redirect without a usable Location'; return out; }
      if (hop === maxRedirects) { out.error = `more than ${maxRedirects} redirects`; return out; }
      current = next;
      continue;
    }
    out.headers = { xRobots: res.headers.get('x-robots-tag') || null, contentEncoding: res.headers.get('content-encoding') || null, link: res.headers.get('link') || null, cacheControl: res.headers.get('cache-control') || null };
    out.contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || null;
    // Keep the body for anything textual (HTML, XML sitemaps, robots.txt); binaries are only measured.
    const isHtml = !out.contentType || out.contentType.startsWith('text/') || out.contentType.includes('html') || out.contentType.includes('xml') || out.contentType.includes('json');
    try {
      const reader = res.body?.getReader();
      const chunks = [];
      let total = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) { out.tooLarge = true; try { await reader.cancel(); } catch { /* ignore */ } break; }
          if (isHtml) chunks.push(value);
        }
      }
      out.bytes = total;
      if (isHtml && !out.tooLarge) out.html = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } catch (e) {
      out.error = e.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : String(e.message || e);
    } finally {
      clearTimeout(timer);
      out.loadMs = Date.now() - t0;
    }
    return out;
  }
  return out;
}

// JSON-LD blocks: every @type (arrays, nested @graph and nested objects) and how many blocks fail to parse.
export function extractJsonLd($) {
  const types = [];
  let invalid = 0;
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const t = node['@type'];
    if (typeof t === 'string') types.push(t);
    else if (Array.isArray(t)) t.forEach((x) => typeof x === 'string' && types.push(x));
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v);
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).contents().text();
    try { walk(JSON.parse(raw)); } catch { invalid++; }
  });
  return { types, invalid };
}

// ---------- parse ----------
// Extracts everything the rules need from one HTML document.
export function parsePage(html, url, { headers = {}, bytes = 0 } = {}) {
  const $ = cheerio.load(html || '');
  const isHttps = url.startsWith('https://');
  const metaRobots = ($('meta[name="robots"]').attr('content') || '') + ' ' + ($('meta[name="googlebot"]').attr('content') || '');
  const canonicalRaw = $('link[rel="canonical"]').attr('href');
  const canonical = canonicalRaw ? normalizeUrl(canonicalRaw.trim(), url) : null;
  const hreflang = [];
  $('link[rel="alternate"][hreflang]').each((_, el) => {
    const href = $(el).attr('href');
    hreflang.push({ lang: String($(el).attr('hreflang') || '').trim(), url: href ? normalizeUrl(href.trim(), url) : null });
  });
  const h1s = $('h1').map((_, el) => $(el).text().replace(/\s+/g, ' ').trim()).get();
  const images = $('img');
  let imagesNoAlt = 0;
  images.each((_, el) => { const alt = $(el).attr('alt'); if (alt == null || !String(alt).trim()) imagesNoAlt++; });

  const links = [];
  let httpLinks = 0;
  $('a[href]').each((_, el) => {
    const href = String($(el).attr('href') || '').trim();
    if (!href || /^(mailto:|tel:|javascript:|#)/i.test(href)) return;
    const abs = normalizeUrl(href, url);
    if (!abs) return;
    const internal = sameSite(abs, url);
    if (internal && isHttps && abs.startsWith('http://')) httpLinks++;
    const rel = String($(el).attr('rel') || '').toLowerCase();
    const text = $(el).text().replace(/\s+/g, ' ').trim() || ($(el).find('img[alt]').attr('alt') ? `[img] ${String($(el).find('img[alt]').attr('alt')).trim()}` : '');
    links.push({ href: abs, internal, text: text.slice(0, 120), nofollow: rel.includes('nofollow') });
  });

  // Mixed content: https page loading http:// subresources.
  let mixed = 0;
  if (isHttps) {
    $('img[src], script[src], link[rel="stylesheet"][href], iframe[src], video[src], audio[src], source[src]').each((_, el) => {
      const v = String($(el).attr('src') || $(el).attr('href') || '');
      if (/^http:\/\//i.test(v)) mixed++;
    });
  }

  // ---- r13-links ---- (Ahrefs #39) stylesheets the page loads, read from the HTML already fetched (no extra request)
  const stylesheets = [];
  $('link[rel~="stylesheet"][href]').each((_, el) => {
    const abs = normalizeUrl(String($(el).attr('href') || '').trim(), url);
    if (abs && !stylesheets.includes(abs) && stylesheets.length < 50) stylesheets.push(abs);
  });

  const structured = $('script[type="application/ld+json"]').length > 0 || $('[itemscope]').length > 0 || $('[typeof]').length > 0;
  const ld = extractJsonLd($);
  const h2Count = $('h2').length;
  const questionHeadings = $('h2, h3').filter((_, el) => /\?\s*$/.test($(el).text().trim())).length;

  // Word count: visible text only (no script/style/nav noise beyond what cheerio's text() gives).
  const body = $('body').clone();
  body.find('script, style, noscript, template, svg').remove();
  const text = body.text().replace(/\s+/g, ' ').trim();
  const wordCount = text ? text.split(' ').filter((w) => /[A-Za-z0-9À-ɏ]/.test(w)).length : 0;

  const viewport = $('meta[name="viewport"]').attr('content');
  const extra = extractExtras($, url, { headers, bodyBytes: bytes, htmlLength: String(html || '').length, rawHtml: html });
  return {
    extra,
    title: ($('title').first().text() || '').replace(/\s+/g, ' ').trim() || null,
    metaDescription: ($('meta[name="description"]').attr('content') || '').replace(/\s+/g, ' ').trim() || null,
    h1s,
    canonical,
    robotsMeta: metaRobots.trim() || null,
    noindex: /\bnoindex\b/i.test(metaRobots) || /\bnoindex\b/i.test(String(headers.xRobots || '')),
    viewport: !!(viewport && viewport.trim()),
    lang: ($('html').attr('lang') || '').trim() || null,
    hreflang,
    wordCount,
    text: text.slice(0, 30000),
    hasVideo: $('video').length > 0 || $('iframe[src*="youtube"], iframe[src*="vimeo"], iframe[data-src*="youtube"]').length > 0,
    images: images.length,
    imagesNoAlt,
    links,
    stylesheets,
    httpLinks,
    mixedContent: mixed,
    structuredData: structured,
    jsonldTypes: ld.types,
    jsonldInvalid: ld.invalid,
    h2Count,
    questionHeadings,
  };
}

// ---------- DB-backed crawl state machine ----------
export function pageLimitFor(plan) {
  const cap = plan?.pages ?? 100;
  return cap === Infinity ? INTERNAL_PAGE_CEILING : Math.max(1, Number(cap));
}

function siteRoot(domain) {
  const d = String(domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  return d;
}

async function enqueueUrl(crawlId, url, depth, source = 'link') {
  const r = await q('INSERT IGNORE INTO crawl_queue (crawl_id, url, url_hash, depth, state, source) VALUES (?, ?, ?, ?, "queued", ?)', [crawlId, url, hashUrl(url), depth, source]);
  return r.affectedRows > 0;
}

// Creates the crawl row, resolves the homepage (http -> https redirect is normal), reads
// robots.txt and the sitemap(s), and seeds the queue. Returns the crawl id.
export async function startCrawl({ projectId, workspaceId = null, domain, pageLimit = 100, startUrl = null, fetchImpl = safeFetch, tlsProbe = probeTls }) {
  const root = siteRoot(domain);
  const home = startUrl || `https://${root}/`;
  const r = await q('INSERT INTO crawls (project_id, workspace_id, state, started_at, page_limit) VALUES (?, ?, "running", NOW(), ?)', [projectId, workspaceId, pageLimit]);
  const crawlId = r.insertId;
  const origin = new URL(home).origin;
  const summary = { home, robotsTxt: 'missing', sitemap: 'missing', sitemapUrls: 0, disallowed: 0, robotsSitemaps: [] };

  // robots.txt
  let robots = parseRobots('');
  let robotsRaw = null;
  const rob = await fetchPage(`${origin}/robots.txt`, { fetchImpl, timeoutMs: 10000, maxBytes: 512 * 1024 });
  if (rob.status === 200 && rob.html != null) {
    robots = parseRobots(rob.html);
    robotsRaw = rob.html.slice(0, 200000);
    summary.robotsTxt = 'present';
    summary.robotsSitemaps = robots.sitemaps.slice(0, 10);
  } else if (rob.status) summary.robotsTxt = `http ${rob.status}`;

  // sitemap(s): robots-declared first, else /sitemap.xml
  const candidates = robots.sitemaps.length ? robots.sitemaps.slice(0, 10) : [`${origin}/sitemap.xml`];
  const seen = new Set();
  const sitemapUrls = [];
  const walk = async (smUrl, depth) => {
    if (depth > 2 || seen.has(smUrl) || seen.size > 25) return;
    seen.add(smUrl);
    const res = await fetchPage(smUrl, { fetchImpl, timeoutMs: 10000 });
    if (res.status !== 200 || res.html == null) return;
    const sm = parseSitemap(res.html);
    if (summary.sitemap === 'missing') summary.sitemap = 'present';
    for (const child of sm.sitemaps) await walk(child, depth + 1);
    for (const u of sm.urls) sitemapUrls.push(u);
  };
  for (const c of candidates) await walk(c, 0);

  await enqueueUrl(crawlId, normalizeUrl(home), 0, 'home');
  let added = 0;
  for (const u of sitemapUrls) {
    const n = normalizeUrl(u);
    if (!n || !sameSite(n, home) || !looksLikeHtmlUrl(n)) continue;
    if (!robots.isAllowed(new URL(n).pathname + new URL(n).search)) { summary.disallowed++; await noteBlocked(crawlId, n, robots.decide(new URL(n).pathname + new URL(n).search).rule, null, 'sitemap'); continue; }
    if (await enqueueUrl(crawlId, n, 1, 'sitemap')) added++;
    if (added >= pageLimit) break;
  }
  summary.sitemapUrls = sitemapUrls.length;
  // One-time TLS / HSTS probe per host (https homes only); a probe failure is recorded, never fatal.
  if (origin.startsWith('https://')) {
    try { summary.tls = await tlsProbe(new URL(origin).hostname); } catch (e) { summary.tls = { ok: false, error: String(e.message || e).slice(0, 200) }; }
  }
  // Migration 249: the '*' group alone (robotsRules merges every group), and two host probes for the extra rules.
  const starGroups = robots.groups.filter((g) => g.agents.includes('*'));
  summary.robotsStar = { allow: starGroups.flatMap((g) => g.allow).slice(0, 100), disallow: starGroups.flatMap((g) => g.disallow).slice(0, 100) };
  if (origin.startsWith('https://')) {
    try {
      const hostName = new URL(origin).hostname;
      const insecure = await fetchPage(`http://${hostName}/`, { fetchImpl, timeoutMs: 8000, maxBytes: 64 * 1024 });
      summary.httpHome = { status: insecure.status, finalUrl: insecure.finalUrl, hops: insecure.redirectChain.length, error: insecure.error };
      const alt = hostName.startsWith('www.') ? hostName.slice(4) : `www.${hostName}`;
      const other = await fetchPage(`https://${alt}/`, { fetchImpl, timeoutMs: 8000, maxBytes: 64 * 1024 });
      summary.altHost = { url: `https://${alt}/`, status: other.status, finalUrl: other.finalUrl, error: other.error };
    } catch { /* a probe failure never stops the crawl; the two rules then stay quiet */ }
  }
  summary.robotsRules = { allow: robots.groups.flatMap((g) => g.allow).slice(0, 50), disallow: robots.groups.flatMap((g) => g.disallow).slice(0, 50), matchedAgent: robots.matchedAgent };
  const smList = [...new Set(sitemapUrls.map((u) => normalizeUrl(u)).filter(Boolean))].slice(0, 5000);
  await q('UPDATE crawls SET summary = ?, robots_txt = ?, sitemap_urls = ? WHERE id = ?', [JSON.stringify(summary), robotsRaw, JSON.stringify(smList), crawlId]);
  return crawlId;
}

// ---- r13-links ---- (crawl log) a URL the crawler found but did not fetch because robots.txt disallows it
async function noteBlocked(crawlId, url, rule, foundOn, via = 'link') {
  try { await q('INSERT IGNORE INTO crawl_blocked (crawl_id, url, url_hash, rule, found_on, via) VALUES (?, ?, ?, ?, ?, ?)', [crawlId, url.slice(0, 1024), hashUrl(url), rule ? String(rule).slice(0, 255) : null, foundOn ? String(foundOn).slice(0, 1024) : null, via]); } catch { /* the log is best effort; the crawl never depends on it */ }
}

function robotsFromSummary(summary) {
  const rules = summary?.robotsRules;
  if (!rules) return parseRobots('');
  const text = ['User-agent: *', ...rules.allow.map((p) => `Allow: ${p}`), ...rules.disallow.map((p) => `Disallow: ${p}`)].join('\n');
  return parseRobots(text);
}

// One chunk: fetch up to `maxPages` queued URLs with `concurrency` workers, stop early at the deadline.
// Returns { fetched, remaining, done }.
export async function crawlStep(crawlId, { deadline = Date.now() + 20000, maxPages = PAGES_PER_STEP, concurrency = CONCURRENCY, fetchImpl = safeFetch, log = () => {} } = {}) {
  const crawl = await one('SELECT * FROM crawls WHERE id = ?', [crawlId]);
  if (!crawl) throw new Error(`crawl ${crawlId} not found`);
  const summary = typeof crawl.summary === 'string' ? JSON.parse(crawl.summary) : crawl.summary || {};
  const robots = robotsFromSummary(summary);
  const home = summary.home;
  const limit = Number(crawl.page_limit || 100);
  let fetched = 0;

  for (;;) {
    if (fetched >= maxPages || Date.now() > deadline - 2000) break;
    const crawledSoFar = Number(crawl.pages_crawled) + fetched;
    if (crawledSoFar >= limit) {
      await q('UPDATE crawl_queue SET state = "skipped" WHERE crawl_id = ? AND state = "queued"', [crawlId]);
      break;
    }
    const take = Math.min(concurrency, maxPages - fetched, limit - crawledSoFar);
    const batch = await q('SELECT id, url, depth FROM crawl_queue WHERE crawl_id = ? AND state = "queued" ORDER BY depth ASC, id ASC LIMIT ?', [crawlId, take]);
    if (!batch.length) break;
    await q(`UPDATE crawl_queue SET state = "fetching" WHERE id IN (${batch.map(() => '?').join(',')})`, batch.map((b) => b.id));

    const results = await Promise.all(batch.map(async (row) => {
      const res = await fetchPage(row.url, { fetchImpl });
      return { row, res };
    }));

    for (const { row, res } of results) {
      const parsed = res.html != null && !res.tooLarge ? parsePage(res.html, res.finalUrl, { headers: res.headers, bytes: res.bytes }) : null;
      await q(
        `INSERT IGNORE INTO crawl_pages (crawl_id, url, url_hash, final_url, status, error, ttfb_ms, bytes, content_type, redirect_chain, title, meta_description, h1_count, h1, word_count, canonical, noindex, viewport, lang, hreflang, images, images_no_alt, http_links, mixed_content, structured_data, too_large, depth, jsonld_types, jsonld_invalid, h2_count, question_headings, load_ms, robots_rule, extra)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [crawlId, row.url, hashUrl(row.url), res.finalUrl, res.status, res.error ? res.error.slice(0, 255) : null, res.ttfbMs, res.bytes, res.contentType, JSON.stringify(res.redirectChain),
          parsed?.title?.slice(0, 1024) ?? null, parsed?.metaDescription ?? null, parsed?.h1s.length ?? 0, parsed ? parsed.h1s.join(' | ').slice(0, 2000) : null, parsed?.wordCount ?? 0,
          parsed?.canonical?.slice(0, 1024) ?? null, parsed?.noindex ? 1 : 0, parsed?.viewport ? 1 : 0, parsed?.lang?.slice(0, 16) ?? null, JSON.stringify(parsed?.hreflang || []),
          parsed?.images ?? 0, parsed?.imagesNoAlt ?? 0, parsed?.httpLinks ?? 0, parsed?.mixedContent ?? 0, parsed?.structuredData ? 1 : 0, res.tooLarge ? 1 : 0, row.depth,
          JSON.stringify(parsed?.jsonldTypes || []), parsed?.jsonldInvalid ?? 0, parsed?.h2Count ?? 0, parsed?.questionHeadings ?? 0, res.loadMs ?? null,
          robotsRuleFor(robots, row.url), parsed ? JSON.stringify(parsed.extra) : null], // r13-links: crawl log; extra = migration 249
      );
      fetched++;
      if (parsed) {
        const seenTo = new Set();
        const linkRows = [];
        for (const l of parsed.links) {
          if (seenTo.has(l.href)) continue;
          seenTo.add(l.href);
          linkRows.push([crawlId, row.url, l.href.slice(0, 1024), l.internal ? 1 : 0, String(l.text || '').slice(0, 255), l.nofollow ? 1 : 0]); // anchor: migration 125; nofollow: migration 135
          if (l.internal && looksLikeHtmlUrl(l.href) && !l.nofollow) {
            const u = new URL(l.href);
            const verdict = robots.decide(u.pathname + u.search);
            if (verdict.allowed) await enqueueUrl(crawlId, l.href, row.depth + 1, 'link');
            else await noteBlocked(crawlId, l.href, verdict.rule, row.url, 'link'); // r13-links: crawl log
          }
        }
        if (linkRows.length) await q('INSERT INTO crawl_links (crawl_id, from_url, to_url, internal, anchor, nofollow) VALUES ?', [linkRows]);
        // r13-links: stylesheets this page loads (CSS resources table); read from the same HTML, nothing fetched
        if (parsed.stylesheets?.length) await q('INSERT INTO crawl_resources (crawl_id, page_url, resource_url, kind, internal) VALUES ?', [parsed.stylesheets.map((css) => [crawlId, row.url.slice(0, 1024), css.slice(0, 1024), 'css', sameSite(css, row.url) ? 1 : 0])]).catch(() => {});
      }
      await q('UPDATE crawl_queue SET state = "done" WHERE id = ?', [row.id]);
    }
    log('info', `crawl ${crawlId}: +${results.length} pages`);
  }

  await q('UPDATE crawls SET pages_crawled = pages_crawled + ? WHERE id = ?', [fetched, crawlId]);
  const rem = await one('SELECT COUNT(*) AS n FROM crawl_queue WHERE crawl_id = ? AND state = "queued"', [crawlId]);
  const remaining = Number(rem?.n || 0);
  const total = Number(crawl.pages_crawled) + fetched;
  return { fetched, remaining, done: remaining === 0 || total >= limit };
}

// r13-links: the robots.txt rule that let this URL be fetched (the home page and sitemap URLs pass the same check).
function robotsRuleFor(robots, url) {
  try { const u = new URL(url); return robots.decide(u.pathname + u.search).rule.slice(0, 255); } catch { return null; }
}

// Loads what the rules need for one crawl.
export async function loadCrawl(crawlId) {
  const crawl = await one('SELECT * FROM crawls WHERE id = ?', [crawlId]);
  if (!crawl) return null;
  const pages = (await q('SELECT * FROM crawl_pages WHERE crawl_id = ? ORDER BY id', [crawlId])).map(rowToPage);
  const links = await q('SELECT from_url, to_url, internal, anchor, nofollow FROM crawl_links WHERE crawl_id = ?', [crawlId]);
  const summary = typeof crawl.summary === 'string' ? JSON.parse(crawl.summary) : crawl.summary || {};
  return { crawl, summary, pages, links };
}

function parseJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
}

export function rowToPage(r) {
  return {
    url: r.url,
    finalUrl: r.final_url,
    status: r.status == null ? null : Number(r.status),
    error: r.error,
    ttfbMs: r.ttfb_ms == null ? null : Number(r.ttfb_ms),
    bytes: Number(r.bytes || 0),
    contentType: r.content_type,
    redirectChain: parseJson(r.redirect_chain, []),
    title: r.title,
    metaDescription: r.meta_description,
    h1Count: Number(r.h1_count || 0),
    h1: r.h1 ?? null, // BQ-09: internal-link opportunities read the H1 text
    wordCount: Number(r.word_count || 0),
    canonical: r.canonical,
    noindex: !!r.noindex,
    viewport: !!r.viewport,
    lang: r.lang,
    hreflang: parseJson(r.hreflang, []),
    images: Number(r.images || 0),
    imagesNoAlt: Number(r.images_no_alt || 0),
    httpLinks: Number(r.http_links || 0),
    mixedContent: Number(r.mixed_content || 0),
    structuredData: !!r.structured_data,
    tooLarge: !!r.too_large,
    depth: Number(r.depth || 0),
    jsonldTypes: parseJson(r.jsonld_types, []),
    jsonldInvalid: Number(r.jsonld_invalid || 0),
    h2Count: Number(r.h2_count || 0),
    questionHeadings: Number(r.question_headings || 0),
    loadMs: r.load_ms == null ? null : Number(r.load_ms),
    robotsRule: r.robots_rule ?? null, // r13-links: crawl log
    extra: parseJson(r.extra, null), // migration 249: page extras for the extra rules
    fetchedAt: r.fetched_at ?? null,
  };
}

// Fetch a handful of pages in parallel (On-Page Checker uses this for the top-10).
export async function fetchMany(urls, { concurrency = CONCURRENCY, fetchImpl = safeFetch } = {}) {
  const out = new Array(urls.length);
  let i = 0;
  const worker = async () => {
    for (;;) {
      const idx = i++;
      if (idx >= urls.length) return;
      const res = await fetchPage(urls[idx], { fetchImpl });
      out[idx] = { ...res, parsed: res.html != null ? parsePage(res.html, res.finalUrl) : null };
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  return out;
}
