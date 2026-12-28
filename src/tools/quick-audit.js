import { safeFetch } from '../util/safe-fetch.js';
// Quick checks (quick-audit), 2026-10-01: two one-URL checkers.
//
//   seo/seo-checker      one own fetch of the page + robots.txt + sitemap.xml, 41 checks in 8 areas, each with
//                        what was measured, why it matters and how to fix it. PageSpeed Insights and the broken-link
//                        sweep run only when the user presses Run. Authority is read from the DataForSEO cache only.
//   seo/agent-readiness  can AI crawlers and browsing agents reach, read, cite and act on the page.
//
// Every run is stored in quick_check_runs so the page can show the previous score for the same URL.
// Pure parts (fetchDoc, collect, seoChecks, agentChecks, scoreChecks, parseLlmsTxt, botAccess) take an injected
// fetch and are what test/gaps6.quick-audit.test.js exercises.
import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { parseRobots, parseSitemap, parsePage, normalizeUrl, sameSite, hostOf, USER_AGENT } from '../engines/crawler.js';
import { extractResult } from '../data/dataforseo.js';
import { psiKey, runPsi } from '../integrations/psi.js';

export const quickDeps = { fetchImpl: undefined };
const fx = () => quickDeps.fetchImpl || safeFetch;

export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';
const MAX_BYTES = 3 * 1024 * 1024;
const BROKEN_MAX = 30;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const strip = (u) => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '');
const clip = (s, n = 80) => { const t = String(s || ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const kb = (b) => `${Math.round((b / 1024) * 10) / 10} KB`;
const parseJson = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };

// ---------- input ----------
export function normalizeInputUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const n = normalizeUrl(s);
  if (!n) return null;
  try { const u = new URL(n); if (!u.hostname.includes('.')) return null; } catch { return null; }
  return n;
}

// ---------- fetch ----------
// One request with manual redirects (chain recorded), timeout and body cap. Never throws.
export async function fetchDoc(url, { fetchImpl = fx(), ua = USER_AGENT, timeoutMs = 15000, maxBytes = MAX_BYTES, method = 'GET', maxRedirects = 5, keepBody = true } = {}) {
  const out = { url, finalUrl: url, status: null, headers: {}, ttfbMs: null, bytes: 0, contentType: null, redirectChain: [], body: null, error: null, ua };
  let current = url;
  const t0 = Date.now();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(current, { method, redirect: 'manual', signal: ctrl.signal, headers: { 'User-Agent': ua, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' } });
    } catch (e) {
      clearTimeout(timer);
      out.error = e.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : String(e.cause?.code || e.message || e);
      return out;
    }
    if (out.ttfbMs == null) out.ttfbMs = Date.now() - t0;
    out.status = res.status;
    out.finalUrl = current;
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      clearTimeout(timer);
      try { await res.body?.cancel(); } catch { /* ignore */ }
      const next = normalizeUrl(loc, current);
      out.redirectChain.push({ url: current, status: res.status, to: next });
      if (!next) { out.error = 'redirect without a usable Location'; return out; }
      if (hop === maxRedirects) { out.error = `more than ${maxRedirects} redirects`; return out; }
      current = next;
      continue;
    }
    const headers = {};
    res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    out.headers = headers;
    out.contentType = (headers['content-type'] || '').split(';')[0].trim().toLowerCase() || null;
    try {
      if (method === 'HEAD' || !keepBody) { try { await res.body?.cancel(); } catch { /* ignore */ } return out; }
      const reader = res.body?.getReader();
      const chunks = [];
      let total = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) { out.tooLarge = true; try { await reader.cancel(); } catch { /* ignore */ } break; }
          chunks.push(value);
        }
      }
      out.bytes = total;
      out.body = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    } catch (e) {
      out.error = e.name === 'AbortError' ? `timeout after ${timeoutMs}ms` : String(e.message || e);
    } finally {
      clearTimeout(timer);
    }
    return out;
  }
  return out;
}

// Our own UA first (honest), a browser UA once if the server refuses bots (401/403/429/503).
export async function fetchPageWithFallback(url, { fetchImpl = fx() } = {}) {
  const first = await fetchDoc(url, { fetchImpl });
  if (first.status && [401, 403, 429, 503].includes(first.status)) {
    const second = await fetchDoc(url, { fetchImpl, ua: BROWSER_UA });
    second.botStatus = first.status;
    second.usedFallback = true;
    return second;
  }
  return first;
}

// ---------- robots ----------
// Exact user-agent token match (case-insensitive), else the * group. Google's longest-match rule; allow wins ties.
export function allowedFor(robotsText, agent, path = '/') {
  if (robotsText == null) return { allowed: true, via: 'no robots.txt (default allow)', group: null };
  const parsed = parseRobots(robotsText, '\u0000none');
  const key = agent.toLowerCase();
  const named = parsed.groups.find((g) => g.agents.includes(key));
  const star = parsed.groups.find((g) => g.agents.includes('*'));
  const group = named || star;
  if (!group) return { allowed: true, via: 'no matching group (default allow)', group: null };
  const toRe = (p) => new RegExp('^' + p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
  let best = null;
  for (const p of group.allow) if (toRe(p).test(path) && (!best || p.length >= best.p.length)) best = { p, allow: true };
  for (const p of group.disallow) if (toRe(p).test(path) && (!best || p.length > best.p.length)) best = { p, allow: false };
  return { allowed: best ? best.allow : true, via: named ? `named rule (User-agent: ${agent})` : 'wildcard (*) rule', rule: best ? `${best.allow ? 'Allow' : 'Disallow'}: ${best.p}` : null };
}

// Names checked against src/engines/audit-reports.js AI_BOTS plus the vendors' published tokens.
export const AGENT_BOTS = [
  { agent: 'OAI-SearchBot', owner: 'OpenAI', kind: 'search', use: 'ChatGPT search results' },
  { agent: 'ChatGPT-User', owner: 'OpenAI', kind: 'search', use: 'Fetches a page when a ChatGPT user asks about it' },
  { agent: 'GPTBot', owner: 'OpenAI', kind: 'training', use: 'Training crawler' },
  { agent: 'Claude-SearchBot', owner: 'Anthropic', kind: 'search', use: 'Claude search index' },
  { agent: 'Claude-User', owner: 'Anthropic', kind: 'search', use: 'Fetches a page when a Claude user asks about it' },
  { agent: 'ClaudeBot', owner: 'Anthropic', kind: 'training', use: 'Training crawler' },
  { agent: 'anthropic-ai', owner: 'Anthropic', kind: 'training', use: 'Older Anthropic robots token' },
  { agent: 'PerplexityBot', owner: 'Perplexity', kind: 'search', use: 'Perplexity search index' },
  { agent: 'Perplexity-User', owner: 'Perplexity', kind: 'search', use: 'Fetches a page when a Perplexity user asks' },
  { agent: 'Googlebot', owner: 'Google', kind: 'search', use: 'Google Search and AI Overviews' },
  { agent: 'Google-Extended', owner: 'Google', kind: 'training', use: 'Robots token: Gemini training and grounding (not a crawler)' },
  { agent: 'Bingbot', owner: 'Microsoft', kind: 'search', use: 'Bing index (Copilot answers draw on it)' },
  { agent: 'Applebot-Extended', owner: 'Apple', kind: 'training', use: 'Robots token: Apple Intelligence training (not a crawler)' },
  { agent: 'CCBot', owner: 'Common Crawl', kind: 'training', use: 'Open web corpus many models train on' },
];

export function botAccess(robotsText, path = '/') {
  return AGENT_BOTS.map((b) => { const a = allowedFor(robotsText, b.agent, path); return { ...b, allowed: a.allowed, via: a.via, rule: a.rule || null }; });
}

// ---------- llms.txt ----------
// Proposed format (llmstxt.org): Markdown, starts with "# Name", optional "> summary", H2 sections of "- [title](url)" lists.
export function parseLlmsTxt(res) {
  if (!res || res.status !== 200 || res.body == null) return { present: false, wellFormed: false, measured: res?.status ? `HTTP ${res.status}` : (res?.error || 'not fetched'), problems: [] };
  const ct = res.contentType || '';
  const text = res.body;
  const problems = [];
  if (/html/.test(ct) || /^\s*<(!doctype|html)/i.test(text)) return { present: false, wellFormed: false, measured: 'HTTP 200 but the body is an HTML page (a catch-all route, not an llms.txt)', problems: ['served HTML'] };
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const h1 = lines[0] && /^#\s+\S/.test(lines[0]);
  if (!h1) problems.push('first line is not a "# Title" heading');
  const links = (text.match(/\[[^\]]+\]\([^)\s]+\)/g) || []).length;
  if (!links) problems.push('no Markdown links');
  const sections = lines.filter((l) => /^##\s+\S/.test(l)).length;
  const summary = lines.some((l) => /^>\s*\S/.test(l));
  return { present: true, wellFormed: problems.length === 0, links, sections, summary, title: h1 ? lines[0].replace(/^#\s+/, '') : null, measured: `${text.length} chars, ${links} links, ${sections} sections${summary ? ', has summary' : ''}`, problems };
}

// ---------- collect ----------
// Page + robots.txt + sitemap(s) (+ llms.txt, favicon.ico when needed). Every request is free and our own.
export async function collect(url, { fetchImpl = fx(), llms = false } = {}) {
  const page = await fetchPageWithFallback(url, { fetchImpl });
  const finalUrl = page.finalUrl || url;
  const origin = new URL(finalUrl).origin;
  const robotsRes = await fetchDoc(`${origin}/robots.txt`, { fetchImpl, timeoutMs: 10000, maxBytes: 512 * 1024 });
  const robotsText = robotsRes.status === 200 && robotsRes.body != null && !/html/.test(robotsRes.contentType || '') ? robotsRes.body : null;
  const robots = { status: robotsRes.status, error: robotsRes.error, text: robotsText, parsed: parseRobots(robotsText || '') };

  // Sitemap: robots-declared first, else /sitemap.xml; one level of sitemap index, at most 10 children.
  const declared = robots.parsed.sitemaps.slice(0, 5);
  const candidates = declared.length ? declared : [`${origin}/sitemap.xml`];
  const sitemap = { found: [], urls: new Set(), count: 0, declared: declared.length > 0, listsPage: false };
  const seen = new Set();
  const walk = async (smUrl, depth) => {
    if (depth > 1 || seen.has(smUrl) || seen.size >= 11) return;
    seen.add(smUrl);
    const r = await fetchDoc(smUrl, { fetchImpl, timeoutMs: 10000 });
    if (r.status !== 200 || r.body == null || !/<(urlset|sitemapindex)[\s>]/i.test(r.body)) return;
    sitemap.found.push(smUrl);
    const sm = parseSitemap(r.body);
    for (const u of sm.urls) { sitemap.urls.add(strip(u)); sitemap.count++; }
    for (const child of sm.sitemaps.slice(0, 10)) await walk(child, depth + 1);
  };
  if (page.status) for (const c of candidates) await walk(c, 0);
  sitemap.listsPage = sitemap.urls.has(strip(finalUrl)) || sitemap.urls.has(strip(url));

  let llmsRes = null;
  if (llms) llmsRes = await fetchDoc(`${origin}/llms.txt`, { fetchImpl, timeoutMs: 10000, maxBytes: 512 * 1024 });

  const isHtml = page.body != null && (!page.contentType || /html|xml/.test(page.contentType));
  const facts = isHtml ? extractFacts(page.body, finalUrl, page.headers) : null;

  let faviconIco = null;
  if (facts && !facts.faviconLink) {
    const f = await fetchDoc(`${origin}/favicon.ico`, { fetchImpl, timeoutMs: 8000, maxBytes: 256 * 1024, keepBody: false });
    faviconIco = { status: f.status, contentType: f.contentType };
  }
  return { url, finalUrl, origin, page, robots, sitemap: { ...sitemap, urls: undefined }, llms: llmsRes, facts, faviconIco };
}

const STOP = new Set('the and for are but not you all any can had her was one our out has have his how its may new now old see two way who did get let put say she too use that with this from your they will what when where which their there them then than been were into more some such only also over just like very about after before other would could should these those here each most much many make made does done upon onto off own same both few why yes per via etc ours you\'re it\'s we\'re don\'t can\'t'.split(' '));

// Everything both checkers read from one HTML document.
export function extractFacts(html, url, headers = {}) {
  const base = parsePage(html, url);
  const $ = cheerio.load(html || '');
  const attr = (sel, a) => ($(sel).attr(a) || '').trim();
  const ctHeader = headers['content-type'] || '';
  const charset = (attr('meta[charset]', 'charset') || (/charset=([\w-]+)/i.exec($('meta[http-equiv="Content-Type" i]').attr('content') || '') || [])[1] || (/charset=([\w-]+)/i.exec(ctHeader) || [])[1] || '').toLowerCase() || null;
  const levels = $('h1, h2, h3, h4, h5, h6').map((_, el) => Number(el.tagName.slice(1))).get();
  const skips = [];
  for (let i = 1; i < levels.length; i++) if (levels[i] > levels[i - 1] + 1) skips.push(`H${levels[i - 1]} to H${levels[i]}`);
  const outline = $('h1, h2, h3').slice(0, 30).map((_, el) => `${el.tagName.toUpperCase()} ${clip($(el).text().replace(/\s+/g, ' ').trim(), 70)}`).get();

  // Keyword density over visible words.
  const words = (base.text || '').toLowerCase().match(/[a-z0-9][a-z0-9'’-]*/g) || [];
  const counts = new Map();
  for (const w of words) if (w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)) counts.set(w, (counts.get(w) || 0) + 1);
  const topTerms = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([term, n]) => ({ term, count: n, density: words.length ? Math.round((n / words.length) * 1000) / 10 : 0 }));

  // Forms: a field is labelled by label[for=id], a wrapping label, aria-label(ledby) or title. Placeholder is not a label.
  const fields = $('input, select, textarea').filter((_, el) => !['hidden', 'submit', 'button', 'reset', 'image'].includes(String($(el).attr('type') || '').toLowerCase()));
  let unlabelled = 0;
  const unlabelledNames = [];
  fields.each((_, el) => {
    const $el = $(el);
    const id = $el.attr('id');
    const ok = (id && $(`label[for="${id.replace(/"/g, '\\"')}"]`).length) || $el.closest('label').length || ($el.attr('aria-label') || '').trim() || ($el.attr('aria-labelledby') || '').trim() || ($el.attr('title') || '').trim();
    if (!ok) { unlabelled++; unlabelledNames.push($el.attr('name') || $el.attr('type') || el.tagName); }
  });
  // Buttons need an accessible name.
  const buttons = $('button, [role="button"], input[type="submit"], input[type="button"]');
  let unnamedButtons = 0;
  buttons.each((_, el) => {
    const $el = $(el);
    const name = $el.text().replace(/\s+/g, ' ').trim() || ($el.attr('aria-label') || '').trim() || ($el.attr('aria-labelledby') || '').trim() || ($el.attr('title') || '').trim() || ($el.attr('value') || '').trim() || ($el.find('img[alt]').attr('alt') || '').trim();
    if (!name) unnamedButtons++;
  });
  // Clickables that are not real links.
  const fakeLinks = $('a:not([href])').filter((_, el) => $(el).text().trim() && !$(el).attr('name') && !$(el).attr('id')).length
    + $('a[href^="javascript:" i]').length
    + $('[onclick]:not(a):not(button):not(input)').length
    + $('[role="link"]:not(a)').length;

  const firstLinks = $('body a[href]').slice(0, 5);
  const skipLink = firstLinks.filter((_, el) => /^#./.test($(el).attr('href') || '') && /skip|jump to|main content/i.test($(el).text() + ' ' + ($(el).attr('aria-label') || ''))).length > 0;

  const viewport = attr('meta[name="viewport"]', 'content');
  const zoomBlocked = /user-scalable\s*=\s*(no|0)/i.test(viewport) || /maximum-scale\s*=\s*1(\.0+)?(?![\d.])/i.test(viewport) || /maximum-scale\s*=\s*0?\.\d/i.test(viewport);

  const og = { title: attr('meta[property="og:title"]', 'content'), description: attr('meta[property="og:description"]', 'content'), image: attr('meta[property="og:image"]', 'content') };
  const twitterCard = attr('meta[name="twitter:card"]', 'content') || attr('meta[property="twitter:card"]', 'content');

  // JSON-LD: sameAs and PostalAddress.
  const sameAs = [];
  let ldAddress = null;
  $('script[type="application/ld+json"]').each((_, el) => {
    const walk = (n) => {
      if (Array.isArray(n)) return n.forEach(walk);
      if (!n || typeof n !== 'object') return;
      if (n.sameAs) [].concat(n.sameAs).forEach((s) => typeof s === 'string' && sameAs.push(s));
      if (!ldAddress && n.address && typeof n.address === 'object' && (n.address.streetAddress || n.address.addressLocality)) ldAddress = [n.address.streetAddress, n.address.addressLocality, n.address.addressRegion, n.address.postalCode].filter(Boolean).join(', ');
      for (const v of Object.values(n)) if (v && typeof v === 'object') walk(v);
    };
    try { walk(JSON.parse($(el).contents().text())); } catch { /* invalid block counted by parsePage */ }
  });
  const SOCIAL = /(^|\.)(facebook\.com|instagram\.com|linkedin\.com|x\.com|twitter\.com|youtube\.com|tiktok\.com|pinterest\.com|threads\.net|nextdoor\.com|yelp\.com)$/i;
  const profileHosts = new Set();
  for (const l of base.links) if (!l.internal) { const h = hostOf(l.href); if (SOCIAL.test(h)) profileHosts.add(h.replace(/^(m|mobile)\./, '')); }
  for (const s of sameAs) { const h = hostOf(s); if (SOCIAL.test(h)) profileHosts.add(h); }

  const LOCAL = /LocalBusiness|RealEstateAgent|RoofingContractor|HomeAndConstructionBusiness|GeneralContractor|Contractor|ProfessionalService|Store|Restaurant|Dentist|Attorney|AutoRepair|MedicalBusiness/;
  const localTypes = [...new Set(base.jsonldTypes.filter((t) => LOCAL.test(t)))];
  const telLinks = $('a[href^="tel:" i]').map((_, el) => ($(el).attr('href') || '').slice(4)).get();
  const addressEl = $('address').first().text().replace(/\s+/g, ' ').trim();
  const addrRe = /\b\d{1,6}\s+[A-Za-z0-9.' ]{2,40}\s(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Way|Ct|Court|Pkwy|Parkway|Hwy|Highway|Pike|Cir|Circle|Pl|Place)\.?\b[^.]{0,60}?\b[A-Z]{2}\s+\d{5}\b/;
  const addrText = (addrRe.exec(base.text || '') || [])[0] || null;
  const mapEmbed = $('iframe').filter((_, el) => /google\.[a-z.]+\/maps|maps\.google\.|maps\.apple\.com|bing\.com\/maps|openstreetmap\.org/i.test(($(el).attr('src') || '') + ' ' + ($(el).attr('data-src') || ''))).length;
  const mapLink = base.links.some((l) => /google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps|maps\.apple\.com/i.test(l.href));

  // Raw-HTML content vs script weight (what a non-JS crawler sees).
  let inlineScriptBytes = 0;
  $('script:not([src])').each((_, el) => { if (!/ld\+json/i.test($(el).attr('type') || '')) inlineScriptBytes += Buffer.byteLength($(el).contents().text() || ''); });
  const externalScripts = $('script[src]').length;
  const emptyAppRoot = ['#root', '#app', '#__next', '#__nuxt', '[data-reactroot]'].some((s) => $(s).length && !$(s).text().trim());
  const noscriptText = $('noscript').text().replace(/\s+/g, ' ').trim();

  const faviconLink = $('link[rel~="icon" i], link[rel="shortcut icon" i], link[rel="apple-touch-icon" i]').length > 0;
  const metaRobots = [attr('meta[name="robots"]', 'content'), attr('meta[name="googlebot"]', 'content')].filter(Boolean).join(', ');
  const xRobots = headers['x-robots-tag'] || '';
  const robotsDirectives = `${metaRobots} ${xRobots}`.toLowerCase();
  const passwordField = $('input[type="password"]').length > 0;
  const captcha = /g-recaptcha|grecaptcha|h-captcha|hcaptcha|cf-turnstile|challenge-platform|cf-chl-|__cf_chl|verify you are human|just a moment\.\.\.|attention required! \| cloudflare|px-captcha|datadome/i.exec(html || '');

  return {
    ...base,
    doctype: /^\s*(<!--[\s\S]*?-->\s*)*<!doctype\s+html/i.test(html || ''),
    charset,
    headingLevels: levels,
    headingSkips: skips,
    outline,
    totalWords: words.length,
    topTerms,
    fields: fields.length,
    unlabelled,
    unlabelledNames: unlabelledNames.slice(0, 8),
    buttons: buttons.length,
    unnamedButtons,
    fakeLinks,
    landmarks: { main: $('main, [role="main"]').length, nav: $('nav, [role="navigation"]').length, header: $('header, [role="banner"]').length, footer: $('footer, [role="contentinfo"]').length },
    skipLink,
    viewportContent: viewport || null,
    zoomBlocked,
    og,
    twitterCard: twitterCard || null,
    profiles: [...profileHosts],
    localTypes,
    telLinks,
    address: ldAddress || addressEl || addrText || null,
    addressSource: ldAddress ? 'JSON-LD PostalAddress' : addressEl ? '<address> element' : addrText ? 'street address in the text' : null,
    mapEmbed,
    mapLink,
    microdata: $('[itemscope]').length,
    inlineScriptBytes,
    externalScripts,
    textBytes: Buffer.byteLength(base.text || ''),
    emptyAppRoot,
    noscriptText: clip(noscriptText, 120),
    faviconLink,
    metaRobots: metaRobots || null,
    xRobots: xRobots || null,
    robotsDirectives,
    passwordField,
    captcha: captcha ? captcha[0] : null,
    hsts: headers['strict-transport-security'] || null,
  };
}

// ---------- scoring ----------
export const CREDIT = { pass: 1, warn: 0.5, fail: 0 };
export const SCORE_TEXT = 'Score = round(100 x sum(weight x credit) / sum(weight)) over the checks that could be evaluated; credit is 1 for pass, 0.5 for warn, 0 for fail; n/a checks are left out of both sums. Weights: 3 = blocks ranking or indexing, 2 = clear ranking or click-through effect, 1 = best practice.';

export function scoreChecks(checks) {
  const ev = checks.filter((c) => c.status in CREDIT);
  const den = ev.reduce((n, c) => n + c.weight, 0);
  const num = ev.reduce((n, c) => n + c.weight * CREDIT[c.status], 0);
  return { score: den ? Math.round((100 * num) / den) : null, evaluable: ev.length, na: checks.length - ev.length, passed: ev.filter((c) => c.status === 'pass').length, warnings: ev.filter((c) => c.status === 'warn').length, fails: ev.filter((c) => c.status === 'fail').length };
}

const C = (area, id, title, weight, status, measured, why, fix) => ({ area, id, title, weight, status, measured, why, fix });

// ---------- SEO Checker: 41 checks ----------
export const SEO_AREAS = ['Meta & snippet', 'Speed & Core Web Vitals', 'Crawl & index access', 'Content & headings', 'Mobile & accessibility', 'Technical trust', 'Social & local', 'Links & authority'];

// data = collect() output; extras = { psi: { mobile, desktop, error, ran, keySet }, broken: { ran, checked, broken: [] }, authority }
export function seoChecks(data, extras = {}) {
  const f = data.facts;
  const page = data.page;
  const fin = data.finalUrl;
  const u = new URL(fin);
  const path = u.pathname + u.search;
  const out = [];
  const A = SEO_AREAS;

  // Meta & snippet (3)
  const tl = f.title ? f.title.length : 0;
  out.push(C(A[0], 'title', 'Title tag length', 3, !f.title ? 'fail' : tl >= 30 && tl <= 60 ? 'pass' : 'warn', f.title ? `${tl} characters: "${clip(f.title)}"` : 'no <title>', 'The title is the clickable headline in search results and the strongest on-page relevance signal.', !f.title ? 'Add a unique <title> that names the service and the place.' : tl < 30 ? 'Lengthen it to 30-60 characters: service, place, brand.' : tl > 60 ? 'Trim it to about 60 characters so results do not cut it off.' : 'Keep it.'));
  const dl = f.metaDescription ? f.metaDescription.length : 0;
  out.push(C(A[0], 'meta_description', 'Meta description length', 2, !f.metaDescription ? 'fail' : dl >= 70 && dl <= 160 ? 'pass' : 'warn', f.metaDescription ? `${dl} characters` : 'no meta description', 'Search engines often use it as the snippet under the title; a good one lifts click-through.', !f.metaDescription ? 'Add a 70-160 character description with the offer and a reason to click.' : dl < 70 ? 'Expand it to 70-160 characters.' : dl > 160 ? 'Shorten it to 160 characters or less.' : 'Keep it.'));
  const urlIssues = [];
  if (fin.length > 100) urlIssues.push(`${fin.length} characters`);
  if (/[A-Z]/.test(u.pathname)) urlIssues.push('uppercase letters');
  if (/_/.test(u.pathname)) urlIssues.push('underscores');
  if ([...u.searchParams.keys()].length > 2) urlIssues.push(`${[...u.searchParams.keys()].length} query parameters`);
  if (/%[0-9a-f]{2}/i.test(u.pathname) || /\d{6,}/.test(u.pathname)) urlIssues.push('encoded characters or long ID numbers');
  out.push(C(A[0], 'url', 'URL length and readability', 1, urlIssues.length ? 'warn' : 'pass', `${fin.length} characters${urlIssues.length ? `; ${urlIssues.join(', ')}` : ', lowercase, hyphenated'}`, 'Short, readable URLs show in results and are easier to share and link to.', urlIssues.length ? 'Use a short lowercase path with hyphens (e.g. /roof-repair-lexington-ky) and 301 the old URL.' : 'Keep it.'));

  // Speed & Core Web Vitals (4)
  const psi = extras.psi || {};
  const psiCheck = (strategy, weight) => {
    const r = psi[strategy];
    const id = `psi_${strategy}`;
    const title = `PageSpeed Insights, ${strategy}`;
    const why = 'Core Web Vitals (LCP, INP, CLS) are a Google page-experience signal, and slow pages lose visitors.';
    if (!psi.ran) return C(A[1], id, title, weight, 'n/a', psi.keySet ? 'Not run: press Run to call PageSpeed Insights (free with our Google key, about 20 seconds).' : 'Needs PSI_API_KEY (free Google API key) and Run.', why, psi.keySet ? 'Press Run.' : 'Add PSI_API_KEY in Settings, then press Run.');
    if (!r) return C(A[1], id, title, weight, 'n/a', `PageSpeed Insights failed: ${psi.error || 'no result'}`, why, 'Run again later; the page may have timed out for Google.');
    const s = r.lab?.score;
    const field = r.fieldData ? `field: LCP ${r.lcp?.value ?? '?'}ms (${r.lcp?.category || '?'}), INP ${r.inp?.value ?? '?'}ms, CLS ${r.cls?.value ?? '?'}` : 'no field (CrUX) data for this URL';
    return C(A[1], id, title, weight, s == null ? 'n/a' : s >= 90 ? 'pass' : s >= 50 ? 'warn' : 'fail', `Lighthouse performance ${s ?? '?'} / 100 (lab LCP ${r.lab?.lcpMs ?? '?'}ms, TBT ${r.lab?.tbtMs ?? '?'}ms); ${field}`, why, s >= 90 ? 'Keep it.' : 'Compress and size images (WebP/AVIF), defer non-critical scripts, cache static files, and preload the largest above-the-fold image.');
  };
  out.push(psiCheck('mobile', 3));
  out.push(psiCheck('desktop', 2));
  const ttfb = page.ttfbMs;
  out.push(C(A[1], 'ttfb', 'Server response time (our fetch)', 2, ttfb == null ? 'n/a' : ttfb <= 800 ? 'pass' : ttfb <= 1800 ? 'warn' : 'fail', ttfb == null ? 'not measured' : `${ttfb} ms to first byte from the RankHub server${page.redirectChain.length ? `, after ${page.redirectChain.length} redirect(s)` : ''}`, 'A slow first byte delays everything after it, including LCP. One sample from one location: a hint, not a field metric.', ttfb <= 800 ? 'Keep it.' : 'Add page caching (or a CDN), cut redirects, and check slow plugins or database queries.'));
  const bytes = page.bytes;
  out.push(C(A[1], 'html_size', 'HTML document size', 1, bytes <= 500 * 1024 ? 'pass' : bytes <= 2 * 1024 * 1024 ? 'warn' : 'fail', `${kb(bytes)} of HTML (uncompressed)`, 'Heavy HTML is slower to download and parse, and crawlers stop reading very large files.', bytes <= 500 * 1024 ? 'Keep it.' : 'Move inline CSS/JS and embedded data out of the HTML and remove builder bloat.'));

  // Crawl & index access (4)
  const rob = data.robots;
  const ga = allowedFor(rob.text, 'Googlebot', path);
  const robStatus = rob.status >= 500 ? 'warn' : ga.allowed ? 'pass' : 'fail';
  out.push(C(A[2], 'robots', 'robots.txt allows this page', 3, robStatus, rob.status >= 500 ? `robots.txt answered HTTP ${rob.status}` : rob.text == null ? `no robots.txt (HTTP ${rob.status || rob.error || '?'}): everything allowed` : ga.allowed ? `allowed for Googlebot via ${ga.via}${ga.rule ? ` (${ga.rule})` : ''}` : `blocked for Googlebot: ${ga.rule} via ${ga.via}`, 'A robots.txt block stops search engines from crawling the page at all; a 5xx robots.txt makes Google pause crawling the site.', robStatus === 'pass' ? 'Keep it.' : rob.status >= 500 ? 'Make /robots.txt return 200 (or 404).' : `Remove or narrow the "${ga.rule}" line.`));
  const sm = data.sitemap;
  out.push(C(A[2], 'sitemap', 'XML sitemap present and lists this page', 1, !sm.found.length ? 'warn' : sm.listsPage ? 'pass' : 'warn', !sm.found.length ? `no sitemap found (${sm.declared ? 'declared in robots.txt but unreadable' : 'tried /sitemap.xml'})` : `${sm.count} URLs in ${sm.found.length} sitemap file(s); this page ${sm.listsPage ? 'is' : 'is not'} listed`, 'A sitemap tells search engines which URLs you want indexed and helps new pages get found.', !sm.found.length ? 'Publish /sitemap.xml and add a "Sitemap:" line to robots.txt.' : sm.listsPage ? 'Keep it.' : 'Add this URL to the sitemap (or confirm it should not be indexed).'));
  const noindex = /\bnoindex\b|\bnone\b/.test(f.robotsDirectives);
  const ok2xx = page.status >= 200 && page.status < 300;
  out.push(C(A[2], 'indexable', 'Indexable (200 status, no noindex)', 3, !ok2xx || noindex ? 'fail' : 'pass', `HTTP ${page.status}${page.redirectChain.length ? ` after ${page.redirectChain.length} redirect(s)` : ''}; robots directives: ${f.metaRobots || 'none'}${f.xRobots ? `; X-Robots-Tag: ${f.xRobots}` : ''}`, 'A noindex directive or an error status keeps the page out of search results entirely.', !ok2xx ? 'Return 200 for this URL or link to the live version instead.' : noindex ? 'Remove noindex from the meta robots tag / X-Robots-Tag header.' : 'Keep it.'));
  const canon = f.canonical;
  const self = canon && strip(canon) === strip(fin);
  out.push(C(A[2], 'canonical', 'Canonical tag', 2, !canon ? 'warn' : self ? 'pass' : 'warn', !canon ? 'no rel=canonical' : self ? `self-referencing: ${canon}` : `points to another URL: ${canon}`, 'The canonical tells search engines which URL is the original, so duplicates do not split ranking signals.', !canon ? 'Add <link rel="canonical" href="(this URL)">.' : self ? 'Keep it.' : 'If this page should rank itself, point the canonical at this URL.'));

  // Content & headings (5)
  const wc = f.wordCount;
  out.push(C(A[3], 'word_count', 'Content length', 2, wc >= 300 ? 'pass' : wc >= 100 ? 'warn' : 'fail', `${wc} words of visible text`, 'Thin pages rarely rank for competitive terms and give AI answers little to quote.', wc >= 300 ? 'Keep it.' : 'Add useful detail: services, process, prices or ranges, areas served, FAQs (300+ words).'));
  const h1n = f.h1s.length;
  out.push(C(A[3], 'h1', 'One H1 heading', 2, h1n === 1 ? 'pass' : h1n === 0 ? 'fail' : 'warn', h1n ? `${h1n} H1: ${f.h1s.slice(0, 3).map((h) => `"${clip(h, 50)}"`).join(', ')}` : 'no H1', 'The H1 states the page topic to readers and search engines.', h1n === 1 ? 'Keep it.' : h1n === 0 ? 'Add one H1 with the main topic.' : 'Keep one H1 and turn the others into H2s.'));
  out.push(C(A[3], 'heading_order', 'Heading hierarchy', 1, f.headingLevels.length < 2 ? 'n/a' : f.headingSkips.length ? 'warn' : f.headingLevels[0] !== 1 ? 'warn' : 'pass', f.headingLevels.length < 2 ? `${f.headingLevels.length} heading(s): nothing to order` : f.headingSkips.length ? `${f.headingSkips.length} skipped level(s): ${f.headingSkips.slice(0, 4).join(', ')}` : f.headingLevels[0] !== 1 ? `first heading is H${f.headingLevels[0]}` : `${f.headingLevels.length} headings in order`, 'An ordered outline helps search engines, screen readers and AI parsers follow the page.', f.headingSkips.length || f.headingLevels[0] !== 1 ? 'Start with H1, then H2 sections, H3 under them, without skipping levels.' : 'Keep it.'));
  const imgs = f.images;
  const cov = imgs ? Math.round(((imgs - f.imagesNoAlt) / imgs) * 100) : null;
  out.push(C(A[3], 'img_alt', 'Image alt text coverage', 2, !imgs ? 'n/a' : cov === 100 ? 'pass' : cov >= 80 ? 'warn' : 'fail', imgs ? `${imgs - f.imagesNoAlt} of ${imgs} images have alt text (${cov}%)` : 'no <img> on the page', 'Alt text is how image search and screen readers understand images.', cov === 100 ? 'Keep it.' : 'Describe each meaningful image in a short alt (e.g. "new TPO roof on a Lexington warehouse"); use alt="" only for decoration.'));
  const top = f.topTerms[0];
  out.push(C(A[3], 'keyword_density', 'Keyword density (top terms)', 1, f.totalWords < 100 || !top ? 'n/a' : top.density <= 3.5 ? 'pass' : top.density <= 6 ? 'warn' : 'fail', f.totalWords < 100 || !top ? `${f.totalWords} words: too few to measure` : f.topTerms.map((t) => `${t.term} ${t.count}x (${t.density}%)`).join(', '), 'A term repeated far more than natural writing reads as stuffing; the top terms should match what the page should rank for.', !top || top.density <= 3.5 ? 'Keep it; check the top terms match the page target.' : `Use "${top.term}" less and add related words and synonyms.`));

  // Mobile & accessibility (9)
  out.push(C(A[4], 'viewport', 'Mobile viewport', 3, !f.viewportContent ? 'fail' : !/width\s*=\s*device-width/i.test(f.viewportContent) ? 'warn' : f.zoomBlocked ? 'warn' : 'pass', f.viewportContent ? `content="${clip(f.viewportContent, 90)}"${f.zoomBlocked ? ' (blocks pinch zoom)' : ''}` : 'no meta viewport', 'Without a viewport tag phones render the desktop layout shrunk; blocking zoom fails accessibility.', !f.viewportContent || !/device-width/.test(f.viewportContent) ? 'Add <meta name="viewport" content="width=device-width, initial-scale=1">.' : f.zoomBlocked ? 'Remove user-scalable=no / maximum-scale=1.' : 'Keep it.'));
  out.push(C(A[4], 'lang', 'Page language declared', 1, f.lang && /^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(f.lang) ? 'pass' : 'fail', f.lang ? `lang="${f.lang}"` : 'no lang on <html>', 'Screen readers pick pronunciation from it and search engines use it as a language hint.', f.lang ? 'Keep it.' : 'Add lang="en" to the <html> tag.'));
  const a11y = (auditKeys, id, title, why, fix) => {
    const r = psi.mobile;
    if (!psi.ran || !r) return C(A[4], id, title, 1, 'n/a', psi.ran ? 'PageSpeed Insights returned no result' : 'From PageSpeed Insights (mobile): press Run with PSI_API_KEY set.', why, psi.ran ? 'Run again later.' : 'Press Run.');
    const key = auditKeys.find((k) => r.audits?.[k]);
    const a = key ? r.audits[key] : null;
    if (!a || a.score == null) return C(A[4], id, title, 1, 'n/a', a ? 'Lighthouse: not applicable on this page' : 'audit not in this PageSpeed result', why, 'Nothing to do.');
    return C(A[4], id, title, 1, a.score >= 0.9 ? 'pass' : a.score >= 0.5 ? 'warn' : 'fail', `Lighthouse "${a.title}": ${a.score >= 0.9 ? 'passed' : 'failed'}${a.display ? ` (${a.display})` : ''}`, why, a.score >= 0.9 ? 'Keep it.' : fix);
  };
  out.push(a11y(['font-size'], 'font_size', 'Legible font sizes', 'Text smaller than about 12px on phones makes visitors pinch-zoom or leave.', 'Set body text to 16px and avoid text under 12px.'));
  out.push(a11y(['target-size', 'tap-targets'], 'tap_targets', 'Tap targets sized and spaced', 'Buttons and links that are too small or too close cause mis-taps on phones.', 'Make tap targets at least 24x24 CSS px (48px is comfortable) with space between them.'));
  out.push(a11y(['color-contrast'], 'contrast', 'Text colour contrast', 'Low-contrast text is hard to read outdoors and for low-vision visitors.', 'Raise contrast to at least 4.5:1 for body text (3:1 for large text).'));
  out.push(C(A[4], 'form_labels', 'Form fields have labels', 2, !f.fields ? 'n/a' : f.unlabelled === 0 ? 'pass' : 'fail', !f.fields ? 'no form fields' : `${f.fields - f.unlabelled} of ${f.fields} fields labelled${f.unlabelled ? `; unlabelled: ${f.unlabelledNames.join(', ')}` : ''}`, 'Unlabelled fields are unusable with a screen reader and hard for browsing agents to fill; lost leads.', f.unlabelled ? 'Give each field a <label for="id"> (or aria-label). A placeholder is not a label.' : 'Keep it.'));
  out.push(C(A[4], 'button_names', 'Buttons have accessible names', 1, !f.buttons ? 'n/a' : f.unnamedButtons === 0 ? 'pass' : 'fail', !f.buttons ? 'no buttons' : `${f.buttons - f.unnamedButtons} of ${f.buttons} buttons named`, 'An icon-only button with no name is announced as just "button".', f.unnamedButtons ? 'Add visible text or aria-label to icon buttons.' : 'Keep it.'));
  const lm = f.landmarks;
  out.push(C(A[4], 'landmarks', 'Landmark regions (main, nav)', 1, lm.main && lm.nav ? 'pass' : lm.main || lm.nav ? 'warn' : 'fail', `main ${lm.main}, nav ${lm.nav}, header ${lm.header}, footer ${lm.footer}`, 'Landmarks let assistive tech and agents jump straight to the content or the menu.', lm.main && lm.nav ? 'Keep it.' : 'Wrap the content in <main> and the menu in <nav>.'));
  out.push(C(A[4], 'skip_link', 'Skip-to-content link', 1, f.skipLink ? 'pass' : 'warn', f.skipLink ? 'present among the first links' : 'no skip link among the first 5 links', 'Keyboard users otherwise tab through the whole menu on every page.', f.skipLink ? 'Keep it.' : 'Add <a href="#main" class="skip-link">Skip to content</a> as the first element in <body>.'));

  // Technical trust (6)
  const https = fin.startsWith('https://');
  out.push(C(A[5], 'https', 'Served over HTTPS', 3, https ? 'pass' : 'fail', https ? `${fin}${data.url.startsWith('http://') ? ' (http redirects to https)' : ''}` : `final URL is http: ${fin}`, 'Browsers mark http pages "Not secure" and Google uses HTTPS as a ranking signal.', https ? 'Keep it.' : 'Install a certificate and 301 every http URL to https.'));
  out.push(C(A[5], 'mixed_content', 'No mixed content', 2, !https ? 'n/a' : f.mixedContent === 0 ? 'pass' : 'fail', !https ? 'page is not https' : `${f.mixedContent} http:// subresource(s) on an https page`, 'Browsers block or flag http resources on https pages, breaking images, scripts or the padlock.', f.mixedContent ? 'Change those src/href values to https:// (or protocol-relative).' : 'Keep it.'));
  out.push(C(A[5], 'charset', 'Character encoding declared', 1, !f.charset ? 'fail' : /utf-?8/.test(f.charset) ? 'pass' : 'warn', f.charset ? `charset ${f.charset}` : 'no charset in meta or Content-Type', 'Without it, accented characters and symbols can render as garbage.', /utf-?8/.test(f.charset || '') ? 'Keep it.' : 'Add <meta charset="utf-8"> as the first tag in <head>.'));
  out.push(C(A[5], 'doctype', 'HTML5 doctype', 1, f.doctype ? 'pass' : 'fail', f.doctype ? '<!DOCTYPE html> present' : 'no doctype', 'No doctype puts browsers in quirks mode, which breaks layouts unpredictably.', f.doctype ? 'Keep it.' : 'Start the document with <!DOCTYPE html>.'));
  const icoOk = data.faviconIco && data.faviconIco.status === 200;
  out.push(C(A[5], 'favicon', 'Favicon', 1, f.faviconLink ? 'pass' : icoOk ? 'pass' : 'fail', f.faviconLink ? '<link rel="icon"> present' : icoOk ? '/favicon.ico served (no link tag)' : `no icon link and /favicon.ico answered ${data.faviconIco?.status || 'nothing'}`, 'Google shows the favicon next to mobile results; a blank icon looks untrustworthy.', f.faviconLink || icoOk ? 'Keep it.' : 'Add a 48x48 (or larger, square) icon and <link rel="icon" href="/favicon.png">.'));
  out.push(C(A[5], 'hsts', 'HSTS header', 1, !https ? 'n/a' : f.hsts ? 'pass' : 'warn', !https ? 'page is not https' : f.hsts ? `Strict-Transport-Security: ${clip(f.hsts, 80)}` : 'no Strict-Transport-Security header', 'HSTS makes browsers always use https, closing the downgrade gap on first visits.', f.hsts ? 'Keep it.' : 'Send Strict-Transport-Security: max-age=31536000; includeSubDomains.'));

  // Social & local (7)
  const ogCount = ['title', 'description', 'image'].filter((k) => f.og[k]).length;
  out.push(C(A[6], 'open_graph', 'Open Graph tags', 2, ogCount === 3 ? 'pass' : ogCount ? 'warn' : 'fail', `${ogCount} of 3 (og:title ${f.og.title ? 'yes' : 'no'}, og:description ${f.og.description ? 'yes' : 'no'}, og:image ${f.og.image ? 'yes' : 'no'})`, 'Facebook, LinkedIn, iMessage and others build the link preview from these tags.', ogCount === 3 ? 'Keep it.' : 'Add og:title, og:description and a 1200x630 og:image.'));
  out.push(C(A[6], 'twitter_card', 'X (Twitter) card', 1, f.twitterCard ? 'pass' : 'warn', f.twitterCard ? `twitter:card = ${f.twitterCard}` : `no twitter:card${ogCount ? ' (X falls back to Open Graph for some fields)' : ''}`, 'Controls how the link previews on X.', f.twitterCard ? 'Keep it.' : 'Add <meta name="twitter:card" content="summary_large_image">.'));
  out.push(C(A[6], 'social_profiles', 'Links to social profiles', 1, f.profiles.length ? 'pass' : 'warn', f.profiles.length ? f.profiles.join(', ') : 'no links (or sameAs) to social profiles', 'Profile links and sameAs tie the site to the same business elsewhere, which helps search engines and AI confirm the entity.', f.profiles.length ? 'Keep it.' : 'Link your Facebook, Instagram, LinkedIn, YouTube and Google profiles, and list them in Organization sameAs.'));
  out.push(C(A[6], 'local_schema', 'Local business structured data', 2, f.localTypes.length ? 'pass' : 'warn', f.localTypes.length ? `JSON-LD: ${f.localTypes.join(', ')}` : `no LocalBusiness-type JSON-LD${f.jsonldTypes.length ? ` (found: ${[...new Set(f.jsonldTypes)].slice(0, 5).join(', ')})` : ''}`, 'LocalBusiness markup (RoofingContractor, RealEstateAgent, ...) states name, address, phone and hours in a form search engines read directly.', f.localTypes.length ? 'Keep it.' : 'Add JSON-LD of the most specific type (RoofingContractor / RealEstateAgent) with name, address, telephone, url, areaServed.'));
  out.push(C(A[6], 'tel_link', 'Click-to-call phone link', 1, f.telLinks.length ? 'pass' : 'warn', f.telLinks.length ? `${f.telLinks.length} tel: link(s): ${[...new Set(f.telLinks)].slice(0, 2).join(', ')}` : 'no tel: link', 'Most local searches happen on phones; a tap-to-call link turns a visit into a call.', f.telLinks.length ? 'Keep it.' : 'Wrap the phone number in <a href="tel:+1859...">.'));
  out.push(C(A[6], 'address', 'Business address on the page', 1, f.address ? 'pass' : 'warn', f.address ? `${clip(f.address, 90)} (${f.addressSource})` : 'no address found (JSON-LD, <address>, or street + state + ZIP text)', 'A consistent name, address and phone (NAP) supports local rankings and map trust.', f.address ? 'Keep it; match it to the Google Business Profile exactly.' : 'Show the address (or service area) in the footer and in JSON-LD.'));
  out.push(C(A[6], 'map', 'Map embed', 1, f.mapEmbed ? 'pass' : f.mapLink ? 'warn' : 'warn', f.mapEmbed ? `${f.mapEmbed} map iframe(s)` : f.mapLink ? 'a link to a map, no embed' : 'no map embed or map link', 'A map of the location or service area helps visitors and reinforces the local signal.', f.mapEmbed ? 'Keep it.' : 'Embed the Google Business Profile map on the contact or location page.'));

  // Links & authority (3)
  const internal = f.links.filter((l) => l.internal);
  const intUnique = new Set(internal.map((l) => strip(l.href))).size;
  out.push(C(A[7], 'internal_links', 'Internal links', 2, intUnique >= 3 ? 'pass' : intUnique >= 1 ? 'warn' : 'fail', `${intUnique} unique internal, ${new Set(f.links.filter((l) => !l.internal).map((l) => strip(l.href))).size} unique external; ${f.links.filter((l) => l.nofollow).length} nofollow`, 'Internal links pass authority between pages and are how crawlers find the rest of the site.', intUnique >= 3 ? 'Keep it.' : 'Link to related service, area and contact pages with descriptive anchor text.'));
  const br = extras.broken || {};
  out.push(C(A[7], 'broken_links', 'Broken links', 2, !br.ran ? 'n/a' : br.broken.length ? 'fail' : 'pass', !br.ran ? `Not checked: press Run to test up to ${BROKEN_MAX} links on this page.` : `${br.broken.length} of ${br.checked} checked link(s) broken${br.broken.length ? `: ${br.broken.slice(0, 3).map((b) => `${clip(b.href, 50)} (${b.status || b.error})`).join(', ')}` : ''}`, 'Broken links waste crawl budget and send visitors to dead ends.', !br.ran ? 'Press Run.' : br.broken.length ? 'Fix the URL or remove the link (see the links table).' : 'Keep it.'));
  const au = extras.authority;
  out.push(C(A[7], 'authority', 'Backlink authority (cached)', 1, !au ? 'n/a' : au.referringDomains > 0 ? 'pass' : 'warn', !au ? `No cached DataForSEO backlinks summary for ${hostOf(fin)}. Open Backlinks and press Run (paid, priced first); this page never makes that call.` : `${au.referringDomains} referring domains, ${au.backlinks} backlinks, rank ${au.rank ?? '?'} (DataForSEO, fetched ${new Date(au.fetchedAt).toISOString().slice(0, 10)})`, 'Links from other sites remain one of the strongest ranking signals.', !au ? 'Run Backlinks for this domain.' : au.referringDomains > 0 ? 'Grow it with local citations, suppliers, associations and press.' : 'Start with citations: Google Business Profile, BBB, Chamber, suppliers, trade associations.'));
  return out;
}

// ---------- AI Agent Readiness ----------
export const AGENT_GROUPS = { search: 'AI search (crawl + cite)', agentic: 'Agentic browsing (read + act)' };

export function agentChecks(data) {
  const f = data.facts;
  const page = data.page;
  const fin = data.finalUrl;
  const u = new URL(fin);
  const path = u.pathname + u.search;
  const S = AGENT_GROUPS.search;
  const G = AGENT_GROUPS.agentic;
  const bots = botAccess(data.robots.text, path);
  const out = [];

  const searchBlocked = bots.filter((b) => b.kind === 'search' && !b.allowed);
  out.push(C(S, 'ai_search_bots', 'AI search and answer bots may fetch this page', 3, data.robots.status >= 500 ? 'warn' : searchBlocked.length === 0 ? 'pass' : searchBlocked.length <= 2 ? 'warn' : 'fail', data.robots.status >= 500 ? `robots.txt answered HTTP ${data.robots.status}` : searchBlocked.length ? `blocked: ${searchBlocked.map((b) => b.agent).join(', ')}` : `all ${bots.filter((b) => b.kind === 'search').length} search/user bots allowed`, 'These bots fetch pages to show and cite them in ChatGPT, Claude, Perplexity, Google and Bing answers. Blocked = not cited.', searchBlocked.length ? `Remove the Disallow rules for ${searchBlocked.map((b) => b.agent).join(', ')} in robots.txt.` : 'Keep it.'));
  const trainBlocked = bots.filter((b) => b.kind === 'training' && !b.allowed);
  out.push(C(S, 'ai_training_bots', 'AI training crawlers', 1, trainBlocked.length ? 'warn' : 'pass', trainBlocked.length ? `blocked: ${trainBlocked.map((b) => b.agent).join(', ')}` : 'all training crawlers allowed', 'Training crawlers decide whether models learn your brand and services. Blocking them is a policy choice; it does not stop the search bots above.', trainBlocked.length ? 'If you want models to know the business, allow these; otherwise keep the block knowingly.' : 'Keep it.'));
  const lt = parseLlmsTxt(data.llms);
  out.push(C(S, 'llms_txt', '/llms.txt present and well-formed', 1, lt.wellFormed ? 'pass' : 'warn', lt.present ? `${lt.measured}${lt.problems.length ? `; problems: ${lt.problems.join(', ')}` : ''}` : `not found: ${lt.measured}`, 'llms.txt is a proposed Markdown index of your key pages for language models. Google Search does not use it; some other AI engines and browsing tools read it, and it is cheap to add.', lt.wellFormed ? 'Keep it current.' : 'Publish /llms.txt: "# Business name", a "> one-line summary", then "## Services" with "- [Page](url): note" lines.'));
  const scriptHeavy = f.inlineScriptBytes > 10 * Math.max(1, f.textBytes);
  const rawStatus = f.wordCount >= 150 ? 'pass' : f.wordCount >= 50 && !f.emptyAppRoot ? 'warn' : 'fail';
  out.push(C(S, 'raw_html_text', 'Content is in the HTML without JavaScript', 3, rawStatus, `${f.wordCount} words in the raw HTML; ${kb(f.textBytes)} text vs ${kb(f.inlineScriptBytes)} inline script, ${f.externalScripts} external scripts${f.emptyAppRoot ? '; empty app root (client-rendered shell)' : ''}${scriptHeavy ? '; script outweighs text 10x+' : ''}${f.noscriptText ? `; noscript: "${f.noscriptText}"` : ''}`, 'Most AI crawlers do not run JavaScript. Text that only appears after scripts run is invisible to them.', rawStatus === 'pass' ? 'Keep it.' : 'Server-render (or pre-render) the main content so it is in the HTML response.'));
  const types = [...new Set(f.jsonldTypes)];
  out.push(C(S, 'structured_data', 'Structured data', 2, types.length && !f.jsonldInvalid ? 'pass' : types.length || f.microdata ? 'warn' : 'fail', types.length ? `JSON-LD types: ${types.slice(0, 8).join(', ')}${f.jsonldInvalid ? `; ${f.jsonldInvalid} block(s) fail to parse` : ''}` : f.microdata ? `${f.microdata} microdata item(s), no JSON-LD` : 'none', 'Schema states facts (business, service, price, FAQ) in a form machines read without guessing.', types.length && !f.jsonldInvalid ? 'Keep it.' : f.jsonldInvalid ? 'Fix the JSON syntax in the broken JSON-LD block(s).' : 'Add JSON-LD for the business and the page type (Service, FAQPage, Article).'));
  const optOut = [/\bnoai\b/.test(f.robotsDirectives) && 'noai', /\bnoimageai\b/.test(f.robotsDirectives) && 'noimageai'].filter(Boolean);
  const nosnip = /\bnosnippet\b|max-snippet\s*:\s*0\b/.test(f.robotsDirectives);
  out.push(C(S, 'ai_optout', 'No AI or snippet opt-out directives', 2, nosnip ? 'fail' : optOut.length ? 'warn' : 'pass', nosnip || optOut.length ? `found: ${[nosnip && 'nosnippet / max-snippet:0', ...optOut].filter(Boolean).join(', ')}` : `none (robots directives: ${f.metaRobots || 'none'})`, 'nosnippet stops search engines quoting the page, which also keeps it out of AI Overviews; noai/noimageai ask AI tools not to use it.', nosnip || optOut.length ? 'Remove the directive unless the opt-out is intended.' : 'Keep it.'));
  const noindex = /\bnoindex\b|\bnone\b/.test(f.robotsDirectives);
  const ok2xx = page.status >= 200 && page.status < 300;
  out.push(C(S, 'indexable', 'Indexable (200, no noindex)', 3, ok2xx && !noindex ? 'pass' : 'fail', `HTTP ${page.status}; robots directives: ${f.metaRobots || 'none'}${f.xRobots ? `; X-Robots-Tag: ${f.xRobots}` : ''}`, 'AI search answers draw on search indexes; a page that is not indexed is not cited.', ok2xx && !noindex ? 'Keep it.' : 'Return 200 and remove noindex.'));
  const sm = data.sitemap;
  out.push(C(S, 'sitemap', 'Listed in an XML sitemap', 1, sm.listsPage ? 'pass' : 'warn', sm.found.length ? `${sm.count} URLs in ${sm.found.length} sitemap(s); this page ${sm.listsPage ? 'is' : 'is not'} listed` : 'no sitemap found', 'Sitemaps are how crawlers, AI ones included, discover pages beyond the links they follow.', sm.listsPage ? 'Keep it.' : 'List the page in /sitemap.xml.'));
  const canon = f.canonical;
  out.push(C(S, 'canonical', 'Canonical points to this URL', 1, !canon ? 'warn' : strip(canon) === strip(fin) ? 'pass' : 'warn', canon ? canon : 'no rel=canonical', 'The canonical decides which URL gets cited when the same content lives at several addresses.', canon && strip(canon) === strip(fin) ? 'Keep it.' : 'Add a self-referencing canonical.'));

  // Agentic browsing
  const lm = f.landmarks;
  out.push(C(G, 'landmarks', 'Semantic landmarks', 2, lm.main && lm.nav ? 'pass' : lm.main || lm.nav ? 'warn' : 'fail', `main ${lm.main}, nav ${lm.nav}, header ${lm.header}, footer ${lm.footer}`, 'Browsing agents read the accessibility tree; landmarks tell them where the content and the menu are.', lm.main && lm.nav ? 'Keep it.' : 'Use <main>, <nav>, <header>, <footer>.'));
  const h1n = f.h1s.length;
  out.push(C(G, 'outline', 'Heading outline', 1, h1n === 1 && !f.headingSkips.length ? 'pass' : h1n === 0 ? 'fail' : 'warn', `${h1n} H1, ${f.headingLevels.length} headings${f.headingSkips.length ? `, skips: ${f.headingSkips.slice(0, 3).join(', ')}` : ''}${f.outline.length ? `; ${f.outline.slice(0, 4).join(' / ')}` : ''}`, 'Agents summarise and navigate by headings, the way screen readers do.', h1n === 1 && !f.headingSkips.length ? 'Keep it.' : 'One H1, then H2/H3 in order.'));
  out.push(C(G, 'form_labels', 'Form fields are labelled', 2, !f.fields ? 'n/a' : f.unlabelled === 0 ? 'pass' : 'fail', !f.fields ? 'no form fields' : `${f.fields - f.unlabelled} of ${f.fields} labelled${f.unlabelled ? `; unlabelled: ${f.unlabelledNames.join(', ')}` : ''}`, 'An agent filling a quote or contact form on a user\'s behalf finds fields by their label.', f.unlabelled ? 'Add <label for> or aria-label to every field.' : 'Keep it.'));
  out.push(C(G, 'button_names', 'Buttons have accessible names', 2, !f.buttons ? 'n/a' : f.unnamedButtons === 0 ? 'pass' : 'fail', !f.buttons ? 'no buttons' : `${f.buttons - f.unnamedButtons} of ${f.buttons} named`, 'An agent cannot press "the button" it cannot name.', f.unnamedButtons ? 'Give icon buttons text or aria-label.' : 'Keep it.'));
  out.push(C(G, 'real_links', 'Navigation uses real <a href> links', 2, f.fakeLinks === 0 ? 'pass' : f.fakeLinks <= 5 ? 'warn' : 'fail', f.fakeLinks ? `${f.fakeLinks} click handler(s) or anchors without a usable href` : `${f.links.length} links, all real hrefs`, 'Crawlers and agents follow href values; onclick-only navigation is a dead end for them.', f.fakeLinks ? 'Turn clickable divs/spans and javascript: links into <a href="..."> or <button>.' : 'Keep it.'));
  const imgs = f.images;
  out.push(C(G, 'img_alt', 'Images described with alt text', 1, !imgs ? 'n/a' : f.imagesNoAlt === 0 ? 'pass' : f.imagesNoAlt / imgs <= 0.2 ? 'warn' : 'fail', imgs ? `${imgs - f.imagesNoAlt} of ${imgs} with alt` : 'no images', 'Agents that cannot see images rely on alt text to know what a photo shows.', f.imagesNoAlt ? 'Add short descriptive alt text.' : 'Keep it.'));
  const wall = [];
  if (page.usedFallback) wall.push(`bot user-agent refused (HTTP ${page.botStatus}), browser user-agent got ${page.status}`);
  if (!ok2xx) wall.push(`HTTP ${page.status}`);
  if (f.captcha) wall.push(`challenge/captcha marker "${f.captcha}"`);
  if (f.passwordField && f.wordCount < 150) wall.push('password field on a thin page (login wall)');
  if (/\/(login|log-in|signin|sign-in|auth|account)\b/i.test(new URL(fin).pathname) && !/\/(login|log-in|signin|sign-in|auth|account)\b/i.test(new URL(data.url).pathname)) wall.push(`redirected to ${new URL(fin).pathname}`);
  out.push(C(G, 'no_wall', 'Reachable without login or bot challenge', 3, !wall.length ? 'pass' : page.usedFallback && ok2xx && !f.captcha ? 'warn' : 'fail', wall.length ? wall.join('; ') : `HTTP ${page.status} to our bot user-agent, no challenge or login markers`, 'A login wall or bot challenge stops AI crawlers and browsing agents before they read a word.', wall.length ? 'Exempt verified AI and search bots from the firewall/bot challenge and keep public pages public.' : 'Keep it.'));
  return { checks: out, bots };
}

// ---------- side lanes (Run only, or cache only) ----------
export async function checkLinks(links, { fetchImpl = fx(), max = BROKEN_MAX } = {}) {
  const seen = new Set();
  const pick = [];
  for (const l of [...links.filter((x) => x.internal), ...links.filter((x) => !x.internal)]) {
    const k = l.href.replace(/#.*$/, '');
    if (seen.has(k)) continue;
    seen.add(k);
    pick.push(k);
    if (pick.length >= max) break;
  }
  const results = new Map();
  let i = 0;
  const worker = async () => {
    while (i < pick.length) {
      const href = pick[i++];
      let r = await fetchDoc(href, { fetchImpl, method: 'HEAD', ua: BROWSER_UA, timeoutMs: 8000 });
      if (!r.status || [403, 405, 501].includes(r.status)) r = await fetchDoc(href, { fetchImpl, ua: BROWSER_UA, timeoutMs: 8000, keepBody: false });
      results.set(href, { status: r.status, error: r.error, broken: !r.status || r.status >= 400 });
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  const broken = [...results.entries()].filter(([, v]) => v.broken).map(([href, v]) => ({ href, status: v.status, error: v.error }));
  return { ran: true, checked: results.size, results, broken };
}

// Newest cached backlinks/summary for the host (any params), never a paid call.
export async function cachedAuthority(host) {
  const h = String(host || '').replace(/^www\./, '');
  if (!h) return null;
  const row = await one(`SELECT response, fetched_at FROM api_cache WHERE endpoint = 'backlinks/summary/live'
    AND JSON_UNQUOTE(JSON_EXTRACT(params, '$.target')) IN (?, ?) ORDER BY fetched_at DESC LIMIT 1`, [h, `www.${h}`]);
  if (!row) return null;
  const s = extractResult(parseJson(row.response, {}))?.[0];
  if (!s) return null;
  return { referringDomains: Number(s.referring_domains || 0), backlinks: Number(s.backlinks || 0), rank: s.rank ?? null, fetchedAt: row.fetched_at };
}

// ---------- storage ----------
async function history(workspaceId, tool, url) {
  return q('SELECT id, score, result_json, created_at FROM quick_check_runs WHERE workspace_id = ? AND tool = ? AND url_hash = ? ORDER BY id DESC LIMIT 10', [workspaceId, tool, sha(url)]);
}
async function saveRun({ workspaceId, projectId, tool, url, score, result }) {
  await q('INSERT INTO quick_check_runs (workspace_id, project_id, tool, url, url_hash, score, result_json) VALUES (?, ?, ?, ?, ?, ?, ?)', [workspaceId, projectId || null, tool, url.slice(0, 2048), sha(url), score, JSON.stringify(result)]);
}
function historyTable(prev, current, extraCols = []) {
  const rowsOut = [{ when: new Date(), score: current.score, fails: current.fails, warnings: current.warnings, ...current.extra }];
  for (const p of prev) { const r = parseJson(p.result_json, {}); rowsOut.push({ when: p.created_at, score: p.score == null ? null : Number(p.score), fails: r.fails ?? null, warnings: r.warnings ?? null, ...(r.extra || {}) }); }
  for (let i = 0; i < rowsOut.length - 1; i++) rowsOut[i].change = rowsOut[i].score != null && rowsOut[i + 1].score != null ? Math.round((rowsOut[i].score - rowsOut[i + 1].score) * 10) / 10 : null;
  return { title: 'Score history for this URL', columns: [{ key: 'when', label: 'Checked', kind: 'datetime' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'change', label: 'Change', kind: 'delta', align: 'right' }, ...extraCols, { key: 'fails', label: 'Fails', align: 'right' }, { key: 'warnings', label: 'Warnings', align: 'right' }], rows: rowsOut, note: prev.length ? 'Each visit with a URL stores a run; fix, then re-check to see the score move.' : 'First check of this URL in this workspace. Fix the to-do list, then re-check.' };
}

const tone = (s) => (s == null ? 'muted' : s >= 90 ? 'good' : s >= 70 ? 'warn' : 'bad');
const CHECK_COLS = [{ key: 'area', label: 'Area' }, { key: 'title', label: 'Check' }, { key: 'status', label: 'Result', kind: 'chip' }, { key: 'measured', label: 'Measured' }, { key: 'why', label: 'Why it matters', hidden: true }, { key: 'fix', label: 'How to fix' }, { key: 'weight', label: 'Weight', align: 'right', hidden: true }];

function todoTable(checks) {
  const todo = checks.filter((c) => c.status === 'fail' || c.status === 'warn').sort((a, b) => (a.status === b.status ? b.weight - a.weight : a.status === 'fail' ? -1 : 1));
  return { title: 'To-do, highest impact first', columns: [{ key: 'priority', label: 'Priority' }, ...CHECK_COLS.filter((c) => c.key !== 'status')], rows: todo.map((c, i) => ({ priority: `${i + 1}. ${c.status === 'fail' ? 'Fix' : 'Improve'}`, ...c })), note: todo.length ? 'Fails first, then warnings; within each, by weight.' : 'Nothing to fix: every evaluable check passed.' };
}

function urlState(input, label) {
  const url = normalizeInputUrl(input.url);
  if (!input.url) return { err: { state: 'empty', message: `Enter a page URL to ${label}. Fetching the page, robots.txt and sitemap is free; nothing paid runs here.` } };
  if (!url) return { err: { state: 'empty', message: `"${clip(input.url, 60)}" is not a usable http(s) URL.` } };
  return { url };
}

function fetchError(data) {
  const p = data.page;
  if (!p.status) return `Could not fetch ${data.url}: ${p.error || 'no response'}.`;
  if (!data.facts) return `${data.finalUrl} answered HTTP ${p.status} with ${p.contentType || 'no content type'}, not an HTML page.`;
  return null;
}

// ---------- handlers ----------
registerTool('seo/seo-checker', async ({ workspace, project, input }) => {
  const st = urlState(input, 'check');
  if (st.err) return st.err;
  const fetchImpl = fx();
  const data = await collect(st.url, { fetchImpl });
  const err = fetchError(data);
  if (err) return { state: 'error', message: err, source: { name: 'own fetch (RankHubBot/1.0)', fetchedAt: new Date(), cost: 0, cached: false } };

  const keySet = !!psiKey();
  const psi = { ran: false, keySet };
  let broken = { ran: false };
  if (input.run) {
    if (keySet) {
      psi.ran = true;
      for (const strategy of ['mobile', 'desktop']) {
        try { psi[strategy] = await runPsi(data.finalUrl, { strategy, fetchImpl, categories: strategy === 'mobile' ? ['performance', 'accessibility', 'seo'] : ['performance'] }); } catch (e) { psi.error = e.message; }
      }
    }
    broken = await checkLinks(data.facts.links, { fetchImpl });
  }
  const authority = await cachedAuthority(new URL(data.finalUrl).hostname);
  const checks = seoChecks(data, { psi, broken, authority });
  const sc = scoreChecks(checks);
  const prev = await history(workspace.id, 'seo-checker', data.finalUrl);
  await saveRun({ workspaceId: workspace.id, projectId: project?.id, tool: 'seo-checker', url: data.finalUrl, score: sc.score, result: { ...sc, ran: !!input.run, checks: checks.map((c) => ({ id: c.id, status: c.status })) } });

  const areas = SEO_AREAS.map((area) => { const cs = checks.filter((c) => c.area === area); const s = scoreChecks(cs); return { area, checks: cs.length, score: s.score, passed: s.passed, warnings: s.warnings, fails: s.fails, na: s.na }; });
  const linkRows = data.facts.links.slice(0, 300).map((l) => { const r = broken.results?.get(l.href.replace(/#.*$/, '')); return { url: l.href, text: l.text || '(no text)', type: l.internal ? 'internal' : 'external', nofollow: l.nofollow ? 'nofollow' : '', status: r ? (r.status || r.error) : null }; });
  const last = prev[0];
  const runHref = `/seo/seo-checker?url=${encodeURIComponent(data.finalUrl)}&run=1`;
  return {
    state: 'ok',
    verdict: { label: `${sc.score ?? '?'} / 100`, tone: tone(sc.score), why: `${sc.fails} fails, ${sc.warnings} warnings over ${sc.evaluable} evaluable checks` },
    kpis: [
      { label: 'SEO score', value: sc.score, sub: last ? `previous ${last.score == null ? '?' : Number(last.score)} on ${new Date(last.created_at).toISOString().slice(0, 10)}` : 'first check of this URL' },
      { label: 'Fails', value: sc.fails, sub: 'fix these first' },
      { label: 'Warnings', value: sc.warnings },
      { label: 'Passed', value: sc.passed, sub: `${sc.na} not evaluated (n/a)` },
    ],
    tables: [
      todoTable(checks),
      { title: 'Score by area', columns: [{ key: 'area', label: 'Area' }, { key: 'checks', label: 'Checks', align: 'right' }, { key: 'score', label: 'Area score', align: 'right' }, { key: 'passed', label: 'Passed', align: 'right' }, { key: 'warnings', label: 'Warnings', align: 'right' }, { key: 'fails', label: 'Fails', align: 'right' }, { key: 'na', label: 'n/a', align: 'right' }], rows: areas, rowActions: false },
      { title: `All ${checks.length} checks by area`, columns: CHECK_COLS, rows: checks, rowActions: false, note: input.run ? 'Run included PageSpeed Insights (when the key is set) and the broken-link sweep.' : 'PageSpeed Insights, the PSI accessibility audits and the broken-link sweep are n/a until you press Run.' },
      { title: `Links on the page (${data.facts.links.length})`, columns: [{ key: 'url', label: 'URL' }, { key: 'text', label: 'Anchor text' }, { key: 'type', label: 'Type' }, { key: 'nofollow', label: 'rel' }, { key: 'status', label: 'Status (Run)', align: 'right' }], rows: linkRows, note: broken.ran ? `${broken.checked} links checked (internal first, max ${BROKEN_MAX}) with HEAD, GET when HEAD is refused.` : 'Status fills after Run.' },
      historyTable(prev, { ...sc, extra: {} }),
    ],
    actions: [{ label: input.run ? 'Re-check with Run' : 'Run PageSpeed + broken links', href: runHref }, { label: 'Re-check (free)', href: `/seo/seo-checker?url=${encodeURIComponent(data.finalUrl)}` }, { label: 'Backlinks for this domain', href: `/seo/backlinks?domain=${encodeURIComponent(hostOf(data.finalUrl))}` }],
    source: { name: `own fetch (${data.page.usedFallback ? 'browser user-agent after the bot one was refused' : 'RankHubBot/1.0'})${psi.ran ? ' + PageSpeed Insights' : ''}${authority ? ' + cached DataForSEO backlinks summary' : ''}`, fetchedAt: new Date(), cost: 0, cached: false },
    computed: `${SCORE_TEXT} This run: ${sc.evaluable} evaluable, ${sc.na} n/a. Fetched: the page (manual redirects, 15 s timeout, 3 MB cap; a browser user-agent is tried once if the server refuses bots), /robots.txt, the sitemap(s) robots.txt declares or /sitemap.xml (one index level, 10 children max), /favicon.ico when no icon tag. Thresholds are RankHub rules stated in each check: title 30-60 chars, description 70-160, TTFB 800/1800 ms, HTML 500 KB/2 MB, 300 words, alt coverage 100%/80%, top-term density 3.5%/6%, Lighthouse 90/50. PageSpeed Insights and the broken-link sweep (up to ${BROKEN_MAX} links) only run on Run. Authority is read from the api_cache row of a previous DataForSEO backlinks/summary call; this page never makes a paid call.`,
  };
});

registerTool('seo/agent-readiness', async ({ workspace, project, input }) => {
  const st = urlState(input, 'check for AI crawler and agent readiness');
  if (st.err) return st.err;
  const data = await collect(st.url, { fetchImpl: fx(), llms: true });
  const err = fetchError(data);
  if (err) return { state: 'error', message: err, source: { name: 'own fetch (RankHubBot/1.0)', fetchedAt: new Date(), cost: 0, cached: false } };
  const { checks, bots } = agentChecks(data);
  const all = scoreChecks(checks);
  const search = scoreChecks(checks.filter((c) => c.area === AGENT_GROUPS.search));
  const agentic = scoreChecks(checks.filter((c) => c.area === AGENT_GROUPS.agentic));
  const prev = await history(workspace.id, 'agent-readiness', data.finalUrl);
  await saveRun({ workspaceId: workspace.id, projectId: project?.id, tool: 'agent-readiness', url: data.finalUrl, score: all.score, result: { ...all, extra: { search: search.score, agentic: agentic.score }, checks: checks.map((c) => ({ id: c.id, status: c.status })) } });
  const last = prev[0];
  const lt = parseLlmsTxt(data.llms);
  return {
    state: 'ok',
    verdict: { label: `${all.score ?? '?'} / 100`, tone: tone(all.score), why: `AI search ${search.score ?? '?'}, agentic browsing ${agentic.score ?? '?'}` },
    kpis: [
      { label: 'Agent readiness', value: all.score, sub: last ? `previous ${last.score == null ? '?' : Number(last.score)} on ${new Date(last.created_at).toISOString().slice(0, 10)}` : 'first check of this URL' },
      { label: AGENT_GROUPS.search, value: search.score, sub: `${search.fails} fails, ${search.warnings} warnings` },
      { label: AGENT_GROUPS.agentic, value: agentic.score, sub: `${agentic.fails} fails, ${agentic.warnings} warnings` },
      { label: 'AI bots allowed', value: `${bots.filter((b) => b.allowed).length} / ${bots.length}`, sub: data.robots.text == null ? 'no robots.txt' : 'from robots.txt' },
    ],
    tables: [
      todoTable(checks),
      { title: `All ${checks.length} checks`, columns: CHECK_COLS.map((c) => (c.key === 'area' ? { ...c, label: 'Sub-score' } : c)), rows: checks, rowActions: false },
      { title: 'AI crawler access for this page (robots.txt)', columns: [{ key: 'agent', label: 'User-agent' }, { key: 'owner', label: 'Owner' }, { key: 'kind', label: 'Kind' }, { key: 'use', label: 'What it does' }, { key: 'access', label: 'This page', kind: 'chip' }, { key: 'via', label: 'Decided by' }, { key: 'rule', label: 'Matching rule' }], rows: bots.map((b) => ({ ...b, access: b.allowed ? 'allowed' : 'blocked' })), rowActions: false, note: 'Exact user-agent group first, else the * group; longest matching path wins, Allow wins a tie (Google\'s rule). Robots tokens are honoured voluntarily; a firewall can still block a bot robots.txt allows.' },
      { title: 'Page as a non-JS agent sees it', columns: [{ key: 'item', label: 'Item' }, { key: 'value', label: 'Value' }], rows: [
        { item: 'Final URL', value: data.finalUrl },
        { item: 'HTTP status', value: `${data.page.status}${data.page.usedFallback ? ` (bot user-agent got ${data.page.botStatus})` : ''}` },
        { item: 'Visible words in raw HTML', value: data.facts.wordCount },
        { item: 'Heading outline', value: data.facts.outline.slice(0, 12).join(' / ') || '(none)' },
        { item: 'Structured data types', value: [...new Set(data.facts.jsonldTypes)].join(', ') || '(none)' },
        { item: '/llms.txt', value: lt.present ? `${lt.title ? `"${lt.title}", ` : ''}${lt.measured}` : lt.measured },
        { item: 'Robots directives', value: [data.facts.metaRobots, data.facts.xRobots && `X-Robots-Tag: ${data.facts.xRobots}`].filter(Boolean).join('; ') || '(none)' },
      ], rowActions: false },
      historyTable(prev, { ...all, extra: { search: search.score, agentic: agentic.score } }, [{ key: 'search', label: 'AI search', align: 'right' }, { key: 'agentic', label: 'Agentic', align: 'right' }]),
    ],
    actions: [{ label: 'Re-check (free)', href: `/seo/agent-readiness?url=${encodeURIComponent(data.finalUrl)}` }, { label: 'SEO Checker for this URL', href: `/seo/seo-checker?url=${encodeURIComponent(data.finalUrl)}` }],
    source: { name: 'own fetch (RankHubBot/1.0): page, robots.txt, sitemap, llms.txt', fetchedAt: new Date(), cost: 0, cached: false },
    computed: `${SCORE_TEXT} Overall = all ${checks.length} checks; "${AGENT_GROUPS.search}" and "${AGENT_GROUPS.agentic}" apply the same formula to their own checks. Bot access is computed for this page's path per user-agent from robots.txt (${AGENT_BOTS.length} tokens). "Content without JavaScript" reads the raw HTML response only: 150+ visible words = pass, 50-149 = warn, under 50 or an empty app root = fail. Wall heuristics: bot user-agent refused, non-2xx, captcha/challenge markers, a password field on a thin page, or a redirect to a login path. Heuristics are labelled as such; nothing here is a paid call.`,
  };
});

// ---- r12-seo BQ-40 ----
// AI bot analytics from access logs on /seo/agent-readiness (tab "AI bot hits"). The user picks a combined / nginx
// access log; the page reads it in the browser and POSTs the text (no outside fetch, no upload service). The server
// parses it, keeps only lines whose user agent names a known AI crawler, and stores counts per day, bot and path
// (bot_hits) plus one summary row per import (bot_log_imports). No IP address, user agent string or raw line is
// stored. Size cap LOG_MAX_BYTES; a bigger file is refused before parsing.
import { getTool } from './registry.js';
export const LOG_MAX_BYTES = 1500000;
export const LOG_MAX_ROWS = 3000; // distinct (day, bot, path) rows kept per import; the rest fold into path '(other)'
// AI crawler list moved to src/engines/log-analysis.js (lane S5) so Log File Analysis and this tab share one list.
import { AI_BOTS } from '../engines/log-analysis.js';
export { AI_BOTS };
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
// combined: ip ident user [10/Oct/2026:13:55:36 -0700] "GET /path HTTP/1.1" 200 2326 "referer" "user agent"
const LOG_RE = /^\S+\s+\S+\s+\S+\s+\[(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):[^\]]*\]\s+"(?:[A-Z]+)\s+(\S+)[^"]*"\s+\d{3}\s+\S+(?:\s+"[^"]*"\s+"([^"]*)")?/;

export function botOf(ua) {
  const s = String(ua || '');
  for (const b of AI_BOTS) if (b.re.test(s)) return b.bot;
  return null;
}

// Pure: text -> { lines, parsed, unparsed, bot, rows: [{ day, bot, path, hits }], firstDay, lastDay }.
export function parseAccessLog(text) {
  const out = { lines: 0, parsed: 0, unparsed: 0, bot: 0, firstDay: null, lastDay: null };
  const agg = new Map();
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (!raw.trim()) continue;
    out.lines++;
    const m = LOG_RE.exec(raw);
    if (!m) { out.unparsed++; continue; }
    out.parsed++;
    const bot = botOf(m[5]);
    if (!bot) continue;
    const mon = MONTHS[m[2].toLowerCase()];
    if (!mon) { out.unparsed++; continue; }
    const day = `${m[3]}-${String(mon).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
    let path = String(m[4] || '/').replace(/^https?:\/\/[^/]+/i, '').split('?')[0].split('#')[0] || '/';
    if (!path.startsWith('/')) path = `/${path}`;
    path = path.slice(0, 255);
    out.bot++;
    if (!out.firstDay || day < out.firstDay) out.firstDay = day;
    if (!out.lastDay || day > out.lastDay) out.lastDay = day;
    const k = `${day}|${bot}|${path}`;
    agg.set(k, (agg.get(k) || 0) + 1);
  }
  let rows = [...agg].map(([k, hits]) => { const [day, bot, ...p] = k.split('|'); return { day, bot, path: p.join('|'), hits }; });
  if (rows.length > LOG_MAX_ROWS) {
    rows.sort((a, b) => b.hits - a.hits);
    const keep = rows.slice(0, LOG_MAX_ROWS);
    const other = new Map();
    for (const r of rows.slice(LOG_MAX_ROWS)) { const k = `${r.day}|${r.bot}`; other.set(k, (other.get(k) || 0) + r.hits); }
    rows = [...keep, ...[...other].map(([k, hits]) => { const [day, bot] = k.split('|'); return { day, bot, path: '(other)', hits }; })];
  }
  return { ...out, rows };
}

export async function importAccessLog({ workspaceId, projectId, userId = null, filename = null, text }) {
  const bytes = Buffer.byteLength(String(text || ''), 'utf8');
  if (!bytes) return { ok: false, error: 'The log is empty. Pick an access log file (combined or nginx format).' };
  if (bytes > LOG_MAX_BYTES) return { ok: false, error: `The log is ${Math.round(bytes / 1024)} KB; the limit is ${Math.round(LOG_MAX_BYTES / 1024)} KB. Split it (for example one day per file) and import each part.` };
  const p = parseAccessLog(text);
  if (!p.parsed) return { ok: false, error: 'No line looked like a combined / nginx access log line (ip - - [date] "GET /path HTTP/1.1" status bytes "referer" "user agent").' };
  const name = filename ? String(filename).replace(/[^\w.\- ]+/g, '_').slice(0, 191) : null;
  const imp = await q('INSERT INTO bot_log_imports (workspace_id, project_id, filename, bytes, lines_total, lines_bot, lines_unparsed, first_day, last_day, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [workspaceId, projectId, name, bytes, p.lines, p.bot, p.unparsed, p.firstDay, p.lastDay, userId]);
  const id = imp.insertId;
  for (let i = 0; i < p.rows.length; i += 500) {
    const chunk = p.rows.slice(i, i + 500);
    await q(`INSERT INTO bot_hits (workspace_id, project_id, import_id, day, bot, path, hits) VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')} ON DUPLICATE KEY UPDATE hits = hits + VALUES(hits)`, chunk.flatMap((r) => [workspaceId, projectId, id, r.day, r.bot, r.path, r.hits]));
  }
  return { ok: true, id, ...p, rows: p.rows.length };
}

async function botView({ req, workspace, project, user }) {
  if (!project) return { state: 'empty', message: 'Pick a project: AI bot hits are stored per project.' };
  let flash;
  if (req?.method === 'POST' && String(req.query?.bot_action || '') === 'import') {
    const r = await importAccessLog({ workspaceId: workspace.id, projectId: project.id, userId: user?.id || null, filename: req.query.log_name, text: req.query.log });
    delete req.query.log; // never echo the log text back into links on the page
    flash = r.ok ? `Imported ${r.lines} lines: ${r.bot} AI-bot hits on ${r.rows} day / bot / path rows${r.unparsed ? `, ${r.unparsed} lines not in access-log format` : ''}. No IP or user agent was stored.` : r.error;
  } else if (req?.method === 'POST' && String(req.query?.bot_action || '') === 'delete') {
    const id = Number(req.query.import_id) || 0;
    const own = await one('SELECT id FROM bot_log_imports WHERE id = ? AND workspace_id = ? AND project_id = ?', [id, workspace.id, project.id]);
    if (own) { await q('DELETE FROM bot_hits WHERE import_id = ?', [id]); await q('DELETE FROM bot_log_imports WHERE id = ?', [id]); flash = `Import #${id} removed.`; } else flash = 'Import not found.';
  }
  const where = 'workspace_id = ? AND project_id = ?';
  const args = [workspace.id, project.id];
  const byBot = await q(`SELECT bot, SUM(hits) AS hits, COUNT(DISTINCT path) AS paths, COUNT(DISTINCT day) AS days, MIN(day) AS first_day, MAX(day) AS last_day FROM bot_hits WHERE ${where} GROUP BY bot ORDER BY hits DESC`, args);
  const byDay = await q(`SELECT day, bot, SUM(hits) AS hits FROM bot_hits WHERE ${where} GROUP BY day, bot ORDER BY day DESC, hits DESC LIMIT 500`, args);
  const byPath = await q(`SELECT path, bot, SUM(hits) AS hits FROM bot_hits WHERE ${where} GROUP BY path, bot ORDER BY hits DESC LIMIT 200`, args);
  const imports = await q(`SELECT id, filename, bytes, lines_total, lines_bot, lines_unparsed, first_day, last_day, created_at FROM bot_log_imports WHERE ${where} ORDER BY id DESC LIMIT 50`, args);
  const total = byBot.reduce((n, r) => n + Number(r.hits), 0);
  const d = (v) => (v ? new Date(v).toISOString().slice(0, 10) : null);
  const owner = Object.fromEntries(AI_BOTS.map((b) => [b.bot, b.owner]));
  const self = `/seo/agent-readiness?tab=bots&project=${project.id}`;
  return {
    state: imports.length ? 'ok' : 'empty',
    message: imports.length ? undefined : 'No access log imported yet. Pick a log file below: it is read in your browser and parsed on the server; only counts per day, bot and path are kept.',
    flash,
    view: 'seo-bot-log',
    extra: { self, maxKb: Math.round(LOG_MAX_BYTES / 1024), bots: AI_BOTS.map((b) => b.bot), bot_funnel: byPath.length ? await (async () => { try { const { buildAiBotFunnel } = await import('../seo/aiseo-bot-rollup.js'); return buildAiBotFunnel(byPath.map((r) => ({ bot: r.bot, path: r.path, hits: Number(r.hits) })), []); } catch { return null; } })() : null },
    kpis: [
      { label: 'AI-bot hits', value: total, sub: `${byBot.length} bots seen` },
      { label: 'Top bot', value: byBot[0]?.bot || '—', sub: byBot[0] ? `${Number(byBot[0].hits)} hits` : '' },
      { label: 'Days covered', value: new Set(byDay.map((r) => d(r.day))).size, sub: imports.length ? `${imports.length} import${imports.length === 1 ? '' : 's'}` : 'no import yet' },
    ],
    charts: byDay.length ? [{ id: 'bot-days', type: 'bar', title: 'AI-bot hits per day', labels: [...new Set(byDay.map((r) => d(r.day)))].reverse(), datasets: [{ label: 'Hits', data: [...new Set(byDay.map((r) => d(r.day)))].reverse().map((day) => byDay.filter((r) => d(r.day) === day).reduce((n, r) => n + Number(r.hits), 0)) }] }] : [],
    tables: [
      { title: `Hits per bot (${byBot.length})`, columns: [{ key: 'bot', label: 'Bot' }, { key: 'owner', label: 'Owner' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }, { key: 'paths', label: 'Paths', align: 'right', kind: 'int' }, { key: 'days', label: 'Days', align: 'right', kind: 'int' }, { key: 'first_day', label: 'First' }, { key: 'last_day', label: 'Last' }], rows: byBot.map((r) => ({ ...r, owner: owner[r.bot] || '', hits: Number(r.hits), paths: Number(r.paths), days: Number(r.days), first_day: d(r.first_day), last_day: d(r.last_day) })), rowActions: false },
      { title: 'Hits per day and bot', columns: [{ key: 'day', label: 'Day' }, { key: 'bot', label: 'Bot' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }], rows: byDay.map((r) => ({ day: d(r.day), bot: r.bot, hits: Number(r.hits) })), rowActions: false },
      { title: 'Most-crawled paths', columns: [{ key: 'path', label: 'Path' }, { key: 'bot', label: 'Bot' }, { key: 'hits', label: 'Hits', align: 'right', kind: 'int' }], rows: byPath.map((r) => ({ ...r, hits: Number(r.hits) })), rowActions: false },
      { title: `Imports (${imports.length})`, columns: [{ key: 'id', label: '#', align: 'right' }, { key: 'filename', label: 'File' }, { key: 'lines_total', label: 'Lines', align: 'right', kind: 'int' }, { key: 'lines_bot', label: 'AI-bot lines', align: 'right', kind: 'int' }, { key: 'lines_unparsed', label: 'Not parsed', align: 'right', kind: 'int' }, { key: 'range', label: 'Days' }, { key: 'created_at', label: 'Imported', kind: 'datetime' }, { key: 'actions', label: '', kind: 'actions' }], rows: imports.map((r) => ({ ...r, range: r.first_day ? `${d(r.first_day)} to ${d(r.last_day)}` : '—', actions: [{ label: 'remove', href: self, method: 'post', body: { bot_action: 'delete', import_id: r.id } }] })) },
    ],
    source: { name: 'Access logs you imported (bot_log_imports, bot_hits)', fetchedAt: imports[0]?.created_at || new Date(), cost: 0, cached: true },
    computed: `A line counts when it parses as a combined / nginx access log line and its user agent contains one of: ${AI_BOTS.map((b) => b.bot).join(', ')} (case-insensitive). Google-Extended is a robots.txt token only (Google crawls as Googlebot), so it normally shows no hits. The day comes from the log timestamp as written (server-local date). Paths drop the query string. Stored: counts per day, bot and path, and per import the file name, size and line counts. Not stored: IP addresses, user agent strings, referrers or raw lines. Files over ${Math.round(LOG_MAX_BYTES / 1024)} KB are refused.`,
  };
}

{
  const page = getTool('seo/agent-readiness');
  registerTool('seo/agent-readiness', async (ctx) => {
    const tab = String(ctx.input?.tab || ctx.req?.query?.tab || '');
    const tabs = [{ key: 'page', label: 'Page check' }, { key: 'bots', label: 'AI bot hits (access logs)' }];
    if (tab === 'bots') return { ...(await botView(ctx)), tabs };
    const vm = await page.handler(ctx);
    return vm ? { ...vm, tabs: vm.tabs || tabs } : vm;
  }, page.meta);
}
