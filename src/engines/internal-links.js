// Internal links per page, anchor-text table (BQ-35) and internal-link opportunities (BQ-09), from one Site Audit
// crawl: crawl_pages + crawl_links (anchor stored since migration 125) + the project's latest rank runs. Pure
// functions, no I/O, $0.
import { isGotoUrl } from '../data/goto-links.js';

const GENERIC = new Set(['click here', 'here', 'read more', 'more', 'learn more', 'this', 'link', 'website', 'page', 'details', 'view', 'see more', 'continue', 'go', 'info', 'more info']);

// Same page whatever the spelling: no fragment, no trailing slash, host without www, http and https as one.
export function pageKey(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    const host = x.hostname.toLowerCase().replace(/^www\./, '');
    const path = (x.pathname || '/').replace(/\/+$/, '') || '/';
    return `${host}${path}${x.search}`;
  } catch { return null; }
}

// Per crawled 2xx page: distinct internal pages it links to, distinct internal pages linking to it, external links.
export function linksPerPage(pages, links) {
  const out = new Map();
  const ok = (pages || []).filter((p) => p.status == null || (p.status >= 200 && p.status < 300));
  for (const p of ok) { const k = pageKey(p.finalUrl || p.url); if (k && !out.has(k)) out.set(k, { url: p.finalUrl || p.url, title: p.title || '', outInternal: new Set(), inInternal: new Set(), external: 0 }); }
  for (const l of links || []) {
    const from = pageKey(l.from_url);
    const to = pageKey(l.to_url);
    if (!from || !to) continue;
    const src = out.get(from);
    if (Number(l.internal)) {
      if (from === to) continue;
      if (src) src.outInternal.add(to);
      const dst = out.get(to);
      if (dst) dst.inInternal.add(from);
    } else if (src) src.external++;
  }
  return [...out.values()].map((r) => ({ url: r.url, title: r.title, outgoing: r.outInternal.size, incoming: r.inInternal.size, external: r.external, flag: r.inInternal.size === 0 ? 'orphan (no internal links in)' : r.inInternal.size === 1 ? 'one link in' : '' }))
    .sort((a, b) => a.incoming - b.incoming || b.outgoing - a.outgoing || a.url.localeCompare(b.url));
}

// Anchor text of internal links: how often each is used, how many pages use it, how many targets it points at.
export function anchorTable(links) {
  const by = new Map();
  let missing = 0;
  for (const l of links || []) {
    if (!Number(l.internal)) continue;
    const a = String(l.anchor ?? '').replace(/\s+/g, ' ').trim();
    if (l.anchor == null) { missing++; continue; }
    const key = a.toLowerCase() || '(empty)';
    const row = by.get(key) || { anchor: a || '(empty: image or icon link)', links: 0, pages: new Set(), targets: new Set(), example: null };
    row.links++;
    row.pages.add(pageKey(l.from_url));
    row.targets.add(pageKey(l.to_url));
    if (!row.example) row.example = l.to_url;
    by.set(key, row);
  }
  const rows = [...by.entries()].map(([key, r]) => ({ anchor: r.anchor, links: r.links, pages: r.pages.size, targets: r.targets.size, example: r.example, flag: key === '(empty)' ? 'no text' : GENERIC.has(key) ? 'generic' : r.targets.size > 1 ? 'same words, several targets' : '' }))
    .sort((a, b) => b.links - a.links || a.anchor.localeCompare(b.anchor));
  return { rows, missing };
}

// BQ-09: a page whose title, H1 or meta description names a tracked keyword that ANOTHER page ranks for, and that does
// not link to that ranking page yet, should link to it with the keyword as anchor. rankings: [{ keyword, url, position }].
export function linkOpportunities(pages, links, rankings, { limit = 200 } = {}) {
  const linked = new Set((links || []).filter((l) => Number(l.internal)).map((l) => `${pageKey(l.from_url)}>${pageKey(l.to_url)}`));
  const out = [];
  // D-473: a Google goto link stored as the ranking url is not a page of ours to link to.
  const ranked = (rankings || []).filter((r) => r.url && r.keyword && r.position != null && !isGotoUrl(r.url));
  const ok = (pages || []).filter((p) => p.status == null || (p.status >= 200 && p.status < 300));
  for (const r of ranked) {
    const kw = String(r.keyword).toLowerCase().trim();
    if (kw.length < 4) continue;
    const target = pageKey(r.url);
    for (const p of ok) {
      const from = pageKey(p.finalUrl || p.url);
      if (!from || from === target) continue;
      const where = [['title', p.title], ['H1', p.h1], ['meta description', p.metaDescription]].find(([, v]) => String(v || '').toLowerCase().includes(kw));
      if (!where) continue;
      if (linked.has(`${from}>${target}`)) continue;
      out.push({ from: p.finalUrl || p.url, keyword: r.keyword, mentionedIn: where[0], to: r.url, position: r.position, anchor: r.keyword });
      if (out.length >= limit) return out;
    }
  }
  return out.sort((a, b) => a.position - b.position);
}

// ---- r13-links ----
// Round 13 track 2 (Ahrefs #33/#34/#36/#38/#39): Page explorer + Link explorer filter builder, Structure explorer folder
// tree, per-URL crawl log, External pages, CSS resources and the draft patches (301s + title/meta fixes). Pure
// functions over one stored crawl; no I/O, nothing fetched, $0. The filter builder never builds SQL: fields and
// operators come from the whitelists below and are applied in memory to rows already loaded.

export const MAX_FILTERS = 5;
const NUM_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'];
const TEXT_OPS = ['contains', 'not_contains', 'eq', 'ne', 'starts', 'empty', 'not_empty'];
const BOOL_OPS = ['is'];
export const OP_LABEL = { eq: '=', ne: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', contains: 'contains', not_contains: 'does not contain', starts: 'starts with', empty: 'is empty', not_empty: 'is not empty', is: 'is' };
export const OPS_BY_TYPE = { num: NUM_OPS, text: TEXT_OPS, bool: BOOL_OPS };

const isOk = (p) => p.status != null && p.status >= 200 && p.status < 300 && !p.error;
export function isIndexable(p) {
  if (!isOk(p) || p.noindex) return false;
  if (!p.canonical) return true;
  return pageKey(p.canonical) === pageKey(p.finalUrl || p.url);
}

export const PAGE_FIELDS = {
  url: { label: 'URL', type: 'text', get: (r) => r.url },
  title: { label: 'Title', type: 'text', get: (r) => r.title },
  status: { label: 'HTTP status', type: 'num', get: (r) => r.status },
  depth: { label: 'Depth', type: 'num', get: (r) => r.depth },
  indexable: { label: 'Indexable', type: 'bool', get: (r) => r.indexable },
  noindex: { label: 'Noindex', type: 'bool', get: (r) => r.noindex },
  words: { label: 'Word count', type: 'num', get: (r) => r.words },
  inlinks: { label: 'Internal links in', type: 'num', get: (r) => r.inlinks },
  outlinks: { label: 'Internal links out', type: 'num', get: (r) => r.outlinks },
  external: { label: 'External links out', type: 'num', get: (r) => r.external },
  bytes: { label: 'Bytes', type: 'num', get: (r) => r.bytes },
  ttfb: { label: 'TTFB ms', type: 'num', get: (r) => r.ttfb },
  canonical: { label: 'Canonical', type: 'text', get: (r) => r.canonical },
};
export const LINK_FIELDS = {
  from: { label: 'From page', type: 'text', get: (r) => r.from },
  to: { label: 'To URL', type: 'text', get: (r) => r.to },
  anchor: { label: 'Anchor', type: 'text', get: (r) => r.anchor },
  internal: { label: 'Internal', type: 'bool', get: (r) => r.internal },
  nofollow: { label: 'Nofollow', type: 'bool', get: (r) => r.nofollow },
  target_status: { label: 'Target status', type: 'num', get: (r) => r.targetStatus },
};
export const fieldsFor = (kind) => (kind === 'links' ? LINK_FIELDS : PAGE_FIELDS);

const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
// Reads ?ff=<field>&fo=<op>&fv=<value> (repeated, up to MAX_FILTERS) into checked filters.
// Returns { filters: [{ field, op, value }], errors: [text] }. Anything not on the whitelist is an error, never a query.
export function parseFilters(query, kind) {
  const fields = fieldsFor(kind);
  const ff = arr(query?.ff); const fo = arr(query?.fo); const fv = arr(query?.fv);
  const filters = []; const errors = [];
  const n = Math.max(ff.length, fo.length);
  if (n > MAX_FILTERS) errors.push(`At most ${MAX_FILTERS} conditions.`);
  for (let i = 0; i < Math.min(n, MAX_FILTERS); i++) {
    const field = String(ff[i] ?? '').trim(); const op = String(fo[i] ?? '').trim(); const raw = String(fv[i] ?? '').trim();
    if (!field && !op && !raw) continue;
    const def = Object.prototype.hasOwnProperty.call(fields, field) ? fields[field] : null;
    if (!def) { errors.push(`Unknown field "${field.slice(0, 40)}".`); continue; }
    if (!OPS_BY_TYPE[def.type].includes(op)) { errors.push(`Operator "${op.slice(0, 20)}" does not apply to ${def.label}.`); continue; }
    let value = raw.slice(0, 200);
    if (def.type === 'num') { if (!/^-?\d+(\.\d+)?$/.test(raw)) { errors.push(`${def.label} needs a number.`); continue; } value = Number(raw); }
    if (def.type === 'bool') { if (!/^(yes|no|true|false|1|0)$/i.test(raw)) { errors.push(`${def.label} is yes or no.`); continue; } value = /^(yes|true|1)$/i.test(raw); }
    filters.push({ field, op, value });
  }
  return { filters, errors };
}
export function validFilterList(list, kind) {
  const q = { ff: [], fo: [], fv: [] };
  for (const f of Array.isArray(list) ? list : []) { q.ff.push(f?.field); q.fo.push(f?.op); q.fv.push(typeof f?.value === 'boolean' ? (f.value ? 'yes' : 'no') : f?.value); }
  return parseFilters(q, kind);
}
function test1(v, op, want) {
  if (op === 'is') return !!v === want;
  if (NUM_OPS.includes(op) && typeof want === 'number') {
    if (v == null || Number.isNaN(Number(v))) return op === 'ne';
    const x = Number(v);
    return op === 'eq' ? x === want : op === 'ne' ? x !== want : op === 'gt' ? x > want : op === 'gte' ? x >= want : op === 'lt' ? x < want : x <= want;
  }
  const s = String(v ?? '').toLowerCase(); const w = String(want ?? '').toLowerCase();
  switch (op) {
    case 'contains': return s.includes(w);
    case 'not_contains': return !s.includes(w);
    case 'eq': return s === w;
    case 'ne': return s !== w;
    case 'starts': return s.startsWith(w);
    case 'empty': return !s;
    case 'not_empty': return !!s;
    default: return false;
  }
}
export function applyFilters(rows, filters, kind) {
  const fields = fieldsFor(kind);
  if (!filters.length) return rows;
  return rows.filter((r) => filters.every((f) => test1(fields[f.field].get(r), f.op, f.value)));
}
export const describeFilters = (filters, kind) => filters.map((f) => `${fieldsFor(kind)[f.field].label} ${OP_LABEL[f.op]}${['empty', 'not_empty'].includes(f.op) ? '' : ` ${typeof f.value === 'boolean' ? (f.value ? 'yes' : 'no') : f.value}`}`).join(' AND ');

// Page explorer rows: every crawled URL with its link counts.
export function explorerPages(pages, links) {
  const per = new Map(linksPerPage(pages, links).map((r) => [pageKey(r.url), r]));
  return (pages || []).map((p) => {
    const lp = per.get(pageKey(p.finalUrl || p.url));
    return { url: p.url, title: p.title || '', status: p.status, depth: p.depth, indexable: isIndexable(p), noindex: !!p.noindex, words: p.wordCount, inlinks: lp ? lp.incoming : 0, outlinks: lp ? lp.outgoing : 0, external: lp ? lp.external : 0, bytes: p.bytes, ttfb: p.ttfbMs, canonical: p.canonical || '' };
  });
}
// Link explorer rows: every stored link with the target's crawl status when the target was crawled.
export function explorerLinks(pages, links) {
  const status = new Map();
  for (const p of pages || []) { const k = pageKey(p.url); if (k && !status.has(k)) status.set(k, p.status); }
  return (links || []).map((l) => ({ from: l.from_url, to: l.to_url, anchor: l.anchor || '', internal: !!Number(l.internal), nofollow: l.nofollow == null ? false : !!Number(l.nofollow), targetStatus: Number(l.internal) ? (status.get(pageKey(l.to_url)) ?? null) : null }));
}

// Structure explorer: folder tree from URL paths (up to 3 levels), per folder: pages, 2xx pages, issues, internal links in.
export function folderOf(u, level) {
  try { const segs = new URL(u).pathname.split('/').filter(Boolean); const dirs = segs.length && !/\/$/.test(new URL(u).pathname) ? segs.slice(0, -1) : segs; return `/${dirs.slice(0, level).join('/')}${dirs.slice(0, level).length ? '/' : ''}`; } catch { return null; }
}
export function folderTree(pages, links, issues = [], { maxLevel = 3 } = {}) {
  const per = new Map(linksPerPage(pages, links).map((r) => [pageKey(r.url), r]));
  const issuesBy = new Map();
  for (const i of issues || []) { const k = pageKey(i.url); issuesBy.set(k, (issuesBy.get(k) || 0) + 1); }
  const by = new Map();
  for (const p of pages || []) {
    const k = pageKey(p.finalUrl || p.url);
    for (let lvl = 0; lvl <= maxLevel; lvl++) {
      const f = folderOf(p.url, lvl);
      if (f == null) continue;
      const depth = f === '/' ? 0 : f.split('/').filter(Boolean).length;
      if (depth !== lvl) continue;
      const cur = by.get(f) || { folder: f, level: depth, pages: 0, ok: 0, issues: 0, linksIn: 0 };
      cur.pages++;
      if (isOk(p)) cur.ok++;
      cur.issues += issuesBy.get(pageKey(p.url)) || 0;
      cur.linksIn += per.get(k)?.incoming || 0;
      by.set(f, cur);
    }
  }
  return [...by.values()].sort((a, b) => a.folder.localeCompare(b.folder)).map((r) => ({ ...r, tree: `${'· '.repeat(r.level)}${r.folder}` }));
}

// Per-URL crawl log: fetched pages (time, status, bytes, redirect chain, robots rule) plus the URLs robots.txt blocked.
export function crawlLogRows(pages, blocked = []) {
  const chainText = (c) => (Array.isArray(c) && c.length ? c.map((h) => `${h.status} → ${h.to || '?'}`).join(' · ') : '');
  const fetched = (pages || []).map((p) => ({ at: p.fetchedAt ? new Date(p.fetchedAt).toISOString().replace('T', ' ').slice(0, 19) : null, url: p.url, decision: p.error ? `fetched, failed: ${p.error}` : 'fetched', status: p.status, ms: p.loadMs, ttfb: p.ttfbMs, bytes: p.bytes, redirects: chainText(p.redirectChain), robots: p.robotsRule || 'allowed (rule not recorded for crawls before round 13)', foundOn: '' }));
  const skipped = (blocked || []).map((b) => ({ at: b.noted_at ? new Date(b.noted_at).toISOString().replace('T', ' ').slice(0, 19) : null, url: b.url, decision: 'not fetched: blocked by robots.txt', status: null, ms: null, ttfb: null, bytes: null, redirects: '', robots: b.rule || 'Disallow', foundOn: b.found_on || (b.via === 'sitemap' ? 'sitemap.xml' : '') }));
  return [...fetched, ...skipped].sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
}

// External pages: every outbound URL the crawl saw, with how many pages link to it and how many of those are nofollow.
export function externalPages(links) {
  const by = new Map();
  for (const l of links || []) {
    if (Number(l.internal)) continue;
    const cur = by.get(l.to_url) || { url: l.to_url, domain: (() => { try { return new URL(l.to_url).hostname.replace(/^www\./, ''); } catch { return ''; } })(), from: new Set(), nofollow: 0, anchors: new Set() };
    cur.from.add(l.from_url);
    if (Number(l.nofollow)) cur.nofollow++;
    if (l.anchor && cur.anchors.size < 3) cur.anchors.add(String(l.anchor).slice(0, 60));
    by.set(l.to_url, cur);
  }
  return [...by.values()].map((r) => ({ url: r.url, domain: r.domain, pages: r.from.size, nofollow: r.nofollow, anchors: [...r.anchors].join(' · '), example: [...r.from][0] || '' })).sort((a, b) => b.pages - a.pages || a.url.localeCompare(b.url));
}

// CSS resources: each stylesheet URL, how many crawled pages load it, internal or third-party, http on an https page.
export function cssResources(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const cur = by.get(r.resource_url) || { url: r.resource_url, pages: new Set(), internal: !!Number(r.internal), http: false };
    cur.pages.add(r.page_url);
    if (/^http:\/\//i.test(r.resource_url) && /^https:\/\//i.test(r.page_url)) cur.http = true;
    by.set(r.resource_url, cur);
  }
  return [...by.values()].map((r) => ({ url: r.url, pages: r.pages.size, where: r.internal ? 'own site' : 'third party', flag: r.http ? 'http on an https page (mixed content)' : '', example: [...r.pages][0] || '' })).sort((a, b) => b.pages - a.pages || a.url.localeCompare(b.url));
}

// Draft patches (Ahrefs #38). Redirects: one row per dead path (crawl 4xx/5xx and broken backlink targets), with the
// suggested live page; exported as an nginx snippet and as a WordPress Redirection import CSV. Meta fixes: indexable
// pages with a missing, short, long or duplicate title or meta description. Nothing is applied anywhere.
export const TITLE_MIN = 30; export const TITLE_MAX = 60; export const META_MIN = 70; export const META_MAX = 160;
export function metaFixRows(pages) {
  const ok = (pages || []).filter(isIndexable);
  const count = (key) => { const m = new Map(); for (const p of ok) { const v = String(p[key] || '').trim().toLowerCase(); if (v) m.set(v, (m.get(v) || 0) + 1); } return m; };
  const titles = count('title'); const metas = count('metaDescription');
  const out = [];
  for (const p of ok) {
    const t = String(p.title || '').trim(); const m = String(p.metaDescription || '').trim();
    if (!t) out.push({ url: p.url, field: 'title', issue: 'missing', current: '', length: 0, fix: `Write a unique title of ${TITLE_MIN}-${TITLE_MAX} characters that names the page topic first.` });
    else if (titles.get(t.toLowerCase()) > 1) out.push({ url: p.url, field: 'title', issue: `duplicate (${titles.get(t.toLowerCase())} pages)`, current: t, length: t.length, fix: 'Make this title unique to the page (add the service, place or topic it covers).' });
    else if (t.length > TITLE_MAX) out.push({ url: p.url, field: 'title', issue: 'too long', current: t, length: t.length, fix: `Trim to ${TITLE_MAX} characters or fewer so it is not cut off in results.` });
    else if (t.length < TITLE_MIN) out.push({ url: p.url, field: 'title', issue: 'too short', current: t, length: t.length, fix: `Extend to ${TITLE_MIN}-${TITLE_MAX} characters with the main topic and location.` });
    if (!m) out.push({ url: p.url, field: 'meta description', issue: 'missing', current: '', length: 0, fix: `Write a ${META_MIN}-${META_MAX} character summary that says what the page offers.` });
    else if (metas.get(m.toLowerCase()) > 1) out.push({ url: p.url, field: 'meta description', issue: `duplicate (${metas.get(m.toLowerCase())} pages)`, current: m, length: m.length, fix: 'Rewrite so each page has its own description.' });
    else if (m.length > META_MAX) out.push({ url: p.url, field: 'meta description', issue: 'too long', current: m, length: m.length, fix: `Trim to ${META_MAX} characters or fewer.` });
    else if (m.length < META_MIN) out.push({ url: p.url, field: 'meta description', issue: 'too short', current: m, length: m.length, fix: `Extend to ${META_MIN}-${META_MAX} characters.` });
  }
  return out;
}
// redirect rows -> the two export shapes. Paths are URL pathnames (already percent-encoded), so no quoting is needed.
const safePath = (p) => (/^\/[^\s;{}"'`\\]*$/.test(String(p || '')) ? p : null);
export function nginxLines(rows) {
  return rows.filter((r) => safePath(r.from) && safePath(r.to) && r.from !== r.to).map((r) => ({ line: `location = ${r.from} { return 301 ${r.to}; }`, from: r.from, to: r.to }));
}
export function redirectionCsvRows(rows) {
  return rows.filter((r) => safePath(r.from) && safePath(r.to) && r.from !== r.to).map((r) => ({ source: r.from, target: r.to, regex: 0, code: 301 }));
}
// ---- end r13-links ----
