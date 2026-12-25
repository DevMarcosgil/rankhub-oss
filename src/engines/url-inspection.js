// Search Console URL Inspection for one project (SEO indexing lane; flag SEO_URL_INSPECTION, default off). Read only:
// the API reports index status, last crawl, the canonical Google chose and mobile usability for a URL. It never asks
// Google to index anything.
//
// Rules the page relies on:
//   - Only URLs on the project's domain AND inside the property the project picked on its Google connection. The property
//     must be verified (a permission other than siteUnverifiedUser).
//   - One answer per URL per UTC day is stored (seo_url_inspections). A reload reads that row and never calls Google.
//   - Each call to Google, failed or not, uses one unit of the project's daily counter (seo_gsc_quota). The cap is
//     config.seo.urlInspectionDaily; Google's own limit is 2,000 a day per site, shared by every project on that site.
//   - A press inspects at most MAX_URLS_PER_PRESS URLs.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import * as google from '../integrations/google.js';
import { config } from '../config.js';
import { normDomain } from './indexnow.js';

export const MAX_URLS_PER_PRESS = 5;
export const MAX_URL_LENGTH = 2048;

// Fixed message per code. Results and flashes carry the code; the text comes from here, never from a reflected value.
export const MESSAGES = {
  bad_url: 'Not an http or https URL.',
  off_domain: 'Not on the project domain.',
  off_property: 'Not inside the connected Search Console property.',
  quota: 'Daily limit reached for this project.',
  denied: 'Search Console denied access to this property (no verified permission, or the connection was revoked).',
  rate_limit: 'Search Console rate limit reached. Try again shortly.',
  not_found: 'Search Console has no property for this site.',
  not_connected: 'Google is not connected for this workspace. Connect Google on Traffic, then try again.',
  error: 'Search Console returned an error. Try again later.',
};

// Test seam: production calls the Search Console client; tests replace this.
export const deps = {
  inspect: (workspaceId, args) => google.inspectUrl(workspaceId, args),
};

export const urlHash = (u) => crypto.createHash('sha256').update(u).digest('hex');
export const utcDay = (now = new Date()) => now.toISOString().slice(0, 10);
export const dailyCap = () => Number(config.seo?.urlInspectionDaily) || 400;

// Trims, parses, removes the fragment. Returns the normalized URL or null.
export function normalizeUrl(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > MAX_URL_LENGTH) return null;
  const url = URL.parse(text);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
  url.hash = '';
  return url.toString();
}

// Is this URL on the project domain and inside the connected property?
export function onProperty(siteUrl, raw, domain) {
  const clean = normalizeUrl(raw);
  if (!clean) return { ok: false, code: 'bad_url' };
  const dom = normDomain(domain);
  const host = new URL(clean).hostname.toLowerCase();
  if (!dom || !(host === dom || host.endsWith(`.${dom}`))) return { ok: false, code: 'off_domain' };
  const site = String(siteUrl || '');
  if (site.startsWith('sc-domain:')) {
    const d = site.slice('sc-domain:'.length).toLowerCase();
    if (!(host === d || host.endsWith(`.${d}`))) return { ok: false, code: 'off_property' };
  } else if (!clean.startsWith(site)) {
    return { ok: false, code: 'off_property' };
  }
  return { ok: true, url: clean };
}

// The verified property the project picked, or why there is none.
export function propertyOf(conn) {
  const siteUrl = conn?.siteUrl || null;
  if (!siteUrl) return { state: 'needs_site' };
  const entry = (conn.sites || []).find((s) => s.url === siteUrl);
  if (!entry) return { state: 'unlisted', siteUrl };
  if (/unverified/i.test(String(entry.permission || ''))) return { state: 'unverified', siteUrl };
  return { state: 'ok', siteUrl, permission: entry.permission };
}

// The few fields the page shows. Google's wire shape is larger; extra fields are dropped.
export function summarize(r = {}) {
  const idx = r.indexStatusResult || {};
  const mob = r.mobileUsabilityResult || {};
  return {
    verdict: idx.verdict || 'UNKNOWN',
    coverage: idx.coverageState || null,
    indexing: idx.indexingState || null,
    robots: idx.robotsTxtState || null,
    fetch: idx.pageFetchState || null,
    lastCrawl: idx.lastCrawlTime || null,
    googleCanonical: idx.googleCanonical || null,
    userCanonical: idx.userCanonical || null,
    crawledAs: idx.crawledAs || null,
    mobile: mob.verdict || null,
    mobileIssues: (Array.isArray(mob.issues) ? mob.issues : []).slice(0, 5).map((i) => String(i.issueType || i.message || '').slice(0, 120)).filter(Boolean),
  };
}

// Maps a failed Google call to a fixed code. Google's own message text is never shown.
export function errorCode(e) {
  const s = Number(e?.statusCode || e?.status);
  if (e?.code === 'needs_connect') return 'not_connected';
  if (s === 401 || s === 403) return 'denied';
  if (s === 404) return 'not_found';
  if (s === 429) return 'rate_limit';
  return 'error';
}

export async function reserve(scope, day, cap) {
  await q('INSERT IGNORE INTO seo_gsc_quota (workspace_id, project_id, day, calls) VALUES (?, ?, ?, 0)', [scope.workspaceId, scope.projectId, day]);
  const r = await q('UPDATE seo_gsc_quota SET calls = calls + 1 WHERE workspace_id = ? AND project_id = ? AND day = ? AND calls < ?', [scope.workspaceId, scope.projectId, day, cap]);
  return r.affectedRows === 1;
}

export async function usedToday(scope, day) {
  const r = await one('SELECT calls FROM seo_gsc_quota WHERE workspace_id = ? AND project_id = ? AND day = ?', [scope.workspaceId, scope.projectId, day]);
  return Number(r?.calls) || 0;
}

// Today's stored answers for these URLs, keyed by normalized URL. Never calls Google.
export async function cachedFor(scope, day, urls) {
  const out = new Map();
  const hashes = [...new Set(urls.map(urlHash))];
  if (!hashes.length) return out;
  const rows = await q(`SELECT inspected_url, result, fetched_at FROM seo_url_inspections WHERE workspace_id = ? AND project_id = ? AND day = ? AND url_hash IN (?)`, [scope.workspaceId, scope.projectId, day, hashes]);
  for (const r of rows) {
    let summary = null;
    try { summary = JSON.parse(r.result); } catch { continue; }
    out.set(r.inspected_url, { summary, fetchedAt: r.fetched_at });
  }
  return out;
}

async function store(scope, day, url, summary) {
  await q('INSERT INTO seo_url_inspections (workspace_id, project_id, day, url_hash, inspected_url, result) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE result = VALUES(result), fetched_at = CURRENT_TIMESTAMP(3)',
    [scope.workspaceId, scope.projectId, day, urlHash(url), url, JSON.stringify(summary)]);
}

// Read-only view for a reload: today's stored answers only.
export async function readToday(scope, urls, now = new Date()) {
  const day = utcDay(now);
  const clean = [...new Set(urls.map(normalizeUrl).filter(Boolean))].slice(0, MAX_URLS_PER_PRESS);
  const hit = await cachedFor(scope, day, clean);
  return clean.map((url) => (hit.has(url) ? { url, summary: hit.get(url).summary, fetchedAt: hit.get(url).fetchedAt, cached: true } : { url, summary: null }));
}

// The press: inspect what is not cached today, within the quota and the property.
export async function inspect(scope, { domain, urls, now = new Date() }) {
  const day = utcDay(now);
  const conn = await google.getConnector(scope.workspaceId, { projectId: scope.projectId });
  const prop = propertyOf(conn);
  if (!conn?.refresh_token) return { state: 'needs_connect', results: [] };
  if (prop.state !== 'ok') return { state: prop.state, siteUrl: prop.siteUrl || null, results: [] };
  const list = [...new Set(urls.map((u) => String(u || '').trim()).filter(Boolean))];
  const take = list.slice(0, MAX_URLS_PER_PRESS);
  const hit = await cachedFor(scope, day, take.map(normalizeUrl).filter(Boolean));
  const cap = dailyCap();
  const results = [];
  for (const raw of take) {
    const check = onProperty(prop.siteUrl, raw, domain);
    if (!check.ok) { results.push({ url: raw, code: check.code, error: MESSAGES[check.code] }); continue; }
    const cached = hit.get(check.url);
    if (cached) { results.push({ url: check.url, summary: cached.summary, fetchedAt: cached.fetchedAt, cached: true }); continue; }
    if (!(await reserve(scope, day, cap))) { results.push({ url: check.url, code: 'quota', error: MESSAGES.quota }); continue; }
    try {
      const r = await deps.inspect(scope.workspaceId, { siteUrl: prop.siteUrl, inspectionUrl: check.url });
      const summary = summarize(r);
      await store(scope, day, check.url, summary);
      results.push({ url: check.url, summary, fetchedAt: now, cached: false });
    } catch (e) {
      const code = errorCode(e);
      results.push({ url: check.url, code, error: MESSAGES[code] });
    }
  }
  const skipped = list.length - take.length;
  return { state: 'ok', siteUrl: prop.siteUrl, results, skipped, used: await usedToday(scope, day), cap };
}
