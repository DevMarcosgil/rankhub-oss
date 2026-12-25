// Rank tracking math. Pure functions over stored rank_runs rows and DataForSEO
// SERP results (serp/google/organic/live/regular or /advanced). No DB, no HTTP.
//
// CTR CURVE (click share by organic position; the same numbers the Position
// Tracking page documents in its "How this is computed" drawer):
//   1: .28  2: .15  3: .11  4: .08  5: .07  6: .05  7: .04  8: .03  9: .03  10: .02
//   11-20: .01   >20 or unranked: 0
import { isGotoUrl, exactPageUrl } from '../data/goto-links.js';
import { extractFullSerpRows } from './seo-parity/serp-storage.js'; // M5 (SEO Parity Pack)

export const CTR_CURVE = { 1: 0.28, 2: 0.15, 3: 0.11, 4: 0.08, 5: 0.07, 6: 0.05, 7: 0.04, 8: 0.03, 9: 0.03, 10: 0.02 };
export const CTR_CURVE_TEXT = 'CTR curve [1: 0.28, 2: 0.15, 3: 0.11, 4: 0.08, 5: 0.07, 6: 0.05, 7: 0.04, 8: 0.03, 9: 0.03, 10: 0.02, 11-20: 0.01, >20: 0]';

export function ctrFor(position) {
  const p = Number(position);
  if (!p || p < 1) return 0;
  if (p <= 10) return CTR_CURVE[Math.round(p)] ?? 0;
  if (p <= 20) return 0.01;
  return 0;
}

// Visibility % = sum of CTR(position) over keywords / number of keywords x 100.
// Unranked keywords count in the denominator with CTR 0.
export function visibility(positions) {
  const arr = Array.isArray(positions) ? positions : [];
  if (!arr.length) return null;
  const sum = arr.reduce((s, p) => s + ctrFor(p), 0);
  return Math.round((sum / arr.length) * 1000) / 10;
}

// Estimated monthly traffic = sum of volume x CTR(position). Rows without volume contribute 0.
export function estimatedTraffic(rows) {
  let t = 0;
  for (const r of rows || []) t += (Number(r.volume) || 0) * ctrFor(r.position);
  return Math.round(t);
}

export function averagePosition(positions) {
  const arr = (positions || []).filter((p) => p != null && p > 0);
  if (!arr.length) return null;
  return Math.round((arr.reduce((s, p) => s + p, 0) / arr.length) * 10) / 10;
}

export function normalizeDomain(d) {
  return String(d || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
}

// Match rule: the item's domain equals the project domain with or without www. Subdomains do not count.
export function domainMatches(itemDomain, projectDomain) {
  const a = normalizeDomain(itemDomain);
  const b = normalizeDomain(projectDomain);
  return !!a && !!b && a === b;
}

// Feature flags we surface as columns. Read from result.item_types (present on regular and advanced).
// 19 types (Ahrefs Rank Tracker lists 19). The first 11 were the original set; lane S2 added 8 more from the vendor's documented
// item_types list (docs.dataforseo.com serp/google/organic/live/advanced, 2026-10-17), picked for a local service business:
// local_services is Google's Local Services Ads block, which matters for roofing. Older stored rows simply lack them (false).
export const FEATURE_KEYS = ['ai_overview', 'featured_snippet', 'local_pack', 'people_also_ask', 'video', 'knowledge_graph', 'images', 'top_stories', 'paid', 'shopping', 'map',
  'local_services', 'answer_box', 'discussions_and_forums', 'short_videos', 'perspectives', 'twitter', 'jobs', 'events'];

/**
 * parsePositions(result, projectDomain)
 *   result: the first element of tasks[0].result from a SERP call
 *            { keyword, item_types[], items: [{ type, rank_group, rank_absolute, domain, url, title }] }
 * Returns { position, rankAbsolute, url, urlExact, siteUrl, gotoUrl, title, featured, features[], featureFlags{}, top10[], rows[] }
 *   position   = rank_group of our first organic item (null if not in the fetched depth)
 *   url        = our page, or null when Google hid it: a goto-wrapped result that was not resolved (D-473) gives
 *                url null, urlExact false and siteUrl = our site root (a stand-in, never stored or used as a page)
 *   rows       = every organic item fetched (rank, domain, url, exact, title, own); url is null when only the site is
 *                known; an item with no known site is left out
 *   top10      = the first 10 of those rows as { rank, domain, url } for competitor discovery; a site-root stand-in
 *                carries exact: false and its title (SERP clusters compare those by site and title)
 */
export function ownOrganic(result, projectDomain) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const organic = items.filter((i) => i && i.type === 'organic').sort((a, b) => (a.rank_group ?? 999) - (b.rank_group ?? 999));
  return organic.find((i) => domainMatches(i.domain, projectDomain) || (i.url && domainMatches(safeHost(i.url), projectDomain))) || null;
}

export function parsePositions(result, projectDomain) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const types = Array.isArray(result?.item_types) ? result.item_types : [...new Set(items.map((i) => i.type))];
  const organic = items.filter((i) => i && i.type === 'organic').sort((a, b) => (a.rank_group ?? 999) - (b.rank_group ?? 999));
  const ours = ownOrganic(result, projectDomain);
  const snippet = items.find((i) => i && i.type === 'featured_snippet');
  const featured = !!snippet && (domainMatches(snippet.domain, projectDomain) || (snippet.url && domainMatches(safeHost(snippet.url), projectDomain)));
  const seenRank = new Set();
  const rows = [];
  for (const i of organic) {
    const rank = i.rank_group ?? null;
    if (rank == null || seenRank.has(rank)) continue;
    seenRank.add(rank);
    const domain = normalizeDomain(i.domain || safeHost(i.url));
    if (!domain) continue;
    const exact = !!i.url && i.url_exact !== false && !isGotoUrl(i.url);
    rows.push({ rank, domain, url: exact ? i.url : null, site: exact || !i.url || isGotoUrl(i.url) ? null : i.url, exact, title: i.title ? String(i.title).slice(0, 300) : null, own: domainMatches(domain, projectDomain) || (i.url && domainMatches(safeHost(i.url), projectDomain)) });
  }
  const top10 = rows.slice(0, 10).map((i) => (i.exact ? { rank: i.rank, domain: i.domain, url: i.url } : { rank: i.rank, domain: i.domain, url: i.site, exact: false, ...(i.title ? { title: i.title.slice(0, 160) } : {}) }));
  for (const r of rows) delete r.site;
  // r13-seo (API backlog #6): paid (ad) items come back in the same SERP response we already bought; no extra call.
  const paid = items.filter((i) => i && i.type === 'paid').sort((a, b) => (a.rank_group ?? 999) - (b.rank_group ?? 999));
  const oursPaid = paid.find((i) => domainMatches(i.domain, projectDomain) || (i.url && domainMatches(safeHost(i.url), projectDomain)));
  const featureFlags = {};
  for (const k of FEATURE_KEYS) featureFlags[k] = types.includes(k);
  return {
    position: ours ? ours.rank_group ?? null : null,
    rankAbsolute: ours ? ours.rank_absolute ?? null : null,
    url: ours ? exactPageUrl(ours) : null,
    urlExact: ours ? !!exactPageUrl(ours) : null,
    siteUrl: ours && !exactPageUrl(ours) && ours.url && !isGotoUrl(ours.url) ? ours.url : null,
    gotoUrl: ours ? ours.goto_url || null : null,
    title: ours ? ours.title || null : null,
    featured,
    features: types.filter((t) => FEATURE_KEYS.includes(t)),
    featureFlags,
    top10,
    rows,
    serpRows: extractFullSerpRows(items, 100), // M5 (SEO Parity Pack): full-depth rows in the pack shape for rank_runs.serp_rows (migration 588) and the Fix-Pack runner; rows/top10 above stay the stored shape
    organicCount: organic.length,
    paidPosition: oursPaid ? oursPaid.rank_group ?? null : null,
    paidUrl: oursPaid ? oursPaid.url || null : null,
    paidTop: paid.slice(0, 10).map((i) => ({ rank: i.rank_group ?? null, domain: normalizeDomain(i.domain || safeHost(i.url)), url: i.url || null, title: i.title ? String(i.title).slice(0, 160) : null })),
  };
}

function safeHost(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// A stored top-10 entry from before D-473: domain google.com with a goto link. Its real site is unknown, so it is
// left out rather than counted as Google ranking (scripts/repair-goto-urls.mjs can fix such rows).
export function unresolvedGoto(t) {
  return isGotoUrl(t?.url) && normalizeDomain(t?.domain) === 'google.com';
}

/**
 * competitors(runs, projectDomain)
 *   runs: latest rank_runs rows, each with top10 = [{ rank, domain, url }]
 * Score per domain = sum over SERPs of (11 - rank); higher = more visible across our keyword set.
 * Returns [{ domain, keywords, score, avgPosition, ours }] sorted by score desc.
 */
export function competitors(runs, projectDomain) {
  const acc = new Map();
  for (const r of runs || []) {
    const top = parseMaybe(r.top10, []);
    const seen = new Set();
    for (const t of top) {
      if (!t.domain || t.rank == null || seen.has(t.domain) || unresolvedGoto(t)) continue;
      seen.add(t.domain);
      const cur = acc.get(t.domain) || { domain: t.domain, keywords: 0, score: 0, posSum: 0 };
      cur.keywords++;
      cur.score += Math.max(0, 11 - t.rank);
      cur.posSum += t.rank;
      acc.set(t.domain, cur);
    }
  }
  const mine = normalizeDomain(projectDomain);
  return [...acc.values()]
    .map((c) => ({ domain: c.domain, keywords: c.keywords, score: c.score, avgPosition: Math.round((c.posSum / c.keywords) * 10) / 10, ours: c.domain === mine }))
    .sort((a, b) => b.score - a.score || a.avgPosition - b.avgPosition);
}

/**
 * cannibalization(runs)
 *   runs: rank_runs rows across days: { keyword, location_code, device, run_date, url, serp_features }
 * A keyword is cannibalized when more than one of OUR urls ranked for it across the stored days.
 * Returns [{ keyword, location_code, device, urls: [{ url, days }] }]
 *
 * Google goto links (D-471, D-473) need two rules:
 * - Rows stored between about 2026-10-30 and 2026-11-14 hold the goto link itself. Its url param and gsessionid
 *   change every call, so the same page on two days looks like two urls. They cannot be compared and are skipped.
 * - Newer rows whose goto link could not be resolved store url NULL and the site root in serp_features.site_url
 *   (url_exact = false). That root is a stand-in, not a page that ranked, so it is dropped when an exact page of the
 *   same site ranked for the keyword. Alone, it is one url. A root marked exact (or an older row, which has no flag)
 *   is a real page.
 */
export function cannibalization(runs) {
  const groups = new Map();
  for (const r of runs || []) {
    const f = parseMaybe(r.serp_features, {}) || {};
    const stand = f.url_exact === false;
    const url = r.url || (stand ? f.site_url : null);
    if (!url || isGotoUrl(url)) continue;
    const k = `${r.keyword}\n${r.location_code}\n${r.device}`;
    const g = groups.get(k) || { keyword: r.keyword, location_code: r.location_code, device: r.device, urls: new Map(), fallbacks: new Map() };
    const u = normalizeUrlForCompare(url);
    const bucket = stand ? g.fallbacks : g.urls;
    bucket.set(u, (bucket.get(u) || 0) + 1);
    groups.set(k, g);
  }
  const out = [];
  for (const g of groups.values()) {
    const exactHosts = new Set([...g.urls.keys()].map((u) => u.split('/')[0]));
    for (const [u, days] of g.fallbacks) if (!exactHosts.has(u.split('/')[0]) && !g.urls.has(u)) g.urls.set(u, days);
    if (g.urls.size < 2) continue;
    out.push({ keyword: g.keyword, location_code: g.location_code, device: g.device, urls: [...g.urls.entries()].map(([url, days]) => ({ url, days })).sort((a, b) => b.days - a.days) });
  }
  return out.sort((a, b) => b.urls.length - a.urls.length);
}

function normalizeUrlForCompare(u) {
  return String(u).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '').replace(/#.*$/, '');
}

/**
 * volatility(runs)  -> Sensor
 *   runs: rank_runs rows { keyword_id, run_date (YYYY-MM-DD or Date), top10 }
 * For each keyword and each pair of consecutive stored days, every domain in day A's top-10
 * moves |posA - posB| places, where a domain that dropped out counts as position 11.
 * The day's volatility is the mean of those moves across all keywords (0 = frozen SERPs,
 * 10 = everything replaced). Needs at least 7 distinct days, otherwise state 'collecting'.
 * Returns { state, days, score, series: [{ date, value, keywords }] }
 */
export function volatility(runs, { minDays = 7 } = {}) {
  const byKw = new Map();
  const dates = new Set();
  for (const r of runs || []) {
    const d = toDateStr(r.run_date);
    if (!d) continue;
    dates.add(d);
    const m = byKw.get(r.keyword_id) || new Map();
    m.set(d, parseMaybe(r.top10, []));
    byKw.set(r.keyword_id, m);
  }
  const sortedDates = [...dates].sort();
  const days = sortedDates.length;
  if (days < minDays) return { state: 'collecting', days, needed: minDays, score: null, series: [] };
  const series = [];
  for (let i = 1; i < sortedDates.length; i++) {
    const a = sortedDates[i - 1];
    const b = sortedDates[i];
    let sum = 0;
    let n = 0;
    let kws = 0;
    for (const m of byKw.values()) {
      const ta = m.get(a);
      const tb = m.get(b);
      if (!ta || !tb || !ta.length) continue;
      kws++;
      const posB = new Map(tb.map((t) => [t.domain, t.rank]));
      for (const t of ta) {
        if (t.rank == null) continue;
        const nb = posB.has(t.domain) ? posB.get(t.domain) : 11;
        sum += Math.abs(t.rank - nb);
        n++;
      }
    }
    series.push({ date: b, value: n ? Math.round((sum / n) * 100) / 100 : null, keywords: kws });
  }
  const valid = series.filter((s) => s.value != null);
  const score = valid.length ? Math.round((valid[valid.length - 1].value) * 100) / 100 : null;
  return { state: 'ok', days, score, series };
}

export function toDateStr(d) {
  if (!d) return null;
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  const s = String(d);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

export function parseMaybe(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
}

// Position buckets for the distribution widget.
export function positionBuckets(positions) {
  const b = { top3: 0, '4-10': 0, '11-20': 0, '21-50': 0, '51-100': 0, unranked: 0 };
  for (const p of positions || []) {
    if (p == null || p <= 0) b.unranked++;
    else if (p <= 3) b.top3++;
    else if (p <= 10) b['4-10']++;
    else if (p <= 20) b['11-20']++;
    else if (p <= 50) b['21-50']++;
    else b['51-100']++;
  }
  return b;
}

/**
 * potentialFor(volume, position)  -> Position Tracking "potential" columns (gap G41)
 * Uses the same CTR curve as visibility/estimated traffic, nothing else:
 *   now   = volume x CTR(position)          (0 when unranked)
 *   at1   = volume x CTR(1)                 (traffic if the keyword ranked #1)
 *   at3   = volume x CTR(3)                 (traffic if it ranked #3)
 *   growth1 / growth3 = at1 / at3 minus now, never below 0 (a keyword already above #3 has no #3 growth)
 * Volume missing -> every field null (the page says "no volume" instead of inventing one).
 */
export function potentialFor(volume, position) {
  const v = volume == null || volume === '' ? null : Number(volume);
  if (v == null || !Number.isFinite(v)) return { now: null, at1: null, at3: null, growth1: null, growth3: null };
  const now = v * ctrFor(position);
  const at1 = v * CTR_CURVE[1];
  const at3 = v * CTR_CURVE[3];
  const r = (x) => Math.round(x * 10) / 10;
  return { now: r(now), at1: r(at1), at3: r(at3), growth1: r(Math.max(0, at1 - now)), growth3: r(Math.max(0, at3 - now)) };
}

/**
 * potentialTotals(rows)  rows: [{ volume, position }]
 * Sums potentialFor over the rows that carry a volume; reports how many had none.
 * visibilityAt3 = visibility if every keyword ranked at least #3 (keywords already at #1-#2 keep their CTR).
 */
export function potentialTotals(rows) {
  const out = { now: 0, at1: 0, at3: 0, growth1: 0, growth3: 0, withVolume: 0, withoutVolume: 0, visibilityAt3: null };
  const lifted = [];
  for (const r of rows || []) {
    const p = Number(r.position);
    lifted.push(p >= 1 && p <= 3 ? p : 3);
    const x = potentialFor(r.volume, r.position);
    if (x.at1 == null) { out.withoutVolume++; continue; }
    out.withVolume++;
    for (const k of ['now', 'at1', 'at3', 'growth1', 'growth3']) out[k] += x[k];
  }
  for (const k of ['now', 'at1', 'at3', 'growth1', 'growth3']) out[k] = Math.round(out[k]);
  out.visibilityAt3 = visibility(lifted);
  return out;
}

/**
 * shareOfVoice(runs, volumeById)  (Batch T, E17)
 *   runs: latest rank_runs rows per keyword ({ keyword_id, top10 }); volumeById: Map(keyword_id -> monthly volume)
 * Each domain in a stored top 10 earns volume x CTR(rank) for that SERP (once per SERP). Share of voice % =
 * a domain's earned clicks / the clicks earned by every domain in the same SERPs. Keywords without a volume
 * are left out and counted.
 */
export function shareOfVoice(runs, volumeById) {
  const acc = new Map();
  let total = 0;
  let noVolume = 0;
  for (const r of runs || []) {
    const vol = Number(volumeById.get(Number(r.keyword_id)) || 0);
    if (!vol) { noVolume++; continue; }
    const seen = new Set();
    for (const t of parseMaybe(r.top10, [])) {
      if (!t.domain || t.rank == null || seen.has(t.domain) || unresolvedGoto(t)) continue;
      seen.add(t.domain);
      const clicks = vol * ctrFor(t.rank);
      acc.set(t.domain, (acc.get(t.domain) || 0) + clicks);
      total += clicks;
    }
  }
  const out = new Map();
  for (const [d, c] of acc) out.set(d, { clicks: Math.round(c * 10) / 10, sov: total ? Math.round((c / total) * 1000) / 10 : 0 });
  return { byDomain: out, total: Math.round(total * 10) / 10, noVolume };
}

/**
 * brandTokens(project) / isBranded(keyword, tokens)  (Batch T, E145)
 * Brand tokens = the project name without a trailing "(...)" and the domain's first label (and its words when the
 * label is a run of words, e.g. "Acme Roofing" stays one token). A keyword is branded when it contains one of
 * them as a word or the bare domain label. Generic words (roof, repair, realty, homes...) alone never count.
 */
const GENERIC_BRAND_WORDS = new Set(['the', 'and', 'of', 'llc', 'inc', 'co', 'company', 'roof', 'roofing', 'repair', 'realty', 'real', 'estate', 'homes', 'home', 'property', 'properties', 'services', 'service', 'group', 'central', 'kentucky', 'ky']);
export function brandTokens(project) {
  const name = String(project?.name || '').replace(/\s*\(.*?\)\s*$/, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const label = String(project?.domain || '').toLowerCase().replace(/^www\./, '').split('.')[0];
  const tokens = new Set();
  if (name && name.split(' ').length > 1) tokens.add(name);
  for (const w of name.split(' ')) if (w.length >= 4 && !GENERIC_BRAND_WORDS.has(w)) tokens.add(w);
  if (label.length >= 4) tokens.add(label);
  return [...tokens];
}
export function isBranded(keyword, tokens) {
  const k = ` ${String(keyword || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  const squashed = k.replace(/\s+/g, '');
  return tokens.some((t) => (t.includes(' ') ? k.includes(` ${t} `) || squashed.includes(t.replace(/\s+/g, '')) : k.includes(` ${t} `) || (t.length >= 8 && squashed.includes(t))));
}

// ---- r13-seo ----
// ZIP / service-area Position Tracking locations (Semrush #4 P2). A keyword is checked from its location_code, or
// from loc_name when set: a DataForSEO location_name built from the project's service areas (settings.service_areas
// cities and ZIPs, else the built-in market list in engines/keywords.js) or a ZIP typed by hand. Location codes are
// never guessed (see data/locations.js); DataForSEO resolves the name ("40475,Kentucky,United States").
export const US_STATES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming' };
const STATE_NAMES = new Set(Object.values(US_STATES));
export const ZIP_RE = /^\d{5}$/;

// State of a location's full name ("Richmond, Kentucky, United States" -> "Kentucky"); null when it is the country.
export function stateOfLocationName(fullName) {
  const parts = String(fullName || '').split(',').map((s) => s.trim());
  return parts.find((p) => STATE_NAMES.has(p)) || null;
}
export function zipLocationName(zip, state) {
  const z = String(zip || '').trim();
  if (!ZIP_RE.test(z) || !STATE_NAMES.has(state)) return null;
  return `${z},${state},United States`;
}
// "Berea KY" (or "Berea, KY") -> "Berea,Kentucky,United States"; a city without a state uses the fallback state.
export function cityLocationName(city, fallbackState) {
  const m = String(city || '').trim().match(/^(.+?)[,\s]+([A-Za-z]{2})$/);
  const name = (m ? m[1] : String(city || '')).trim().replace(/\s+/g, ' ');
  const state = m && US_STATES[m[2].toUpperCase()] ? US_STATES[m[2].toUpperCase()] : fallbackState;
  if (!name || !/^[A-Za-z][A-Za-z .'-]{1,60}$/.test(name) || !STATE_NAMES.has(state)) return null;
  return `${name},${state},United States`;
}
// Options for the "Track by ZIP or service-area city" form: [{ value, label, kind }].
export function serviceAreaLocations(mods, state) {
  const out = [];
  const seen = new Set();
  for (const c of mods?.cities || []) { const v = cityLocationName(c, state); if (v && !seen.has(v)) { seen.add(v); out.push({ value: v, label: locLabel(v), kind: 'city' }); } }
  for (const z of mods?.zips || []) { const v = zipLocationName(z, state); if (v && !seen.has(v)) { seen.add(v); out.push({ value: v, label: locLabel(v), kind: 'zip' }); } }
  return out;
}
// Short label of a loc_name: "ZIP 40475" or "Berea KY"; '' when the keyword uses its location_code.
export function locLabel(locName) {
  const parts = String(locName || '').split(',').map((s) => s.trim());
  if (!parts[0]) return '';
  if (ZIP_RE.test(parts[0])) return `ZIP ${parts[0]}`;
  const abbr = Object.entries(US_STATES).find(([, n]) => n === parts[1])?.[0];
  return abbr ? `${parts[0]} ${abbr}` : parts[0];
}
// Position Tracking tags after a keyword exists: keywords.tags is one comma-separated list per
// keyword, written when the keyword is added. mergeTags applies a later add/remove edit (the
// Semrush Projects API campaign-tags shape): entries are trimmed, deduped case-insensitively
// (first spelling wins), removals match case-insensitively, and the stored list keeps the
// 255-char budget the add-keyword flow already uses (a tag that would cross it is left out,
// never cut in half). Returns null when no tag is left.
export function mergeTags(current, { add = [], remove = [] } = {}) {
  const drop = new Set([].concat(remove).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean));
  const out = [];
  const seen = new Set();
  for (const raw of String(current || '').split(',').concat([].concat(add))) {
    const t = String(raw || '').trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (drop.has(k) || seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  const kept = [];
  for (const t of out) {
    if ([...kept, t].join(', ').length > 255) continue;
    kept.push(t);
  }
  return kept.length ? kept.join(', ') : null;
}
// ---- end r13-seo ----
