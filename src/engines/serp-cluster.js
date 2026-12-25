// Keyword clustering by SERP overlap (lane S2, spec row "Clustering", Semrush KB 1058 / Keyword Strategy Builder): two
// keywords belong together when the same URLs rank in their top 10. Pure over stored data (rank_runs.top10, the latest run
// per tracked keyword), so it costs $0: no SERP call is made here. The threshold is the number of shared top-10 URLs
// (default 3 of 10; 2 is looser, 5 is strict). Comparison is by URL, not domain: the same big site ranks everywhere and
// would merge every keyword into one group.
//
// Method: greedy, head-based (no chaining). Keywords are sorted by volume (then by name); the first unassigned keyword
// becomes the head of a cluster and every other unassigned keyword whose top 10 shares at least `minShared` URLs with the
// HEAD joins it. Only SERPs for the same location and device are compared with each other.

// D-473: a Google goto link (new every call, stored before 2026-11-14) is not a page URL and never counts as shared.
// A site-root stand-in (exact: false, a goto link that was not resolved) has no page either; it is compared by site
// and result title instead (the same title on the same site in two SERPs is the same result), and never by its root,
// which every page of that site shares. A stored top 10 left with fewer than 3 comparable entries is counted in
// `hidden` (Google hid the page links) apart from keywords with no stored top 10 at all.
import { isGotoUrl } from '../data/goto-links.js';

export const DEFAULT_MIN_SHARED = 3;
export const MIN_SHARED_CHOICES = [2, 3, 4, 5];

export function normUrl(u) {
  return String(u || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
}

function storedTop10(row) {
  let t = row?.top10;
  if (typeof t === 'string') { try { t = JSON.parse(t); } catch { t = []; } }
  return Array.isArray(t) ? t.filter(Boolean) : [];
}
function top10Of(row) {
  return storedTop10(row).map((x) => {
    if (isGotoUrl(x.url)) return null;
    if (x.exact === false) return x.domain && x.title ? `${String(x.domain).toLowerCase()} | ${String(x.title).trim().toLowerCase()}` : null;
    return normUrl(x.url);
  }).filter(Boolean);
}

/**
 * clusterBySerp(rows, { minShared, volumeById })
 *   rows: latest stored runs { keyword_id, keyword, location_code, loc_name, device, position, top10 }
 * Returns { clusters: [{ id, head, members: [{ keyword_id, keyword, shared, volume, position }], keywords, volume, location, device, sharedUrls }],
 *           singles: [{ keyword_id, keyword, ... }], compared: number, withoutSerp: number, hidden: number }
 *   withoutSerp counts every keyword not compared; hidden is the part of it whose top 10 is stored but whose page
 *   links Google hid (fewer than 3 comparable entries).
 */
export function clusterBySerp(rows, { minShared = DEFAULT_MIN_SHARED, volumeById = new Map() } = {}) {
  const min = MIN_SHARED_CHOICES.includes(Number(minShared)) ? Number(minShared) : DEFAULT_MIN_SHARED;
  const groups = new Map();
  let withoutSerp = 0;
  let hidden = 0;
  for (const r of rows || []) {
    const urls = top10Of(r);
    if (urls.length < 3) { withoutSerp++; if (storedTop10(r).length >= 3) hidden++; continue; }
    const key = `${r.location_code}|${r.loc_name || ''}|${r.device || 'desktop'}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ r, urls: new Set(urls), volume: Number(volumeById.get(Number(r.keyword_id)) ?? r.volume) || 0 });
  }
  const clusters = [];
  const singles = [];
  let id = 0;
  for (const list of groups.values()) {
    list.sort((a, b) => b.volume - a.volume || String(a.r.keyword).localeCompare(String(b.r.keyword)));
    const taken = new Set();
    for (const head of list) {
      if (taken.has(head)) continue;
      taken.add(head);
      const members = [];
      const sharedAll = new Map();
      for (const other of list) {
        if (taken.has(other)) continue;
        const shared = [...head.urls].filter((u) => other.urls.has(u));
        if (shared.length >= min) {
          taken.add(other);
          members.push({ keyword_id: Number(other.r.keyword_id), keyword: other.r.keyword, shared: shared.length, volume: other.volume, position: other.r.position ?? null });
          for (const u of shared) sharedAll.set(u, (sharedAll.get(u) || 0) + 1);
        }
      }
      const base = { keyword_id: Number(head.r.keyword_id), keyword: head.r.keyword, volume: head.volume, position: head.r.position ?? null, location_code: head.r.location_code, loc_name: head.r.loc_name || null, device: head.r.device || 'desktop' };
      if (!members.length) { singles.push(base); continue; }
      clusters.push({
        id: ++id,
        head: { ...base, shared: 10 },
        members,
        keywords: members.length + 1,
        volume: head.volume + members.reduce((s, m) => s + m.volume, 0),
        location_code: head.r.location_code, loc_name: head.r.loc_name || null, device: head.r.device || 'desktop',
        sharedUrls: [...sharedAll.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([u]) => u),
      });
    }
  }
  clusters.sort((a, b) => b.volume - a.volume || b.keywords - a.keywords);
  return { clusters, singles, compared: (rows || []).length - withoutSerp, withoutSerp, hidden, minShared: min };
}
