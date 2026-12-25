// Domain names, charts and links come from untrusted watchlists, SERPs and sitemaps.
import { isIP } from 'node:net';

export function marketDomain(raw) {
  if (typeof raw !== 'string') return '';
  const name = raw.toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
  if (name.length > 191 || !name.includes('.') || isIP(name) || !/\.[a-z]{2,63}$/.test(name) ||
    /\.(?:local|internal|home|lan|localhost|invalid|test|example|onion)$/.test(name) ||
    !name.split('.').every(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x))) return '';
  return name;
}

export function evidenceLink(input, domain) {
  try {
    const u = new URL(input);
    const host = marketDomain(u.hostname);
    if (!host || (host !== domain && !host.endsWith('.' + domain)) || u.port || u.username || u.password ||
      !['https:', 'http:'].includes(u.protocol) || u.pathname.length > 600) return null;
    return u.origin + u.pathname;
  } catch { return null; }
}

export const dateKey = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
export const monthKey = (date = new Date(), offset = 0) =>
  dateKey(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1))).slice(0, 7);
export const decode = data => typeof data === 'string' ? JSON.parse(data) : data;
const round = n => Math.round(n * 10) / 10;
const percent = (n, total) => total > 0 ? round(n / total * 100) : null;
const number = val => val == null ? null : Number(val);

// Pair the same tracked search (keyword, location, device) across both months.
// Incomplete runs and duplicates never dilute the measured sample.
export function samples(rows) {
  const searches = new Map();
  for (const r of rows) {
    const top = decode(r.top10);
    if (!Array.isArray(top)) continue;
    const hits = top.map(h => ({ domain: marketDomain(h?.domain), position: Number(h?.rank), url: h?.url }))
      .filter(h => h.domain && Number.isInteger(h.position) && h.position >= 1 && h.position <= 10)
      .sort((a, b) => a.position - b.position);
    if (!hits.length) continue;
    const key = JSON.stringify([r.keyword_id, r.keyword, r.loc_name || r.location_code, r.device]);
    if (!searches.has(key)) searches.set(key, {
      date: dateKey(r.run_date), keyword: r.keyword, location: r.loc_name || null,
      locationCode: r.location_code, device: r.device, ours: r.position, hits,
    });
  }
  return searches;
}

export function evidenceFor(domain, month, current, prior, estimates, pages) {
  const observations = [], added = [], lost = [];
  let matched = 0;
  const find = s => s.hits.find(h => h.domain === domain || h.domain.endsWith('.' + domain));
  for (const [key, s] of current) {
    const hit = find(s);
    const observed = h => ({
      date: s.date, keyword: s.keyword, location: s.location, device: s.device, ours: s.ours,
      position: h.position, url: evidenceLink(h.url, domain)
    });
    if (hit) observations.push(observed(hit));
    const previous = prior.get(key);
    if (!previous) continue;
    matched++;
    const before = find(previous);
    if (hit && !before) added.push(observed(hit));
    if (!hit && before) lost.push({ ...observed(before), date: previous.date, ours: previous.ours });
  }
  observations.sort((a, b) => b.date.localeCompare(a.date) || a.position - b.position);
  const now = estimates.find(e => e.domain === domain && e.month === month);
  const before = estimates.find(e => e.domain === domain && e.month !== month);
  const etv = number(now?.organic_etv);
  const previousEtv = number(before?.organic_etv);
  const fresh = pages.filter(p => p.domain === domain).map(p => ({
    url: evidenceLink(p.url, domain), date: dateKey(p.first_seen), kind: p.kind,
  })).filter(p => p.url);
  const source = observations.find(o => o.url) || fresh[0];
  const deltaPct = percent(added.length - lost.length, matched);
  const gap = observations.find(o => !o.ours || o.ours > o.position);
  const recommendation = gap ? 'Review the page ranking for “' + gap.keyword + '”' + (gap.location ? ' in ' + gap.location : '') +
    '. Check whether your service page answers the same question and shows relevant work.' :
    fresh.length ? 'Review the first-seen pages for services or questions your team also handles.' :
      !current.size ? 'Track local keywords and run a rank check to start measuring coverage.' :
        !matched ? 'Keep the same search locations and devices next month to measure change.' :
          'Review your search results next month and check that prices, examples and service areas are current.';
  return {
    domain, month, observedAt: source?.date || (now?.fetched_at ? dateKey(now.fetched_at) : null),
    evidenceUrl: source?.url || null, locations: [...new Set(observations.map(o => o.location).filter(Boolean))],
    keywords: current.size, topTenKeywords: current.size ? observations.length : null,
    coveragePct: percent(observations.length, current.size), matched, deltaPct,
    rankingKeywords: number(now?.organic_count), etv, previousEtv,
    etvChangePct: etv != null && previousEtv > 0 ? percent(etv - previousEtv, previousEtv) : null,
    estimateDate: now?.fetched_at ? dateKey(now.fetched_at) : null,
    gains: added.length, losses: lost.length, added: added.slice(0, 8), lost: lost.slice(0, 8),
    observations: observations.slice(0, 200), fresh: fresh.slice(0, 10), recommendation,
  };
}
