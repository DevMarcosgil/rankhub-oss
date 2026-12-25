// BQ-10: broken backlinks reclaim list. Backlinks whose target on OUR site answers 4xx/5xx (DataForSEO is_broken /
// url_to_status_code, or our own Site Audit crawl saw that URL fail) are links we already earned and are losing.
// Each broken target gets a 301 suggestion: the live page from the latest crawl whose path shares the most words
// with the dead one (home page when nothing matches). Pure functions; the tool reads cached lists and the crawl ($0).

const pathOf = (u) => { try { const x = new URL(u); return (x.pathname || '/').replace(/\/+$/, '') || '/'; } catch { return null; } };
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const words = (p) => String(p || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !/^\d+$/.test(w) && !['html', 'htm', 'php', 'aspx', 'index', 'www'].includes(w));

// Best live replacement for a dead path: highest Jaccard word overlap, then the shorter path; '/' when nothing shares a word.
export function suggestRedirect(deadPath, livePaths) {
  const dw = new Set(words(deadPath));
  let best = null; let bestScore = 0;
  for (const p of livePaths || []) {
    if (!p || p === deadPath) continue;
    const lw = new Set(words(p));
    if (!lw.size || !dw.size) continue;
    const inter = [...dw].filter((w) => lw.has(w)).length;
    const score = inter / (dw.size + lw.size - inter);
    if (score > bestScore || (score === bestScore && score > 0 && best && p.length < best.length)) { best = p; bestScore = score; }
  }
  return best && bestScore > 0 ? { path: best, score: Math.round(bestScore * 100) / 100, why: 'shares the most words with the dead URL' } : { path: '/', score: 0, why: 'no live page shares a word with it; the home page keeps the link equity' };
}

// items: DataForSEO backlink items (any mode). crawl: { dead: Map(path -> status), live: [paths] } for the domain.
// Returns one row per dead target: { target, path, status, links, domains, sources, anchors, suggestion, rule }.
export function reclaimRows(domain, items, crawl = { dead: new Map(), live: [] }) {
  const own = String(domain || '').toLowerCase().replace(/^www\./, '');
  const by = new Map();
  for (const b of items || []) {
    if (!b || !b.url_to) continue;
    const h = hostOf(b.url_to);
    if (h !== own && !h.endsWith(`.${own}`)) continue;
    const path = pathOf(b.url_to);
    if (!path) continue;
    const status = Number(b.url_to_status_code) || crawl.dead?.get(path) || (b.is_broken ? 404 : 0);
    const broken = b.is_broken === true || status >= 400;
    if (!broken) continue;
    const row = by.get(path) || { target: b.url_to, path, status: status || null, links: 0, domains: new Set(), sources: [], anchors: new Set() };
    row.links++;
    if (b.domain_from) row.domains.add(String(b.domain_from).toLowerCase());
    if (b.url_from && row.sources.length < 3 && !row.sources.includes(b.url_from)) row.sources.push(b.url_from);
    if (b.anchor) row.anchors.add(String(b.anchor).slice(0, 80));
    if (!row.status && status) row.status = status;
    by.set(path, row);
  }
  return [...by.values()].map((r) => {
    const s = suggestRedirect(r.path, crawl.live);
    return { target: r.target, path: r.path, status: r.status, links: r.links, domains: r.domains.size, sources: r.sources.join(' · '), anchors: [...r.anchors].slice(0, 3).join(' · '), suggestion: s.path, why: s.why, rule: `Redirect 301 ${r.path} ${s.path}` };
  }).sort((a, b) => b.domains - a.domains || b.links - a.links);
}

// ---- r13-links ----
// Item 7 (Ahrefs #38, patches as drafts): the redirect rows behind the nginx / Redirection exports. Sources, all $0:
//   the latest crawl (our 4xx/5xx URLs and the live pages used for suggestions), every cached DataForSEO backlinks list
//   for the domain (read from api_cache, never bought), and the first-party imports (Search Console / Bing target URLs).
// One row per dead path: { from, to, status, why, domains, links, source }.
import { q as dbq } from '../db.js';

export async function cachedBacklinkItems(domain, { endpoint = 'backlinks/backlinks/live', maxRows = 30 } = {}) {
  const own = String(domain || '').toLowerCase().replace(/^www\./, '');
  if (!own) return [];
  const rows = await dbq('SELECT params, response, fetched_at, ttl_days FROM api_cache WHERE endpoint IN (?, ?) ORDER BY fetched_at DESC LIMIT ?', [endpoint, `${endpoint}#sandbox`, maxRows]).catch(() => []);
  const out = [];
  for (const r of rows) {
    let p = r.params;
    try { if (typeof p === 'string') p = JSON.parse(p); } catch { p = null; }
    const t = Array.isArray(p) ? p[0] : p;
    if (!t || String(t.target || '').toLowerCase().replace(/^www\./, '') !== own) continue;
    try { const raw = JSON.parse(r.response); for (const task of raw?.tasks || []) for (const res of task?.result || []) out.push(...(res?.items || [])); } catch { /* skip a broken cache row */ }
  }
  return out;
}

export function patchRedirectRows(domain, { crawl = { dead: new Map(), live: [] }, backlinkItems = [], imported = [] } = {}) {
  const own = String(domain || '').toLowerCase().replace(/^www\./, '');
  const items = [...(backlinkItems || []).map((b) => ({ ...b, _src: 'backlinks' })), ...(imported || []).filter((r) => r.targetUrl).map((r) => ({ url_from: r.linkingUrl, domain_from: r.linkingDomain, url_to: r.targetUrl, anchor: r.anchor, _src: r.source }))];
  const byPath = new Map();
  for (const row of reclaimRows(own, items, crawl)) byPath.set(row.path, { from: row.path, to: row.suggestion, status: row.status, why: row.why, domains: row.domains, links: row.links, source: 'broken backlink target' });
  for (const [path, status] of crawl.dead || []) {
    if (byPath.has(path)) { byPath.get(path).source = 'broken backlink target + crawl'; continue; }
    const s = suggestRedirect(path, crawl.live);
    byPath.set(path, { from: path, to: s.path, status, why: s.why, domains: 0, links: 0, source: 'crawl (no known backlinks)' });
  }
  return [...byPath.values()].filter((r) => r.from && r.to && r.from !== r.to).sort((a, b) => b.domains - a.domains || b.links - a.links || a.from.localeCompare(b.from));
}
// ---- end r13-links ----
