// Data bridge (docs/DATA-BRIDGE.md): one metric, several sources, best available wins.
// This file owns the LINK ladder: which providers can answer for a domain, how their
// referring-domain lists merge, and which authority number to show.
//
// Rungs, in order: gsc (first-party, ours only) -> dataforseo -> moz -> openpagerank
// (authority only, no link list) -> bing (first-party, ours only) -> semrush (dormant)
// -> semrush-export (rows imported from a Semrush export file, any domain in the workspace).
import * as dfsAdapter from './dataforseo.js';
import * as opr from '../integrations/openpagerank.js';
import * as moz from '../integrations/moz.js';
import * as bing from '../integrations/bing.js';
import * as semrush from '../integrations/semrush.js';
import * as google from '../integrations/google.js';
import { gscRowsFor } from './gsc-links.js';
import { semrushExportRowsFor, SOURCE as SEMRUSH_EXPORT } from './semrush-export.js';
import { one } from '../db.js';

export const LABELS = { gsc: 'Search Console', dataforseo: 'DataForSEO', moz: 'Moz', openpagerank: 'OpenPageRank', bing: 'Bing Webmaster', semrush: 'Semrush', 'semrush-export': 'Semrush export' };

// Multi-part public suffixes we meet on local/business sites. Not the full PSL: enough to
// keep a.co.uk from collapsing to co.uk.
const TWO_LABEL_SUFFIX = new Set(['co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk', 'com.au', 'net.au', 'org.au', 'edu.au', 'co.nz', 'org.nz', 'co.za', 'co.in', 'co.jp', 'or.jp', 'ne.jp', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.cn', 'com.sg', 'com.hk', 'com.ph', 'co.id', 'co.kr',
  // CentralNic pseudo-TLDs: domraider.br.com, daechul.co.com etc. are separate registrants, not br.com / co.com.
  'br.com', 'cn.com', 'co.com', 'de.com', 'eu.com', 'gb.com', 'gb.net', 'it.com', 'jpn.com', 'ru.com', 'sa.com', 'uk.com', 'uk.net', 'us.com', 'us.org', 'za.com']);

export function rootDomain(host) {
  const h = String(host || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#:].*$/, '').replace(/\.$/, '');
  if (!h) return '';
  const parts = h.split('.');
  if (parts.length <= 2) return h;
  const last2 = parts.slice(-2).join('.');
  return TWO_LABEL_SUFFIX.has(last2) ? parts.slice(-3).join('.') : last2;
}

/**
 * mergeReferringDomains([{ source: 'dataforseo', rows: [...] }, { source: 'moz', rows: [...] }])
 * rows: { domain, authority, spam, backlinks, firstSeen, lastSeen, anchor, country, tld }.
 * Union by root domain (www.a.com and blog.a.com fold into a.com). Each merged row carries
 * sources: ['dataforseo','moz']. Numbers take the MAX across sources (never a sum: two indexes
 * that both saw the same link would double count); first_seen the earliest, last_seen the latest.
 */
export function mergeReferringDomains(lists) {
  const byRoot = new Map();
  for (const l of lists || []) {
    const source = l.source;
    for (const r of l.rows || []) {
      const root = rootDomain(r.domain);
      if (!root) continue;
      const cur = byRoot.get(root) || { domain: root, authority: null, spam: null, backlinks: null, firstSeen: null, lastSeen: null, anchor: null, country: null, tld: null, sources: [], hosts: [] };
      const max = (a, b) => (b == null ? a : a == null ? b : Math.max(a, b));
      cur.authority = max(cur.authority, r.authority ?? null);
      cur.spam = max(cur.spam, r.spam ?? null);
      cur.backlinks = max(cur.backlinks, r.backlinks ?? null);
      if (r.firstSeen && (!cur.firstSeen || r.firstSeen < cur.firstSeen)) cur.firstSeen = r.firstSeen;
      if (r.lastSeen && (!cur.lastSeen || r.lastSeen > cur.lastSeen)) cur.lastSeen = r.lastSeen;
      cur.anchor = cur.anchor || r.anchor || null;
      cur.country = cur.country || r.country || null;
      cur.tld = cur.tld || r.tld || root.split('.').pop();
      if (!cur.sources.includes(source)) cur.sources.push(source);
      const host = String(r.domain || '').toLowerCase();
      if (host && !cur.hosts.includes(host)) cur.hosts.push(host);
      byRoot.set(root, cur);
    }
  }
  return [...byRoot.values()].sort((a, b) => (b.authority ?? -1) - (a.authority ?? -1) || (b.backlinks ?? 0) - (a.backlinks ?? 0));
}

// "≥ 1,237 (DataForSEO ∪ Moz)": a count is a floor when the index is partial, and says whose.
export function coverageLabel(count, sources = []) {
  const names = [...new Set(sources)].map((s) => LABELS[s] || s);
  const n = count == null ? '?' : Number(count).toLocaleString('en-US');
  return `≥ ${n}${names.length ? ` (${names.join(' ∪ ')})` : ''}`;
}

// Authority 0-100 for one domain. OpenPageRank wins when it answered for this domain,
// otherwise DataForSEO rank (0-1000) / 10. `oprMap` is the Map from openpagerank.getPageRank.
export function authorityFor(domain, rank = null, oprMap = null) {
  const o = oprMap?.get?.(domain) || oprMap?.get?.(rootDomain(domain));
  if (o && o.authority != null) return { value: o.authority, source: 'openpagerank' };
  if (rank == null || Number.isNaN(Number(rank))) return { value: null, source: null };
  return { value: Math.round(Math.max(0, Math.min(100, Number(rank) / 10))), source: 'dataforseo' };
}

// Search Console has NO links endpoint in its API (the Links report is UI / CSV export only).
// So the first-party rung offers what the API does have (queries, pages) and says so.
export async function gscLinks(ctx) {
  const workspaceId = ctx?.workspace?.id;
  if (!google.isConfigured()) return { available: false, state: 'needs', needs: google.needsEnv(), note: 'needs consent #11 (Google OAuth client, then the Connect Google click).' };
  const c = workspaceId != null ? await google.getConnector(workspaceId).catch(() => null) : null;
  if (!c?.refresh_token) return { available: false, state: 'needs', needs: google.needsConnect(), note: 'needs consent #11 (Connect Google).' };
  return { available: false, state: 'unavailable', connected: true, note: 'Connected, but the Search Console API has no links endpoint. Links come from the Search Console UI export (Links -> Export external links) only. RankHub can use searchanalytics (queries, pages) for our own properties, not backlinks.' };
}

function ownsDomain(ctx, domain) {
  const d = rootDomain(domain);
  return (ctx?.projects || []).some((p) => rootDomain(p.domain) === d) || (ctx?.project && rootDomain(ctx.project.domain) === d);
}

/**
 * linkSources(ctx, domain) -> ordered rungs:
 * [{ key, label, role: 'links'|'authority'|'first-party', available, needs?, note? }]
 * available = can answer right now for this domain. First-party rungs answer only for our own projects.
 */
export async function linkSources(ctx, domain) {
  const ours = ownsDomain(ctx, domain);
  const gsc = await gscLinks(ctx);
  const imported = ours && ctx?.workspace?.id != null ? Number((await one('SELECT COUNT(*) AS n FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = "gsc"', [ctx.workspace.id, domain]).catch(() => null))?.n || 0) : 0;
  const out = [];
  out.push({ key: 'gsc', label: LABELS.gsc, role: 'first-party', available: imported > 0, ours, needs: imported > 0 ? null : (gsc.needs || null), note: ours ? (imported > 0 ? `${imported} linking sites imported from a Search Console Links CSV (Traffic > Get Started).` : `${gsc.note} Or upload the Links CSV export on Traffic > Get Started.`) : 'first-party: our own projects only' });
  out.push({ key: 'dataforseo', label: LABELS.dataforseo, role: 'links', available: dfsAdapter.isConfigured(), needs: dfsAdapter.isConfigured() ? null : { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD', how: 'Set both in the environment and restart.' } });
  out.push({ key: 'moz', label: LABELS.moz, role: 'links', available: moz.isConfigured(), needs: moz.isConfigured() ? null : moz.needs() });
  out.push({ key: 'openpagerank', label: LABELS.openpagerank, role: 'authority', available: opr.isConfigured(), needs: opr.isConfigured() ? null : opr.needs() });
  out.push({ key: 'bing', label: LABELS.bing, role: 'first-party', available: bing.isConfigured() && ours, ours, needs: bing.isConfigured() ? null : bing.needs(), note: ours ? undefined : 'first-party: our own projects only' });
  const semExp = ctx?.workspace?.id != null ? Number((await one('SELECT COUNT(*) AS n FROM link_rows WHERE workspace_id = ? AND domain = ? AND source = ?', [ctx.workspace.id, domain, SEMRUSH_EXPORT]).catch(() => null))?.n || 0) : 0;
  out.push({ key: SEMRUSH_EXPORT, label: LABELS[SEMRUSH_EXPORT], role: 'links', available: semExp > 0, needs: null, note: semExp > 0 ? `${semExp} linking domains imported from a Semrush backlink export (scripts/import-semrush-backlinks.mjs).` : 'Import a Semrush Referring Domains or Backlinks export with scripts/import-semrush-backlinks.mjs.' });
  out.push({ key: 'semrush', label: LABELS.semrush, role: 'links', available: semrush.isConfigured(), needs: semrush.isConfigured() ? null : semrush.needs() });
  return out;
}

// Pull the extra (non-DataForSEO) referring-domain lists for a target. Only configured rungs run;
// each failure is reported, never swallowed. `providers` lets tests inject fakes:
// [{ source, fetch: async (target) => rows }].
export async function fetchExtraLists(ctx, target, { providers, http } = {}) {
  const lists = [];
  const errors = [];
  const ours = ownsDomain(ctx, target);
  const list = providers || [
    moz.isConfigured() && { source: 'moz', fetch: (t) => moz.linkingRootDomains(t, { http }) },
    semrush.isConfigured() && { source: 'semrush', fetch: (t) => semrush.refDomains(t, { http }) },
    ctx?.workspace?.id != null && { source: SEMRUSH_EXPORT, fetch: (t) => semrushExportRowsFor(ctx.workspace.id, t), optional: true },
    ours && { source: 'gsc', fetch: (t) => gscRowsFor(ctx?.workspace?.id, t), optional: true },
    ours && bing.isConfigured() && { source: 'bing', fetch: async (t) => (await bing.getUrlLinks(`https://${t}/`, { http })).rows },
  ].filter(Boolean);
  for (const p of list) {
    try { const rows = await p.fetch(target); if (p.optional && !rows.length) continue; lists.push({ source: p.source, rows }); } catch (e) { errors.push({ source: p.source, error: e.message }); }
  }
  return { lists, errors };
}

export { opr, moz, bing, semrush };
