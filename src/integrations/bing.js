// Bing Webmaster Tools API adapter (DATA-BRIDGE B1). Dormant until BING_WEBMASTER_API_KEY is
// set. Only works for sites that are verified in the owner's Bing Webmaster account, so it
// is a first-party rung for OUR projects, never for competitors.
// Reads process.env directly (config.js is phase A's file).
//
// Env: BING_WEBMASTER_API_KEY  (Bing Webmaster Tools -> Settings -> API access -> API key)
const BASE = 'https://ssl.bing.com/webmaster/api.svc/json/';
export const NAME = 'bing';
export const ENV = ['BING_WEBMASTER_API_KEY'];

export function isConfigured(env = process.env) {
  return !!env.BING_WEBMASTER_API_KEY;
}

export function needs() {
  return { what: 'a Bing Webmaster Tools API key (site must be verified in Bing)', envVar: 'BING_WEBMASTER_API_KEY', how: 'Bing Webmaster Tools -> Settings -> API access -> generate a key, add and verify the site, set the key in the environment and restart. Inbound links for our own sites only.' };
}

// --- Rank & traffic stats (2026-11-30: the optimizer half of the Bing lane) -----------------------
// Same fixed host, same key, method allowlist (mirrors src/backlinks/bing-wmt.js). The stats methods
// are read-only and first-party only: they answer for sites verified in the key owner's Bing
// Webmaster account. Response rows carry /Date(ms)/ stamps and per-day granularity, so the
// normalizers below aggregate to the exact row shapes the SEO optimizer already consumes from GSC:
//   queryPages: [{ query, page: null, clicks, impressions, ctr, position }]
//   pages:      [{ page, clicks, impressions, ctr, position }]
// Position is the impressions-weighted mean of AverageImpressionPosition across days; ctr is
// clicks / impressions (recomputed, never the API's rounded field). A 400/401/403 from Bing — most
// often "NotAuthorized", the site is not verified in the account that owns the key — is surfaced as
// code 'not_authorized' so callers can say exactly that instead of a generic failure.
const STATS_METHODS = new Set(['GetRankAndTrafficStats', 'GetQueryStats', 'GetPageStats', 'GetCrawlStats']);
export const BING_STATS_HOST = 'ssl.bing.com';

export function buildStatsUrl(method, params, key) {
  if (!STATS_METHODS.has(method)) throw Object.assign(new Error(`Bing stats method not allowed: ${method}`), { code: 'bad_method' });
  const u = new URL(method, BASE);
  for (const [k, v] of Object.entries(params || {})) u.searchParams.set(k, String(v));
  u.searchParams.set('apikey', key);
  if (u.protocol !== 'https:' || u.hostname !== BING_STATS_HOST || !u.pathname.startsWith('/webmaster/api.svc/json/')) throw Object.assign(new Error('Refused: the Bing request left its fixed host.'), { code: 'ssrf' });
  return u;
}

// Bing returns dates as "/Date(1735689600000)/" (sometimes with a tz suffix) or plain ISO strings.
export function bingDate(v) {
  if (v == null) return null;
  const m = String(v).match(/\/Date\((-?\d+)(?:[+-]\d{4})?\)\//);
  if (m) return new Date(Number(m[1])).toISOString().slice(0, 10);
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function ctrOf(clicks, impressions, apiCtr) {
  if (impressions > 0) return clicks / impressions;
  const c = Number(apiCtr);
  if (!Number.isFinite(c)) return 0;
  return c > 1 ? c / 100 : c; // the API field is a percent in some responses, a ratio in others
}

// Per-day query rows -> one row per query (the GSC queryPages shape, page unknown at this grain).
export function normalizeQueryStats(d) {
  const byQuery = new Map();
  for (const r of (Array.isArray(d) ? d : d?.QueryStats || d?.Details || [])) {
    const query = String(r.Query || '').trim();
    if (!query) continue;
    const clicks = num(r.Clicks); const impressions = num(r.Impressions);
    const cur = byQuery.get(query) || { query, page: null, clicks: 0, impressions: 0, posWeighted: 0, days: 0 };
    cur.clicks += clicks; cur.impressions += impressions;
    cur.posWeighted += num(r.AverageImpressionPosition) * impressions; cur.days += 1;
    byQuery.set(query, cur);
  }
  return [...byQuery.values()].map(({ posWeighted, days, ...row }) => ({
    ...row,
    ctr: ctrOf(row.clicks, row.impressions, null),
    position: row.impressions > 0 ? posWeighted / row.impressions : 0,
    days,
  })).sort((a, b) => b.impressions - a.impressions);
}

// Per-day page rows -> one row per page (the GSC pages shape).
export function normalizePageStats(d) {
  const byPage = new Map();
  for (const r of (Array.isArray(d) ? d : d?.PageStats || d?.Details || [])) {
    const page = String(r.Page || r.Query || '').trim();
    if (!page) continue;
    const clicks = num(r.Clicks); const impressions = num(r.Impressions);
    const cur = byPage.get(page) || { page, clicks: 0, impressions: 0, posWeighted: 0, days: 0 };
    cur.clicks += clicks; cur.impressions += impressions;
    cur.posWeighted += num(r.AverageImpressionPosition) * impressions; cur.days += 1;
    byPage.set(page, cur);
  }
  return [...byPage.values()].map(({ posWeighted, days, ...row }) => ({
    ...row,
    ctr: ctrOf(row.clicks, row.impressions, null),
    position: row.impressions > 0 ? posWeighted / row.impressions : 0,
    days,
  })).sort((a, b) => b.impressions - a.impressions);
}

// Query rows keyed by page as well: GetQueryStats has no page grain, so the optimizer's
// query+page actions use the site-level rows with page null (handled by the queue builder).
export function normalizeRankTraffic(d) {
  return (Array.isArray(d) ? d : []).map((r) => ({
    date: bingDate(r.Date), clicks: num(r.Clicks), impressions: num(r.Impressions),
  })).filter((r) => r.date).sort((a, b) => (a.date < b.date ? -1 : 1));
}

async function callStats(method, siteUrl, { http = fetch, env = process.env } = {}) {
  if (!isConfigured(env)) throw Object.assign(new Error('Bing Webmaster is not configured.'), { code: 'needs_credentials', needs: needs() });
  const u = buildStatsUrl(method, { siteUrl }, env.BING_WEBMASTER_API_KEY);
  const res = await http(u.toString(), { headers: { Accept: 'application/json' }, redirect: 'error' });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const why = json.Message || json.message || json.ErrorCode || `HTTP ${res.status}`;
    const notAuth = res.status === 400 || res.status === 401 || res.status === 403 || /not\s?authorized/i.test(String(why));
    throw Object.assign(new Error(`Bing Webmaster ${res.status}: ${String(why).slice(0, 160)}`), { status: res.status, code: notAuth ? 'not_authorized' : 'bing_error' });
  }
  return json.d ?? json;
}

// Bing keys a site by the exact URL it was verified under; try the bare host, then www.
export function siteCandidates(domain) {
  const host = String(domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/^www\./, '');
  return host ? [`https://${host}/`, `https://www.${host}/`] : [];
}

async function firstSite(domain, fn) {
  let lastErr = null;
  for (const site of siteCandidates(domain)) {
    try { return { site, data: await fn(site) }; } catch (e) { lastErr = e; if (e.code === 'needs_credentials') throw e; }
  }
  throw lastErr || new Error('Bing Webmaster returned nothing.');
}

// Aggregated Bing visibility for one of our domains: { site, queryPages, pages, traffic, days }.
// Throws needs_credentials (no key) or not_authorized (key set, site not verified under it).
export async function bingStats(domain, opts = {}) {
  const q = await firstSite(domain, (site) => callStats('GetQueryStats', site, opts));
  const p = await firstSite(domain, (site) => callStats('GetPageStats', site, opts)).catch(() => ({ data: [] }));
  const t = await firstSite(domain, (site) => callStats('GetRankAndTrafficStats', site, opts)).catch(() => ({ data: [] }));
  const queryPages = normalizeQueryStats(q.data);
  const pages = normalizePageStats(p.data);
  const traffic = normalizeRankTraffic(t.data);
  const days = traffic.length || queryPages.reduce((n, r) => Math.max(n, r.days || 0), 0);
  return { site: q.site, queryPages, pages, traffic, days };
}

// getUrlLinks('https://example.com/', { link: 'https://example.com/', page: 0 })
// Response (public docs): { d: { Details: [{ AnchorText, Url }], TotalPages } } where Url is the
// linking page. Returns bridge rows grouped by linking host.
export async function getUrlLinks(siteUrl, { link, page = 0, http = fetch, env = process.env } = {}) {
  if (!isConfigured(env)) throw Object.assign(new Error('Bing Webmaster is not configured.'), { code: 'needs_credentials', needs: needs() });
  const u = new URL(BASE + 'GetUrlLinks');
  u.searchParams.set('siteUrl', siteUrl);
  u.searchParams.set('link', link || siteUrl);
  u.searchParams.set('page', String(page));
  u.searchParams.set('apikey', env.BING_WEBMASTER_API_KEY);
  const res = await http(u.toString(), { headers: { Accept: 'application/json' } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Bing Webmaster ${res.status}: ${json.Message || json.message || 'error'}`);
  const byHost = new Map();
  for (const d of json.d?.Details || []) {
    let host = null;
    try { host = new URL(d.Url).hostname.toLowerCase(); } catch { continue; }
    const row = byHost.get(host) || { domain: host, authority: null, spam: null, backlinks: 0, firstSeen: null, lastSeen: null, anchor: d.AnchorText || null, country: null, tld: host.split('.').pop() };
    row.backlinks += 1;
    byHost.set(host, row);
  }
  return { rows: [...byHost.values()], totalPages: json.d?.TotalPages ?? null };
}
