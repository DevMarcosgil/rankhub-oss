// Free / imported candidate sources for the backlink engine.
//   bingInbound    Bing Webmaster Tools GetUrlLinks (our verified sites only; key BING_WEBMASTER_API_KEY)
//   parseGscPagesCsv  Search Console Links export: linking PAGES become candidates, linking SITES domain seeds
//   parseSemrushCsv   Semrush Backlinks export (page URLs) or Referring Domains export (domain seeds)
// All parsers are pure; the caller stores rows with store.addCandidates().
import { domainSeedUrl } from './store.js';
import { hostOf, normHost } from './extract.js';

const BING = 'https://ssl.bing.com/webmaster/api.svc/json/';

export function bingConfigured(env = process.env) { return !!env.BING_WEBMASTER_API_KEY; }

// Pages through GetUrlLinks for the site root. Returns [{ sourceUrl, anchor, origin: 'bing_wmt' }] or throws.
// Bing answers HTTP 400 with an ErrorCode when the site is not verified in the key owner's account.
export async function bingInbound(domain, { http = fetch, env = process.env, maxPages = 20 } = {}) {
  if (!bingConfigured(env)) throw Object.assign(new Error('BING_WEBMASTER_API_KEY is not set'), { code: 'needs_credentials' });
  const out = [];
  const tries = [`https://${domain}/`, `https://www.${domain}/`];
  let lastErr = null;
  for (const site of tries) {
    for (let page = 0; page < maxPages; page++) {
      const u = new URL(BING + 'GetUrlLinks');
      u.searchParams.set('siteUrl', site);
      u.searchParams.set('link', site);
      u.searchParams.set('page', String(page));
      u.searchParams.set('apikey', env.BING_WEBMASTER_API_KEY);
      const res = await http(u.toString(), { headers: { Accept: 'application/json' } });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { lastErr = `Bing Webmaster ${res.status}: ${body.Message || body.message || body.ErrorCode || 'error'}`; break; }
      const details = body.d?.Details || [];
      for (const d of details) if (d.Url) out.push({ sourceUrl: d.Url, anchor: d.AnchorText || null, origin: 'bing_wmt' });
      const total = Number(body.d?.TotalPages ?? 0);
      if (!details.length || page + 1 >= total) break;
    }
    if (out.length) break;
  }
  if (!out.length && lastErr) throw new Error(lastErr);
  return out;
}

function splitCsv(text) {
  const rows = []; let row = []; let cur = ''; let inQ = false;
  const t = String(text || '').replace(/^﻿/, '');
  const delim = (t.split(/\r?\n/)[0].match(/\t/g) || []).length > (t.split(/\r?\n/)[0].match(/,/g) || []).length ? '\t' : ',';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (inQ) { if (c === '"' && t[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') inQ = false; else cur += c; }
    else if (c === '"') inQ = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(cur); if (row.some((x) => x.trim())) rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  row.push(cur); if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}
const col = (head, re) => head.findIndex((h) => re.test(h));
const asUrl = (s) => { const v = String(s || '').trim(); if (!v) return null; try { return new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).toString(); } catch { return null; } };

// Search Console Links export. "Top linking pages"-style files (a page URL column) -> page candidates;
// "Top linking sites" (Site column) -> domain seeds.
export function parseGscPagesCsv(text) {
  const grid = splitCsv(text);
  if (grid.length < 2) return { rows: [], error: 'The file has no data rows.' };
  const head = grid[0].map((h) => h.trim().toLowerCase());
  const pageI = col(head, /^(linking page|source page|source url|page|url)$/);
  const siteI = col(head, /^(site|linking site|domain|source domain)$/);
  if (pageI < 0 && siteI < 0) return { rows: [], error: 'No "Linking page" or "Site" column found.' };
  const rows = [];
  for (const r of grid.slice(1)) {
    if (pageI >= 0) { const u = asUrl(r[pageI]); if (u) rows.push({ sourceUrl: u, origin: 'gsc_csv' }); continue; }
    const h = normHost(hostOf(asUrl(r[siteI]) || ''));
    if (h && h.includes('.')) rows.push({ sourceUrl: domainSeedUrl(h), origin: 'gsc_csv' });
  }
  return { rows };
}

// Semrush exports. Backlinks: "Source url", "Target url", "Anchor", "Nofollow" (and "Sponsored", "UGC").
// Referring domains: "Domain" -> domain seeds.
export function parseSemrushCsv(text) {
  const grid = splitCsv(text);
  if (grid.length < 2) return { rows: [], error: 'The file has no data rows.' };
  const head = grid[0].map((h) => h.trim().toLowerCase());
  const srcI = col(head, /^(source url|source_url|url_from|source)$/);
  const anchorI = col(head, /^(anchor|anchor text)$/);
  const nfI = col(head, /^(nofollow|no follow)$/);
  const domI = col(head, /^(domain|referring domain|source domain|root domain)$/);
  const rows = [];
  if (srcI >= 0) {
    for (const r of grid.slice(1)) {
      const u = asUrl(r[srcI]); if (!u) continue;
      const nf = nfI >= 0 && /^(true|1|yes)$/i.test(String(r[nfI]).trim());
      rows.push({ sourceUrl: u, anchor: anchorI >= 0 ? r[anchorI] : null, rel: nf ? 'nofollow' : null, origin: 'semrush_csv' });
    }
    return { rows, kind: 'backlinks' };
  }
  if (domI >= 0) {
    for (const r of grid.slice(1)) { const h = normHost(String(r[domI] || '').trim().replace(/^https?:\/\//, '').split('/')[0]); if (h.includes('.')) rows.push({ sourceUrl: domainSeedUrl(h), origin: 'semrush_csv' }); }
    return { rows, kind: 'refdomains' };
  }
  return { rows: [], error: 'No "Source url" or "Domain" column found (Semrush Backlinks or Referring Domains export).' };
}
