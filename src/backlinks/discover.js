// Discovery: build search-operator variants per target, run them on Google + Bing (DataForSEO SERP, paid,
// explicit Run only), and turn every organic URL off the target's own host into a candidate.
// Also: the DataForSEO backlinks seed for competitors (one_per_domain), and the homepage profile
// (brand names + phones) that the variants and the mention detector use.
import * as cheerio from 'cheerio';
import { fetchOnce } from './verify.js';
import { hostOf, hostMatches, normHost } from './extract.js';
import { domainSeedUrl } from './store.js';
import { resolveGotoUrlsFor } from '../data/goto-links.js';

// D-473: Google results arrive wrapped in google.com/goto links (a new link every call). A candidate needs the real
// page, so each wrapped result off the target is resolved with one request to its goto link (Location = the page),
// at most GOTO_RESOLVE_LIMIT per run, one request every GOTO_SPACING_MS at most (the goto-links breaker stops them all
// for 30 minutes when Google pushes back). Test seams: gotoFetch (undefined = the global fetch), gotoSpacingMs.
export const GOTO_RESOLVE_LIMIT = 200;
export const GOTO_SPACING_MS = 250;
export const discoverDeps = { gotoFetch: undefined, gotoSpacingMs: GOTO_SPACING_MS };

export const SERP = {
  google: 'serp/google/organic/live/regular',
  bing: 'serp/bing/organic/live/regular',
};
export const DFS_BACKLINKS = 'backlinks/backlinks/live';
export const KY = 21150; // Kentucky (verified code, src/data/locations.js)
export const US = 2840;

// Measured 2026-10-02 (DISCOVERIES D-420): a live regular SERP cost $0.002 (Google, 10 results back) and
// $0.004 (Bing, 20 results back) at depth 50; billing follows the results returned. The estimate assumes the
// worst case (every 10 results billed at $0.002 up to the depth), so the spend gate never under-quotes.
export const PRICE = { serpPage: 0.002, serpDepth: 50, backlinksBase: 0.02, backlinksRow: 0.00003 };
export const serpPrice = (depth = PRICE.serpDepth) => Math.ceil(depth / 10) * PRICE.serpPage;
// BUG-066: what a query usually costs (D-420: Google came back with 10 results = $0.002, Bing with 20 = $0.004).
// The gate shows this typical figure and the worst case only as the cap; the job's budget still stops it early.
export const TYPICAL_PER_QUERY = { google: 0.002, bing: 0.004 };
export function typicalEstimate({ queries = 0, engines = 2, backlinksRows = 0 } = {}) {
  const per = engines >= 2 ? TYPICAL_PER_QUERY.google + TYPICAL_PER_QUERY.bing : TYPICAL_PER_QUERY.google;
  const bl = backlinksRows ? PRICE.backlinksBase + backlinksRows * PRICE.backlinksRow : 0;
  return Math.round((queries * per + bl) * 10000) / 10000;
}
// { typical, worst, cap }: cap = the lower of the worst case and the run budget (what the job can spend at most).
export function gatePrice({ queries = 0, engines = 2, depth = PRICE.serpDepth, backlinksRows = 0, budget = 3 } = {}) {
  const worst = estimate({ queries, engines, depth, backlinksRows });
  const typical = Math.min(typicalEstimate({ queries, engines, backlinksRows }), worst);
  return { typical, worst, cap: Math.round(Math.min(worst, budget) * 10000) / 10000 };
}

// Bing (through DataForSEO) returns nothing for quoted or -site: queries (measured 10/02): send it plain words.
export const bingQuery = (q) => String(q).replace(/-site:\S+/g, '').replace(/"/g, '').replace(/\s+/g, ' ').trim();
export function estimate({ queries = 0, engines = 2, depth = PRICE.serpDepth, backlinksRows = 0 } = {}) {
  const serp = queries * engines * serpPrice(depth);
  const bl = backlinksRows ? PRICE.backlinksBase + backlinksRows * PRICE.backlinksRow : 0;
  return Math.round((serp + bl) * 10000) / 10000;
}

const TRADE = { roofing: ['roof', 'roofing'], realty: ['realtor', 'real estate'], remodel: ['remodel', 'repair'], b2b: ['property maintenance', 'facilities'] };

// Phone formats a page might print: (859) 555-0100 and 859-555-0100.
export function phoneForms(p) {
  const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  if (d.length !== 10) return [];
  return [`(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`, `${d.slice(0, 3)}-${d.slice(3, 6)}-${d.slice(6)}`];
}

// queryVariants({ domain, brands, phones, cities, trade, owner, ownerWords, competitors }) -> [{ q, kind }]
export function queryVariants(p) {
  const d = normHost(p.domain);
  const not = `-site:${d}`;
  const out = [];
  const add = (q, kind) => { if (!out.some((x) => x.q === q)) out.push({ q, kind }); };
  add(`"${d}" ${not}`, 'domain');
  const brands = (p.brands || []).filter((b) => b && b.length >= 5).slice(0, 2);
  const cities = (p.cities && p.cities.length ? p.cities : ['Richmond KY', 'Lexington KY']).slice(0, 2);
  for (const b of brands) {
    for (const c of cities) add(`"${b}" ${c} ${not}`, 'brand-city');
    for (const w of (TRADE[p.trade] || []).slice(0, 1)) add(`"${b}" ${w} ${not}`, 'brand-trade');
  }
  for (const ph of (p.phones || []).slice(0, 1)) for (const f of phoneForms(ph)) add(`"${f}" ${not}`, 'phone');
  if (p.owner) for (const w of (p.ownerWords || []).slice(0, 2)) add(`"${p.owner}" ${w} ${not}`, 'owner');
  for (const c of (p.competitors || []).slice(0, p.maxCompetitors ?? 3)) add(`"${normHost(c)}" ${cities[0]} -site:${normHost(c)} ${not}`, 'competitor');
  return out;
}

// Organic URLs from one SERP response (regular endpoints: items[].type === 'organic'). A goto-wrapped result has only
// its site root (or nothing) in url, exact false, and its goto link in gotoUrl (see data/goto-links.js).
export function serpUrls(res) {
  const items = res?.result?.[0]?.items || [];
  return items.filter((it) => it.type === 'organic' && (it.url || it.goto_url))
    .map((it) => ({ url: it.url || null, rank: it.rank_absolute ?? it.rank_group ?? null, title: it.title || null, gotoUrl: it.goto_url || null, exact: it.url_exact !== false }));
}

// Turns one SERP's urls into candidates in SERP order. The target's own results are skipped by their real host before
// any request. A wrapped result is resolved to its page; when that fails, a known site becomes a domain-level seed
// ("domain:host", never crawled as a page) and an unknown one is dropped. stats counts each outcome.
async function candidatesFrom(urls, { target, gotoFetch, gotoSpacingMs, budget, stats }) {
  const keep = urls.filter((u) => !(u.url && hostMatches(hostOf(u.url), target)));
  // domain = the site the breadcrumb named: a Location on another site is refused.
  const wrapped = keep.filter((u) => !u.exact && u.gotoUrl).map((u) => ({ u, goto_url: u.gotoUrl, url_exact: false, url: u.url, domain: u.url ? hostOf(u.url) || null : null }));
  const r = await resolveGotoUrlsFor(wrapped, { limit: budget.left, fetchImpl: gotoFetch, spacingMs: gotoSpacingMs });
  budget.left -= r.tried;
  const byU = new Map(wrapped.map((w) => [w.u, w]));
  const tried = new Set(wrapped.slice(0, r.tried)); // resolveGotoUrlsFor tries the first `limit` in order
  const out = [];
  for (const u of keep) {
    if (u.exact) { out.push({ url: u.url, rank: u.rank }); continue; }
    const w = byU.get(u);
    if (w?.url_exact) {
      stats.resolved++;
      if (!hostMatches(hostOf(w.url), target)) out.push({ url: w.url, rank: u.rank });
      continue;
    }
    if (tried.has(w)) stats.failed++;
    const host = u.url ? hostOf(u.url) : '';
    if (host) { stats.seeded++; out.push({ url: domainSeedUrl(host), rank: u.rank }); } else stats.dropped++;
  }
  return out;
}

// runSearch(dfs, variants, { target, engines, depth, budgetUsd, spent }) -> { candidates, calls, cost, errors, stoppedAtBudget }
// dfs is a dataforseo client (makeClient). Stops BEFORE a call whose estimate would cross budgetUsd.
export async function runSearch(dfs, variants, { target, engines = ['google', 'bing'], depth = PRICE.serpDepth, budgetUsd = Infinity, spent = 0, locationCode = KY, onCall, resolveLimit = GOTO_RESOLVE_LIMIT, gotoFetch = discoverDeps.gotoFetch, gotoSpacingMs = discoverDeps.gotoSpacingMs } = {}) {
  const candidates = []; const errors = [];
  const goto = { resolved: 0, failed: 0, seeded: 0, dropped: 0 };
  const budget = { left: resolveLimit };
  let cost = 0; let calls = 0; let stoppedAtBudget = false;
  const seenBing = new Set();
  for (const v of variants) {
    for (const engine of engines) {
      const kw = engine === 'bing' ? bingQuery(v.q) : v.q;
      if (engine === 'bing') { if (seenBing.has(kw)) continue; seenBing.add(kw); }
      if (spent + cost + serpPrice(depth) > budgetUsd) { stoppedAtBudget = true; break; }
      const task = { keyword: kw, location_code: engine === 'bing' ? US : locationCode, language_code: 'en', depth: engine === 'bing' ? Math.min(depth, 50) : depth };
      try {
        const r = await dfs.call(SERP[engine], task, { ttlDays: 7 });
        calls++;
        cost += Number(r.cost) || 0;
        if (onCall) await onCall({ engine, q: v.q, cost: r.cost, cached: r.cached });
        for (const u of await candidatesFrom(serpUrls(r), { target, gotoFetch, gotoSpacingMs, budget, stats: goto })) {
          candidates.push({ sourceUrl: u.url, origin: `search_${engine}`, query: kw, engine, rank: u.rank, kind: v.kind });
        }
      } catch (e) {
        errors.push({ engine, q: v.q, error: String(e.message || e).slice(0, 200) });
        if (e.code === 'cap_reached' || e.code === 'needs_credentials' || e.code === 'needs_run') return { candidates, calls, cost, errors, stoppedAtBudget: e.code === 'cap_reached', goto };
      }
    }
    if (stoppedAtBudget) break;
  }
  return { candidates, calls, cost: Math.round(cost * 10000) / 10000, errors, stoppedAtBudget, goto };
}

// DataForSEO backlinks seed for a competitor: one link per referring domain (paid, explicit Run only).
export async function dfsSeed(dfs, target, { limit = 500 } = {}) {
  const task = { target: normHost(target), mode: 'one_per_domain', limit, backlinks_status_type: 'live', include_subdomains: true, exclude_internal_backlinks: true, order_by: ['rank,desc'] };
  const r = await dfs.call(DFS_BACKLINKS, task, { ttlDays: 7 });
  const items = r?.result?.[0]?.items || [];
  return {
    cost: Number(r.cost) || 0,
    total: r?.result?.[0]?.total_count ?? items.length,
    rows: items.filter((b) => b.url_from).map((b) => ({ sourceUrl: b.url_from, anchor: b.anchor || null, rel: b.dofollow === false ? 'nofollow' : null, origin: 'dfs_backlinks' })),
  };
}

// Homepage profile: brand names (og:site_name, JSON-LD name, <title> head) and phones (tel: links, JSON-LD).
export async function profileFromHomepage(domain, { fetchImpl = fetch } = {}) {
  const d = normHost(domain);
  const r = await fetchOnce(`https://${d}/`, { fetchImpl, timeoutMs: 20000 });
  const prof = { domain: d, brands: [], phones: [], fetched: r.status };
  if (!r.html || r.status !== 200) return prof; // a 403 / challenge page says nothing about the brand
  const $ = cheerio.load(r.html);
  const brands = new Set();
  const phones = new Set();
  const site = $('meta[property="og:site_name"]').attr('content');
  if (site) brands.add(site.trim());
  $('script[type="application/ld+json"]').each((_, el) => {
    let j; try { j = JSON.parse($(el).text()); } catch { return; }
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach(walk); return; }
      const t = [].concat(o['@type'] || []).join(' ');
      if (/Organization|LocalBusiness|RoofingContractor|RealEstateAgent|HomeAndConstructionBusiness|GeneralContractor|ProfessionalService/i.test(t)) {
        if (typeof o.name === 'string') brands.add(o.name.trim());
        if (typeof o.telephone === 'string') phones.add(o.telephone.trim());
      }
      if (o['@graph']) walk(o['@graph']);
    };
    walk(j);
  });
  $('a[href^="tel:"]').each((_, el) => { const v = String($(el).attr('href')).slice(4).trim(); if (v.replace(/\D/g, '').length >= 10) phones.add(v); });
  const title = $('title').first().text().split(/[|\-–—:]/)[0].trim();
  if (!brands.size && title && title.length >= 5 && title.length <= 60 && !/just a moment|access denied|attention required/i.test(title)) brands.add(title);
  prof.brands = [...brands].filter((b) => b.length >= 5 && b.length <= 60 && !/^home$/i.test(b)).slice(0, 4);
  const seen = new Set();
  prof.phones = [...phones].filter((p) => { const k = p.replace(/\D/g, '').slice(-10); if (k.length < 10 || seen.has(k)) return false; seen.add(k); return true; }).slice(0, 3);
  return prof;
}
