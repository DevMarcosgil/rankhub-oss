// Research loop rules. Pure: no database and no HTTP.
// A rank check keeps every organic row it fetched. Crawl issues move open -> fixed ->
// regressed, and a muted row stays muted. Work items carry a baseline and, when they close,
// a measured outcome. Page rows from Labs, the crawl, Search Console and GA4 join on the path.
import { createHash } from 'node:crypto';
import { domainMatches, normalizeDomain } from './ranktrack.js';
import { normPath } from './ga4-actuals.js';

export const STRIKING_MIN = 4;
export const STRIKING_MAX = 20;
export const STRIKING_CAMPAIGN = 'Striking distance';
export const REVIEW_DAYS = 28;
export const ISSUE_STATUSES = ['open', 'fixed', 'regressed', 'muted'];
export const PUBLIC_DISALLOW = ['/api/', '/settings', '/account/', '/x/', '/jobs/'];

export function urlHash(url) {
  return createHash('sha256').update(String(url || '').trim()).digest('hex');
}

function hostOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

// Every organic item in a SERP result, not the first 10. Rank ties keep the first item.
export function organicRows(result, projectDomain) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const organic = items.filter((i) => i && i.type === 'organic' && i.rank_group != null);
  organic.sort((a, b) => (a.rank_group ?? 999) - (b.rank_group ?? 999));
  const seen = new Set();
  const rows = [];
  for (const i of organic) {
    const rank = Number(i.rank_group);
    if (!Number.isFinite(rank) || seen.has(rank)) continue;
    seen.add(rank);
    const domain = normalizeDomain(i.domain || hostOf(i.url));
    if (!domain) continue;
    rows.push({
      rank,
      domain,
      url: i.url ? String(i.url).slice(0, 1024) : null,
      title: i.title ? String(i.title).slice(0, 300) : null,
      own: domainMatches(domain, projectDomain) || domainMatches(hostOf(i.url), projectDomain),
    });
  }
  return rows;
}

function issueKey(row) {
  return `${row.ruleId}\n${row.url}`;
}

// stored: previous audit_issue_states. current: issues from this crawl.
// Muted rows never change status. A fixed row that appears again is regressed.
export function advanceIssues(stored, current, { crawlId } = {}) {
  const cur = new Map((current || []).filter((i) => i && i.ruleId && i.url).map((i) => [issueKey(i), i]));
  const seen = new Set();
  const upserts = [];
  const events = [];
  const work = [];
  for (const prev of stored || []) {
    const k = issueKey(prev);
    seen.add(k);
    const hit = cur.get(k);
    if (prev.status === 'muted') {
      upserts.push({ ...prev, severity: hit?.severity || prev.severity, lastCrawlId: hit ? crawlId : prev.lastCrawlId, changed: false });
      continue;
    }
    if (hit && (prev.status === 'fixed')) {
      upserts.push({ ...prev, status: 'regressed', severity: hit.severity, lastCrawlId: crawlId, changed: true });
      events.push({ kind: 'issue_regressed', summary: `${prev.ruleId} is back on ${prev.url}`.slice(0, 300) });
      work.push({ action: 'reopen', ruleId: prev.ruleId, url: prev.url, severity: hit.severity, outcome: { measured: 'present again', crawlId } });
    } else if (hit) {
      upserts.push({ ...prev, status: prev.status === 'regressed' ? 'regressed' : 'open', severity: hit.severity, lastCrawlId: crawlId, changed: false });
    } else if (prev.status === 'open' || prev.status === 'regressed') {
      upserts.push({ ...prev, status: 'fixed', changed: true });
      events.push({ kind: 'issue_fixed', summary: `${prev.ruleId} is gone from ${prev.url}`.slice(0, 300) });
      work.push({ action: 'close', ruleId: prev.ruleId, url: prev.url, severity: prev.severity, outcome: { measured: 'absent on the next crawl', crawlId } });
    } else {
      upserts.push({ ...prev, changed: false });
    }
  }
  for (const [k, hit] of cur) {
    if (seen.has(k)) continue;
    upserts.push({ ruleId: hit.ruleId, url: String(hit.url).slice(0, 1024), severity: hit.severity || 'notice', status: 'open', firstCrawlId: crawlId, lastCrawlId: crawlId, changed: true });
    events.push({ kind: 'issue_opened', summary: `New ${hit.severity || 'notice'}: ${hit.ruleId} on ${hit.url}`.slice(0, 300) });
    work.push({
      action: 'open',
      ruleId: hit.ruleId,
      url: String(hit.url).slice(0, 1024),
      severity: hit.severity || 'notice',
      baseline: { severity: hit.severity || 'notice', crawlId, detail: hit.detail ? String(hit.detail).slice(0, 300) : null },
    });
  }
  return { upserts, events, work };
}

export function inStrikingBand(position) {
  const p = Number(position);
  return Number.isFinite(p) && p >= STRIKING_MIN && p <= STRIKING_MAX;
}

// A tracked keyword whose URL ranks 4-20 is a page worth an on-page check.
export function strikingFromRank(row) {
  if (!row?.url || !row?.keyword || !inStrikingBand(row.position)) return null;
  return {
    keyword: String(row.keyword).slice(0, 255),
    keywordId: row.keyword_id ?? row.keywordId ?? null,
    url: String(row.url).slice(0, 1024),
    position: Number(row.position),
    volume: row.volume == null ? null : Number(row.volume),
    source: 'rank',
  };
}

// Search Console rows: { query, page, position }. Same band. Position may be a decimal.
export function strikingFromGsc(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    const keyword = String(r.query || r.keyword || '').trim().toLowerCase();
    const url = String(r.page || r.url || '').trim();
    const pos = Number(r.position);
    if (!keyword || !url || !Number.isFinite(pos) || pos < STRIKING_MIN || pos > STRIKING_MAX) continue;
    const key = `${keyword}\n${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ keyword: keyword.slice(0, 255), url: url.slice(0, 1024), position: Math.round(pos * 10) / 10, source: 'gsc' });
  }
  return out;
}

// Entering 4-20 opens work. Reaching 1-3 closes it with the measured move. Leaving the band reopens it.
export function rankWorkTransition(previousPosition, nextPosition, keyword) {
  const prevIn = inStrikingBand(previousPosition);
  const next = nextPosition == null || nextPosition === '' ? null : Number(nextPosition);
  const nextIn = inStrikingBand(next);
  const label = String(keyword || '').slice(0, 160);
  if (nextIn && !prevIn) {
    return { action: 'open', title: `Improve "${label}" (now #${next})`.slice(0, 200), baseline: { position: next } };
  }
  if (prevIn && next != null && next >= 1 && next < STRIKING_MIN) {
    return { action: 'close', outcome: { measured: 'reached the top 3', from: Number(previousPosition), to: next } };
  }
  if (prevIn && !nextIn) {
    return { action: 'reopen', outcome: { measured: next == null ? 'left the tracked range' : `moved to #${next}`, from: Number(previousPosition), to: next } };
  }
  return null;
}

export function addDays(day, days) {
  const d = new Date(`${String(day).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Join Labs top pages, the latest crawl, Search Console and GA4 on the URL path.
export function joinPages({ labs = [], crawl = [], gsc = [], ga4 = [] } = {}) {
  const map = new Map();
  const put = (raw, patch) => {
    const path = normPath(raw);
    if (!path) return;
    const cur = map.get(path) || {
      path, url: null, traffic: null, keywords: null, status: null, title: null, words: null,
      clicks: null, impressions: null, gscPosition: null, sessions: null,
    };
    for (const [k, v] of Object.entries(patch)) if (v != null) cur[k] = v;
    if (!cur.url && /^https?:/i.test(String(raw || ''))) cur.url = String(raw).slice(0, 1024);
    map.set(path, cur);
  };
  for (const p of labs || []) put(p.page || p.url, { traffic: num(p.traffic ?? p.organic_etv), keywords: num(p.keywords ?? p.organic_keywords) });
  for (const p of crawl || []) put(p.url, { status: p.status ?? null, title: p.title || null, words: num(p.word_count ?? p.words), crawled: true });
  for (const p of gsc || []) put(p.page || p.url, { clicks: num(p.clicks), impressions: num(p.impressions), gscPosition: p.position == null ? null : Math.round(Number(p.position) * 10) / 10 });
  for (const p of ga4 || []) put(p.page || p.url, { sessions: num(p.sessions) });
  return [...map.values()].sort((a, b) => (b.clicks || 0) - (a.clicks || 0) || (b.sessions || 0) - (a.sessions || 0) || (b.traffic || 0) - (a.traffic || 0) || a.path.localeCompare(b.path));
}

// One series per place (grid label, city, or the project centre). Points are stored grid runs.
export function locationTimeline(runs) {
  const by = new Map();
  for (const r of runs || []) {
    const location = String(r.location || r.city || r.label || 'Project centre').slice(0, 120);
    const cells = Array.isArray(r.cells) ? r.cells : [];
    const positions = cells.map((c) => Number(c?.position)).filter((p) => Number.isFinite(p) && p > 0);
    const avg = r.avg != null && r.avg !== '' ? Number(r.avg) : (positions.length ? positions.reduce((a, b) => a + b, 0) / positions.length : null);
    const day = String(r.runAt || r.run_at || '').slice(0, 10);
    if (!day || day.length < 10) continue;
    const list = by.get(location) || [];
    list.push({
      day,
      keyword: String(r.keyword || ''),
      avg: avg == null || !Number.isFinite(avg) ? null : Math.round(avg * 10) / 10,
      ranked: r.ranked ?? positions.length,
      total: r.total ?? (cells.length || null),
    });
    by.set(location, list);
  }
  return [...by.entries()].map(([location, points]) => {
    points.sort((a, b) => a.day.localeCompare(b.day) || a.keyword.localeCompare(b.keyword));
    return { location, points };
  }).sort((a, b) => a.location.localeCompare(b.location));
}

function briefBody(it) {
  const lines = [
    `Keyword: ${it.keyword}`,
    `Role: ${it.role || 'subpage'}`,
    it.cluster ? `Cluster: ${it.cluster}` : null,
    it.volume != null ? `Monthly volume stored with the list: ${it.volume}` : 'Monthly volume was not stored with this keyword.',
    it.difficulty != null ? `Difficulty stored with the list: ${it.difficulty}` : null,
    it.intent ? `Intent: ${it.intent}` : null,
    '',
    'Use the keyword in the title and the first heading. This brief was copied from the saved list. It does not fetch a new result page.',
  ];
  return lines.filter((x) => x != null).join('\n');
}

// One saved keyword list becomes tracking rows, briefs and work items. Nothing is fetched.
export function planBundle(items, { locationCode = 2840 } = {}) {
  const track = [];
  const briefs = [];
  const tasks = [];
  const seen = new Set();
  for (const it of items || []) {
    const keyword = String(it.keyword || '').trim().toLowerCase().slice(0, 250);
    if (!keyword || seen.has(keyword)) continue;
    seen.add(keyword);
    track.push({ keyword, locationCode: Number(locationCode) || 2840, volume: it.volume ?? null, difficulty: it.difficulty ?? null });
    briefs.push({ title: `Brief: ${keyword}`.slice(0, 255), keyword, body: briefBody({ ...it, keyword }) });
    tasks.push({
      source: 'plan',
      sourceKey: `plan:${keyword}`.slice(0, 190),
      title: (it.role === 'pillar' ? `Write the pillar page for "${keyword}"` : `Cover "${keyword}"`).slice(0, 200),
      baseline: { volume: it.volume ?? null, difficulty: it.difficulty ?? null, role: it.role || 'subpage', cluster: it.cluster || null },
    });
  }
  return { track, briefs, tasks };
}

// Keywords a competitor ranks for and we do not, already normalised.
export function gapWork(rows) {
  const out = [];
  const seen = new Set();
  for (const r of rows || []) {
    const keyword = String(r.keyword || '').trim().toLowerCase();
    if (!keyword || seen.has(keyword)) continue;
    const ours = r.ourPosition ?? r.position;
    if (ours != null && Number(ours) > 0) continue;
    const comp = r.competitorPosition ?? r.competitor_position;
    if (comp == null || !Number.isFinite(Number(comp))) continue;
    seen.add(keyword);
    out.push({
      source: 'gap',
      sourceKey: `gap:${keyword}`.slice(0, 190),
      title: `Close the gap on "${keyword}"`.slice(0, 200),
      baseline: { competitorPosition: Number(comp), volume: r.volume ?? null },
    });
  }
  return out;
}

// A cached Labs domain_intersection response (intersections false: their ranks, not ours).
export function gapRowsFromCache(rawList) {
  const flat = [];
  for (const raw of rawList || []) {
    const items = raw?.tasks?.[0]?.result?.[0]?.items || raw?.result?.[0]?.items || [];
    for (const it of items) {
      const keyword = it?.keyword_data?.keyword;
      const pos = it?.first_domain_serp_element?.rank_group;
      if (!keyword || pos == null) continue;
      flat.push({
        keyword,
        competitorPosition: pos,
        ourPosition: null,
        volume: it?.keyword_data?.keyword_info?.search_volume ?? null,
      });
    }
  }
  return gapWork(flat);
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function robotsTxt({ origin, disallow = PUBLIC_DISALLOW } = {}) {
  const root = String(origin || '').replace(/\/$/, '');
  const lines = ['User-agent: *', 'Allow: /'];
  for (const p of disallow) lines.push(`Disallow: ${p}`);
  if (root) lines.push('', `Sitemap: ${root}/sitemap.xml`);
  lines.push('');
  return lines.join('\n');
}

export function sitemapXml(urls) {
  const body = (urls || []).map((u) => `  <url><loc>${xmlEscape(u)}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}\n</urlset>\n`;
}

export function publicUrls(origin) {
  const root = String(origin || '').replace(/\/$/, '');
  return ['/', '/login', '/signup', '/verticalagent', '/terms', '/privacy', '/download'].map((p) => `${root}${p}`);
}
