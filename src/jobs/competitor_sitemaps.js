// competitor_sitemaps job (G53): once a week, read the sitemaps of every domain on a project's Competitor
// Monitoring watchlist and store each URL the first time it appears. A URL first seen after the baseline run
// is a "new page" alert (or "new post" when it looks like a blog/news URL). Own fetch only: robots.txt,
// then the sitemap files it lists (or /sitemap.xml, /sitemap_index.xml, /wp-sitemap.xml). No paid call.
// The job re-queues itself for the next Monday 04:00 UTC; ensureCompetitorSitemaps() is a no-op when one is
// already queued and is called from the Competitor Monitoring page and the lane-4 jobs index.
import crypto from 'node:crypto';
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import { getPage } from '../harvest/fetcher.js';

export const deps = { fetch: undefined };

const MAX_SITEMAPS = 25;   // child sitemaps followed per domain
const MAX_URLS = 5000;     // URLs kept per domain per run
const MAX_BYTES = 5 * 1024 * 1024;
const POST_RE = /\/(blog|news|articles?|posts?|insights|resources|stories)\/.+|\/\d{4}\/\d{2}\/.+/i;
const POST_SITEMAP_RE = /post-sitemap|wp-sitemap-posts-post|sitemap-posts|blog-sitemap|news-sitemap/i;

export function nextWeekly(from = new Date()) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate(), 4, 0, 0));
  const add = (8 - d.getUTCDay()) % 7; // days until Monday
  d.setUTCDate(d.getUTCDate() + add);
  if (d.getTime() <= from.getTime()) d.setUTCDate(d.getUTCDate() + 7);
  return d;
}

const decode = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();

// Parses one sitemap document: { sitemaps: [loc], urls: [{ loc, lastmod }] }.
export function parseSitemap(xml) {
  const out = { sitemaps: [], urls: [] };
  const text = String(xml || '');
  for (const m of text.matchAll(/<sitemap\b[^>]*>([\s\S]*?)<\/sitemap>/gi)) {
    const loc = /<loc>([\s\S]*?)<\/loc>/i.exec(m[1]);
    if (loc) out.sitemaps.push(decode(loc[1]));
  }
  for (const m of text.matchAll(/<url\b[^>]*>([\s\S]*?)<\/url>/gi)) {
    const loc = /<loc>([\s\S]*?)<\/loc>/i.exec(m[1]);
    const lm = /<lastmod>([\s\S]*?)<\/lastmod>/i.exec(m[1]);
    if (loc) out.urls.push({ loc: decode(loc[1]), lastmod: lm ? decode(lm[1]).slice(0, 40) : null });
  }
  return out;
}

export function classify(url, sitemapUrl = '') {
  let path = url;
  try { path = new URL(url).pathname; } catch { /* keep raw */ }
  return POST_SITEMAP_RE.test(sitemapUrl) || POST_RE.test(path) ? 'post' : 'page';
}

const sameSite = (u, domain) => {
  try { const h = new URL(u).hostname.toLowerCase().replace(/^www\./, ''); return h === domain || h.endsWith(`.${domain}`); } catch { return false; }
};

// Reads every sitemap of a domain. Returns { urls: [{ loc, lastmod, kind }], sitemaps, error }.
export async function fetchSitemapUrls(domain, { fetch: f = deps.fetch } = {}) {
  const get = (u) => getPage(u, { fetch: f, timeoutMs: 15000, maxBytes: MAX_BYTES });
  const roots = [];
  const robots = await get(`https://${domain}/robots.txt`);
  if (!robots.error && robots.status >= 200 && robots.status < 300) {
    for (const line of robots.html.split(/\r?\n/)) { const m = /^\s*sitemap:\s*(\S+)/i.exec(line); if (m) roots.push(m[1].trim()); }
  }
  if (!roots.length) roots.push(`https://${domain}/sitemap.xml`, `https://${domain}/sitemap_index.xml`, `https://${domain}/wp-sitemap.xml`);
  const queue = [...new Set(roots)].filter((u) => sameSite(u, domain));
  const seen = new Set();
  const urls = new Map();
  let fetched = 0;
  let lastError = null;
  while (queue.length && seen.size < MAX_SITEMAPS && urls.size < MAX_URLS) {
    const sm = queue.shift();
    if (seen.has(sm)) continue;
    seen.add(sm);
    const page = await get(sm);
    if (page.error || !(page.status >= 200 && page.status < 300)) { lastError = page.error || `HTTP ${page.status} for ${sm}`; continue; }
    if (!/<(urlset|sitemapindex)\b/i.test(page.html)) { lastError = `${sm} is not a sitemap`; continue; }
    fetched++;
    const parsed = parseSitemap(page.html);
    for (const child of parsed.sitemaps) if (sameSite(child, domain) && !seen.has(child)) queue.push(child);
    for (const u of parsed.urls) {
      if (urls.size >= MAX_URLS) break;
      if (!sameSite(u.loc, domain) || urls.has(u.loc)) continue;
      urls.set(u.loc, { loc: u.loc, lastmod: u.lastmod, kind: classify(u.loc, sm) });
    }
  }
  return { urls: [...urls.values()], sitemaps: fetched, error: fetched ? null : (lastError || 'no sitemap found') };
}

const hash = (u) => crypto.createHash('sha256').update(u).digest('hex');

// Diffs one domain for one project. The first successful run stores a baseline (no alerts).
export async function diffDomain(projectId, domain, { fetch } = {}) {
  const r = await fetchSitemapUrls(domain, { fetch });
  const had = await one('SELECT COUNT(*) AS n FROM competitor_pages WHERE project_id = ? AND domain = ?', [projectId, domain]);
  const baseline = Number(had?.n || 0) === 0;
  let fresh = 0;
  for (const u of r.urls) {
    const res = await q('INSERT IGNORE INTO competitor_pages (project_id, domain, url, url_hash, kind, lastmod, baseline) VALUES (?, ?, ?, ?, ?, ?, ?)', [projectId, domain, u.loc.slice(0, 1000), hash(u.loc), u.kind, u.lastmod, baseline ? 1 : 0]);
    if (res.affectedRows && !baseline) fresh++;
  }
  await q('INSERT INTO competitor_sitemap_runs (project_id, domain, sitemaps, urls, new_urls, error) VALUES (?, ?, ?, ?, ?, ?)', [projectId, domain, r.sitemaps, r.urls.length, fresh, r.error ? String(r.error).slice(0, 500) : null]);
  return { domain, sitemaps: r.sitemaps, urls: r.urls.length, newUrls: fresh, baseline: baseline && r.urls.length > 0, error: r.error };
}

export async function runSitemapDiff({ projectId = null, fetch } = {}) {
  const watch = await q(`SELECT project_id, domain FROM competitor_watch ${projectId ? 'WHERE project_id = ?' : ''} ORDER BY project_id, domain`, projectId ? [projectId] : []);
  const out = [];
  for (const w of watch) out.push({ projectId: w.project_id, ...(await diffDomain(w.project_id, w.domain, { fetch })) });
  return out;
}

registerJob('competitor_sitemaps', async (job) => {
  const p = job.payload || {};
  const result = await runSitemapDiff({ projectId: p.projectId || null });
  const summary = { domains: result.length, newUrls: result.reduce((n, r) => n + r.newUrls, 0), errors: result.filter((r) => r.error).length, at: new Date().toISOString() };
  if (p.once) return { done: true, result: summary };
  return { done: false, payload: { ...p, last: summary }, next: nextWeekly() };
});

export async function ensureCompetitorSitemaps() {
  const existing = await one('SELECT id FROM jobs WHERE type = "competitor_sitemaps" AND state IN ("queued","running") AND JSON_EXTRACT(payload, "$.key") = "competitor-sitemaps" LIMIT 1');
  if (existing) return existing.id;
  return enqueue('competitor_sitemaps', { key: 'competitor-sitemaps' }, { runAfter: nextWeekly(), dedupe: true });
}
