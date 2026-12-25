// Position Tracking summary (gap G42) and SERP-feature occurrence (gap G49).
// Pure functions over stored rank_runs rows. Rule-based text only: every sentence is built from a number
// computed here, and a sentence whose numbers are missing is left out (no LLM, no filler).
import { ctrFor, competitors, normalizeDomain, parseMaybe, toDateStr, FEATURE_KEYS, shareOfVoice } from './ranktrack.js';
import { isGotoUrl } from '../data/goto-links.js';

const r1 = (x) => Math.round(x * 10) / 10;
const fmtN = (n) => Number(n).toLocaleString('en-US');
const posTxt = (p, depth) => (p == null ? `>${depth}` : String(p));

/**
 * potentialCompetitor({ latest, previous, projectDomain })
 *   latest / previous: rank_runs rows (top10 JSON) for the latest and previous run of each keyword.
 * Rising rule (two runs): compare presence score (sum of 11 - rank) over the keywords present in BOTH
 * sets; the non-own domain with the largest gain (at least 3 points) is the potential competitor.
 * First-run rule: the non-own domain present in the most SERPs (at least 2) is reported as the most
 * present rival instead, and labelled that way.
 * Returns { kind: 'rising' | 'present', domain, before, after, gain, keywords } or null.
 */
export function potentialCompetitor({ latest = [], previous = [], projectDomain }) {
  const mine = normalizeDomain(projectDomain);
  const prevById = new Map(previous.map((r) => [r.keyword_id, r]));
  const pairsNow = latest.filter((r) => prevById.has(r.keyword_id));
  if (pairsNow.length) {
    const before = new Map(competitors(pairsNow.map((r) => prevById.get(r.keyword_id)), mine).map((c) => [c.domain, c]));
    const after = competitors(pairsNow, mine);
    let best = null;
    for (const c of after) {
      if (c.ours) continue;
      const b = before.get(c.domain)?.score || 0;
      const gain = c.score - b;
      if (gain >= 3 && (!best || gain > best.gain)) best = { kind: 'rising', domain: c.domain, before: b, after: c.score, gain, keywords: c.keywords };
    }
    if (best) return best;
  }
  const now = competitors(latest, mine).filter((c) => !c.ours && c.keywords >= 2);
  if (!now.length) return null;
  const c = now.sort((a, b) => b.keywords - a.keywords || b.score - a.score)[0];
  return { kind: 'present', domain: c.domain, before: null, after: c.score, gain: null, keywords: c.keywords };
}

/**
 * buildSummary({ rows, vis, prevVis, prevDate, potential, latest, previous, projectDomain, depth })
 *   rows: [{ keyword, position, prevPosition, volume, url, prevUrl }] (one per keyword with a latest run)
 *   potential: potentialTotals() output
 * Returns { sentences: [string], text, competitor }
 */
export function buildSummary({ rows = [], vis, prevVis, prevDate, potential, latest = [], previous = [], projectDomain, depth = 30, trackedTotal = null }) {
  const s = [];
  const tracked = rows.length;
  const ranked = rows.filter((r) => r.position != null).length;
  const hasPrev = prevVis != null;
  if (!tracked) return { sentences: [], text: '', competitor: null };

  if (!hasPrev) {
    s.push(`First stored run: visibility ${vis}% across ${tracked} keyword${tracked === 1 ? '' : 's'}; ${ranked} hold a position in the top ${depth}. Changes appear after the next daily check.`);
  } else {
    const d = r1(vis - prevVis);
    s.push(Math.abs(d) < 0.1
      ? `Visibility was stable at ${vis}% since the previous run${prevDate ? ` (${prevDate})` : ''}.`
      : `Visibility ${d > 0 ? 'rose' : 'fell'} from ${prevVis}% to ${vis}% (${d > 0 ? '+' : ''}${d} points) since the previous run${prevDate ? ` (${prevDate})` : ''}.`);
  }

  const withVol = rows.filter((r) => r.volume != null);
  const trafficNow = Math.round(withVol.reduce((n, r) => n + Number(r.volume) * ctrFor(r.position), 0));
  const compared = rows.filter((r) => r.prevPosition !== undefined);
  if (hasPrev && compared.length) {
    const trafficPrev = Math.round(compared.filter((r) => r.volume != null).reduce((n, r) => n + Number(r.volume) * ctrFor(r.prevPosition), 0));
    const trafficNowCmp = Math.round(compared.filter((r) => r.volume != null).reduce((n, r) => n + Number(r.volume) * ctrFor(r.position), 0));
    if (trafficPrev !== trafficNowCmp) s.push(`Estimated traffic on those keywords went from ${fmtN(trafficPrev)} to ${fmtN(trafficNowCmp)} visits a month.`);
    else s.push(`Estimated traffic held at ${fmtN(trafficNowCmp)} visits a month.`);
    const rank = (p) => (p == null ? 101 : p);
    const up = compared.filter((r) => rank(r.position) < rank(r.prevPosition));
    const down = compared.filter((r) => rank(r.position) > rank(r.prevPosition));
    const entered = compared.filter((r) => rank(r.position) <= 10 && rank(r.prevPosition) > 10).length;
    const left = compared.filter((r) => rank(r.position) > 10 && rank(r.prevPosition) <= 10).length;
    s.push(`${up.length} keyword${up.length === 1 ? '' : 's'} improved, ${down.length} declined and ${compared.length - up.length - down.length} did not move${entered || left ? `; ${entered} entered the top 10 and ${left} left it` : ''}.`);
    // BUG-061: the counts above cover keywords with two runs; say where the rest of the tracked list is.
    const firstRun = tracked - compared.length;
    const notYet = trackedTotal != null ? Math.max(0, trackedTotal - tracked) : 0;
    if (firstRun || notYet) s.push(`Of ${trackedTotal ?? tracked} tracked keyword${(trackedTotal ?? tracked) === 1 ? '' : 's'}: ${compared.length} compared with the previous run${firstRun ? `, ${firstRun} checked for the first time` : ''}${notYet ? `, ${notYet} added since the last check (they join these counts after the next check)` : ''}.`);
    const bestUp = up.sort((a, b) => (rank(b.prevPosition) - rank(b.position)) - (rank(a.prevPosition) - rank(a.position)))[0];
    if (bestUp) s.push(`Biggest gain: "${bestUp.keyword}" (${posTxt(bestUp.prevPosition, depth)} to ${posTxt(bestUp.position, depth)}).`);
    const worst = down.sort((a, b) => (rank(b.position) - rank(b.prevPosition)) - (rank(a.position) - rank(a.prevPosition)))[0];
    if (worst) s.push(`Biggest drop: "${worst.keyword}" (${posTxt(worst.prevPosition, depth)} to ${posTxt(worst.position, depth)}).`);
    // Page with the largest estimated-traffic change (current URL vs previous URL credit).
    const pages = new Map();
    const credit = (url, v) => { if (!url) return; const k = String(url).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, ''); pages.set(k, (pages.get(k) || 0) + v); };
    // D-473: a side that ranked with no known page (a Google goto link stored before 2026-11-14, or url NULL because
    // the link did not resolve) cannot be credited, so the keyword is left out rather than read as a page change.
    const pageUnknown = (pos, url) => pos != null && (!url || isGotoUrl(url));
    for (const r of compared) {
      if (r.volume == null) continue;
      if (pageUnknown(r.position, r.url) || pageUnknown(r.prevPosition, r.prevUrl)) continue;
      credit(r.url, Number(r.volume) * ctrFor(r.position));
      credit(r.prevUrl, -Number(r.volume) * ctrFor(r.prevPosition));
    }
    const pg = [...pages.entries()].map(([url, d]) => ({ url, d: Math.round(d) })).filter((p) => p.d !== 0).sort((a, b) => Math.abs(b.d) - Math.abs(a.d))[0];
    if (pg) s.push(`Page with the largest change: ${pg.url} (${pg.d > 0 ? '+' : ''}${fmtN(pg.d)} estimated visits a month).`);
  } else if (withVol.length) {
    s.push(`Estimated traffic from the tracked keywords: ${fmtN(trafficNow)} visits a month.`);
  }

  if (potential && potential.withVolume) {
    s.push(`Growth potential: if every keyword with a volume ranked #1, estimated traffic would be ${fmtN(potential.at1)} (+${fmtN(potential.growth1)}); at #3 it would be ${fmtN(potential.at3)} (+${fmtN(potential.growth3)}).${potential.withoutVolume ? ` ${potential.withoutVolume} keyword${potential.withoutVolume === 1 ? ' has' : 's have'} no volume and ${potential.withoutVolume === 1 ? 'is' : 'are'} left out.` : ''}`);
  } else if (potential && potential.withoutVolume) {
    s.push(`Growth potential cannot be computed yet: none of the tracked keywords has a search volume stored.`);
  }

  const competitor = potentialCompetitor({ latest, previous, projectDomain });
  if (competitor?.kind === 'rising') s.push(`Potential competitor: ${competitor.domain} gained ${competitor.gain} presence points (${competitor.before} to ${competitor.after}) across your tracked SERPs since the previous run.`);
  else if (competitor?.kind === 'present') s.push(`Most present rival: ${competitor.domain} appears in the top 10 of ${competitor.keywords} of your tracked SERPs.`);
  return { sentences: s, text: s.join(' '), competitor };
}

export const FEATURE_LABELS = {
  ai_overview: 'AI Overview', featured_snippet: 'Featured snippet', local_pack: 'Local pack', people_also_ask: 'People also ask',
  video: 'Video', knowledge_graph: 'Knowledge panel', images: 'Images', top_stories: 'Top stories', paid: 'Ads', shopping: 'Shopping', map: 'Map',
  local_services: 'Local Services Ads', answer_box: 'Answer box', discussions_and_forums: 'Discussions and forums', short_videos: 'Short videos', perspectives: 'Perspectives', twitter: 'X (Twitter)', jobs: 'Jobs', events: 'Events',
};

/**
 * featureOccurrence(runs)  -> Sensor SERP features tab (gap G49)
 *   runs: rank_runs rows { keyword_id, run_date, serp_features } over a window.
 * For the latest stored day and the day before it: share of that day's tracked SERPs whose stored
 * item_types contained each feature. Change = latest % minus previous-day % (null without a previous day).
 * Returns { days, latestDate, prevDate, serps, prevSerps, rows: [{ key, label, count, pct, prevPct, change }] }
 */
export function featureOccurrence(runs) {
  const byDay = new Map();
  for (const r of runs || []) {
    const d = toDateStr(r.run_date);
    if (!d) continue;
    const f = parseMaybe(r.serp_features, {}) || {};
    if (f.no_results) continue;
    const m = byDay.get(d) || new Map();
    m.set(r.keyword_id, f);
    byDay.set(d, m);
  }
  const dates = [...byDay.keys()].sort();
  const latestDate = dates[dates.length - 1] || null;
  const prevDate = dates.length > 1 ? dates[dates.length - 2] : null;
  const share = (day, key) => {
    const m = byDay.get(day);
    if (!m || !m.size) return { count: 0, pct: null };
    let n = 0;
    for (const f of m.values()) if (f[key]) n++;
    return { count: n, pct: Math.round((n / m.size) * 1000) / 10 };
  };
  const rows = FEATURE_KEYS.map((key) => {
    const a = latestDate ? share(latestDate, key) : { count: 0, pct: null };
    const b = prevDate ? share(prevDate, key) : { count: 0, pct: null };
    return { key, label: FEATURE_LABELS[key] || key, count: a.count, pct: a.pct, prevPct: b.pct, change: a.pct != null && b.pct != null ? Math.round((a.pct - b.pct) * 10) / 10 : null };
  }).sort((x, y) => (y.pct ?? -1) - (x.pct ?? -1));
  const series = dates.map((d) => ({ date: d, serps: byDay.get(d).size }));
  return { days: dates.length, latestDate, prevDate, serps: latestDate ? byDay.get(latestDate).size : 0, prevSerps: prevDate ? byDay.get(prevDate).size : 0, rows, series, byDayShare: (key) => dates.map((d) => share(d, key).pct) };
}

// ---- r13-seo ----
/**
 * marketShareByLocation(latestRows, volumeById, { projectDomain, watched, others })  (Semrush #4: market share of voice)
 *   latestRows: the latest rank_runs row per tracked keyword ({ keyword_id, location_code, loc_name, device, top10 }).
 * The stored checks are grouped by the location they were asked from (loc_name, else location_code); inside each group
 * shareOfVoice() splits the clicks every domain earns (volume x CTR(rank), once per SERP) so the shares of one location
 * add up to 100%. Rows: the project, every watched competitor (Competitor Monitoring watchlist, 0 when absent) and the
 * `others` largest remaining domains of that location. Stored data only ($0).
 * Returns [{ key, locationCode, locName, keywords, noVolume, total, rows: [{ domain, sov, clicks, keywords, ours, watched }] }]
 */
export function marketShareByLocation(latestRows, volumeById, { projectDomain, watched = [], others = 5 } = {}) {
  const mine = normalizeDomain(projectDomain);
  const watch = new Set((watched || []).map(normalizeDomain).filter(Boolean));
  const groups = new Map();
  for (const r of latestRows || []) {
    const key = r.loc_name ? `n:${r.loc_name}` : `c:${r.location_code}`;
    const g = groups.get(key) || { key, locationCode: Number(r.location_code), locName: r.loc_name || '', runs: [] };
    g.runs.push(r);
    groups.set(key, g);
  }
  const out = [];
  for (const g of groups.values()) {
    const sov = shareOfVoice(g.runs, volumeById);
    const presence = new Map();
    for (const r of g.runs) {
      const seen = new Set();
      for (const t of parseMaybe(r.top10, [])) { if (t.domain && !seen.has(t.domain)) { seen.add(t.domain); presence.set(t.domain, (presence.get(t.domain) || 0) + 1); } }
    }
    const row = (d) => ({ domain: d, sov: sov.byDomain.get(d)?.sov ?? 0, clicks: sov.byDomain.get(d)?.clicks ?? 0, keywords: presence.get(d) || 0, ours: d === mine, watched: watch.has(d) });
    const fixed = [mine, ...[...watch].filter((d) => d !== mine)].filter(Boolean);
    const rest = [...sov.byDomain.entries()].filter(([d]) => !fixed.includes(d)).sort((a, b) => b[1].clicks - a[1].clicks).slice(0, Math.max(0, others)).map(([d]) => d);
    out.push({ key: g.key, locationCode: g.locationCode, locName: g.locName, keywords: g.runs.length, noVolume: sov.noVolume, total: sov.total, rows: [...fixed, ...rest].map(row).sort((a, b) => b.sov - a.sov || (a.ours ? -1 : 1)) });
  }
  return out.sort((a, b) => b.keywords - a.keywords || a.key.localeCompare(b.key));
}

/**
 * rankAlertRows(current, previous, rule)  (API backlog #10: position-tracking notifications)
 *   current / previous: rank_runs rows ({ keyword_id, keyword, position }) of the finished run and, per keyword, its
 *   latest earlier stored run. rule: { enabled, drop_threshold, gain_threshold }.
 * drop  = position got worse by drop_threshold or more; lost = ranked before, not in the fetched depth now.
 * gain  = position improved by gain_threshold or more;  new  = not ranked before, ranked now.
 * A keyword with no earlier run is skipped (nothing to compare). delta > 0 means it moved up.
 */
export function rankAlertRows(current, previous, rule = {}) {
  if (rule.enabled === 0 || rule.enabled === false) return [];
  const drop = Math.max(1, Number(rule.drop_threshold) || 3);
  const gain = Math.max(1, Number(rule.gain_threshold) || 3);
  const prev = new Map((previous || []).map((r) => [Number(r.keyword_id), r]));
  const out = [];
  for (const c of current || []) {
    const p = prev.get(Number(c.keyword_id));
    if (!p) continue;
    const a = p.position == null ? null : Number(p.position);
    const b = c.position == null ? null : Number(c.position);
    if (a == null && b == null) continue;
    let kind = null;
    if (a != null && b == null) kind = 'lost';
    else if (a == null && b != null) kind = 'new';
    else if (b - a >= drop) kind = 'drop';
    else if (a - b >= gain) kind = 'gain';
    if (kind) out.push({ keyword_id: Number(c.keyword_id), keyword: c.keyword, kind, from: a, to: b, delta: a != null && b != null ? a - b : null, base_date: toDateStr(p.run_date) });
  }
  const order = { drop: 0, lost: 1, gain: 2, new: 3 };
  return out.sort((x, y) => order[x.kind] - order[y.kind] || Math.abs(y.delta || 0) - Math.abs(x.delta || 0));
}
// ---- end r13-seo ----
