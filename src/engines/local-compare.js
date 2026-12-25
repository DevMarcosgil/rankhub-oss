// Map Rank multi-city grids (handoff gap 7) and review competitor comparison (gap 8, G101).
// Pure functions over stored grid runs and reviews: no API call happens here.

// ---------- grid configs ----------
// City centres: Richmond and Lexington match CITY_CENTERS in data/locations.js; Beattyville (Lee County)
// is the town centre, 37°34'17"N 83°42'25"W. Sizes follow the 10/01 walk: Richmond 3x3, Lexington 5x5,
// Beattyville 5x5 (the only grid Semrush's single campaign covered). Radius and keyword are editable starting
// points, not measurements. Seeding stores configs only; nothing is run or spent.
const CITIES = {
  richmond: { city: 'Richmond KY', lat: 37.7479, lon: -84.2947 },
  lexington: { city: 'Lexington KY', lat: 38.0406, lon: -84.5037 },
  beattyville: { city: 'Beattyville KY', lat: 37.5714, lon: -83.7069 },
};
const g = (cityKey, n, radiusKm, keyword) => ({ ...CITIES[cityKey], label: `${CITIES[cityKey].city.replace(/ KY$/, '')} ${n}x${n}`, n, radiusKm, keyword });
export const DEFAULT_GRIDS = {
  'acmeproperty.example': (kw = 'real estate agent') => [g('richmond', 3, 2, kw), g('lexington', 5, 5, kw), g('beattyville', 5, 2, kw)],
  'acmeroofing.example': (kw = 'roof repair') => [g('richmond', 3, 2, kw), g('lexington', 5, 5, kw)],
};

/** defaultGridsFor(project, keyword?) -> [{ label, city, lat, lon, n, radiusKm, keyword }] ([] when no keyword is known) */
export function defaultGridsFor(project, keyword = '') {
  const d = String(project?.domain || '').toLowerCase().replace(/^www\./, '');
  const kw = String(keyword || '').trim();
  if (DEFAULT_GRIDS[d]) return DEFAULT_GRIDS[d](kw || undefined);
  if (!kw) return [];
  return [g('richmond', 3, 2, kw), g('lexington', 5, 5, kw)];
}

export function gridSignature({ keyword, n, radiusKm, lat, lon }) {
  return `${String(keyword || '').trim().toLowerCase()}|${Number(n)}|${Number(radiusKm)}|${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`;
}
export function runSignature(grid) {
  return gridSignature({ keyword: grid?.keyword, n: grid?.n, radiusKm: grid?.radiusKm, lat: grid?.center?.lat, lon: grid?.center?.lon });
}

// ---------- share of voice per grid ----------
const normName = (s) => String(s || '').toLowerCase().replace(/\b(llc|inc|co|corp|ltd|the)\b/g, ' ').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
const host = (d) => String(d || '').toLowerCase().replace(/^www\./, '');
export function entityKey(it) { return it.cid ? `cid:${it.cid}` : it.domain ? `d:${host(it.domain)}` : `n:${normName(it.title)}`; }
export function isOurs(it, biz) {
  return !!((biz?.cid && it.cid && String(it.cid) === String(biz.cid)) || (biz?.domain && it.domain && host(it.domain) === host(biz.domain)) || (biz?.name && normName(it.title) === normName(biz.name)));
}

/**
 * shareOfVoice(grid, biz) -> { rows, depth, cells }
 * Per business over ALL cells of one stored grid: SoV % = sum over cells of 1/rank (not listed = 0) / cells x 100,
 * the same formula as the Visibility index KPI, so our own row equals that KPI. Average rank = mean rank over the
 * cells where the business is listed. Runs stored before full results were kept only carry the top 3 per cell
 * (depth 'top3'), which undercounts everyone ranked 4-20.
 */
export function shareOfVoice(grid, biz = {}) {
  const cells = grid?.cells || [];
  const full = cells.some((c) => Array.isArray(c.results));
  const m = new Map();
  for (const c of cells) {
    const list = (full ? c.results : c.top) || [];
    let oursSeen = false;
    for (const it of list) {
      if (!it?.title || !it.rank) continue;
      const ours = isOurs(it, biz);
      if (ours && oursSeen) continue;
      if (ours) oursSeen = true;
      const key = ours ? 'ours' : entityKey(it);
      const e = m.get(key) || { key, name: it.title, domain: it.domain || '', cid: it.cid || null, ours, present: 0, rankSum: 0, top3: 0, vis: 0, rating: null, votes: null };
      e.present++; e.rankSum += Number(it.rank); e.vis += 1 / Number(it.rank); if (Number(it.rank) <= 3) e.top3++;
      if (it.rating != null) e.rating = it.rating;
      if (it.votes != null) e.votes = it.votes;
      m.set(key, e);
    }
    // Our position is known even where the stored list is shorter than our rank.
    if (!oursSeen && c.position != null) {
      const e = m.get('ours') || { key: 'ours', name: biz.name || 'You', domain: biz.domain || '', cid: biz.cid || null, ours: true, present: 0, rankSum: 0, top3: 0, vis: 0, rating: null, votes: null };
      e.present++; e.rankSum += Number(c.position); e.vis += 1 / Number(c.position); if (c.position <= 3) e.top3++;
      m.set('ours', e);
    }
  }
  const total = cells.length || 1;
  const rows = [...m.values()].map((e) => ({
    key: e.key, business: e.ours ? `${e.name} (you)` : e.name, domain: e.domain, cid: e.cid, ours: e.ours,
    avgRank: Math.round((e.rankSum / e.present) * 10) / 10, sov: Math.round((e.vis / total) * 1000) / 10,
    top3: e.top3, cellsListed: e.present, rating: e.rating, votes: e.votes,
  })).sort((a, b) => b.sov - a.sov || a.avgRank - b.avgRank);
  return { rows, depth: full ? 'top20' : 'top3', cells: cells.length };
}

// ---------- review velocity + rivals ----------
const DAY = 86400000;
/** velocity(reviews, now) -> { last30, fetched, oldest, floor } floor = every fetched review is inside 30 days, so the true count may be higher. */
export function velocity(reviews = [], now = Date.now()) {
  const times = reviews.map((r) => (r.review_time ? new Date(r.review_time).getTime() : null)).filter((t) => t != null && !Number.isNaN(t));
  const last30 = times.filter((t) => t >= now - 30 * DAY).length;
  const oldest = times.length ? Math.min(...times) : null;
  return { last30, fetched: times.length, oldest: oldest ? new Date(oldest) : null, floor: times.length > 0 && oldest >= now - 30 * DAY };
}

/**
 * rivalsFromGrids(grids, biz) -> rivals across the latest stored run of each grid / keyword.
 * grids: [{ keyword, label, grid }]. Rating and review count come from the Maps SERP rows ($0, already paid).
 */
export function rivalsFromGrids(grids = [], biz = {}) {
  const m = new Map();
  for (const { label, grid } of grids) {
    const cells = grid?.cells || [];
    for (const c of cells) {
      const list = (Array.isArray(c.results) ? c.results : c.top) || [];
      for (const it of list) {
        if (!it?.title || !it.rank || isOurs(it, biz)) continue;
        const key = entityKey(it);
        const e = m.get(key) || { key, name: it.title, domain: it.domain || '', cid: it.cid || null, rating: null, votes: null, bestRank: 99, top3Cells: 0, cells: 0, grids: new Set() };
        e.cells++; if (Number(it.rank) <= 3) e.top3Cells++; e.bestRank = Math.min(e.bestRank, Number(it.rank));
        if (it.rating != null) e.rating = it.rating;
        if (it.votes != null && (e.votes == null || it.votes > e.votes)) e.votes = it.votes;
        if (!e.cid && it.cid) e.cid = it.cid;
        e.grids.add(label || grid.keyword);
        m.set(key, e);
      }
    }
  }
  return [...m.values()].map((e) => ({ ...e, grids: [...e.grids] })).sort((a, b) => b.top3Cells - a.top3Cells || (b.votes || 0) - (a.votes || 0));
}

/** The decision hint (text only; GoHighLevel sends review requests, RankHub never does). */
export function reviewHint(rival, ourCount) {
  const ours = Number(ourCount) || 0;
  if (rival.top3Cells > 0 && rival.votes != null && rival.votes >= 2 * Math.max(ours, 1)) return 'Ask for a GoHighLevel review campaign';
  return '';
}
