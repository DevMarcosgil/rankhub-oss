// City-level (local) search volume. DataForSEO Labs is country-level only; Google Ads Keyword Planner data
// (keywords_data/google_ads/search_volume/live) accepts city locations, up to 1,000 keywords per task, one
// price per task no matter how many keywords it carries.
//
// Cache: local_volume (migration 041), key = keyword + location_code + month (UTC month of the fetch), fresh for
// LOCAL_TTL_DAYS. localVolume() without run reads that cache only and prices what is missing; with run it makes
// one paid call per 1,000 missing keywords through the workspace DataForSEO client, so the plan cap and the
// page-load cache-only gate (D-402) apply exactly as on every other page.
import { q } from '../db.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import { LOCATIONS, locationByCode, LANGUAGE } from '../data/locations.js';

export const ADS_SV = 'keywords_data/google_ads/search_volume/live';
export const LOCAL_TTL_DAYS = 30;
export const MAX_PER_TASK = 1000;
export const MAX_KEYWORDS = 1000; // one task; a page never prices more than one call per market
export const MAX_MARKETS = 5;
// Richmond KY, Lexington KY: codes checked against keywords_data/google_ads/locations/us on 2026-10-02
// (Richmond,Kentucky,United States = 1017874; Lexington,Kentucky,United States = 1017818; parent 21150 Kentucky).
export const DEFAULT_MARKETS = [1017874, 1017818];

export const price = () => PRICE_ESTIMATE[ADS_SV] ?? 0.09;

// Markets a project may pick: every verified non-country location in src/data/locations.js.
export function marketChoices() {
  return LOCATIONS.filter((l) => l.type !== 'Country').map(marketOf);
}

export function marketOf(locOrCode) {
  const l = typeof locOrCode === 'object' ? locOrCode : locationByCode(locOrCode);
  if (!l) return null;
  return { code: l.code, name: l.name, label: l.type === 'City' ? l.name.split(',')[0].trim() : l.short, short: l.short, type: l.type };
}

export function isMarketCode(code) {
  const l = locationByCode(code);
  return !!l && l.type !== 'Country';
}

export async function marketsFor(project) {
  if (!project?.id) return DEFAULT_MARKETS.map(marketOf);
  const rows = await q('SELECT location_code FROM project_markets WHERE project_id = ? ORDER BY position, location_code', [project.id]).catch(() => []);
  const list = rows.map((r) => Number(r.location_code)).filter(isMarketCode);
  return (list.length ? list : DEFAULT_MARKETS).map(marketOf);
}

// Replace a project's markets. Only verified codes; 1..MAX_MARKETS. Returns { ok, markets?, error? }.
export async function setMarkets(projectId, codes) {
  const list = [...new Set([].concat(codes || []).flatMap((c) => String(c).split(',')).map((c) => Number(String(c).trim())).filter(Boolean))];
  const bad = list.filter((c) => !isMarketCode(c));
  if (bad.length) return { ok: false, error: `Unknown or unverified location code(s): ${bad.join(', ')}. Pick from the verified list.` };
  if (!list.length) return { ok: false, error: 'Pick at least one market.' };
  if (list.length > MAX_MARKETS) return { ok: false, error: `At most ${MAX_MARKETS} markets per project.` };
  await q('DELETE FROM project_markets WHERE project_id = ?', [projectId]);
  for (const [i, c] of list.entries()) await q('INSERT INTO project_markets (project_id, location_code, position) VALUES (?, ?, ?)', [projectId, c, i]);
  return { ok: true, markets: list.map(marketOf) };
}

// Google Ads rules: max 80 characters, max 10 words; lowercased by the API anyway. Emoji and other symbols are refused.
export function cleanKeywords(list, max = MAX_KEYWORDS) {
  const seen = new Set();
  const keywords = [];
  const rejected = [];
  for (const raw of [].concat(list || [])) {
    const k = String(raw ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!k || seen.has(k)) continue;
    seen.add(k);
    if (k.length > 80) rejected.push({ keyword: k, reason: 'over 80 characters' });
    else if (k.split(' ').length > 10) rejected.push({ keyword: k, reason: 'over 10 words' });
    else if (/[\p{Extended_Pictographic}<>{}\[\]|\\^~`]/u.test(k)) rejected.push({ keyword: k, reason: 'symbols Google Ads refuses' });
    else keywords.push(k);
  }
  return { keywords: keywords.slice(0, max), rejected, dropped: Math.max(0, keywords.length - max) };
}

export function monthOf(d = new Date()) {
  return new Date(d).toISOString().slice(0, 7);
}

export function estimate(missingCount) {
  return missingCount ? Math.round(Math.ceil(missingCount / MAX_PER_TASK) * price() * 10000) / 10000 : 0;
}

const num = (v) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));
const parseJson = (v) => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

function shape(r) {
  return {
    keyword: r.keyword,
    location_code: Number(r.location_code),
    month: r.month,
    volume: r.no_data ? null : num(r.search_volume),
    competition: r.competition || null,
    competition_index: num(r.competition_index),
    cpc: num(r.cpc),
    low_bid: num(r.low_bid),
    high_bid: num(r.high_bid),
    monthly_searches: (parseJson(r.monthly_searches) || []).slice().sort((a, b) => a.year - b.year || a.month - b.month),
    spell: r.spell || null,
    no_data: !!r.no_data,
    fetched_at: new Date(r.fetched_at),
    status: r.no_data ? 'no data' : 'cached',
  };
}

// Fresh cached rows for these keywords in one location. Map keyword -> row (newest fetch wins).
export async function readLocal(keywords, locationCode, { now = new Date() } = {}) {
  const out = new Map();
  if (!keywords.length) return out;
  const cutoff = new Date(now.getTime() - LOCAL_TTL_DAYS * 86400000);
  for (let i = 0; i < keywords.length; i += 500) {
    const part = keywords.slice(i, i + 500);
    const rows = await q(`SELECT * FROM local_volume WHERE location_code = ? AND fetched_at >= ? AND keyword IN (${part.map(() => '?').join(',')}) ORDER BY fetched_at ASC`, [locationCode, cutoff, ...part]);
    for (const r of rows) out.set(r.keyword, shape(r));
  }
  return out;
}

async function store(item, locationCode, fetchedAt, costEach) {
  const ms = Array.isArray(item.monthly_searches) ? item.monthly_searches.map((m) => ({ year: m.year, month: m.month, search_volume: m.search_volume })) : null;
  const noData = item.search_volume == null && !ms?.some((m) => m.search_volume != null) ? 1 : 0;
  await q(
    'REPLACE INTO local_volume (keyword, location_code, month, search_volume, competition, competition_index, cpc, low_bid, high_bid, monthly_searches, spell, no_data, cost_usd, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [String(item.keyword).toLowerCase(), locationCode, monthOf(fetchedAt), num(item.search_volume), item.competition || null, num(item.competition_index), num(item.cpc), num(item.low_top_of_page_bid), num(item.high_top_of_page_bid), ms ? JSON.stringify(ms) : null, item.spell ? String(item.spell).slice(0, 100) : null, noData, costEach, fetchedAt],
  );
}

/**
 * localVolume(keywords, location, { dfs, run })
 *  keywords: string[] (cleaned here; at most MAX_KEYWORDS)
 *  location: a verified location code (or { code })
 *  dfs: the workspace DataForSEO client (makeClient); only used when run is true and something is missing
 * Returns { location, keywords, rows, byKeyword, missing, estimate, cost, ran, fetchedAt, rejected, calls }
 * rows[i] = { keyword, volume, competition, competition_index, cpc, monthly_searches, fetched_at, status }
 * status: cached | fetched | no data | not fetched
 */
export async function localVolume(keywords, location, { dfs = null, run = false, now } = {}) {
  const code = Number(typeof location === 'object' ? location?.code : location);
  const loc = locationByCode(code);
  if (!loc) {
    const e = new Error(`Location ${location} is not in the verified list (src/data/locations.js). Never guess a code.`);
    e.code = 'bad_location';
    throw e;
  }
  const clean = cleanKeywords(keywords);
  const have = await readLocal(clean.keywords, code, { now });
  let missing = clean.keywords.filter((k) => !have.has(k));
  let cost = 0;
  let calls = 0;
  let ran = false;
  const fetchedNow = new Set();

  if (run && missing.length) {
    if (!dfs) throw new Error('localVolume: run needs a DataForSEO client');
    ran = true;
    for (let i = 0; i < missing.length; i += MAX_PER_TASK) {
      const chunk = missing.slice(i, i + MAX_PER_TASK);
      const res = await dfs.call(ADS_SV, { keywords: chunk, location_code: code, language_code: LANGUAGE }, { ttlDays: LOCAL_TTL_DAYS });
      calls++;
      cost += Number(res.cost) || 0;
      const fetchedAt = res.fetchedAt ? new Date(res.fetchedAt) : new Date();
      const costEach = chunk.length ? (Number(res.cost) || 0) / chunk.length : 0;
      const got = new Set();
      for (const it of res.result || []) {
        if (!it?.keyword) continue;
        const k = String(it.keyword).toLowerCase();
        got.add(k);
        await store(it, code, fetchedAt, costEach);
      }
      // Asked for but not returned: Google Ads had nothing. Stored as no_data so a re-run does not pay again.
      for (const k of chunk) if (!got.has(k)) await store({ keyword: k, search_volume: null }, code, fetchedAt, costEach);
      for (const k of chunk) fetchedNow.add(k);
    }
    const fresh = await readLocal(missing, code, { now: new Date() });
    for (const [k, r] of fresh) have.set(k, r);
    missing = clean.keywords.filter((k) => !have.has(k));
  }

  const rows = clean.keywords.map((k) => {
    const r = have.get(k);
    if (!r) return { keyword: k, location_code: code, volume: null, competition: null, competition_index: null, cpc: null, monthly_searches: [], fetched_at: null, status: 'not fetched' };
    return fetchedNow.has(k) && !r.no_data ? { ...r, status: 'fetched' } : r;
  });
  const times = rows.map((r) => r.fetched_at).filter(Boolean).map((d) => new Date(d).getTime());
  return {
    location: marketOf(loc),
    keywords: clean.keywords,
    rows,
    byKeyword: new Map(rows.map((r) => [r.keyword, r])),
    missing,
    estimate: estimate(missing.length),
    cost: Math.round(cost * 100000) / 100000,
    calls,
    ran,
    fetchedAt: times.length ? new Date(Math.max(...times)) : null,
    rejected: clean.rejected,
    dropped: clean.dropped,
  };
}
