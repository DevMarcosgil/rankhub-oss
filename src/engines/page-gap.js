// Page-level content gap (spec row 12 sibling, "Content gap (page level)"): keywords that a competitor's PAGE ranks for
// and your page does not, from DataForSEO Labs page_intersection (dataforseo_labs/google/page_intersection/live).
// Field names come from the doc mirror (v3__dataforseo_labs__google__page_intersection__live). Pure helpers, no network.
//
// `pages` takes up to 20 absolute URLs (a trailing * is a wildcard for a whole section); with `exclude_pages` the result
// is the keywords any of `pages` ranks for and none of `exclude_pages` does, whatever the intersection mode.
export const PAGE_INTERSECTION = 'dataforseo_labs/google/page_intersection/live';
export const MAX_COMPETITOR_PAGES = 4;
export const GAP_LIMIT = 100;

// Absolute http(s) URLs from a comma / space / newline list. Case is kept (paths are case-sensitive), `*` is allowed.
export function parsePageList(raw, max = MAX_COMPETITOR_PAGES) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw || '').split(/[\s,]+/)) {
    const u = part.trim();
    if (!/^https?:\/\/[^\s/]+\.[a-z]{2,}(\/\S*)?$/i.test(u)) continue;
    const key = u.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(u);
    if (out.length >= max) break;
  }
  return out;
}

const pagesObject = (urls) => Object.fromEntries(urls.map((u, i) => [String(i + 1), u]));

const common = (loc, lang) => ({ location_code: loc, language_code: lang, item_types: ['organic'], limit: GAP_LIMIT, order_by: ['keyword_data.keyword_info.search_volume,desc'], include_serp_info: false });

// Keywords the competitor page(s) rank for and your page does not.
export function missingTask({ ours, competitors, loc, lang }) {
  return { pages: pagesObject(competitors), exclude_pages: [ours], intersection_mode: 'union', include_subdomains: false, ...common(loc, lang) };
}
// Keywords your page and every competitor page rank for (their positions side by side).
export function sharedTask({ ours, competitors, loc, lang }) {
  return { pages: pagesObject([ours, ...competitors]), intersection_mode: 'intersect', include_subdomains: false, ...common(loc, lang) };
}

// intersection_result["1"] is the SERP element for the first URL in `pages`, "2" for the second, and so on. The doc lists
// the element under an `organic` key and shows it flat in its sample, so both shapes are read.
export function elementFor(item, index) {
  const slot = item?.intersection_result?.[String(index + 1)];
  if (!slot) return null;
  return slot.organic || slot;
}

// Rows for the missing tab: each competitor page's position (rank_group) for the keyword.
export function missingRows(items, competitors, kwRow) {
  return (items || []).map((it) => {
    const base = kwRow(it.keyword_data);
    const cells = competitors.map((_, i) => elementFor(it, i));
    const ranks = cells.map((e) => (e && e.rank_group != null ? Number(e.rank_group) : null));
    const best = ranks.filter((r) => r != null).sort((a, b) => a - b)[0] ?? null;
    const bestIdx = best == null ? -1 : ranks.indexOf(best);
    return {
      ...base,
      theirPositions: competitors.map((c, i) => `${hostPath(c)} #${ranks[i] ?? '-'}`).filter((_, i) => ranks[i] != null).join(', '),
      bestPos: best,
      theirUrl: bestIdx >= 0 ? (cells[bestIdx]?.url || competitors[bestIdx]) : null,
    };
  });
}

// Rows for the shared tab: your position first, then each competitor page's. `behind` = places you are behind the best one.
export function sharedRows(items, ours, competitors, kwRow) {
  return (items || []).map((it) => {
    const base = kwRow(it.keyword_data);
    const mine = elementFor(it, 0);
    const myPos = mine && mine.rank_group != null ? Number(mine.rank_group) : null;
    const theirs = competitors.map((_, i) => elementFor(it, i + 1));
    const ranks = theirs.map((e) => (e && e.rank_group != null ? Number(e.rank_group) : null));
    const best = ranks.filter((r) => r != null).sort((a, b) => a - b)[0] ?? null;
    return {
      ...base,
      myPos,
      myUrl: mine?.url || ours,
      theirPositions: competitors.map((c, i) => `${hostPath(c)} #${ranks[i] ?? '-'}`).filter((_, i) => ranks[i] != null).join(', '),
      bestPos: best,
      behind: myPos != null && best != null ? myPos - best : null,
    };
  });
}

export function hostPath(u) {
  try { const x = new URL(u.replace(/\*+$/, '')); return `${x.hostname.replace(/^www\./, '')}${x.pathname === '/' ? '' : x.pathname}`.slice(0, 60); } catch { return String(u).slice(0, 60); }
}
