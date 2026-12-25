import { priceHint, priceText, showPrices } from '../simple/prices.js';
// SEO links lane (phase G, lane C): Backlink Analytics (tabs + widgets + verdict + compare),
// Referring Domains (status / follow filters, search, source chips), Backlink Audit (whitelist,
// disavow list + export, new-toxic monitor) and Backlink Gap. Supersedes the phase B handlers
// of the same keys in seo.js (registered later, so these win).
//
// Cost policy (same as seo.js): a page's PRIMARY call runs whenever its input is present
// (backlinks/summary for Backlink Analytics; the list itself for Referring Domains and Backlink
// Audit); every secondary or filtered call runs only on input.run and is otherwise PEEKED from
// the 7-day cache at $0. Bulk and Compare are metered: priced first, run only on Run.
// Field names come from the DataForSEO doc mirror (reference/dataforseo/pages/v3__backlinks__*).
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { cacheKey, extractResult, DataForSeoError } from '../data/dataforseo.js';
import { LANGUAGE } from '../data/locations.js';
import * as authorityEngine from '../engines/authority.js';
import * as bridge from '../data/bridge.js';
import { reclaimRows } from '../backlinks/reclaim.js';
import { cleanDomain, labsLocation } from './seo.js';
// ---- r13-links ----
import * as gscImport from '../backlinks/gsc-import.js';
import * as bingWmt from '../backlinks/bing-wmt.js';
import { calendarGrid } from '../backlinks/monitor.js';
import { pageOf, pagedTask, buildPager, quoteUsd } from '../engines/paging.js';
import { historyRows, historySummary, sinceFor, LOSS_SHARE, LOSS_MIN_LINKS } from '../backlinks/history.js';
// ---- end r13-links ----

const BL_TTL = 7;
const LABS_TTL = 7;

const E = {
  rankOverview: 'dataforseo_labs/google/domain_rank_overview/live',
  blSummary: 'backlinks/summary/live',
  blList: 'backlinks/backlinks/live',
  blDomains: 'backlinks/referring_domains/live',
  blNetworks: 'backlinks/referring_networks/live',
  blAnchors: 'backlinks/anchors/live',
  blPages: 'backlinks/domain_pages/live',
  blIntersection: 'backlinks/domain_intersection/live',
  blBulkRanks: 'backlinks/bulk_ranks/live',
  blBulkBacklinks: 'backlinks/bulk_backlinks/live',
  blBulkRefDomains: 'backlinks/bulk_referring_domains/live',
  blNewLost: 'backlinks/timeseries_new_lost_summary/live',
  blHistory: 'backlinks/history/live',
};

// ---------- helpers (copied from seo.js, which does not export them) ----------
// allowStale: also return a row past its TTL, as call() does for a page opened without Run (cacheOnly).
async function peek(endpoint, task, { allowStale = false } = {}) {
  const key = cacheKey(endpoint + (config.dataforseo.sandbox ? '#sandbox' : ''), task);
  const hit = await one('SELECT response, fetched_at, ttl_days FROM api_cache WHERE cache_key = ?', [key]);
  if (!hit) return null;
  const ageDays = (Date.now() - new Date(hit.fetched_at).getTime()) / 86400000;
  if (ageDays > hit.ttl_days && !allowStale) return null;
  const raw = JSON.parse(hit.response);
  return { result: extractResult(raw), cost: 0, cached: true, stale: ageDays > hit.ttl_days, fetchedAt: new Date(hit.fetched_at), task, raw, peeked: true };
}
async function pull(dfs, endpoint, task, { ttlDays = BL_TTL, run = true } = {}) {
  if (run) return dfs.call(endpoint, task, { ttlDays });
  return peek(endpoint, task);
}
const first = (r) => r?.result?.[0] || null;
const items = (r) => first(r)?.items || [];
const r0 = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v)));
const r2 = (v) => (v == null || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const pct = (num, den) => (den ? Math.round((num / den) * 1000) / 10 : null);
const day = (d) => new Date(d).toISOString().slice(0, 10);
const monthsAgo = (n) => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() - n, 1); return day(d); };
const daysAgo = (n) => day(Date.now() - n * 86400000);
const avg = (arr) => { const a = arr.filter((v) => v != null && !Number.isNaN(v)); return a.length ? a.reduce((n, v) => n + v, 0) / a.length : null; };
const fmtN = (n) => (n == null ? '?' : Number(n).toLocaleString('en-US'));
const RUN_NOTE = 'Press Run to fetch this block (it costs a paid call). Anything fetched in the last 7 days shows here at no cost.';

// Row paging (spec row 12): the pager block for a list table. Each page is its own paid call; a cached page is free.
async function pagerFor({ req, basePath, endpoint, baseTask, page, size, res }) {
  const total = first(res)?.total_count ?? null;
  const shown = items(res).length;
  const more = total != null ? page * size < total : shown >= size;
  const nextCached = more ? !!(await peek(endpoint, pagedTask(baseTask, page + 1, size)).catch(() => null)) : false;
  return buildPager({ basePath, query: req?.query, page, size, shown, total, endpoint, nextCached, auth: req?.auth });
}

function sourceOf(name, calls, extraNames = []) {
  const done = calls.filter(Boolean);
  return {
    name: [name, ...extraNames].join(' + '),
    fetchedAt: done.length ? new Date(Math.max(...done.map((c) => new Date(c.fetchedAt).getTime()))) : new Date(),
    cost: r2(done.reduce((n, c) => n + (Number(c.cost) || 0), 0)) ?? 0,
    cached: done.length > 0 && done.every((c) => c.cached),
  };
}

function guard(fn) {
  return async (ctx) => {
    try {
      const vm = await fn(ctx);
      if (vm && !vm.computed) vm.computed = 'No data call was made for this state. Figures on this page come only from provider responses or RankHub tables; nothing is estimated locally.';
      return vm;
    } catch (e) {
      if (e instanceof DataForSeoError || e?.code === 'needs_credentials' || e?.code === 'cap_reached') {
        if (e.code === 'needs_credentials') {
          return { state: 'needs', message: 'This page is fed by DataForSEO and no credentials are configured.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD', how: 'Set both in the environment and restart the app. Nothing on this page is estimated locally.' }, computed: 'No call was made. Figures appear only after a real DataForSEO response; none are invented.' };
        }
        if (e.code === 'needs_run') return { state: 'empty', message: e.message, computed: 'Nothing was fetched: this page was opened without Run, so it reads the cache only (D-402). Press Run to buy the call; the price is in the message.' };
        if (e.code === 'cap_reached') return { state: 'error', message: e.message, actions: [{ label: 'Plan & usage', href: '/settings/plan' }] };
        return { state: 'error', message: `DataForSEO: ${e.message}` };
      }
      throw e;
    }
  };
}

// ---- r13-links ----
// Item 1: first-party links (Search Console Links export, Bing Webmaster Tools) for OUR project domains, merged into
// Backlinks, Referring Domains and Backlink Audit beside DataForSEO. Deduped by linking URL (a site-only row by its root
// domain, dropped once a page of that domain is listed). A Source filter (?src=all|dataforseo|gsc|bing) narrows each table.
// Reading imports is a DB read ($0); importing is a POST action; Bing is called only on its own POST and only with a key.
export const LINK_SOURCES = ['all', 'dataforseo', 'gsc', 'bing'];
export const SOURCE_LABEL = { dataforseo: 'DataForSEO', gsc: 'Search Console', bing: 'Bing Webmaster' };
const needsish = (e) => !!e && (e.code === 'needs_run' || e.code === 'needs_credentials');
export function sourceFilter(req) { const s = String(req?.query?.src || 'all'); return LINK_SOURCES.includes(s) ? s : 'all'; }
export function ownProjectFor({ project, projects } = {}, domain) {
  const d = cleanDomain(domain);
  if (!d) return null;
  return [project, ...(projects || [])].filter(Boolean).find((p) => cleanDomain(p.domain) === d) || null;
}
async function importsFor(ctx, domain) {
  const p = ownProjectFor(ctx, domain);
  if (!p || ctx?.workspace?.id == null) return { project: p, rows: [] };
  return { project: p, rows: await gscImport.importedRows(ctx.workspace.id, p.id).catch(() => []) };
}
export function linkKey(u) {
  try { const x = new URL(u); x.hash = ''; const host = x.hostname.toLowerCase().replace(/^www\./, ''); const path = (x.pathname || '/').replace(/\/+$/, '') || '/'; return `${host}${path}${x.search}`; } catch { return String(u || '').toLowerCase(); }
}
// An imported row as a DataForSEO-shaped backlink item, so the shared verdicts and the reclaim list read it unchanged.
export function importItem(r) {
  return { url_from: r.linkingUrl || null, domain_from: r.linkingDomain, url_to: r.targetUrl || null, anchor: r.anchor || null, last_seen: r.lastCrawled || null, first_seen: null, dofollow: null, _source: r.source, _kind: r.kind };
}
export function mergeLinkItems(dfsItems, imported) {
  const by = new Map(); const order = [];
  const add = (it, src) => {
    const key = it.url_from ? `u:${linkKey(it.url_from)}` : `d:${bridge.rootDomain(it.domain_from)}`;
    const cur = by.get(key);
    if (cur) { if (!cur._sources.includes(src)) cur._sources.push(src); for (const k of ['url_to', 'anchor', 'last_seen']) if (cur[k] == null && it[k] != null) cur[k] = it[k]; return; }
    const v = { ...it, _sources: [src] }; by.set(key, v); order.push(v);
  };
  for (const b of dfsItems || []) add(b, 'dataforseo');
  for (const r of imported || []) if (r.kind === 'link') add(importItem(r), r.source);
  const pageRoots = new Set(order.filter((x) => x.url_from).map((x) => bridge.rootDomain(x.domain_from)));
  for (const r of imported || []) if (r.kind !== 'link' && !pageRoots.has(r.rootDomain)) add(importItem(r), r.source);
  return order;
}
export const sourcesText = (arr) => (arr || []).map((s) => SOURCE_LABEL[s] || s).join(', ');
export const matchesSource = (arr, src) => src === 'all' || (arr || []).includes(src);
// Imported rows folded per linking root domain (Referring Domains rows).
export function importedDomains(imported) {
  const by = new Map();
  for (const r of imported || []) {
    const cur = by.get(r.rootDomain) || { domain: r.rootDomain, backlinks: 0, lastSeen: null, sources: [], tld: r.rootDomain.split('.').pop() };
    cur.backlinks += r.kind === 'link' ? 1 : (r.links || 1);
    if (r.lastCrawled && (!cur.lastSeen || r.lastCrawled > cur.lastSeen)) cur.lastSeen = r.lastCrawled;
    if (!cur.sources.includes(r.source)) cur.sources.push(r.source);
    by.set(r.rootDomain, cur);
  }
  return [...by.values()];
}

// POST actions shared by Backlink Audit and Backlinks: gsc_import (CSV text, or a base64 file the page's script read),
// bing_import, gsc_clear, bing_clear. Returns { message, error } or null when no import action was asked for.
export const IMPORT_ACTIONS = ['gsc_import', 'bing_import', 'gsc_clear', 'bing_clear'];
export async function importAction({ req, workspace, project, projects, user }, domain) {
  const action = String(req?.query?.action || '');
  if (!IMPORT_ACTIONS.includes(action) || req?.method !== 'POST') return null;
  const body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
  // the upload never travels on into page links (tabs, CSV, API panel are built from req.query)
  for (const k of ['gsc_b64', 'gsc_text', 'gsc_filename', 'action']) { if (req.query) delete req.query[k]; }
  const p = ownProjectFor({ project, projects }, domain);
  if (!p) return { error: true, message: 'Imports are for your own project domains only. Enter the domain of one of your projects.' };
  if (action === 'gsc_clear' || action === 'bing_clear') {
    const n = await gscImport.clearImports(workspace.id, p.id, action === 'gsc_clear' ? 'gsc' : 'bing');
    return { message: `Removed ${n} imported ${action === 'gsc_clear' ? 'Search Console' : 'Bing'} row(s) for ${p.domain}.` };
  }
  if (action === 'bing_import') {
    if (!bingWmt.configured()) return { error: true, message: 'Bing Webmaster Tools is not configured (BING_WEBMASTER_API_KEY is not set). Nothing was requested.' };
    try {
      const got = await bingWmt.bingLinks(p.domain);
      if (!got.rows.length) return { message: `Bing Webmaster answered (${got.calls} call(s), ${got.site}) with no inbound links for ${p.domain}.` };
      const s = await gscImport.storeImport({ workspaceId: workspace.id, projectId: p.id, domain: p.domain, source: 'bing', filename: `bing ${got.site}`, rows: got.rows, read: got.rows.length, userId: user?.id || null });
      return { message: `Imported ${s.stored} linking page(s) from Bing Webmaster Tools (${got.calls} free API call(s) to ${got.site}).` };
    } catch (e) { return { error: true, message: `Bing import failed: ${e.message}` }; }
  }
  // gsc_import
  const b64 = typeof body.gsc_b64 === 'string' ? body.gsc_b64.trim() : '';
  const text = typeof body.gsc_text === 'string' ? body.gsc_text : '';
  const filename = String(body.gsc_filename || '').replace(/[^\w .()-]/g, '').slice(0, 120) || null;
  let buffer = null;
  if (b64) {
    if (b64.length > Math.ceil(gscImport.MAX_UPLOAD_BYTES * 4 / 3) + 8) return { error: true, message: `Import refused: the upload is larger than ${gscImport.MAX_UPLOAD_BYTES / 1e6} MB.` };
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) return { error: true, message: 'Import refused: the file could not be read (bad encoding).' };
    buffer = Buffer.from(b64, 'base64');
  }
  const parsed = gscImport.parseUpload({ filename, text: buffer ? null : text, buffer }, { own: p.domain });
  if (!parsed.ok) return { error: true, message: `Import refused: ${parsed.error}` };
  const s = await gscImport.storeImport({ workspaceId: workspace.id, projectId: p.id, domain: p.domain, source: 'gsc', filename, files: parsed.files, rows: parsed.rows, read: parsed.read, skipped: parsed.skipped, userId: user?.id || null });
  return { message: `Imported ${s.stored} Search Console link row(s) for ${p.domain} (${parsed.read} read, ${parsed.skipped} skipped${parsed.files.length > 1 ? `, from ${parsed.files.filter((f) => f.rows).map((f) => f.name).join(', ')}` : ''}).` };
}

// The "First-party links" panel data (view: partial in seo-backlink-audit / seo-backlinks).
export async function firstPartyPanel(ctx, domain) {
  const p = ownProjectFor(ctx, domain);
  if (!p || ctx?.workspace?.id == null) return { own: false, domain: cleanDomain(domain) || null };
  const summary = await gscImport.importSummary(ctx.workspace.id, p.id).catch(() => []);
  const by = Object.fromEntries(summary.map((s) => [s.source, s]));
  return { own: true, domain: p.domain, projectId: p.id, maxMb: gscImport.MAX_UPLOAD_BYTES / 1e6, gsc: by.gsc || null, bing: { configured: bingWmt.configured(), stats: by.bing || null, needs: bingWmt.configured() ? null : bingWmt.notConfigured() } };
}
// ---- end r13-links ----

const BL_BASE = (target, status = 'live') => ({ target, include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: status });
// The Backlink Analytics summary task: exported so the project home card reads the same cache key (no drift).
export const BACKLINKS_SUMMARY_TASK = (domain) => ({ ...BL_BASE(domain), include_indirect_links: false, internal_list_limit: 10 });
const domainLink = (d) => (d ? `/seo/domain-overview?domain=${encodeURIComponent(d)}&run=1` : null);

// Filters: DataForSEO wants one triple, or triples joined by "and".
export function andFilters(list) {
  const f = list.filter(Boolean);
  if (!f.length) return undefined;
  if (f.length === 1) return f[0];
  return f.flatMap((x, i) => (i ? ['and', x] : [x]));
}

// ---------- the network verdict (G26) ----------
// A linking domain is "spam" when its DataForSEO backlink spam score is 50 or more, or its anchor
// reads like an SEO-service pitch. "Suspicious" when MORE than half the sample is spam.
export const SPAM_SCORE_MIN = 50;
export const SEO_SERVICE_ANCHOR = /\b(seo|link[- ]?building|backlinks?|guest[- ]?post(?:ing)?|white[- ]?hat|domain (?:rating|authority)|rank(?:ing)? (?:boost|higher)|boost (?:your )?(?:website|site|rank|traffic)|tiered link)\b/i;
export const VERDICT_MIN_SAMPLE = 5;

export function isSpamLink(x) {
  return (x.spam != null && x.spam >= SPAM_SCORE_MIN) || (!!x.anchor && SEO_SERVICE_ANCHOR.test(x.anchor));
}

export function networkVerdict(sample) {
  const n = sample.length;
  if (n < VERDICT_MIN_SAMPLE) return { label: 'Not enough links', tone: 'muted', why: `Only ${n} linking domains in the sample; a verdict needs at least ${VERDICT_MIN_SAMPLE}.`, spam: 0, n, share: null };
  const spam = sample.filter(isSpamLink).length;
  const share = Math.round((spam / n) * 1000) / 10;
  const why = `${spam} of ${n} linking domains are spam (backlink spam score of ${SPAM_SCORE_MIN}+ or an SEO-service anchor): ${share}%.`;
  if (spam * 2 > n) return { label: 'Suspicious', tone: 'bad', why, spam, n, share };
  if (spam * 4 > n) return { label: 'Mixed', tone: 'warn', why, spam, n, share };
  return { label: 'Natural', tone: 'good', why, spam, n, share };
}

// Three sub-gauges under RankHub Authority. Documented in `computed`.
export function trafficGauge(etv) {
  if (etv == null) return null;
  return Math.max(0, Math.min(100, Math.round((Math.log10(1 + Math.max(0, etv)) / 5) * 100)));
}
export const AUTH_BUCKETS = ['0-10', '11-20', '21-30', '31-40', '41-50', '51-60', '61-70', '71-80', '81-90', '91-100'];
export function bucketAuthority(values) {
  const out = AUTH_BUCKETS.map(() => 0);
  for (const v of values) {
    if (v == null) continue;
    out[v <= 10 ? 0 : Math.min(9, Math.ceil(v / 10) - 1)]++;
  }
  return out;
}

// Referring-domain categories (Semrush: "Categories of referring domains"). Rule-based on the domain name and
// the spam score we already hold, $0; first matching rule wins and the list is the documentation. It is a
// name-shape classification, not a site-content one, so a blog on its own domain lands in "Other".
export const LINK_CATEGORY_RULES = [
  ['SEO / link network', (d, spam) => (spam != null && spam >= SPAM_SCORE_MIN) || /(seo|backlinks?|linkbuild|domainauthority|dofollow|webstats|siteprice|websiteworth|statshow|rankchecker|ranking)/.test(d)],
  ['Government', (d) => /\.(gov|mil)(\.[a-z]{2})?$/.test(d) || /\.(ky|state)\.us$/.test(d)],
  ['Education', (d) => /\.(edu|ac\.[a-z]{2}|edu\.[a-z]{2})$/.test(d)],
  ['Social & video', (d) => /(^|\.)(facebook|fb|twitter|x|linkedin|instagram|pinterest|youtube|youtu|tiktok|reddit|medium|quora|tumblr|vimeo|threads|nextdoor)\.[a-z.]+$/.test(d)],
  ['Directories & citations', (d) => /(^|\.)(yelp|yellowpages|bbb|manta|angi|angieslist|homeadvisor|thumbtack|houzz|mapquest|foursquare|superpages|citysearch|chamberofcommerce|hotfrog|merchantcircle|brownbook|cylex|ezlocal|bizapedia|buildzoom|porch|bark|expertise|threebestrated|birdeye|n49|local)\.[a-z.]+$/.test(d) || /(directory|listing|citations?|business-?finder|yellow)/.test(d)],
  ['Real estate', (d) => /(^|\.)(zillow|realtor|trulia|redfin|homes|movoto|homesnap|kw|kellerwilliams|remax|century21|coldwellbanker|loopnet|crexi|landwatch|land)\.[a-z.]+$/.test(d) || /(realty|realestate|homesforsale|properties)/.test(d)],
  ['News & media', (d) => /(news|times|tribune|herald|journal|gazette|post|daily|chronicle|press|courier|magazine|wkyt|wlky|lex18|kentucky\.com|patch\.com)/.test(d)],
  ['Blogs & publishing', (d) => /(blogspot|wordpress\.com|wixsite|weebly|substack|ghost\.io|blog)/.test(d)],
  ['Other', () => true],
];
export function linkCategory(domain, spam = null) {
  const d = String(domain || '').toLowerCase().replace(/^www\./, '');
  return LINK_CATEGORY_RULES.find(([, f]) => f(d, spam))[0];
}
export function categoryRows(rows) {
  const m = new Map();
  for (const r of rows) {
    const c = linkCategory(r.domain, r.spam);
    const g = m.get(c) || { category: c, domains: 0, examples: [] };
    g.domains++;
    if (g.examples.length < 3) g.examples.push(r.domain);
    m.set(c, g);
  }
  const total = rows.length || 0;
  return [...m.values()].map((g) => ({ ...g, share: total ? Math.round((g.domains / total) * 1000) / 10 : null, examples: g.examples.join(', ') })).sort((a, b) => b.domains - a.domains);
}

const TYPE_LABEL = { anchor: 'text', image: 'image', redirect: 'redirect', canonical: 'canonical', alternate: 'alternate', meta: 'meta', link: 'link' };
function topEntries(obj, n = 8) {
  const e = Object.entries(obj || {}).filter(([k]) => k !== '').sort((a, b) => b[1] - a[1]);
  const head = e.slice(0, n);
  const rest = e.slice(n).reduce((s, x) => s + x[1], 0);
  if (rest) head.push(['other', rest]);
  return head;
}

// Best-effort cache of the merged rows (link_rows), used for merging and monitor diffs.
async function cacheLinkRows(workspaceId, domain, source, rows) {
  const list = rows.filter((r) => r.domain).slice(0, 200);
  if (!list.length || workspaceId == null) return;
  try {
    const vals = list.map((r) => [workspaceId, domain, bridge.rootDomain(r.domain), source, r.authority ?? null, r.spam ?? null, r.firstSeen || null, r.lastSeen || null, r.anchor ? String(r.anchor).slice(0, 255) : null, r.country || null, r.tld ? String(r.tld).slice(0, 24) : null]);
    await q('INSERT INTO link_rows (workspace_id, domain, root_domain, source, authority, spam_score, first_seen, last_seen, anchor_sample, country, tld) VALUES ? ON DUPLICATE KEY UPDATE authority = VALUES(authority), spam_score = VALUES(spam_score), first_seen = VALUES(first_seen), last_seen = VALUES(last_seen), anchor_sample = VALUES(anchor_sample), country = VALUES(country), tld = VALUES(tld), fetched_at = NOW()', [vals]);
  } catch { /* cache is best effort; the page never depends on it */ }
}

const rdRow = (d, oprMap) => {
  const a = bridge.authorityFor(d.domain, d.rank, oprMap);
  return { domain: d.domain, authority: a.value, authoritySource: a.source, spam: d.backlinks_spam_score ?? null, backlinks: d.backlinks ?? null, firstSeen: d.first_seen ? day(d.first_seen) : null, lastSeen: null, anchor: null, country: Object.keys(d.referring_links_countries || {}).filter(Boolean)[0] || null, tld: Object.keys(d.referring_links_tld || {})[0] || null };
};

// BUG-033: per-item view of authorityEngine.domainVerdicts, keyed by root domain, so both pages agree on level + authority.
// `extra` = the other page's cached list for the same target (peeked, $0), so both score the same union of signals.
export const AUDIT_TASK = (domain) => ({ ...BL_BASE(domain), mode: 'as_is', limit: 100, order_by: ['backlink_spam_score,desc', 'rank,asc'] });
export const RD_PRIMARY_TASK = (domain) => ({ ...BL_BASE(domain, 'live'), limit: 100, order_by: ['rank,desc'], internal_list_limit: 3 });
async function sharedVerdicts(list, domainOf, { domain, otherEndpoint, otherTask, extraItems = [] } = {}) {
  // Live defect 2026-10-12: the page's own list is served stale (cacheOnly), so the other list must be too, or the
  // two pages score different signal sets once the cache passes BL_TTL and disagree on authority and level.
  const other = domain && otherEndpoint ? items(await peek(otherEndpoint, otherTask(domain), { allowStale: true }).catch(() => null)) : [];
  // r13-links: extraItems = first-party imports (Search Console / Bing) shaped as backlink items, so imported domains get a verdict too
  const verdicts = authorityEngine.domainVerdicts([...list, ...other, ...extraItems], { rootOf: bridge.rootDomain });
  const counts = { toxic: 0, suspect: 0, clean: 0 };
  const scored = list.map((item) => {
    const v = verdicts.get(bridge.rootDomain(domainOf(item))) || { score: 0, level: 'clean', reasons: [], authority: null };
    counts[v.level]++;
    return { item, level: v.level, score: v.score, authority: v.authority, reasons: v.reasons };
  });
  return { scored, counts, verdicts };
}
// Referring-domain row with the shared DataForSEO authority first; Open PageRank only fills a domain DataForSEO has no rank for.
const rdRowShared = (d, oprMap, dfsAuth) => {
  const row = rdRow(d, oprMap);
  return dfsAuth != null ? { ...row, authority: dfsAuth, authoritySource: 'dataforseo' } : row;
};

async function oprFor(domains, run, http) {
  if (!run || !bridge.opr.isConfigured()) return { map: null, error: null };
  try { return { map: await bridge.opr.getPageRank(domains, { http }), error: null }; } catch (e) { return { map: null, error: e.message }; }
}

const BACKLINK_TABS = [{ key: 'overview', label: 'Overview' }, { key: 'backlinks', label: 'Backlinks' }, { key: 'anchors', label: 'Anchors' }, { key: 'pages', label: 'Indexed pages' }, { key: 'outbound', label: 'Outbound domains' }, { key: 'bulk', label: 'Bulk analysis' }];
// ---- r13-links ---- item 2 (TLD + country tables from the cached summary, $0) and item 6 (calendar heat map, $0). A second
// row of links (vm.moreTabs, drawn by the links view) so the main tab row stays as it was.
export const R13_BACKLINK_TABS = [{ key: 'tld', label: 'TLDs' }, { key: 'geo', label: 'Countries' }, { key: 'calendar', label: 'Calendar' }, { key: 'history', label: 'History' }];
const RANGE = { '1m': { from: () => daysAgo(30), group: 'week' }, '6m': { from: () => monthsAgo(6), group: 'month' }, '1y': { from: () => monthsAgo(12), group: 'month' }, '2y': { from: () => monthsAgo(24), group: 'month' }, all: { from: () => '2019-01-30', group: 'year' } };

const LINK_COLS = [{ key: 'urlFrom', label: 'Source page' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'pageRank', label: 'Page AS', align: 'right' }, { key: 'anchor', label: 'Anchor' }, { key: 'type', label: 'Type' }, { key: 'dofollow', label: 'Follow' }, { key: 'firstSeen', label: 'First seen' }, { key: 'lastSeen', label: 'Last seen' }, { key: 'urlTo', label: 'Target' }, { key: 'flag', label: 'Flag' }, { key: 'spam', label: 'Spam', align: 'right' }];
const linkRow = (b, site) => ({
  urlFrom: b.url_from, authority: authorityEngine.authority(b.domain_from_rank), pageRank: authorityEngine.authority(b.page_from_rank),
  anchor: b.anchor || (b.alt ? `[img] ${b.alt}` : null), type: b.item_type, dofollow: b.dofollow ? 'dofollow' : 'nofollow',
  firstSeen: b.first_seen ? day(b.first_seen) : null, lastSeen: b.last_seen ? day(b.last_seen) : null, urlTo: b.url_to,
  flag: site && b.url_to && /^http:\/\//i.test(b.url_to) && b.url_to_https === false ? 'HTTP target' : (b.is_broken ? 'broken' : null), spam: b.backlink_spam_score, attributes: b.attributes || [],
});

// =====================================================================================
// Backlink Analytics
// =====================================================================================
registerTool('seo/backlinks', guard(async ({ req, input, dfs, project, workspace, projects, user }) => {
  const domain = cleanDomain(input.domain);
  const tab = [...BACKLINK_TABS, ...R13_BACKLINK_TABS].some((t) => t.key === input.tab) ? input.tab : 'overview';
  const base = { view: 'seo-backlinks', tabs: BACKLINK_TABS, moreTabs: R13_BACKLINK_TABS };
  if (tab === 'bulk') return { ...base, ...(await bulkTab({ req, input, dfs })) };
  // ---- r13-links ----
  const imp = await importAction({ req, workspace, project, projects, user }, domain);
  if (imp) base.flash = imp.message;
  if (tab === 'calendar') return { ...base, ...(await calendarTab({ domain, workspace, project, projects })) };
  if (!domain) return { ...base, state: 'empty', message: 'Enter a domain to see its live backlink profile.', extra: { tab } };
  if (tab === 'tld' || tab === 'geo') return { ...base, ...(await summaryTableTab({ tab, domain, workspace, project, projects })) };
  if (tab === 'history') return { ...base, ...(await historyTab({ req, input, dfs, domain })) };
  // ---- end r13-links ----
  if (tab === 'outbound') {
    return { ...base, state: 'empty', message: `Outbound domains are not in the DataForSEO Backlinks index. Its endpoints list who links TO ${domain}, not whom ${domain} links out to. Shown as "not in index" rather than estimated; the RankHub crawler's external links (Site Audit) are the on-site source for our own domains.`, extra: { tab }, source: { name: 'not in index', fetchedAt: new Date(), cost: 0, cached: false }, computed: 'Checked every backlinks/* endpoint in the DataForSEO doc mirror: none returns outbound domains for a target. No call was made.' };
  }
  // ---- r13-links ---- the Backlinks tab of one of OUR domains also lists the first-party imports, even before (or
  // without) a DataForSEO pull: a cache miss on GET then shows the imported rows instead of an empty page.
  const imported = tab === 'backlinks' ? await importsFor({ workspace, project, projects }, domain) : { rows: [] };
  let summary;
  try { summary = await pull(dfs, E.blSummary, BACKLINKS_SUMMARY_TASK(domain), { ttlDays: BL_TTL, run: true }); } catch (e) {
    if (!needsish(e)) throw e;
    if (!imported.rows.length) { if (!base.flash) throw e; return { ...base, state: 'empty', message: e.message, extra: { tab } }; }
    summary = null;
  }
  const s = first(summary);
  const opts = { ttlDays: BL_TTL, run: input.run };
  if (tab === 'backlinks' && imported.rows.length) return { ...base, ...(await backlinksTab({ req, input, dfs, domain, s, summary, opts, project, imported: imported.rows })) };
  // ---- end r13-links ----
  if (!s || !s.backlinks) return { ...base, state: 'empty', message: `DataForSEO's index has no live backlinks for ${domain}.`, extra: { tab }, source: sourceOf('DataForSEO Backlinks', [summary]) };
  if (tab === 'backlinks') return { ...base, ...(await backlinksTab({ req, input, dfs, domain, s, summary, opts, project })) };
  if (tab === 'anchors') return { ...base, ...(await anchorsTab({ req, dfs, domain, s, summary, opts })) };
  if (tab === 'pages') return { ...base, ...(await pagesTab({ req, dfs, domain, s, summary, opts })) };
  return { ...base, ...(await overviewTab({ input, dfs, domain, s, summary, opts, workspace, project, projects, req })) };
}));

// BQ-10: the paid list behind "Fetch broken backlinks": DataForSEO backlinks whose target on our site is broken.
export const BROKEN_TASK = (domain) => ({ ...BL_BASE(domain), mode: 'as_is', limit: 100, filters: ['is_broken', '=', true], order_by: ['rank,desc'] });
// The crawl side of the reclaim list: our 4xx/5xx URLs and live pages from the latest finished Site Audit crawl.
async function crawlPathsFor(projects, domain) {
  const p = (projects || []).find((x) => cleanDomain(x.domain) === domain);
  if (!p) return { dead: new Map(), live: [], crawlId: null };
  const crawl = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [p.id]).catch(() => null);
  if (!crawl) return { dead: new Map(), live: [], crawlId: null };
  const rows = await q('SELECT url, status FROM crawl_pages WHERE crawl_id = ?', [crawl.id]).catch(() => []);
  const pathOf = (u) => { try { return (new URL(u).pathname || '/').replace(/\/+$/, '') || '/'; } catch { return null; } };
  const dead = new Map(); const live = [];
  for (const r of rows) { const path = pathOf(r.url); if (!path) continue; const st = Number(r.status) || 0; if (st >= 400) dead.set(path, st); else if (st >= 200 && st < 300) live.push(path); }
  return { dead, live, crawlId: crawl.id };
}

async function overviewTab({ input, dfs, domain, s, summary, opts: baseOpts, workspace, project, projects, req }) {
  // BQ-10: "Fetch broken backlinks" is its own POST Run; it buys that one list and nothing else on the page.
  const brokenRun = !!input.run && String(req?.query?.broken || '') === '1';
  const opts = brokenRun ? { ...baseOpts, run: false } : baseOpts;
  const range = RANGE[input.range] || RANGE['6m'];
  const loc = labsLocation(input.location);
  const comps = [...new Set((input.competitors || []).map(cleanDomain).filter((c) => c && c !== domain))].slice(0, 3);
  const [rd, links, anchors, newLost, live, labs] = await Promise.all([
    pull(dfs, E.blDomains, { ...BL_BASE(domain), limit: 100, order_by: ['rank,desc'], internal_list_limit: 3 }, opts),
    pull(dfs, E.blList, { ...BL_BASE(domain), mode: 'one_per_domain', limit: 100, order_by: ['rank,desc'] }, opts),
    pull(dfs, E.blAnchors, { ...BL_BASE(domain), limit: 20, order_by: ['backlinks,desc'], internal_list_limit: 3 }, opts),
    // date_to is explicit: the docs allow omitting it, but the sandbox rejects date_from alone once it is past its snapshot date.
    pull(dfs, E.blNewLost, { target: domain, date_from: range.from(), date_to: day(new Date()), group_range: range.group, include_subdomains: true }, opts),
    pull(dfs, E.blNewLost, { target: domain, date_from: daysAgo(7), date_to: day(new Date()), group_range: 'day', include_subdomains: true }, opts),
    pull(dfs, E.rankOverview, { target: domain, location_code: loc, language_code: LANGUAGE }, { ttlDays: LABS_TTL, run: input.run }),
  ]);
  const [brokenList, auditList] = await Promise.all([
    pull(dfs, E.blList, BROKEN_TASK(domain), { ttlDays: BL_TTL, run: brokenRun }),
    peek(E.blList, AUDIT_TASK(domain)).catch(() => null),
  ]);
  const crawlPaths = await crawlPathsFor(projects || (project ? [project] : []), domain);
  const reclaim = reclaimRows(domain, [...items(brokenList), ...items(links), ...items(auditList)], crawlPaths);
  let cmp = null;
  if (comps.length) {
    const targets = [domain, ...comps];
    cmp = await Promise.all([E.blBulkRanks, E.blBulkBacklinks, E.blBulkRefDomains].map((e) => pull(dfs, e, { targets }, opts)));
  }

  // second index beside DataForSEO (dormant rungs report why)
  const rdItems = items(rd);
  const opr = await oprFor(rdItems.map((d) => d.domain), input.run, undefined);
  const dfsRows = rdItems.map((d) => rdRow(d, opr.map));
  const extra = input.run ? await bridge.fetchExtraLists({ workspace, project, projects }, domain, { providers: req?.providers }) : { lists: [], errors: [] };
  const merged = bridge.mergeReferringDomains([{ source: 'dataforseo', rows: dfsRows }, ...extra.lists]);
  const usedSources = ['dataforseo', ...extra.lists.filter((l) => l.rows.length).map((l) => l.source)];
  if (input.run) { await cacheLinkRows(workspace?.id, domain, 'dataforseo', dfsRows); for (const l of extra.lists) await cacheLinkRows(workspace?.id, domain, l.source, l.rows); }
  const refCount = Math.max(s.referring_domains || 0, merged.length);

  // widgets
  const nl = items(newLost).slice().sort((a, b) => new Date(a.date) - new Date(b.date));
  const last = nl[nl.length - 1] || null;
  const liveItems = items(live);
  const liveWeek = liveItems.reduce((n, x) => n + (x.new_backlinks || 0), 0);
  const today = day(new Date());
  const liveToday = liveItems.filter((x) => day(x.date) === today).reduce((n, x) => n + (x.new_backlinks || 0), 0);
  const sample = items(links).map((b) => ({ spam: b.backlink_spam_score ?? null, anchor: b.anchor || null }));
  const verdict = links ? networkVerdict(sample) : { label: 'Network verdict: run to fetch', tone: 'muted', why: RUN_NOTE };
  const etv = first(labs) ? (first(labs).items?.[0]?.metrics?.organic?.etv ?? null) : null;
  const gTraffic = trafficGauge(etv);
  const gNatural = links && verdict.share != null ? Math.round(100 - verdict.share) : null;
  const authScore = authorityEngine.authority(s.rank);
  const hist = bucketAuthority(merged.map((m) => m.authority));
  const dofollowShare = pct((s.referring_domains || 0) - (s.referring_domains_nofollow || 0), s.referring_domains || 0);
  const tlds = topEntries(s.referring_links_tld);
  const countries = topEntries(s.referring_links_countries, 6);
  const types = Object.entries(s.referring_links_types || {}).map(([k, v]) => [TYPE_LABEL[k] || k, v]);
  const attrsRaw = s.referring_links_attributes || {};
  const attrs = [['follow', Math.max(0, (s.referring_pages || 0) - (s.referring_pages_nofollow || 0))], ['nofollow', s.referring_pages_nofollow ?? attrsRaw.nofollow ?? 0], ['sponsored', attrsRaw.sponsored || 0], ['ugc', attrsRaw.ugc || 0]];
  const charts = [];
  if (rd) charts.push({ id: 'bl-hist', type: 'bar', title: 'Referring domains by authority', labels: AUTH_BUCKETS, datasets: [{ label: 'Domains', data: hist }], note: `${authorityNote(opr, merged)}` });
  if (nl.length) charts.push({ id: 'bl-newlost', type: 'bar', title: `New vs lost referring domains (${input.range})`, labels: nl.map((x) => day(x.date).slice(0, range.group === 'year' ? 4 : 10 - (range.group === 'week' ? 0 : 3))), datasets: [{ label: 'New', data: nl.map((x) => x.new_referring_domains) }, { label: 'Lost', data: nl.map((x) => -(x.lost_referring_domains || 0)) }] });
  if (tlds.length) charts.push({ id: 'bl-tld', type: 'bar', title: 'Links by TLD', labels: tlds.map((t) => `.${t[0]}`), datasets: [{ label: 'Links', data: tlds.map((t) => t[1]) }] });
  if (countries.length) charts.push({ id: 'bl-country', type: 'doughnut', title: 'Top countries', labels: countries.map((t) => t[0]), datasets: [{ label: 'Links', data: countries.map((t) => t[1]) }] });
  if (types.length) charts.push({ id: 'bl-types', type: 'doughnut', title: 'Backlink types', labels: types.map((t) => t[0]), datasets: [{ label: 'Links', data: types.map((t) => t[1]) }] });
  const cats = rd ? categoryRows(merged) : [];
  if (cats.length) charts.push({ id: 'bl-cats', type: 'doughnut', title: 'Referring domains by category', labels: cats.map((c) => c.category), datasets: [{ label: 'Domains', data: cats.map((c) => c.domains) }], note: 'Rule-based on the domain name and spam score (see How this is computed).' });
  charts.push({ id: 'bl-attrs', type: 'doughnut', title: 'Link attributes', labels: attrs.map((t) => t[0]), datasets: [{ label: 'Pages', data: attrs.map((t) => t[1]) }], note: 'follow = referring pages minus pages with a nofollow link; sponsored / ugc counts come from the attribute totals.' });

  const tables = [
    { title: 'Backlinks (one per domain, by authority)', columns: LINK_COLS.filter((c) => c.key !== 'flag'), rows: items(links).map((b) => linkRow(b, false)), note: links ? `${fmtN(first(links)?.total_count)} live backlinks in the index; showing the strongest 100 domains.` : RUN_NOTE },
    { title: 'Top anchors', columns: [{ key: 'anchor', label: 'Anchor' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'domains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'nofollow', label: 'Nofollow domains', align: 'right', kind: 'int' }], rows: items(anchors).map((a) => ({ anchor: a.anchor || '(empty)', backlinks: a.backlinks, domains: a.referring_domains, nofollow: a.referring_domains_nofollow })), note: anchors ? undefined : RUN_NOTE },
    { title: 'New and lost', columns: [{ key: 'month', label: 'Period' }, { key: 'newB', label: 'New backlinks', align: 'right', kind: 'int' }, { key: 'lostB', label: 'Lost backlinks', align: 'right', kind: 'int' }, { key: 'newD', label: 'New ref. domains', align: 'right', kind: 'int' }, { key: 'lostD', label: 'Lost ref. domains', align: 'right', kind: 'int' }], rows: nl.map((x) => ({ month: day(x.date), newB: x.new_backlinks, lostB: x.lost_backlinks, newD: x.new_referring_domains, lostD: x.lost_referring_domains })), note: newLost ? undefined : RUN_NOTE },
    { title: 'Referring domain categories', columns: [{ key: 'category', label: 'Category' }, { key: 'domains', label: 'Domains', align: 'right', kind: 'int' }, { key: 'share', label: 'Share', align: 'right', kind: 'pct' }, { key: 'examples', label: 'Examples' }], rows: cats, note: rd ? `Classified from the ${merged.length} referring domains on this page by domain-name rules (first match wins): ${LINK_CATEGORY_RULES.map((r) => r[0]).join(', ')}. A name-shape classification, not a read of each site.` : RUN_NOTE },
    // Semrush backlinks_ascore_profile: the same histogram as the "Referring domains by authority" chart, as rows ($0 extra).
    { title: 'Referring domains by authority', columns: [{ key: 'band', label: 'Authority' }, { key: 'domains', label: 'Domains', align: 'right', kind: 'int' }, { key: 'share', label: 'Share', align: 'right', kind: 'pct' }], rows: rd ? AUTH_BUCKETS.map((band, i) => ({ band, domains: hist[i], share: pct(hist[i], hist.reduce((a, b) => a + b, 0)) })) : [], note: rd ? `The ${hist.reduce((a, b) => a + b, 0)} referring domains on this page that carry an authority, bucketed by RankHub Authority (DataForSEO rank / 10; Open PageRank fills a domain DataForSEO has no rank for). ${refCount > merged.length ? `DataForSEO counts ${fmtN(refCount)} referring domains in all; this profile covers the ones fetched here, not the whole index.` : ''}`.trim() : RUN_NOTE },
    { title: 'Link sources', columns: [{ key: 'label', label: 'Source' }, { key: 'role', label: 'Role' }, { key: 'status', label: 'Status' }, { key: 'how', label: 'To enable' }], rows: (await bridge.linkSources({ workspace, project, projects }, domain)).map((r) => ({ label: r.label, role: r.role, status: usedSources.includes(r.key) ? 'used on this page' : r.available ? 'available (Run to pull)' : 'not connected', how: r.needs ? `${r.needs.envVar || 'consent'}: ${r.needs.how || r.note || ''}` : (r.note || '') })), note: extra.errors.length ? `Provider errors: ${extra.errors.map((e) => `${e.source}: ${e.error}`).join('; ')}` : undefined },
  ];
  tables.push({
    title: `Broken backlinks to reclaim (${reclaim.length})`,
    columns: [{ key: 'target', label: 'Dead URL on your site' }, { key: 'status', label: 'Status', align: 'right' }, { key: 'domains', label: 'Linking domains', align: 'right', kind: 'int' }, { key: 'links', label: 'Links', align: 'right', kind: 'int' }, { key: 'anchors', label: 'Anchors' }, { key: 'sources', label: 'Linked from' }, { key: 'suggestion', label: 'Redirect to' }, { key: 'rule', label: '301 rule' }],
    rows: reclaim,
    note: `${brokenList ? 'From the broken-backlinks list (fetched' + (brokenList.cached ? ', cache' : '') + ')' : 'From the backlink lists already cached here (the full broken list is not fetched yet)'}${crawlPaths.crawlId ? ` plus Site Audit crawl #${crawlPaths.crawlId} (our 4xx pages and the live pages used for suggestions)` : ''}. A 301 from each dead URL to the suggested page keeps the link; the suggestion is the live page whose path shares the most words with the dead one, else the home page. DataForSEO counts ${s.broken_backlinks ?? 0} broken backlinks for ${domain}.`,
    reclaim: true,
  });
  if (cmp) {
    const byT = (c, k) => new Map(items(c).map((x) => [x.target, x[k]]));
    const ranks = cmp[0] ? byT(cmp[0], 'rank') : null; const bl = cmp[1] ? byT(cmp[1], 'backlinks') : null; const rdm = cmp[2] ? new Map(items(cmp[2]).map((x) => [x.target, x])) : null;
    tables.push({ title: `Compare with ${comps.join(', ')}`, columns: [{ key: 'target', label: 'Domain' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'refDomains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'dofollowPct', label: 'Dofollow domains', align: 'right', kind: 'pct' }], rows: [domain, ...comps].map((t) => { const x = rdm?.get(t); return { target: t, href: domainLink(t), authority: ranks ? authorityEngine.authority(ranks.get(t)) : null, backlinks: bl ? bl.get(t) ?? null : null, refDomains: x?.referring_domains ?? null, dofollowPct: x ? pct((x.referring_domains || 0) - (x.referring_domains_nofollow || 0), x.referring_domains || 0) : null }; }), note: cmp.every(Boolean) ? 'bulk_ranks + bulk_backlinks + bulk_referring_domains, one call each.' : `Compare is metered (3 Backlinks bulk calls, about $0.06). ${RUN_NOTE}` });
    tables[tables.length - 1].columns[0].link = 'href';
  }
  return {
    state: 'ok',
    verdict: { label: verdict.label, tone: verdict.tone, why: verdict.why },
    actions: brokenList ? [] : [{ label: `Fetch the broken backlinks list (one Backlinks call${priceText(req?.auth, ', about $0.02')})`, href: `/seo/backlinks?domain=${encodeURIComponent(domain)}&tab=overview&broken=1&run=1`, method: 'post' }], // BQ-10
    kpis: [
      { label: 'RankHub Authority', value: authScore, sub: `Backlinks rank ${s.rank} / 1000` },
      { label: 'Backlinks', value: s.backlinks, sub: `${fmtN(s.referring_pages)} referring pages` },
      { label: 'Referring domains', value: bridge.coverageLabel(refCount, usedSources), sub: `${fmtN(s.referring_main_domains)} main domains · ${s.referring_ips ?? '—'} IPs` },
      { label: 'Dofollow domains', value: dofollowShare == null ? '—' : `${dofollowShare}%`, sub: `${s.referring_domains_nofollow ?? 0} nofollow-only domains` },
      { label: 'New / lost (last month)', value: last ? `${last.new_referring_domains} / ${last.lost_referring_domains}` : '—', sub: last ? `referring domains, period ending ${day(last.date)}` : 'Run to fetch the trend' },
      { label: 'Outbound domains', value: 'not in index', sub: 'DataForSEO lists inbound links only' },
      { label: 'Spam score', value: s.backlinks_spam_score ?? '—', sub: `target ${s.info?.target_spam_score ?? '—'} · ${s.broken_backlinks ?? 0} broken` },
    ],
    charts,
    tables,
    extra: {
      tab: 'overview',
      gauges: [
        { label: 'Traffic', value: gTraffic, note: etv == null ? 'Run to fetch Labs estimated traffic' : `${fmtN(Math.round(etv))} est. monthly visits, log scale (100k = 100)` },
        { label: 'Natural profile', value: gNatural, note: links ? `${verdict.spam} of ${verdict.n} linking domains flagged` : 'Run to fetch the link sample' },
        { label: 'Link power', value: authScore, note: 'DataForSEO rank / 10' },
      ],
      live: liveItems.length ? { week: liveWeek, today: liveToday, fetchedAt: live?.fetchedAt } : { none: true, note: live ? 'No new backlinks recorded in the last 7 days.' : 'Run to check for backlinks found this week.' },
      competitors: comps,
    },
    source: sourceOf('DataForSEO Backlinks', [summary, rd, links, anchors, newLost, live, labs, ...(cmp || [])], extra.lists.filter((l) => l.rows.length).map((l) => bridge.LABELS[l.source] || l.source)),
    computed: `Summary counts live links only (backlinks_status_type live), subdomains included, internal links excluded. RankHub Authority = rank ÷ 10. Three sub-gauges (0-100): Traffic = log10(1 + Labs estimated monthly visits) ÷ 5, so 100,000 visits = 100 (needs the Labs call, on Run); Natural profile = 100 − spam share, where a linking domain is spam when its DataForSEO backlink spam score is ${SPAM_SCORE_MIN} or more or its anchor reads like an SEO-service pitch (seo, link building, guest posting, white hat, boost your site); Link power = Authority. Network verdict: "Suspicious" when more than 50% of the sampled linking domains (one link per domain, up to 100, at least ${VERDICT_MIN_SAMPLE}) are spam, "Mixed" above 25%, otherwise "Natural". Authority histogram: referring_domains rank ÷ 10 per domain (OpenPageRank when configured), bucketed 0-10 to 91-100. Live update: timeseries_new_lost_summary grouped by day for the last 7 days. TLD, country, type and attribute breakdowns come straight from the summary counts (link counts, not domains). "≥ N (sources)" is a floor: the count is the larger of the DataForSEO summary and the merged list, and names every index that contributed. Outbound domains: not in the index. Compare: bulk_ranks + bulk_backlinks + bulk_referring_domains for you plus up to 3 domains, on Run.`,
  };
}

function authorityNote(opr, merged) {
  if (opr.map) return 'Authority per domain from OpenPageRank (0-10 page rank x 10).';
  if (opr.error) return `OpenPageRank failed (${opr.error}); showing DataForSEO rank / 10.`;
  return 'Authority per domain = DataForSEO rank / 10 (set OPENPAGERANK_API_KEY for OpenPageRank). Fetched set only, up to 100 domains.';
}

async function backlinksTab({ req, input, dfs, domain, s, summary, opts, project, imported = [] }) {
  const qf = ['all', 'best', 'new', 'lost'].includes(String(req?.query?.qf)) ? String(req.query.qf) : 'all';
  const attr = ['all', 'follow', 'nofollow', 'sponsored', 'ugc'].includes(String(req?.query?.attr)) ? String(req.query.attr) : 'all';
  const status = qf === 'lost' ? 'lost' : 'live';
  const filters = andFilters([
    qf === 'best' ? ['dofollow', '=', true] : null,
    qf === 'new' ? ['is_new', '=', true] : null,
    qf === 'lost' ? ['domain_from_rank', '>', 199] : null, // Lost and Vital: lost links from domains with authority 20+
    attr === 'follow' ? ['dofollow', '=', true] : null,
    attr === 'nofollow' ? ['dofollow', '=', false] : null,
    input.include ? ['url_from', 'like', `%${input.include}%`] : null,
  ]);
  const baseTask = { ...BL_BASE(domain, status), mode: 'as_is', limit: 100, order_by: ['rank,desc'], ...(filters ? { filters } : {}) };
  const page = pageOf(req?.query);
  const task = pagedTask(baseTask, page, 100);
  const res = await pull(dfs, E.blList, task, opts);
  const pager = await pagerFor({ req, basePath: '/seo/backlinks', endpoint: E.blList, baseTask, page, size: 100, res });
  let list = items(res).map((b) => linkRow(b, !!project));
  if (attr === 'sponsored' || attr === 'ugc') list = list.filter((r) => r.attributes.includes(attr));
  const chips = [['all', 'All'], ['best', 'Best (follow)'], ['new', 'Top new'], ['lost', 'Lost and vital']].map(([k, l]) => ({ key: k, label: l, active: k === qf }));
  // ---- r13-links ---- first-party rows (Search Console / Bing) join the list on the unfiltered views; deduped by linking URL.
  const src = sourceFilter(req);
  const joinImports = imported.length && (qf === 'all') && (attr === 'all') && !input.include;
  const merged = joinImports ? mergeLinkItems(items(res), imported) : items(res).map((b) => ({ ...b, _sources: ['dataforseo'] }));
  if (joinImports || imported.length) {
    list = merged.filter((b) => matchesSource(b._sources, src)).map((b) => ({ ...linkRow(b, !!project), urlFrom: b.url_from || `${b.domain_from} (site only)`, dofollow: b.dofollow == null ? '—' : (b.dofollow ? 'dofollow' : 'nofollow'), source: sourcesText(b._sources), sources: b._sources }));
    if (attr === 'sponsored' || attr === 'ugc') list = list.filter((r) => r.attributes.includes(attr));
  }
  const counts = { dataforseo: merged.filter((b) => b._sources.includes('dataforseo')).length, gsc: merged.filter((b) => b._sources.includes('gsc')).length, bing: merged.filter((b) => b._sources.includes('bing')).length };
  const cols = imported.length ? [LINK_COLS[0], { key: 'source', label: 'Source' }, ...LINK_COLS.slice(1)] : LINK_COLS;
  return {
    state: 'ok',
    kpis: [{ label: 'Backlinks (index)', value: s ? s.backlinks : '—', sub: s ? `${fmtN(s.referring_pages)} referring pages` : 'DataForSEO summary not fetched (Run on Overview)' }, { label: 'Shown', value: list.length, sub: res ? `of ${fmtN(first(res)?.total_count)} matching in DataForSEO${imported.length ? ' plus first-party imports' : ''}` : (imported.length ? 'first-party imports; Run adds DataForSEO' : 'Run to fetch') }, ...(imported.length ? [{ label: 'By source', value: `${counts.dataforseo} / ${counts.gsc} / ${counts.bing}`, sub: 'DataForSEO / Search Console / Bing (a link in two sources counts in both)' }] : []), { label: 'HTTP-target links', value: list.filter((r) => r.flag === 'HTTP target').length, sub: 'link to http:// while the site is https' }],
    tables: [{ title: `Backlinks: ${chips.find((c) => c.active).label}${src !== 'all' ? ` · ${SOURCE_LABEL[src]}` : ''}`, columns: cols, rows: list, pager, note: list.length ? (imported.length && !joinImports ? 'First-party imports join the unfiltered view (All, any attribute, no search).' : undefined) : (res || imported.length ? 'No backlinks match this filter.' : RUN_NOTE) }],
    extra: { tab: 'backlinks', chips, attr, qf, src, sourceChips: imported.length ? LINK_SOURCES.map((k) => ({ key: k, label: k === 'all' ? 'All sources' : SOURCE_LABEL[k], active: k === src })) : null, chipNote: 'Lost and vital = lost links from domains with authority 20+ (restore these first). Sponsored / ugc filter the fetched 100 rows by their link attributes.' },
    source: sourceOf('DataForSEO Backlinks', [summary, res].filter(Boolean), imported.length ? [...new Set(imported.map((r) => SOURCE_LABEL[r.source]))].map((n) => `${n} import`) : []),
    computed: `backlinks/backlinks with ${qf === 'lost' ? 'backlinks_status_type lost and domain_from_rank > 199' : qf === 'best' ? 'dofollow = true' : qf === 'new' ? 'is_new = true' : 'no quick filter'}, mode as_is, the strongest 100 by rank on page 1; ?page=N reads the next 100 (the same call with offset, its own cache entry, bought only by Run). Page AS = page_from_rank ÷ 10, Authority = domain_from_rank ÷ 10. The "HTTP target" flag needs a project (it marks a link to http:// when the target reports url_to_https false).${imported.length ? ` First-party rows: ${imported.length} imported for this project (Search Console Links export and Bing Webmaster Tools, stored in RankHub, $0 to read). Deduped against DataForSEO by linking URL (host without www, no fragment, no trailing slash); a link both sources know shows both. Imported rows carry no authority, follow flag or first-seen date, so those cells stay empty rather than estimated.` : ''}`,
  };
}

// Spec row 15: backlink history and the lost-link timeline. ONE Backlinks call (backlinks/history/live: monthly snapshots
// from 2019-01, new/lost counts from 2021-05). The task carries no dates, so its cache key does not change day to day and
// the page re-reads free for 7 days; the range chips only trim the rows shown.
export const HISTORY_TASK = (domain) => ({ target: domain, rank_scale: 'one_thousand' });
async function historyTab({ req, input, dfs, domain }) {
  const res = await pull(dfs, E.blHistory, HISTORY_TASK(domain), { ttlDays: BL_TTL, run: input.run });
  if (!res) {
    return { state: 'empty', message: `Press Run to fetch the monthly backlink history for ${domain}: one Backlinks call${priceText(req?.auth, `, about $${quoteUsd(E.blHistory, 100).toFixed(4)} (list price: $0.024 per task + $0.000036 per row)`)}. Fetched in the last 7 days shows here at no cost.`, extra: { tab: 'history' } };
  }
  const since = req?.query?.range ? sinceFor(input.range) : null;
  const rows = historyRows(first(res)?.items || [], { sinceMonth: since });
  if (!rows.length) return { state: 'empty', message: `DataForSEO has no backlink history for ${domain}.`, extra: { tab: 'history' }, source: sourceOf('DataForSEO Backlinks history', [res]) };
  const sum = historySummary(rows);
  const labels = rows.map((r) => r.month);
  const charts = [
    { id: 'blh-links', type: 'line', title: 'Backlinks and referring domains by month', labels, datasets: [{ label: 'Backlinks', data: rows.map((r) => r.backlinks) }, { label: 'Referring domains', data: rows.map((r) => r.referringDomains) }] },
  ];
  const withLoss = rows.filter((r) => r.lostBacklinks != null);
  if (withLoss.length) charts.push({ id: 'blh-lost', type: 'bar', title: 'New vs lost backlinks by month', labels: withLoss.map((r) => r.month), datasets: [{ label: 'New', data: withLoss.map((r) => r.newBacklinks ?? 0) }, { label: 'Lost', data: withLoss.map((r) => -(r.lostBacklinks || 0)) }] });
  const lostMonths = rows.filter((r) => r.lostBacklinks).slice().sort((a, b) => b.lostBacklinks - a.lostBacklinks).slice(0, 12);
  return {
    state: 'ok',
    verdict: sum.bigLossMonths.length ? { label: `${sum.bigLossMonths.length} link-loss month${sum.bigLossMonths.length === 1 ? '' : 's'}`, tone: 'warn', why: `Months that lost ${LOSS_SHARE * 100}% or more of the previous month's backlinks (at least ${LOSS_MIN_LINKS} links): ${sum.bigLossMonths.slice(-6).join(', ')}.` } : undefined,
    kpis: [
      { label: 'Backlinks now', value: sum.current.backlinks, sub: `snapshot ${sum.current.month}` },
      { label: 'Peak backlinks', value: sum.peak.backlinks, sub: sum.peak.month },
      { label: 'Change, last 12 months', value: sum.change12 == null ? '—' : (sum.change12 > 0 ? '+' : '') + sum.change12.toLocaleString('en-US'), sub: sum.yearAgo ? `vs ${sum.yearAgo.month}` : 'needs 12 months of history in the range' },
      { label: 'Lost, last 12 months', value: sum.lostLast12 ?? '—', sub: sum.lostDomainsLast12 != null ? `${fmtN(sum.lostDomainsLast12)} referring domains lost` : 'lost counts start May 2021' },
      { label: 'Worst month', value: sum.worstLossMonth ? sum.worstLossMonth.lostBacklinks : '—', sub: sum.worstLossMonth ? `${sum.worstLossMonth.month} lost backlinks` : 'no lost links recorded' },
    ],
    charts,
    tables: [
      { title: `Biggest link-loss months (${lostMonths.length})`, columns: [{ key: 'month', label: 'Month' }, { key: 'lostBacklinks', label: 'Lost backlinks', align: 'right', kind: 'int' }, { key: 'lostShare', label: 'Share of prior month', align: 'right', kind: 'pct' }, { key: 'lostDomains', label: 'Lost ref. domains', align: 'right', kind: 'int' }, { key: 'bigLoss', label: 'Flag' }], rows: lostMonths.map((r) => ({ ...r, bigLoss: r.bigLoss ? 'big loss' : '' })), note: `To win a lost link back, open Backlinks > Backlinks > "Lost and vital" for the pages that stopped linking, then Reclaim on the Overview tab. ${LOSS_MIN_LINKS}+ links and ${LOSS_SHARE * 100}%+ of the month before is flagged.` },
      { title: `Monthly history (${rows.length} months)`, columns: [{ key: 'month', label: 'Month' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'referringDomains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'newBacklinks', label: 'New', align: 'right', kind: 'int' }, { key: 'lostBacklinks', label: 'Lost', align: 'right', kind: 'int' }, { key: 'netBacklinks', label: 'Net', align: 'right', kind: 'delta' }, { key: 'newDomains', label: 'New domains', align: 'right', kind: 'int' }, { key: 'lostDomains', label: 'Lost domains', align: 'right', kind: 'int' }, { key: 'broken', label: 'Broken', align: 'right', kind: 'int' }, { key: 'rank', label: 'Rank', align: 'right' }], rows: rows.slice().reverse() },
    ],
    extra: { tab: 'history' },
    source: sourceOf('DataForSEO Backlinks history', [res]),
    computed: `backlinks/history/live: one snapshot per month since 2019-01 (backlinks, referring domains, broken links, rank on DataForSEO's 0-1000 scale). New and lost counts compare a snapshot with the previous one and exist from May 2021 only; earlier months show a dash, never a guess. Net = new − lost (before May 2021, the change in total backlinks). A link-loss month lost at least ${LOSS_SHARE * 100}% of the previous month's backlinks and at least ${LOSS_MIN_LINKS} links. The call carries no dates, so it is cached 7 days under one key; the range chips only trim the rows.`,
  };
}

async function anchorsTab({ req, dfs, domain, s, summary, opts }) {
  const baseTask = { ...BL_BASE(domain), limit: 100, order_by: ['backlinks,desc'], internal_list_limit: 3 };
  const page = pageOf(req?.query);
  const res = await pull(dfs, E.blAnchors, pagedTask(baseTask, page, 100), opts);
  const pager = await pagerFor({ req, basePath: '/seo/backlinks', endpoint: E.blAnchors, baseTask, page, size: 100, res });
  const list = items(res);
  const total = list.reduce((n, a) => n + (a.backlinks || 0), 0);
  return {
    state: 'ok',
    kpis: [{ label: 'Anchors', value: first(res)?.total_count ?? '—', sub: res ? 'distinct anchor texts' : 'Run to fetch' }, { label: 'Top anchor share', value: list[0] ? `${pct(list[0].backlinks, s.backlinks)}%` : '—', sub: list[0] ? `"${list[0].anchor || '(empty)'}"` : '' }],
    tables: [{ title: 'Anchors', columns: [{ key: 'anchor', label: 'Anchor text' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'domains', label: 'Domains', align: 'right', kind: 'int' }, { key: 'share', label: 'Share of links', align: 'right', kind: 'pct' }, { key: 'firstSeen', label: 'First seen' }, { key: 'lastSeen', label: 'Last seen' }, { key: 'spam', label: 'Spam', align: 'right' }], rows: list.map((a) => ({ anchor: a.anchor || '(empty)', backlinks: a.backlinks, domains: a.referring_domains, share: pct(a.backlinks, s.backlinks), firstSeen: a.first_seen ? day(a.first_seen) : null, lastSeen: a.lost_date ? day(a.lost_date) : null, spam: a.backlinks_spam_score })), pager, note: res ? `Showing ${list.length} of ${fmtN(first(res)?.total_count)} anchors (${fmtN(total)} links).` : RUN_NOTE }],
    extra: { tab: 'anchors' },
    source: sourceOf('DataForSEO Backlinks', [summary, res]),
    computed: 'backlinks/anchors, live links, sorted by backlink count. Share = anchor backlinks ÷ total live backlinks. "Last seen" is the anchor lost_date when it is gone, empty while still live.',
  };
}

async function pagesTab({ req, dfs, domain, s, summary, opts }) {
  const baseTask = { target: domain, include_subdomains: true, exclude_internal_backlinks: true, backlinks_status_type: 'live', limit: 50, order_by: ['page_summary.backlinks,desc'], internal_list_limit: 3 };
  const page = pageOf(req?.query);
  const res = await pull(dfs, E.blPages, pagedTask(baseTask, page, 50), opts);
  const pager = await pagerFor({ req, basePath: '/seo/backlinks', endpoint: E.blPages, baseTask, page, size: 50, res });
  const list = items(res);
  return {
    state: 'ok',
    kpis: [{ label: 'Indexed pages', value: first(res)?.total_count ?? '—', sub: res ? 'pages DataForSEO crawled on this domain' : 'Run to fetch' }, { label: 'Crawled (summary)', value: s.crawled_pages ?? '—', sub: 'crawled_pages in the summary' }],
    tables: [{ title: 'Indexed pages by backlinks', columns: [{ key: 'page', label: 'Page' }, { key: 'title', label: 'Title' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'domains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'authority', label: 'Page AS', align: 'right' }, { key: 'spam', label: 'Spam', align: 'right' }, { key: 'words', label: 'Words', align: 'right', kind: 'int' }, { key: 'extLinks', label: 'Ext. links', align: 'right', kind: 'int' }], rows: list.map((p) => ({ page: p.page, title: p.meta?.title || null, backlinks: p.page_summary?.backlinks ?? null, domains: p.page_summary?.referring_domains ?? null, authority: authorityEngine.authority(p.page_summary?.rank), spam: p.page_summary?.backlinks_spam_score ?? null, words: p.meta?.content?.words_count ?? p.meta?.words_count ?? null, extLinks: p.meta?.external_links_count ?? null })), pager, note: res ? `Top ${list.length} pages by live backlinks.` : `${RUN_NOTE} Cost is one Backlinks call.` }],
    extra: { tab: 'pages' },
    source: sourceOf('DataForSEO Backlinks', [summary, res]),
    computed: 'backlinks/domain_pages: pages of the target that DataForSEO has crawled, with page_summary (backlinks, referring_domains, rank, spam score). Sorted by page_summary.backlinks. Page AS = page_summary.rank ÷ 10. Only pages with a crawl record appear, so a page with links from elsewhere but never crawled can be missing.',
  };
}

async function bulkTab({ req, input, dfs }) {
  const raw = String(req?.query?.domains || '');
  const targets = [...new Set(raw.split(/[\n,]+/).map(cleanDomain).filter(Boolean))].slice(0, 100);
  const est = 0.06;
  const extra = { tab: 'bulk', bulk: { raw, count: targets.length, estimate: est } };
  const head = { view: 'seo-backlinks', tabs: BACKLINK_TABS, extra };
  if (!targets.length) return { ...head, state: 'empty', message: 'Paste up to 100 domains (one per line). Bulk analysis is metered: 3 Backlinks calls (ranks, backlinks, referring domains)' + priceText(req.auth, ', about $0.06 per run whatever the list length', '') + '.' };
  if (!input.run) return { ...head, state: 'empty', message: `${targets.length} domain(s) ready. Press Run to price-check nothing further: this makes 3 Backlinks bulk calls${priceHint(est, req.auth, { bare: true, sep: ', ' })}.` };
  const t = { targets };
  const [rk, bl, rd] = await Promise.all([dfs.call(E.blBulkRanks, t, { ttlDays: BL_TTL }), dfs.call(E.blBulkBacklinks, t, { ttlDays: BL_TTL }), dfs.call(E.blBulkRefDomains, t, { ttlDays: BL_TTL })]);
  const m = (r, k) => new Map(items(r).map((x) => [x.target, x[k]]));
  const ranks = m(rk, 'rank'); const backs = m(bl, 'backlinks'); const rds = new Map(items(rd).map((x) => [x.target, x]));
  const rows = targets.map((d) => { const x = rds.get(d); return { domain: d, href: domainLink(d), authority: authorityEngine.authority(ranks.get(d)), backlinks: backs.get(d) ?? null, refDomains: x?.referring_domains ?? null, mainDomains: x?.referring_main_domains ?? null, nofollow: x?.referring_domains_nofollow ?? null }; }).sort((a, b) => (b.authority ?? -1) - (a.authority ?? -1));
  return {
    ...head,
    state: 'ok',
    kpis: [{ label: 'Domains', value: rows.length }, { label: 'Avg authority', value: r0(avg(rows.map((r) => r.authority))), sub: 'RankHub Authority' }, { label: 'Total backlinks', value: rows.reduce((n, r) => n + (r.backlinks || 0), 0) }],
    tables: [{ title: 'Bulk analysis', columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'refDomains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'mainDomains', label: 'Ref. main domains', align: 'right', kind: 'int' }, { key: 'nofollow', label: 'Nofollow domains', align: 'right', kind: 'int' }], rows }],
    source: sourceOf('DataForSEO Backlinks (bulk)', [rk, bl, rd]),
    computed: 'bulk_ranks (rank ÷ 10 = Authority), bulk_backlinks (backlinks) and bulk_referring_domains (referring domains, main domains, nofollow domains) for up to 100 targets, one call each, cached 7 days. Counts are from DataForSEO alone and are floors for small domains (see DISCOVERIES D-001).',
  };
}

// =====================================================================================
// Referring Domains
// =====================================================================================
const RD_TABS = [{ key: 'active', label: 'Active' }, { key: 'all', label: 'All (live + lost)' }, { key: 'new', label: 'New (30 days)' }, { key: 'lost', label: 'Lost' }, { key: 'ips', label: 'Referring IPs' }, { key: 'subnets', label: 'Subnets' }];

// Batch B (E21, E151): Referring IPs / subnets from backlinks/referring_networks (one Backlinks call on Run, about
// $0.02, cached like the other Backlinks pages). Many referring domains on one IP or /24 subnet is the classic
// private-blog-network signal, so the table flags networks that carry 3+ referring domains.
export function networkRows(list) {
  return (list || []).map((n) => ({
    network: n.network_address, domains: n.referring_domains ?? null, mainDomains: n.referring_main_domains ?? null,
    backlinks: n.backlinks ?? null, pages: n.referring_pages ?? null, rank: n.rank ?? null,
    firstSeen: n.first_seen ? String(n.first_seen).slice(0, 10) : null, lost: n.lost_date ? String(n.lost_date).slice(0, 10) : null,
    flag: (n.referring_domains ?? 0) >= 3 ? 'many domains on one network' : '',
  })).sort((a, b) => (b.domains || 0) - (a.domains || 0) || (b.backlinks || 0) - (a.backlinks || 0));
}

async function networksTab({ req, input, dfs, domain, tab, base }) {
  const type = tab === 'subnets' ? 'subnet' : 'ip';
  const label = tab === 'subnets' ? 'subnets' : 'IPs';
  const res = await pull(dfs, E.blNetworks, { target: domain, network_address_type: type, backlinks_status_type: 'live', limit: 100, order_by: ['referring_domains,desc'] }, { ttlDays: BL_TTL, run: input.run });
  if (!res) return { ...base, state: 'empty', message: `Press Run to fetch the referring ${label} for ${domain}: one Backlinks referring_networks call${priceText(req.auth, `, about $0.02`)}. Fetched in the last 7 days shows from the cache${priceText(req.auth, ` at $0`)}.` };
  const rows = networkRows(items(res));
  const flagged = rows.filter((r) => r.flag).length;
  return {
    ...base,
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : `DataForSEO has no referring ${label} for ${domain}.`,
    kpis: [
      { label: `Referring ${label}`, value: first(res)?.total_count ?? rows.length, sub: `showing ${rows.length}` },
      { label: 'Networks with 3+ domains', value: flagged, sub: flagged ? 'look for a link network' : 'no cluster' },
      { label: 'Domains on the top network', value: rows[0]?.domains ?? '—', sub: rows[0]?.network || '' },
    ],
    charts: rows.length ? [{ id: 'rd-net', type: 'bar', title: `Referring domains per ${type} (top 15)`, labels: rows.slice(0, 15).map((r) => r.network), datasets: [{ label: 'Referring domains', data: rows.slice(0, 15).map((r) => r.domains || 0) }] }] : [],
    tables: [{ title: `Referring ${label} (${rows.length})`, columns: [{ key: 'network', label: type === 'ip' ? 'IP' : 'Subnet' }, { key: 'domains', label: 'Referring domains', align: 'right', kind: 'int' }, { key: 'mainDomains', label: 'Main domains', align: 'right', kind: 'int' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'pages', label: 'Pages', align: 'right', kind: 'int' }, { key: 'rank', label: 'Rank', align: 'right' }, { key: 'firstSeen', label: 'First seen' }, { key: 'flag', label: 'Signal' }], rows }],
    source: sourceOf(`DataForSEO Backlinks referring_networks (${type})`, [res]),
    computed: `backlinks/referring_networks/live with network_address_type = ${type}, live backlinks only, top 100 by referring domains. "Many domains on one network" = 3 or more referring domains share the ${type}: unrelated sites rarely do, link networks often do. A signal, not a verdict.`,
  };
}

registerTool('seo/referring-domains', guard(async ({ req, input, dfs, workspace, project, projects, user }) => {
  const domain = cleanDomain(input.domain);
  const base = { tabs: RD_TABS };
  if (!domain) return { ...base, state: 'empty', message: 'Enter a domain to list the domains linking to it.' };
  const tab = RD_TABS.some((t) => t.key === input.tab) ? input.tab : 'active';
  if (tab === 'ips' || tab === 'subnets') return networksTab({ req, input, dfs, domain, tab, base });
  const follow = ['all', 'follow', 'nofollow'].includes(String(req?.query?.follow)) ? String(req.query.follow) : 'all';
  const search = input.include ? cleanDomain(input.include) : '';
  const status = tab === 'lost' ? 'lost' : tab === 'all' ? 'all' : 'live';
  const filters = andFilters([tab === 'new' ? ['first_seen', '>', daysAgo(30)] : null, search ? ['domain', 'like', `%${search}%`] : null]);
  const baseTask = { ...BL_BASE(domain, status), limit: 100, order_by: ['rank,desc'], internal_list_limit: 3, ...(filters ? { filters } : {}), ...(follow !== 'all' ? { backlinks_filters: ['dofollow', '=', follow === 'follow'] } : {}) };
  const page = pageOf(req?.query);
  const task = pagedTask(baseTask, page, 100);
  // The unfiltered Active view (page 1) is the page's primary call; every other variant, and every later page, is one paid call on Run.
  const isPrimary = tab === 'active' && follow === 'all' && !search && page === 1;
  // ---- r13-links ---- first-party imports (live links by definition) join Active and All when no follow filter is set
  const src = sourceFilter(req);
  const imported = (tab === 'active' || tab === 'all') && follow === 'all' ? await importsFor({ workspace, project, projects }, domain) : { rows: [] };
  let res;
  try { res = await pull(dfs, E.blDomains, task, { ttlDays: BL_TTL, run: isPrimary || input.run }); } catch (e) { if (imported.rows.length && needsish(e)) res = null; else throw e; }
  // ---- end r13-links ----
  const runOpts = { ttlDays: BL_TTL, run: input.run };
  const range = RANGE[input.range] || RANGE['6m'];
  const newLost = await pull(dfs, E.blNewLost, { target: domain, date_from: range.from(), date_to: day(new Date()), group_range: range.group, include_subdomains: true }, runOpts);
  const pager = await pagerFor({ req, basePath: '/seo/referring-domains', endpoint: E.blDomains, baseTask, page, size: 100, res });
  if (!res && !imported.rows.length) return { ...base, tables: page > 1 ? [{ title: `Referring domains, page ${page}`, columns: [{ key: 'domain', label: 'Domain' }], rows: [], pager }] : undefined, state: 'empty', message: `Press Run to fetch the ${RD_TABS.find((t) => t.key === tab).label.toLowerCase()} referring domains${follow !== 'all' ? ` (${follow} only)` : ''} for ${domain}: one Backlinks call${priceText(req.auth, `, about $0.03`)}. Fetched in the last 7 days shows here at no cost.` };
  const r = first(res);
  const list = items(res);
  if (!list.length && !imported.rows.length) return { ...base, ...(page > 1 ? { tables: [{ title: `Referring domains, page ${page}`, columns: [{ key: 'domain', label: 'Domain' }], rows: [], pager }] } : {}), state: 'empty', message: `No ${tab === 'lost' ? 'lost' : tab === 'new' ? 'new' : 'live'} referring domains for ${domain} match in DataForSEO's index.`, source: sourceOf('DataForSEO Backlinks', [res]) };
  const opr = await oprFor(list.map((d) => d.domain), input.run, undefined);
  const extra = input.run ? await bridge.fetchExtraLists({ workspace, project, projects }, domain, { providers: req?.providers }) : { lists: [], errors: [] };
  // BUG-033: the same per-domain verdict and authority Backlink Audit shows (authorityEngine.domainVerdicts).
  const impItems = imported.rows.map(importItem);
  const { scored, counts, verdicts } = await sharedVerdicts(list, (d) => d.domain, { domain, otherEndpoint: E.blList, otherTask: AUDIT_TASK, extraItems: impItems });
  const dfsRows = scored.map(({ item: d, level, score, reasons, authority: dfsAuth }) => ({ ...rdRowShared(d, opr.map, dfsAuth), level, toxicity: score, reasons: reasons.join('; '), nofollow: pct(d.referring_pages_nofollow || 0, d.referring_pages || 0), platform: Object.keys(d.referring_links_platform_types || {})[0] || null, lostDate: d.lost_date ? day(d.lost_date) : null, sources: ['DataForSEO'] }));
  let rows = dfsRows;
  const usedSources = ['dataforseo'];
  if (extra.lists.some((l) => l.rows.length)) {
    const merged = bridge.mergeReferringDomains([{ source: 'dataforseo', rows: dfsRows }, ...extra.lists]);
    const byRoot = new Map(dfsRows.map((x) => [bridge.rootDomain(x.domain), x]));
    rows = merged.map((m) => { const d = byRoot.get(m.domain); const lvl = d || (() => { const sc = authorityEngine.score({ domain: m.domain, rank: m.authority == null ? null : m.authority * 10, backlinks_spam_score: m.spam }); return { level: sc.level, toxicity: sc.score, reasons: sc.reasons.join('; ') }; })(); return { ...(d || { domain: m.domain, authority: m.authority, spam: m.spam, backlinks: m.backlinks, firstSeen: m.firstSeen, tld: m.tld, country: m.country }), level: lvl.level, toxicity: lvl.toxicity, reasons: lvl.reasons, sources: m.sources.map((s) => bridge.LABELS[s] || s) }; });
    for (const l of extra.lists) if (l.rows.length) usedSources.push(l.source);
  }
  if (input.run) { await cacheLinkRows(workspace?.id, domain, 'dataforseo', dfsRows); for (const l of extra.lists) await cacheLinkRows(workspace?.id, domain, l.source, l.rows); }
  // ---- r13-links ---- merge imported linking domains (one row per root domain), verdict from the same domainVerdicts
  if (imported.rows.length) {
    const byRoot = new Map(rows.map((x) => [bridge.rootDomain(x.domain), x]));
    for (const d of importedDomains(imported.rows)) {
      if (search && !d.domain.includes(search)) continue;
      const labels = d.sources.map((k) => SOURCE_LABEL[k] || k);
      const cur = byRoot.get(d.domain);
      if (cur) { cur.sources = [...new Set([...(cur.sources || []), ...labels])]; if (cur.backlinks == null) cur.backlinks = d.backlinks; continue; }
      const v = verdicts.get(d.domain) || { level: 'clean', score: 0, reasons: [], authority: null };
      const row = { domain: d.domain, authority: v.authority ?? null, spam: null, backlinks: d.backlinks, firstSeen: null, lastSeen: d.lastSeen, tld: d.tld, country: null, nofollow: null, platform: null, lostDate: null, level: v.level, toxicity: v.score, reasons: (v.reasons || []).join('; '), sources: labels };
      rows.push(row); byRoot.set(d.domain, row);
      counts[v.level] = (counts[v.level] || 0) + 1;
    }
    for (const k of new Set(imported.rows.map((x) => x.source))) usedSources.push(k);
    if (!res) usedSources.splice(usedSources.indexOf('dataforseo'), 1);
  }
  if (src !== 'all') rows = rows.filter((x) => (x.sources || []).includes(SOURCE_LABEL[src]));
  // ---- end r13-links ----
  rows = rows.map((x) => ({ ...x, href: domainLink(x.domain) }));
  const nl = items(newLost).slice().sort((a, b) => new Date(a.date) - new Date(b.date));
  const hist = bucketAuthority(rows.map((x) => x.authority));
  const dofollowDomains = rows.filter((x) => x.nofollow != null && x.nofollow < 100).length;
  const charts = [{ id: 'rd-auth', type: 'bar', title: 'Referring domains by authority', labels: AUTH_BUCKETS, datasets: [{ label: 'Domains', data: hist }], note: authorityNote(opr, rows) }];
  if (nl.length) charts.push({ id: 'rd-newlost', type: 'bar', title: `New vs lost referring domains (${input.range})`, labels: nl.map((x) => day(x.date)), datasets: [{ label: 'New', data: nl.map((x) => x.new_referring_domains) }, { label: 'Lost', data: nl.map((x) => -(x.lost_referring_domains || 0)) }] });
  return {
    ...base,
    ...(imported.rows.length ? { view: 'seo-backlinks' } : {}), // r13-links: the source chips render in the links view
    state: 'ok',
    kpis: [
      { label: 'Referring domains', value: bridge.coverageLabel(Math.max(r?.total_count ?? 0, rows.length), usedSources), sub: `${RD_TABS.find((t) => t.key === tab).label.toLowerCase()} · showing ${rows.length} by authority` },
      { label: 'Avg authority', value: r0(avg(rows.map((x) => x.authority))), sub: 'fetched set' },
      { label: 'With dofollow links', value: `${pct(dofollowDomains, rows.length)}%`, sub: 'of fetched domains' },
      { label: 'Flagged', value: counts.toxic + counts.suspect, sub: `${counts.toxic} toxic · ${counts.suspect} suspect (fetched set)` },
    ],
    charts,
    tables: [{
      title: `Referring domains (${rows.length} of ${fmtN(Math.max(r?.total_count ?? 0, rows.length))})${src !== 'all' ? ` · ${SOURCE_LABEL[src]}` : ''}`,
      columns: [{ key: 'domain', label: 'Domain', link: 'href' }, { key: 'sources', label: 'Sources', kind: 'chip' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'backlinks', label: 'Backlinks', align: 'right', kind: 'int' }, { key: 'nofollow', label: 'Nofollow %', align: 'right' }, { key: 'firstSeen', label: 'First seen' }, { key: 'lostDate', label: 'Lost', hidden: tab !== 'lost' && tab !== 'all' }, { key: 'tld', label: 'TLD' }, { key: 'country', label: 'Country' }, { key: 'platform', label: 'Platform' }, { key: 'spam', label: 'Spam', align: 'right' }, { key: 'level', label: 'Risk' }, { key: 'reasons', label: 'Why' }],
      rows,
      pager,
      note: `Domain links open Domain Overview. ${extra.errors.length ? `Provider errors: ${extra.errors.map((e) => `${e.source}: ${e.error}`).join('; ')}` : ''}`.trim(),
    }],
    extra: { follow, search, src, sourceChips: imported.rows.length ? LINK_SOURCES.map((k) => ({ key: k, label: k === 'all' ? 'All sources' : SOURCE_LABEL[k], active: k === src })) : null },
    source: sourceOf('DataForSEO Backlinks referring_domains', [res, newLost].filter(Boolean), [...new Set(usedSources.filter((s) => s !== 'dataforseo'))].map((s) => bridge.LABELS[s] || s)),
    computed: `Active = live referring domains; All = live plus lost (backlinks_status_type all); New = first_seen in the last 30 days; Lost = backlinks_status_type lost. Follow / nofollow uses backlinks_filters on dofollow, so the counts are computed over only those links. Search is a "like" filter on the domain. Each variant is one Backlinks call cached 7 days; only the unfiltered Active view (page 1) runs without Run. ?page=N reads the next 100 rows (same call with offset, its own cache entry). Sorted by DataForSEO rank; Authority = rank ÷ 10 (OpenPageRank when configured). Source chips list every index that returned the domain (www./subdomains fold into the root domain). ${authorityEngine.explain()} Referring-domain rows carry no IP, so the IP/subnet signals are not applied on this page (see Backlink Audit).`,
  };
}));

// =====================================================================================
// Backlink Audit
// =====================================================================================
async function listsFor(projectId) {
  if (!projectId) return { disavow: [], whitelist: [] };
  try {
    const rows = await q('SELECT domain, mode, reason, created_at FROM disavow_lists WHERE project_id = ? ORDER BY created_at DESC', [projectId]);
    return { disavow: rows.filter((r) => r.mode === 'disavow'), whitelist: rows.filter((r) => r.mode === 'whitelist') };
  } catch { return { disavow: [], whitelist: [] }; }
}

async function applyListAction({ req, workspace, project }) {
  const action = String(req?.query?.action || '');
  if (!['whitelist', 'disavow', 'undo'].includes(action)) return null;
  const host = bridge.rootDomain(req.query.host || '');
  if (!project) return 'Create or pick a project first: whitelist and disavow lists are stored per project.';
  if (!host) return 'No linking domain was given.';
  if (action === 'undo') {
    await q('DELETE FROM disavow_lists WHERE project_id = ? AND domain = ?', [project.id, host]);
    return `${host} removed from your lists.`;
  }
  // a domain is on one list at a time
  await q('DELETE FROM disavow_lists WHERE project_id = ? AND domain = ?', [project.id, host]);
  await q('INSERT INTO disavow_lists (workspace_id, project_id, domain, mode, reason) VALUES (?, ?, ?, ?, ?)', [workspace.id, project.id, host, action, String(req.query.reason || 'from Backlink Audit').slice(0, 255)]);
  return action === 'whitelist' ? `${host} whitelisted: it is kept out of the disavow file.` : `${host} added to the disavow list.`;
}

registerTool('seo/backlink-audit', guard(async ({ req, input, dfs, workspace, project, projects, user }) => {
  const domain = cleanDomain(input.domain);
  let flash;
  try { flash = await applyListAction({ req, workspace, project }); } catch (e) { flash = `Could not update the list: ${e.message}`; }
  // ---- r13-links ---- first-party imports: the action (POST only), the panel, and the rows merged into the scored set
  let imp = null;
  try { imp = await importAction({ req, workspace, project, projects, user }, domain); } catch (e) { imp = { error: true, message: `Import failed: ${e.message}` }; }
  if (imp) flash = imp.message;
  const firstParty = await firstPartyPanel({ workspace, project, projects }, domain);
  const view = { view: 'seo-backlink-audit', flash, extra: { firstParty } };
  if (!domain) return { ...view, state: 'empty', message: 'Enter a domain to score its backlinks for toxicity.' };
  const imported = await importsFor({ workspace, project, projects }, domain);
  const src = sourceFilter(req);
  let summary = null; let links = null; let dfsNote = null;
  try {
    [summary, links] = await Promise.all([
      pull(dfs, E.blSummary, { ...BL_BASE(domain), internal_list_limit: 5 }, { ttlDays: BL_TTL, run: true }),
      pull(dfs, E.blList, AUDIT_TASK(domain), { ttlDays: BL_TTL, run: true }),
    ]);
  } catch (e) {
    if (!needsish(e)) throw e;
    // no cached DataForSEO list: the imports alone are scored; with none, the Run note keeps the import flash visible
    if (!imported.rows.length && !flash && !firstParty.own) throw e; // not ours, nothing to show: the shared guard explains it
    if (!imported.rows.length && e.code === 'needs_credentials') return { ...view, state: 'needs', message: 'This page is fed by DataForSEO and no credentials are configured. Import the Search Console Links export above to score your own links without it.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD', how: 'Set both in the environment and restart the app. Nothing on this page is estimated locally.' }, computed: 'No call was made. Figures appear only after a real DataForSEO response; none are invented.' };
    if (!imported.rows.length) return { ...view, state: 'empty', message: e.message, computed: 'Nothing was fetched: this page was opened without Run, so it reads the cache only (D-402). Press Run to buy the call; the price is in the message.' };
    dfsNote = e.message;
  }
  const s = first(summary);
  const list = mergeLinkItems(items(links), imported.rows);
  if (!list.length) return { ...view, state: 'empty', message: `No live backlinks for ${domain} in DataForSEO's index.`, source: sourceOf('DataForSEO Backlinks', [summary, links]) };
  // ---- end r13-links ----
  const lists = await listsFor(project?.id);
  const white = new Set(lists.whitelist.map((x) => x.domain));
  const dis = new Set(lists.disavow.map((x) => x.domain));
  // BUG-033: one verdict per linking domain, shared with Referring Domains; link-level flags ride along as reasons.
  const { scored, counts } = await sharedVerdicts(list, (b) => b.domain_from, { domain, otherEndpoint: E.blDomains, otherTask: RD_PRIMARY_TASK });
  const reasonCount = new Map();
  for (const x of scored) for (const rsn of x.reasons) { const k = rsn.replace(/\(.*\)|\d+/g, '').trim(); reasonCount.set(k, (reasonCount.get(k) || 0) + 1); }
  const isWhite = (x) => white.has(bridge.rootDomain(x.item.domain_from));
  const flagged = scored.filter((x) => x.level !== 'clean' && !isWhite(x) && matchesSource(x.item._sources, src)).sort((a, b) => b.score - a.score);
  const flaggedAuth = new Map(flagged.map((x) => [x.item, x.authority]));
  const rows = flagged.map(({ item: b, level, score, reasons }) => {
    const host = bridge.rootDomain(b.domain_from);
    const onDis = dis.has(host);
    return { level, score, reasons: reasons.join('; '), urlFrom: b.url_from || `${b.domain_from} (site only)`, source: sourcesText(b._sources), domain: b.domain_from, authority: flaggedAuth.get(b) ?? authorityEngine.authority(b.domain_from_rank), anchor: b.anchor || (b.alt ? `[img] ${b.alt}` : null), dofollow: b.dofollow ? 'dofollow' : 'nofollow', urlTo: b.url_to, firstSeen: b.first_seen ? day(b.first_seen) : null, spam: b.backlink_spam_score, listed: onDis ? 'disavowed' : null, actions: project ? [onDis ? { label: 'Undo', href: '/seo/backlink-audit', method: 'post', body: { action: 'undo', host, domain } } : { label: 'Disavow', href: '/seo/backlink-audit', method: 'post', body: { action: 'disavow', host, domain } }, { label: 'Whitelist', href: '/seo/backlink-audit', method: 'post', body: { action: 'whitelist', host, domain } }] : [] };
  });
  // disavow.txt: toxic domains that are not whitelisted, plus everything on the manual disavow list.
  const toxicDomains = [...new Set(flagged.filter((x) => x.level === 'toxic').map((x) => bridge.rootDomain(x.item.domain_from)))];
  const disavowSet = [...new Set([...toxicDomains, ...dis])].filter((d) => !white.has(d)).sort();
  // The old draft listed the linking host exactly as DataForSEO reported it; keep that for hosts we scored.
  const hostFor = new Map(flagged.map((x) => [bridge.rootDomain(x.item.domain_from), x.item.domain_from]));
  const disavow = disavowSet.map((d) => ({ line: `domain:${hostFor.get(d) || d}` }));
  // monitor: toxic domains seen on the previous audit of this target
  let monitor = { available: false, newToxic: [], baseline: false };
  try {
    const prev = new Set((await q('SELECT root_domain FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = "audit"', [workspace.id, domain])).map((r) => r.root_domain));
    const newToxic = toxicDomains.filter((d) => !prev.has(d));
    if (toxicDomains.length) await q('INSERT INTO link_rows (workspace_id, domain, root_domain, source, spam_score) VALUES ? ON DUPLICATE KEY UPDATE fetched_at = NOW(), spam_score = VALUES(spam_score)', [toxicDomains.map((d) => [workspace.id, domain, d, 'audit', 100])]);
    monitor = { available: true, baseline: prev.size === 0, newToxic: prev.size === 0 ? [] : newToxic };
  } catch { /* monitor is best effort */ }
  const share = pct(counts.toxic, scored.length);
  // r13-links: every scored link (all sources), filtered by ?src=
  const allRows = scored.filter((x) => matchesSource(x.item._sources, src)).map(({ item: b, level, score: sc, authority: au }) => ({ urlFrom: b.url_from || `${b.domain_from} (site only)`, source: sourcesText(b._sources), domain: b.domain_from, level, score: sc, authority: au ?? authorityEngine.authority(b.domain_from_rank), anchor: b.anchor || null, urlTo: b.url_to || null, lastSeen: b.last_seen ? day(b.last_seen) : null }));
  const listRows = (arr, mode) => arr.map((x) => ({ domain: x.domain, reason: x.reason, since: x.created_at ? day(x.created_at) : null, actions: [{ label: 'Undo', href: '/seo/backlink-audit', method: 'post', body: { action: 'undo', host: x.domain, domain } }] }));
  const listCols = [{ key: 'domain', label: 'Linking domain' }, { key: 'reason', label: 'Reason' }, { key: 'since', label: 'Since' }, { key: 'actions', label: 'Action', kind: 'actions' }];
  return {
    ...view,
    state: 'ok',
    kpis: [
      { label: 'Toxic', value: counts.toxic, sub: `of ${scored.length} links scored` },
      { label: 'Suspect', value: counts.suspect, sub: 'worth a look' },
      { label: 'Clean', value: counts.clean, sub: 'no signal fired' },
      { label: 'Toxic share', value: `${share}%`, sub: 'in the scored set' },
      { label: 'Backlinks (index)', value: s?.backlinks ?? '—', sub: s ? `${s.referring_domains} referring domains · spam ${s.backlinks_spam_score ?? '—'}` : (dfsNote ? 'DataForSEO not fetched yet (Run)' : '') },
      ...(imported.rows.length ? [{ label: 'Links scored by source', value: `${scored.filter((x) => x.item._sources.includes('dataforseo')).length} / ${scored.filter((x) => x.item._sources.includes('gsc')).length} / ${scored.filter((x) => x.item._sources.includes('bing')).length}`, sub: 'DataForSEO / Search Console / Bing (deduped by linking URL)' }] : []),
      { label: 'New toxic since last run', value: monitor.available ? (monitor.baseline ? 'baseline set' : monitor.newToxic.length) : '—', sub: monitor.available ? (monitor.baseline ? 'first audit of this domain; next run shows what is new' : monitor.newToxic.slice(0, 3).join(', ') || 'nothing new') : 'monitor unavailable' },
    ],
    charts: [
      { id: 'ba-levels', type: 'doughnut', title: 'Risk split', labels: ['toxic', 'suspect', 'clean'], datasets: [{ label: 'Links', data: [counts.toxic, counts.suspect, counts.clean] }] },
      { id: 'ba-reasons', type: 'bar', title: 'Signals fired', labels: [...reasonCount.keys()], datasets: [{ label: 'Links', data: [...reasonCount.values()] }] },
    ],
    tables: [
      { title: `Flagged links (${rows.length})`, columns: [{ key: 'level', label: 'Risk' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'reasons', label: 'Why' }, { key: 'urlFrom', label: 'Source page' }, { key: 'source', label: 'Source' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'anchor', label: 'Anchor' }, { key: 'dofollow', label: 'Follow' }, { key: 'spam', label: 'DFS spam', align: 'right' }, { key: 'urlTo', label: 'Target' }, { key: 'firstSeen', label: 'First seen' }, { key: 'listed', label: 'List' }, { key: 'actions', label: 'Action', kind: 'actions' }], rows, note: rows.length ? 'Review before acting: a heuristic flags, a human decides.' : 'Nothing flagged in the 100 links scored.' },
      { title: 'disavow.txt', columns: [{ key: 'line', label: 'disavow.txt line' }], rows: disavow, note: "One line per linking domain (domain:host). Search Console's disavow tool wants a plain .txt: download it from the panel above, or export this table as CSV and save the single column as disavow.txt. RankHub never submits it." },
      { title: 'Disavow list (manual)', columns: listCols, rows: listRows(lists.disavow), note: project ? 'Domains you added with the Disavow action. They are always in disavow.txt.' : 'Pick a project to keep lists.' },
      { title: 'Whitelist (kept)', columns: listCols, rows: listRows(lists.whitelist), note: project ? 'Domains you marked as fine. They are skipped by the flags and by disavow.txt.' : 'Pick a project to keep lists.' },
      // ---- r13-links ---- every scored link with its source (the flagged table above shows only the risky ones)
      { title: `All scored links (${allRows.length})${src !== 'all' ? ` · ${SOURCE_LABEL[src]}` : ''}`, columns: [{ key: 'urlFrom', label: 'Source page' }, { key: 'source', label: 'Source' }, { key: 'domain', label: 'Linking domain' }, { key: 'level', label: 'Risk' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'anchor', label: 'Anchor' }, { key: 'urlTo', label: 'Target' }, { key: 'lastSeen', label: 'Last seen / crawled' }], rows: allRows, note: imported.rows.length ? `DataForSEO's 100 riskiest links plus ${imported.rows.length} first-party row(s) imported for this project (Search Console Links export, Bing Webmaster Tools), deduped by linking URL.` : 'DataForSEO only. Import the Search Console Links export (panel above) to add the links Google reports for your site.' },
    ],
    extra: { disavowText: disavow.map((d) => d.line).join('\n'), domain, projectId: project?.id || null, monitor, firstParty, src, sourceChips: imported.rows.length ? LINK_SOURCES.map((k) => ({ key: k, label: k === 'all' ? 'All sources' : SOURCE_LABEL[k], active: k === src })) : null },
    source: sourceOf('DataForSEO Backlinks + RankHub toxicity heuristic', [summary, links].filter(Boolean), imported.rows.length ? [...new Set(imported.rows.map((r) => SOURCE_LABEL[r.source]))].map((n) => `${n} import`) : []),
    computed: `${dfsNote ? `DataForSEO was not fetched (${dfsNote}); the scored set is the first-party import only. ` : ''}${imported.rows.length ? `First-party links: ${imported.rows.length} row(s) from the Search Console Links export / Bing Webmaster Tools for this project, scored with the same per-domain verdict (they carry no rank or spam score, so only the TLD and anchor signals can fire on an imported-only domain). ` : ''}Scored the 100 live links with the highest DataForSEO spam score (then lowest rank): the riskiest slice of the profile, not a random sample, so the shares above describe that slice. disavow.txt = toxic linking domains that are not whitelisted, plus your manual disavow list; a whitelisted domain never appears. New toxic since last run compares this audit's toxic domains with the previous audit of the same target (stored in link_rows, source "audit"). ${authorityEngine.explain()}`,
  };
}));

// =====================================================================================
// Backlink Gap (phase B logic kept; domain links open Domain Overview)
// =====================================================================================
registerTool('seo/backlink-gap', guard(async ({ req, input, dfs }) => {
  const domain = cleanDomain(input.domain);
  const comps = [...new Set(input.competitors.map(cleanDomain).filter((c) => c && c !== domain))].slice(0, 4);
  if (!domain || !comps.length) return { state: 'empty', message: 'Enter your domain and one to four competitors to find domains that link to them but not to you.' };
  const targets = Object.fromEntries(comps.map((c, i) => [String(i + 1), c]));
  const res = await pull(dfs, E.blIntersection, { targets, exclude_targets: [domain], intersection_mode: 'partial', limit: 100, order_by: ['1.rank,desc'], include_subdomains: true, exclude_internal_backlinks: true, internal_list_limit: 5 }, { ttlDays: BL_TTL, run: input.run });
  if (!res) return { state: 'empty', message: `Press Run to find link prospects across ${comps.length} competitor(s) (one Backlinks call${priceText(req.auth, `, about $0.03`)}).` };
  const r = first(res);
  const list = items(res);
  if (!list.length) return { state: 'empty', message: 'No referring domains link to those competitors without also linking to you.', source: sourceOf('DataForSEO Backlinks', [res]) };
  const rows = list.map((it) => {
    const di = it.domain_intersection || {};
    const entries = Object.values(di).filter(Boolean);
    const refDomain = entries[0]?.target || null;
    const rank = Math.max(...entries.map((e) => e.rank || 0));
    const row = { domain: refDomain, href: domainLink(refDomain), authority: authorityEngine.authority(rank), linksTo: it.summary?.intersections_count ?? entries.length, spam: Math.max(...entries.map((e) => e.backlinks_spam_score || 0)), firstSeen: entries[0]?.first_seen ? day(entries[0].first_seen) : null };
    comps.forEach((c, i) => { row[`c${i + 1}`] = di[String(i + 1)]?.backlinks ?? 0; });
    return row;
  });
  const all = rows.filter((x) => x.linksTo >= comps.length).length;
  return {
    state: 'ok',
    kpis: [
      { label: 'Prospects', value: r.total_count ?? rows.length, sub: `referring domains · showing ${rows.length}` },
      { label: 'Link to all competitors', value: all, sub: 'in the fetched set' },
      { label: 'Avg authority', value: r0(avg(rows.map((x) => x.authority))), sub: 'RankHub Authority, fetched set' },
      { label: 'Competitors', value: comps.length, sub: comps.join(', ') },
    ],
    charts: [{ id: 'bg-auth', type: 'bar', title: 'Prospects by authority', labels: AUTH_BUCKETS, datasets: [{ label: 'Referring domains', data: bucketAuthority(rows.map((x) => x.authority)) }] }],
    tables: [{
      title: 'Prospects (domains linking to competitors, not to you)',
      columns: [{ key: 'domain', label: 'Referring domain', link: 'href' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'linksTo', label: 'Links to', align: 'right' }, ...comps.map((c, i) => ({ key: `c${i + 1}`, label: `→ ${c}`, align: 'right', kind: 'int' })), { key: 'spam', label: 'Spam', align: 'right' }, { key: 'firstSeen', label: 'First seen' }],
      rows,
      note: 'Click a domain to open its Domain Overview.',
    }],
    source: sourceOf('DataForSEO Backlinks domain_intersection', [res]),
    computed: `backlinks/domain_intersection with the competitors as targets and your domain in exclude_targets, intersection_mode partial (a domain counts if it links to at least one competitor). "Links to" = how many of the competitors it links to. Authority = highest DataForSEO rank among those links ÷ 10. Sorted by rank of the link to the first competitor. Keyword-based prospecting is not offered: this tool has no keywords.`,
  };
}));

// ---- r13-links ----
// Item 2: TLD and country tables from the cached backlinks/summary ($0: read from api_cache, never bought here). The
// Overview and the Audit each buy the summary on Run; any cached copy for this target in the last 7 days feeds both tabs.
// Imported first-party domains (our own projects) are counted beside it, so a TLD the index misses still shows.
async function cachedSummary(domain) {
  for (const task of [{ ...BL_BASE(domain), include_indirect_links: false, internal_list_limit: 10 }, { ...BL_BASE(domain), internal_list_limit: 5 }]) {
    const hit = await peek(E.blSummary, task).catch(() => null);
    if (first(hit)) return hit;
  }
  // any other cached summary task for the same target (a different internal_list_limit, an API call)
  const rows = await q('SELECT params, response, fetched_at, ttl_days FROM api_cache WHERE endpoint = ? ORDER BY fetched_at DESC LIMIT 50', [E.blSummary + (config.dataforseo.sandbox ? '#sandbox' : '')]).catch(() => []);
  for (const r of rows) {
    let params = r.params;
    try { if (typeof params === 'string') params = JSON.parse(params); } catch { params = null; }
    const t = Array.isArray(params) ? params[0] : params;
    if (!t || cleanDomain(t.target) !== domain) continue;
    if ((Date.now() - new Date(r.fetched_at).getTime()) / 86400000 > Number(r.ttl_days || BL_TTL)) continue;
    try { const raw = JSON.parse(r.response); return { result: extractResult(raw), cost: 0, cached: true, fetchedAt: new Date(r.fetched_at), peeked: true }; } catch { /* skip a broken row */ }
  }
  return null;
}

export function breakdownRows(obj, { label = 'key' } = {}) {
  const e = Object.entries(obj || {}).filter(([k]) => k !== '' && k != null);
  const total = e.reduce((n, [, v]) => n + (Number(v) || 0), 0);
  return e.map(([k, v]) => ({ [label]: k, links: Number(v) || 0, share: total ? Math.round((Number(v) / total) * 1000) / 10 : null })).sort((a, b) => b.links - a.links);
}

async function summaryTableTab({ tab, domain, workspace, project, projects }) {
  const summary = await cachedSummary(domain);
  const s = first(summary);
  const imported = await importsFor({ workspace, project, projects }, domain);
  const impDomains = importedDomains(imported.rows);
  const isTld = tab === 'tld';
  const rdCache = items(await peek(E.blDomains, RD_PRIMARY_TASK(domain)).catch(() => null));
  if (!s && !(isTld && impDomains.length)) {
    return { state: 'empty', message: `No cached backlink summary for ${domain} yet. Open Overview and press Run (one Backlinks summary call); this tab then reads that copy at $0 for 7 days.`, extra: { tab }, source: { name: 'DataForSEO Backlinks summary (cache)', fetchedAt: new Date(), cost: 0, cached: true }, computed: 'Nothing was fetched: this tab only reads the cached summary.' };
  }
  let rows;
  if (isTld) {
    const base = breakdownRows(s?.referring_links_tld, { label: 'tld' });
    const domainsBy = new Map();
    for (const d of rdCache) { const t = String(d.domain || '').split('.').pop(); domainsBy.set(t, (domainsBy.get(t) || 0) + 1); }
    const impBy = new Map();
    for (const d of impDomains) impBy.set(d.tld, (impBy.get(d.tld) || 0) + 1);
    const keys = new Set([...base.map((r) => r.tld), ...impBy.keys()]);
    rows = [...keys].map((t) => { const b = base.find((r) => r.tld === t); return { tld: `.${t}`, links: b?.links ?? null, share: b?.share ?? null, domains: domainsBy.get(t) ?? null, imported: impBy.get(t) ?? 0 }; })
      .sort((a, b) => (b.links ?? -1) - (a.links ?? -1) || b.imported - a.imported);
  } else {
    rows = breakdownRows(s?.referring_links_countries, { label: 'country' }).map((r) => ({ ...r, country: r.country || '(unknown)' }));
  }
  const cols = isTld
    ? [{ key: 'tld', label: 'TLD' }, { key: 'links', label: 'Links (index)', align: 'right', kind: 'int' }, { key: 'share', label: 'Share of links', align: 'right', kind: 'pct' }, { key: 'domains', label: 'Ref. domains (fetched list)', align: 'right', kind: 'int' }, ...(impDomains.length ? [{ key: 'imported', label: 'Imported domains', align: 'right', kind: 'int' }] : [])]
    : [{ key: 'country', label: 'Country' }, { key: 'links', label: 'Links (index)', align: 'right', kind: 'int' }, { key: 'share', label: 'Share of links', align: 'right', kind: 'pct' }];
  return {
    state: rows.length ? 'ok' : 'empty',
    message: rows.length ? undefined : `The cached summary for ${domain} carries no ${isTld ? 'TLD' : 'country'} breakdown.`,
    kpis: [
      { label: isTld ? 'TLDs' : 'Countries', value: rows.length, sub: s ? 'in the cached summary' : 'imported domains only' },
      { label: 'Top', value: rows[0] ? (isTld ? rows[0].tld : rows[0].country) : '—', sub: rows[0] && rows[0].share != null ? `${rows[0].share}% of links` : '' },
      { label: 'Backlinks (index)', value: s?.backlinks ?? '—', sub: summary ? `summary cached ${day(summary.fetchedAt)}` : 'no cached summary' },
    ],
    charts: rows.length ? [{ id: `bl-${tab}-table`, type: 'bar', title: isTld ? 'Links by TLD' : 'Links by country', labels: rows.slice(0, 15).map((r) => (isTld ? r.tld : r.country)), datasets: [{ label: 'Links', data: rows.slice(0, 15).map((r) => r.links ?? 0) }] }] : [],
    tables: [{ title: isTld ? `Referring links by TLD (${rows.length})` : `Referring links by country (${rows.length})`, columns: cols, rows, note: isTld ? 'Links = referring_links_tld from the summary (link counts, not domains). Ref. domains counts the cached referring-domain list (top 100 by rank) by TLD; Imported domains counts first-party linking domains of this project.' : 'Links = referring_links_countries from the summary (link counts by the linking server country; an empty key is shown as "(unknown)").' }],
    extra: { tab },
    source: { name: `DataForSEO Backlinks summary (cache${summary ? `, ${day(summary.fetchedAt)}` : ''})${impDomains.length ? ' + first-party imports' : ''}`, fetchedAt: summary?.fetchedAt || new Date(), cost: 0, cached: true },
    computed: `Read from the cached backlinks/summary for ${domain} (no call made, $0). ${isTld ? 'TLD = the last label of the linking host.' : 'Country = the linking server location DataForSEO reports.'} Shares = row links divided by all links in the breakdown.`,
  };
}

// Item 6: calendar heat map over stored history ($0): rank checks (rank_runs), backlink snapshots (backlink_snapshots),
// lost-link alerts (link_alerts) and first-party imports (backlink_import_batches) per day, last 26 weeks.
async function calendarTab({ domain, workspace, project, projects }) {
  const p = (domain ? ownProjectFor({ project, projects }, domain) : null) || project;
  if (!p) return { state: 'empty', message: 'Pick a project: the calendar reads that project\'s stored rank checks and backlink snapshots.', extra: { tab: 'calendar' } };
  const grid = await calendarGrid(workspace.id, p.id, p.domain, { days: 182 });
  const active = grid.days.filter((d) => d.total);
  return {
    state: 'ok',
    kpis: [
      { label: 'Active days', value: active.length, sub: `of ${grid.days.length} (last 26 weeks)` },
      { label: 'Rank checks', value: grid.totals.rankChecks, sub: `${grid.totals.rankDays} day(s) with a check` },
      { label: 'Backlink snapshots', value: grid.totals.snapshots, sub: `${grid.totals.lost} lost-link alert(s)` },
      { label: 'Imports', value: grid.totals.imports, sub: 'Search Console / Bing link imports' },
    ],
    tables: [{ title: `Days with activity (${active.length})`, columns: [{ key: 'date', label: 'Day' }, { key: 'rankChecks', label: 'Rank checks', align: 'right', kind: 'int' }, { key: 'avgPos', label: 'Avg position', align: 'right' }, { key: 'snapshots', label: 'Backlink snapshots', align: 'right', kind: 'int' }, { key: 'domains', label: 'Linking domains (snapshot)', align: 'right', kind: 'int' }, { key: 'lost', label: 'Lost-link alerts', align: 'right', kind: 'int' }, { key: 'imports', label: 'Imports', align: 'right', kind: 'int' }], rows: active.slice().reverse() }],
    extra: { tab: 'calendar', calendar: grid, project: { id: p.id, domain: p.domain } },
    source: { name: 'RankHub database (rank_runs, backlink_snapshots, link_alerts, backlink_import_batches)', fetchedAt: new Date(), cost: 0, cached: false },
    computed: 'One cell per day, Monday to Sunday rows per week column. Cell level 0-4 = quartile of that day event count (rank checks + backlink snapshots + lost alerts + imports) against the busiest day in the window. Avg position = mean of the day non-null positions. Read from stored history only; nothing is fetched.',
  };
}
// ---- end r13-links ----
