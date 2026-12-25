// Keyword page engine (lane A). Pure functions: relevance, match types, n-gram groups, filters, totals,
// local expansion, bulk parsing, autocomplete + People-Also-Ask parsing, the KD prescription line.
// No I/O and no paid calls; src/tools/seo-keywords.js does the fetching and prices it first.
import { tokenize, STOPWORDS, isQuestion } from './text.js';

export const COUNTRIES = [
  { code: 2840, name: 'United States', short: 'US' },
  { code: 2124, name: 'Canada', short: 'CA' },
  { code: 2826, name: 'United Kingdom', short: 'UK' },
  { code: 2036, name: 'Australia', short: 'AU' },
  { code: 2276, name: 'Germany', short: 'DE' },
  { code: 2356, name: 'India', short: 'IN' },
];

export const MIN_RELEVANCE = 0.3;
export const BULK_MAX = 100;
export const QUESTION_WORDS = ['who', 'what', 'when', 'where', 'why', 'how', 'which', 'can', 'does', 'do', 'is', 'are', 'should', 'will'];
// keyword_suggestions filter: eight question openers (DataForSEO allows up to 8 filter conditions per call).
export const QUESTION_FILTER_WORDS = ['how', 'what', 'why', 'does', 'can', 'is', 'are', 'when'];

// ---------- prescription ----------
// Top-10 average of referring main domains per ranking URL, rounded up. Own wording, own formula.
export function prescription(avgRefDomains, kd = null) {
  const n = avgRefDomains == null || Number.isNaN(Number(avgRefDomains)) ? null : Math.max(0, Math.ceil(Number(avgRefDomains)));
  if (n == null) return { n: null, line: 'No top-10 backlink averages were returned, so RankHub cannot say how many referring domains this needs.' };
  if (n === 0) return { n, line: 'The top-10 pages have almost no referring domains: strong, on-intent content can compete without a link campaign.' };
  const tone = kd != null && kd >= 70 ? ' This is a hard keyword; expect a long link-building effort.' : '';
  return { n, line: `To compete, plan for about ${n} referring domain${n === 1 ? '' : 's'} pointing at the page (the top-10 average), plus content that matches the search intent.${tone}` };
}

export function densityLabel(x) {
  if (x == null || Number.isNaN(Number(x))) return '—';
  const v = Number(x);
  return v < 0.34 ? 'low' : v < 0.67 ? 'medium' : 'high';
}

// ---------- relevance ----------
const stem = (t) => (t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t);
export function contentTokens(text) {
  return tokenize(text).filter((t) => !STOPWORDS.has(t) && t.length >= 2).map(stem);
}

// relevance = share of the seed's content tokens present in the keyword (plural-insensitive), 0..1.
export function relevance(seed, keyword) {
  const s = new Set(contentTokens(seed));
  if (!s.size) return 1;
  const k = new Set(contentTokens(keyword));
  let hit = 0;
  for (const t of s) if (k.has(t)) hit++;
  return Math.round((hit / s.size) * 100) / 100;
}

// exact = same words as the seed (any order, plural-insensitive, nothing extra, stopwords count); phrase = the seed's
// words appear together in order; broad = every content word of the seed appears; none = at least one missing.
const allTokens = (t) => tokenize(t).map(stem);
export function matchType(seed, keyword) {
  const sc = contentTokens(seed);
  if (!sc.length) return 'broad';
  const kc = new Set(contentTokens(keyword));
  if (!sc.every((t) => kc.has(t))) return 'none';
  const sa = allTokens(seed);
  const ka = allTokens(keyword);
  if (ka.length === sa.length && sa.every((t) => ka.includes(t))) return 'exact';
  for (let i = 0; i + sa.length <= ka.length; i++) if (sa.every((t, j) => ka[i + j] === t)) return 'phrase';
  return 'broad';
}

// ---------- groups (n-gram clustering, no API) ----------
// Greedy: count unigrams and bigrams (seed words and stopwords excluded) by number of keywords, take the
// best-scoring n-gram (bigrams weigh 1.5x), assign every unassigned keyword containing it, repeat while at
// least `minSize` keywords remain for the next n-gram. Leftovers go to "other".
export function ngramGroups(rows, seed = '', { minSize = 2, maxGroups = 60 } = {}) {
  const seedSet = new Set(contentTokens(seed));
  const toks = rows.map((r) => allTokens(r.keyword).filter((t) => !seedSet.has(t)));
  const content = (t) => !STOPWORDS.has(t) && t.length >= 2;
  const grams = (t) => {
    const out = new Set(t.filter(content));
    for (let i = 0; i + 1 < t.length; i++) if ((content(t[i]) && content(t[i + 1])) || (t[i] === 'near' && t[i + 1] === 'me')) out.add(`${t[i]} ${t[i + 1]}`);
    return out;
  };
  const gramSets = toks.map(grams);
  const assigned = new Array(rows.length).fill(null);
  const groups = [];
  for (let round = 0; round < maxGroups; round++) {
    const df = new Map();
    gramSets.forEach((gs, i) => { if (assigned[i] == null) for (const g of gs) df.set(g, (df.get(g) || 0) + 1); });
    let best = null;
    let bestScore = 0;
    for (const [g, n] of df) {
      if (n < minSize) continue;
      const score = n * (g.includes(' ') ? 1.5 : 1);
      if (score > bestScore || (score === bestScore && best && g < best)) { best = g; bestScore = score; }
    }
    if (!best) break;
    const members = [];
    gramSets.forEach((gs, i) => { if (assigned[i] == null && gs.has(best)) { assigned[i] = groups.length; members.push(rows[i]); } });
    groups.push({ name: best, members });
  }
  const other = rows.filter((_, i) => assigned[i] == null);
  const out = groups.map((g) => summarizeGroup(g.name, g.members));
  if (other.length) out.push(summarizeGroup('other', other));
  return out.sort((a, b) => (a.name === 'other') - (b.name === 'other') || b.volume - a.volume || b.size - a.size);
}

function summarizeGroup(name, members) {
  const sorted = [...members].sort((a, b) => (b.volume || 0) - (a.volume || 0));
  const intents = {};
  for (const m of members) if (m.intent) intents[m.intent] = (intents[m.intent] || 0) + 1;
  const withIntent = Object.values(intents).reduce((a, b) => a + b, 0);
  return { name, size: members.length, volume: members.reduce((n, r) => n + (r.volume || 0), 0), top: sorted[0]?.keyword || '', keywords: sorted.map((r) => r.keyword), intentMix: Object.entries(intents).sort((a, b) => b[1] - a[1]).map(([intent, n]) => ({ intent, pct: Math.round((n / withIntent) * 100) })) };
}

// ---------- filters + totals ----------
const words = (v) => String(v || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);

export function applyFilters(rows, { include = '', exclude = '', imode = 'any', minRelevance = MIN_RELEVANCE, showLow = false, match = 'all', group = '', qword = '' } = {}, groups = []) {
  const inc = words(include);
  const exc = words(exclude);
  const inGroup = group ? new Set((groups.find((g) => g.name === group)?.keywords) || []) : null;
  const hiddenLow = [];
  const out = rows.filter((r) => {
    const k = r.keyword.toLowerCase();
    if (match !== 'all') {
      // broad contains phrase contains exact (Semrush-style nesting): every word of the seed present / in order / nothing extra.
      const rank = { none: 0, broad: 1, phrase: 2, exact: 3 };
      if (match === 'related') { if (r.source !== 'related') return false; }
      else if (match === 'exact') { if (r.match !== 'exact') return false; }
      else if ((rank[r.match] || 0) < (rank[match] || 0)) return false;
    }
    if (inc.length && !(imode === 'all' ? inc.every((w) => k.includes(w)) : inc.some((w) => k.includes(w)))) return false;
    if (exc.length && exc.some((w) => k.includes(w))) return false;
    if (inGroup && !inGroup.has(r.keyword)) return false;
    if (qword && !new RegExp(`^${qword}\\b`).test(k)) return false;
    if (!showLow && r.relevance != null && r.relevance < minRelevance) { hiddenLow.push(r); return false; }
    return true;
  });
  return { rows: out, hiddenLow: hiddenLow.length };
}

export function totals(rows) {
  const kds = rows.map((r) => r.kd).filter((v) => v != null);
  return { count: rows.length, volume: rows.reduce((n, r) => n + (r.volume || 0), 0), avgKd: kds.length ? Math.round(kds.reduce((a, b) => a + b, 0) / kds.length) : null };
}

export function questionWordOf(keyword) {
  if (!isQuestion(keyword)) return null;
  return String(keyword).trim().toLowerCase().split(/\s+/)[0];
}

// ---------- localize ----------
// Cities and ZIPs per market. A project can override with settings.service_areas = { cities: [], zips: [] }.
const KY_AREAS = {
  richmond: { cities: ['Richmond KY', 'Berea KY', 'Winchester KY', 'Nicholasville KY', 'Irvine KY', 'Mount Vernon KY', 'Lancaster KY'], zips: ['40475', '40476', '40403', '40391', '40356'] },
  lexington: { cities: ['Lexington KY', 'Georgetown KY', 'Versailles KY', 'Nicholasville KY', 'Winchester KY', 'Richmond KY', 'Paris KY', 'Frankfort KY'], zips: ['40503', '40504', '40505', '40507', '40509', '40511', '40513', '40515'] },
};
export function localModifiers(project) {
  const settings = typeof project?.settings === 'string' ? safeJson(project.settings) : project?.settings;
  const custom = settings?.service_areas;
  let cities = []; let zips = [];
  if (custom && (custom.cities?.length || custom.zips?.length)) { cities = custom.cities || []; zips = custom.zips || []; }
  else {
    const where = `${project?.location_name || ''} ${project?.name || ''}`.toLowerCase();
    const code = Number(project?.location_code);
    const rich = code === 1017874 || where.includes('richmond');
    const lex = code === 1017818 || where.includes('lexington');
    for (const [on, a] of [[rich, KY_AREAS.richmond], [lex, KY_AREAS.lexington], [!rich && !lex, KY_AREAS.richmond]]) if (on) { cities.push(...a.cities); zips.push(...a.zips); }
  }
  const uniq = (a) => [...new Set(a.map((x) => String(x).trim()).filter(Boolean))];
  return { cities: uniq(cities), zips: uniq(zips), custom: !!(custom && (custom.cities?.length || custom.zips?.length)) };
}
function safeJson(v) { try { return JSON.parse(v); } catch { return null; } }

// seed + each city and ZIP. Cities already in the seed are skipped. Capped so one call stays cheap.
export function expandSeed(seed, mods, { cap = 40 } = {}) {
  const base = String(seed || '').toLowerCase().trim();
  const out = [];
  for (const c of mods.cities) {
    const city = c.toLowerCase();
    const bare = city.replace(/\s+ky$/, '');
    if (base.includes(bare)) continue;
    out.push(`${base} ${city}`);
  }
  for (const z of mods.zips) out.push(`${base} ${z}`);
  return [...new Set(out)].slice(0, cap);
}

// ---------- bulk ----------
export function parseBulk(text, max = BULK_MAX) {
  const all = String(text || '').split(/[\r\n,;]+/).map((k) => k.trim().toLowerCase().replace(/\s+/g, ' ')).filter(Boolean);
  const seen = new Set();
  const unique = all.filter((k) => (seen.has(k) ? false : (seen.add(k), true)));
  return { keywords: unique.slice(0, max), dropped: Math.max(0, unique.length - max), duplicates: all.length - unique.length };
}

// ---------- autocomplete and People Also Ask ----------
export function autocompleteQueries(seed) {
  const s = String(seed || '').trim().toLowerCase();
  return [s, ...QUESTION_FILTER_WORDS.map((w) => `${w} ${s}`)];
}
// Google's suggest endpoint (client=firefox) answers ["query", ["s1", "s2", ...]].
export function parseAutocomplete(json) {
  const list = Array.isArray(json) ? json[1] : null;
  return Array.isArray(list) ? list.map((x) => String(x).trim().toLowerCase()).filter(Boolean) : [];
}
// serp/google/organic/live/advanced: people_also_ask -> items[].title, plus related_searches.
export function parsePaa(serpItems) {
  const out = [];
  for (const it of serpItems || []) {
    if (it.type === 'people_also_ask') for (const e of it.items || []) if (e.title) out.push({ keyword: String(e.title).trim().toLowerCase().replace(/\s+\?$/, '?'), from: 'People Also Ask' });
    if (it.type === 'related_searches') for (const t of it.items || []) if (typeof t === 'string') out.push({ keyword: t.trim().toLowerCase(), from: 'Related searches' });
  }
  return out;
}

export function suggestionsQuestionFilter() {
  const f = [];
  QUESTION_FILTER_WORDS.forEach((w, i) => { if (i) f.push('or'); f.push(['keyword', 'like', `${w}%`]); });
  return f;
}

export function usd(n) { return `$${(Math.round(Number(n) * 10000) / 10000).toString()}`; }

// ---------- starter seed filter (BUG-031) ----------
// The starter seeder must not track other companies' brand or retail terms (suppliers, big-box stores, manufacturers,
// portals, named competitors), and a city term belongs on that city's location, never on another city's.
// An entry that appears in the project's own name or domain is not a rival brand and is kept.
export const BRAND_BLOCKLIST = [
  // roofing suppliers and big-box retail
  'abc roofing supply', 'abc supply', 'beacon', 'srs distribution', 'home depot', 'homedepot', 'lowes', "lowe's", 'menards', 'costco', 'walmart', 'tractor supply', 'harbor freight', 'amazon',
  // manufacturers and branded products
  'gaf', 'owens corning', 'certainteed', 'tamko', 'iko', 'malarkey', 'atlas', 'erie', 'roof maxx', 'roofmaxx', 'decra', 'englert', 'union corrugating', 'fabral', 'mcelroy', 'sheffield metals', 'davinci', 'brava', 'boral', 'velux', 'sika', 'firestone', 'carlisle', 'versico', 'duro-last', 'henry', 'gardner', 'kool seal', 'flex seal', 'liquid rubber',
  // named roofing companies and franchises
  'baker roofing', 'tecta', 'leaf home', 'leaffilter', 'power home remodeling', 'window nation', 'renewal by andersen', 'bath fitter', 'long roofing', 'erie home',
  // real-estate portals and brokerages (realty projects)
  'zillow', 'redfin', 'trulia', 'realtor.com', 'homes.com', 'opendoor', 'offerpad', 'century 21', 'coldwell banker', 'remax', 're/max', 'berkshire hathaway', 'compass realty', 'exp realty',
];
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function brandTermHit(keyword, { own = '' } = {}) {
  const k = ` ${String(keyword || '').toLowerCase().replace(/[^a-z0-9.'/& -]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
  const mine = String(own || '').toLowerCase();
  for (const b of BRAND_BLOCKLIST) {
    if (mine && mine.includes(b)) continue;
    if (new RegExp(`(^|[^a-z0-9])${escRe(b)}([^a-z0-9]|$)`).test(k)) return b;
  }
  return null;
}
// Kentucky towns the seeder recognises in a keyword (service-area lists plus the larger KY cities).
export const KY_TOWNS = [...new Set([
  ...Object.values(KY_AREAS).flatMap((a) => a.cities.map((c) => c.toLowerCase().replace(/\s+ky$/, ''))),
  'louisville', 'bowling green', 'owensboro', 'covington', 'florence', 'hopkinsville', 'elizabethtown', 'danville', 'somerset', 'london', 'corbin', 'morehead', 'mount sterling', 'stanford', 'harrodsburg', 'lawrenceburg', 'shelbyville', 'ashland', 'paducah', 'murray', 'bardstown',
])];
export function townOf(text) {
  const s = ` ${String(text || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ')} `;
  // longest first so "mount sterling" wins over a shorter match
  for (const t of [...KY_TOWNS].sort((a, b) => b.length - a.length)) if (s.includes(` ${t} `)) return t;
  return null;
}
// cityLocations: [{ code, name }] of verified City locations (src/data/locations.js LOCATIONS).
// Returns the kept rows as { keyword, location_code, row }, plus what was dropped and why.
export function filterStarterKeywords(rows, project, { limit = 15, cityLocations = [] } = {}) {
  const own = `${project?.name || ''} ${project?.domain || ''}`;
  const homeCode = Number(project?.location_code) || null;
  const homeTown = townOf(project?.location_name || '');
  const area = new Set(localModifiers(project).cities.map((c) => c.toLowerCase().replace(/\s+ky$/, '')));
  const townCode = (t) => cityLocations.find((l) => townOf(l.name) === t)?.code || null;
  const kept = []; const dropped = [];
  for (const row of rows || []) {
    const keyword = String(row?.keyword || '').trim().toLowerCase();
    if (!keyword) continue;
    const brand = brandTermHit(keyword, { own });
    if (brand) { dropped.push({ keyword, reason: `brand: ${brand}` }); continue; }
    const town = townOf(keyword);
    let code = homeCode;
    if (town && town !== homeTown) {
      const tc = townCode(town);
      if (tc) code = tc; // the city's own location
      else if (!area.has(town)) { dropped.push({ keyword, reason: `outside the service area: ${town}` }); continue; }
    }
    if (kept.length < limit) kept.push({ keyword, location_code: code, row });
  }
  return { kept, dropped };
}

// ---------- topical match (BUG-037) ----------
// Generic service modifiers that say nothing about the topic: "plumbing repair" shares "repair" with "roof repair" but is
// not about roofs. A keyword is topical when it carries at least one of the seed's non-generic words (prefix match, so
// "roofing" counts for "roof"). A seed made only of generic words is never filtered on this.
export const GENERIC_MODIFIERS = new Set(['repair', 'repairs', 'cost', 'costs', 'price', 'prices', 'near', 'me', 'service', 'services', 'company', 'companies', 'contractor', 'contractors', 'best', 'cheap', 'local', 'install', 'installation', 'installer', 'replacement', 'replace', 'estimate', 'quote', 'free', 'emergency', 'inspection', 'professional', 'top', 'rated', 'reviews', 'how', 'to', 'diy', 'ky', 'kentucky']);
export function topicalMatch(seed, keyword) {
  const topical = contentTokens(seed).filter((t) => !GENERIC_MODIFIERS.has(t));
  if (!topical.length) return true;
  const toks = contentTokens(keyword);
  return topical.some((t) => toks.some((k) => k === t || k.startsWith(t)));
}
