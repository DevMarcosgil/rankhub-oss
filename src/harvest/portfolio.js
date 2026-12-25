// Portfolio audit (Wanda-style): one row per website asset, from our own fetches, no paid calls.
// Per site: the page itself (one GET), /robots.txt and the sitemap (one GET each).
import * as cheerio from 'cheerio';
import { safeFetch } from '../util/safe-fetch.js';
import { getPage, pool } from './fetcher.js';

export const WEIGHTS = { http: 20, title: 10, description: 10, canonical: 8, robots: 15, sitemap: 10, jsonld: 8, nap: 6, https: 8, speed: 5 };
export const SCORE_TEXT = 'Score (0-100) = HTTP 2xx 20 + title 10 + meta description 10 + self-referential canonical 8 + not noindex and not blocked 15 + sitemap 10 + JSON-LD 8 + NAP (phone and Kentucky address on the page) 6 + HTTPS 8 + load time 5 (full at 1.5 s or less, half at 3 s or less). A failed fetch scores 0. It measures presence, not quality: the full checklist lives on Site Audit.';

const PHONE_RE = /(?:\+?1[\s.-]?)?\(?([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})/g;

function ldTypes(node, out) {
  if (!node) return;
  if (Array.isArray(node)) { node.forEach((n) => ldTypes(n, out)); return; }
  if (typeof node !== 'object') return;
  const t = node['@type'];
  if (t) [].concat(t).forEach((x) => out.add(String(x)));
  if (node['@graph']) ldTypes(node['@graph'], out);
  for (const v of Object.values(node)) if (v && typeof v === 'object' && !Array.isArray(v) && v['@type']) ldTypes(v, out);
}

/** Pure: reads a fetched HTML page. */
export function readPage(html, { finalUrl = '', facts = {} } = {}) {
  const $ = cheerio.load(html || '');
  const title = ($('head > title').first().text() || $('title').first().text() || '').replace(/\s+/g, ' ').trim() || null;
  const desc = ($('meta[name="description" i]').attr('content') || '').trim();
  const canonical = ($('link[rel="canonical" i]').attr('href') || '').trim() || null;
  const robotsMeta = ($('meta[name="robots" i]').attr('content') || '').toLowerCase();
  const types = new Set();
  $('script[type="application/ld+json" i]').each((_, el) => { try { ldTypes(JSON.parse($(el).contents().text()), types); } catch { /* invalid JSON-LD is reported as none */ } });
  $('script, style, noscript, template').remove();
  const text = $('body').text().replace(/\s+/g, ' ');
  const tel = [];
  $('a[href^="tel:" i]').each((_, a) => tel.push(($(a).attr('href') || '').replace(/\D/g, '').slice(-10)));
  const phones = new Set(tel.filter((x) => x.length === 10));
  let m; PHONE_RE.lastIndex = 0;
  while ((m = PHONE_RE.exec(text))) phones.add(`${m[1]}${m[2]}${m[3]}`);
  const known = (facts.phones || []).map((p) => String(p).replace(/\D/g, '').slice(-10));
  const factPhone = known.some((k) => phones.has(k));
  const address = /,\s*(?:KY|Kentucky)\b[\s,]*\d{5}|\b(?:KY|Kentucky)\s+\d{5}/i.test(text) || /"addressRegion"\s*:\s*"(?:KY|Kentucky)"/i.test(html || '');
  const nap = phones.size && address ? 'yes' : phones.size || address ? 'partial' : 'no';
  return {
    title, titleLen: title ? title.length : 0, hasDescription: desc.length > 0, descriptionLen: desc.length,
    canonical, canonicalSelf: canonical ? stripSlash(canonical) === stripSlash(finalUrl) : false,
    metaRobots: robotsMeta || null, noindex: /noindex/.test(robotsMeta), jsonLd: [...types].sort(), nap, phoneOnPage: phones.size > 0, factPhone, address,
  };
}
const stripSlash = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '').toLowerCase();

const sitemapOk = (r) => r.status >= 200 && r.status < 300 && /<(urlset|sitemapindex)[\s>]/i.test(r.html || '');

/** One site. `f` is the injectable fetch. Never throws. */
export async function auditSite(asset, { fetch: f = safeFetch, facts = {}, timeoutMs = 9000 } = {}) {
  const url = asset.url;
  const origin = new URL(url).origin;
  const [page, robots, sm1] = await Promise.all([
    getPage(url, { fetch: f, timeoutMs }),
    getPage(`${origin}/robots.txt`, { fetch: f, timeoutMs: 6000 }),
    getPage(`${origin}/sitemap.xml`, { fetch: f, timeoutMs: 6000 }),
  ]);
  const res = { checkedAt: new Date().toISOString(), status: page.status, error: page.error, finalUrl: page.finalUrl, redirected: page.redirected, loadMs: page.ms, bytes: page.bytes, https: /^https:/i.test(page.finalUrl || url) };
  const fail = page.error || !(page.status >= 200 && page.status < 300);
  Object.assign(res, fail ? { title: null, hasDescription: null, canonical: null, canonicalSelf: null, noindex: null, metaRobots: null, jsonLd: [], nap: null } : readPage(page.html, { finalUrl: page.finalUrl, facts }));
  // robots.txt: present if 2xx text; blocked if it disallows everything for User-agent: *.
  const robotsText = robots.status >= 200 && robots.status < 300 ? robots.html : '';
  res.robotsTxt = robots.error ? 'unreachable' : robots.status >= 500 ? `http ${robots.status}` : robotsText && !/<html/i.test(robotsText.slice(0, 200)) ? 'present' : 'missing';
  res.robotsBlocksAll = res.robotsTxt === 'present' && /user-agent:\s*\*\s*[\r\n]+(?:\s*(?:allow|crawl-delay)[^\r\n]*[\r\n]+)*\s*disallow:\s*\/\s*(?:[\r\n]|$)/i.test(robotsText);
  const declared = [...robotsText.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((x) => x[1]);
  let sitemap = sitemapOk(sm1) ? 'present' : null;
  if (!sitemap && declared.length) {
    const d = await getPage(declared[0], { fetch: f, timeoutMs: 6000 });
    if (sitemapOk(d)) sitemap = 'present';
  }
  if (!sitemap) {
    const alt = await getPage(`${origin}/sitemap_index.xml`, { fetch: f, timeoutMs: 6000 });
    if (sitemapOk(alt)) sitemap = 'present';
  }
  res.sitemap = sitemap || 'missing';
  res.score = scoreRow(res);
  return res;
}

export function scoreRow(r) {
  if (r.error || !(r.status >= 200 && r.status < 300)) return 0;
  let s = WEIGHTS.http;
  if (r.title) s += WEIGHTS.title;
  if (r.hasDescription) s += WEIGHTS.description;
  if (r.canonicalSelf) s += WEIGHTS.canonical;
  if (!r.noindex && !r.robotsBlocksAll) s += WEIGHTS.robots;
  if (r.sitemap === 'present') s += WEIGHTS.sitemap;
  if (r.jsonLd && r.jsonLd.length) s += WEIGHTS.jsonld;
  if (r.nap === 'yes') s += WEIGHTS.nap; else if (r.nap === 'partial') s += WEIGHTS.nap / 2;
  if (r.https) s += WEIGHTS.https;
  if (r.loadMs != null) s += r.loadMs <= 1500 ? WEIGHTS.speed : r.loadMs <= 3000 ? WEIGHTS.speed / 2 : 0;
  return Math.round(s);
}

/** Runs every asset (max 6 sites in flight). */
export async function auditAll(assets, opts = {}) {
  return pool(assets, opts.concurrency || 6, async (a) => ({ asset: a, result: await auditSite(a, opts) }));
}
