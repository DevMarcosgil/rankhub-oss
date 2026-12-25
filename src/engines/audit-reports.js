// Site Audit reports derived from a finished crawl. Pure functions: no I/O, no clock except where a
// parameter says so. The handler (src/tools/seo-audit.js) loads the crawl and calls these.
import { RULES, THEMES, WEIGHTS, SCALE, themeOf, ruleById } from './rules.js';
import { parseRobots } from './crawler.js';

const r1 = (v) => Math.round(v * 10) / 10;
const strip = (u) => String(u || '').replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase().replace(/^https?:\/\/(www\.)?/, '');

// ---------- benchmark ----------
export function percentile(values, p) {
  const v = values.filter((x) => x != null && !Number.isNaN(Number(x))).map(Number).sort((a, b) => a - b);
  if (!v.length) return null;
  const idx = (p / 100) * (v.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return r1(v[lo] + (v[hi] - v[lo]) * (idx - lo));
}

// "Top 10% of the crawls we have stored score at least X." Refuses to answer below minN crawls:
// a percentile of two numbers is not a benchmark.
export function benchmark(allScores, own, { minN = 5 } = {}) {
  const n = allScores.filter((x) => x != null).length;
  if (n < minN) return { ok: false, n, p90: null, own, line: `Benchmark needs at least ${minN} stored crawls; ${n} so far.` };
  const p90 = percentile(allScores, 90);
  const where = own == null ? '' : own >= p90 ? ' Your site is in the top 10%.' : ` Your site is ${r1(p90 - own)} points below the top 10%.`;
  return { ok: true, n, p90, own, line: `Top 10% of the ${n} crawls stored in RankHub score ${p90} or better.${where}` };
}

// ---------- thematic scores ----------
// Same formula as the overall health score, restricted to one theme's rules:
//   score = 100 - SCALE x (P_theme / N), P = sum over the theme's rules of min(distinct URLs, N) x weight.
// HTTPS also loses points for the probe: -25 untrusted/expired/weak certificate, -10 no HSTS (already counted
// as rule issues, so no extra deduction is taken here).
export function themeScores({ issues, okPages }) {
  const n = Math.max(1, Number(okPages) || 0);
  return THEMES.map((t) => {
    const rules = RULES.filter((r) => themeOf(r.id) === t.key);
    const perRule = new Map();
    for (const i of issues) if (themeOf(i.ruleId || i.rule_id) === t.key) {
      const id = i.ruleId || i.rule_id;
      if (!perRule.has(id)) perRule.set(id, new Set());
      perRule.get(id).add(i.url);
    }
    let points = 0;
    for (const [id, urls] of perRule) points += Math.min(urls.size, n) * (WEIGHTS[ruleById(id)?.severity] ?? 0);
    const score = Math.max(0, Math.min(100, r1(100 - SCALE * (points / n))));
    const failing = rules.filter((r) => perRule.has(r.id));
    return { key: t.key, label: t.label, score, rules: rules.length, failing: failing.length, passing: rules.length - failing.length, issues: [...perRule.values()].reduce((a, s) => a + s.size, 0), failingIds: failing.map((r) => r.id) };
  });
}

export function scoreTone(score) {
  return score == null ? 'muted' : score >= 90 ? 'good' : score >= 70 ? 'warn' : 'bad';
}

// ---------- AI search health ----------
export const AI_BOTS = [
  { agent: 'GPTBot', owner: 'OpenAI', use: 'Training crawler' },
  { agent: 'ChatGPT-User', owner: 'OpenAI', use: 'Fetches a page when a ChatGPT user asks about it' },
  { agent: 'OAI-SearchBot', owner: 'OpenAI', use: 'ChatGPT search results' },
  { agent: 'ClaudeBot', owner: 'Anthropic', use: 'Training crawler' },
  { agent: 'PerplexityBot', owner: 'Perplexity', use: 'Perplexity search index' },
  { agent: 'Google-Extended', owner: 'Google', use: 'Robots token: Gemini training and grounding (not a crawler)' },
  { agent: 'Googlebot', owner: 'Google', use: 'Search and AI Overviews' },
];

// robotsText null = robots.txt not fetched or missing: everything is allowed by default.
export function aiBotAccess(robotsText) {
  const parsed = parseRobots(robotsText || '');
  return AI_BOTS.map((bot) => {
    const key = bot.agent.toLowerCase();
    const specific = parsed.groups.find((g) => g.agents.includes(key));
    const star = parsed.groups.find((g) => g.agents.includes('*'));
    const group = specific || star || null;
    const via = specific ? 'named rule' : star ? 'wildcard (*) rule' : 'no rule (default allow)';
    if (!robotsText) return { ...bot, status: 'allowed', via: 'no robots.txt (default allow)', blocked: [] };
    if (!group) return { ...bot, status: 'allowed', via, blocked: [] };
    const allows = group.allow || [];
    const disallows = group.disallow || [];
    const rootBlocked = disallows.includes('/') && !allows.some((a) => a === '/' || a === '/*');
    const status = rootBlocked ? 'blocked' : disallows.length ? 'partial' : 'allowed';
    return { ...bot, status, via, blocked: disallows.slice(0, 8) };
  });
}

// Heuristic, labelled as one: does the page give an answer engine something to lift?
// Eligible = 2xx, indexable, 150+ words. Ready = 2+ H2 sections AND (FAQ schema OR a question heading OR Article-type schema).
export function aiContentReadiness(pages) {
  const eligible = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error && !p.noindex && p.wordCount >= 150);
  const rows = eligible.map((p) => {
    const types = p.jsonldTypes || [];
    const gaps = [];
    if ((p.h2Count || 0) < 2) gaps.push('fewer than 2 H2 sections');
    if (!types.includes('FAQPage') && !(p.questionHeadings > 0) && !types.some((t) => /Article|BlogPosting|HowTo|QAPage/.test(t))) gaps.push('no FAQ, question heading or article markup');
    return { url: p.url, ready: gaps.length === 0, gaps };
  });
  const ready = rows.filter((r) => r.ready).length;
  return { eligible: rows.length, ready, share: rows.length ? Math.round((ready / rows.length) * 100) : null, notReady: rows.filter((r) => !r.ready) };
}

// ---------- crawl budget waste ----------
export function crawlBudgetWaste(pages) {
  const cats = [
    ['Redirects', (p) => (p.redirectChain || []).length > 0],
    ['Errors (4xx, 5xx, failed)', (p) => !!p.error || p.status >= 400 || p.status == null],
    ['Noindex pages', (p) => p.noindex],
    ['Canonical points elsewhere', (p) => p.canonical && strip(p.canonical) !== strip(p.finalUrl || p.url)],
    ['Parameter URLs (?...)', (p) => /\?/.test(p.url)],
  ];
  const buckets = cats.map(([reason]) => ({ reason, urls: [] }));
  for (const p of pages) {
    const i = cats.findIndex(([, test]) => test(p));
    if (i >= 0) buckets[i].urls.push(p.url);
  }
  const total = pages.length;
  const wasted = buckets.reduce((n, b) => n + b.urls.length, 0);
  return { total, wasted, share: total ? r1((wasted / total) * 100) : 0, rows: buckets.map((b) => ({ reason: b.reason, pages: b.urls.length, share: total ? r1((b.urls.length / total) * 100) : 0, example: b.urls[0] || '' })) };
}

// ---------- histograms ----------
const bucketize = (values, edges, labels) => {
  const out = labels.map((label) => ({ label, pages: 0 }));
  for (const v of values) {
    let i = edges.findIndex((e) => v < e);
    if (i < 0) i = labels.length - 1;
    out[i].pages++;
  }
  return out;
};

export function incomingLinkHistogram(pages, links) {
  const inbound = new Map();
  for (const l of links) {
    if (!l.internal) continue;
    const to = strip(l.to_url);
    const from = strip(l.from_url);
    if (to === from) continue;
    if (!inbound.has(to)) inbound.set(to, new Set());
    inbound.get(to).add(from);
  }
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error);
  const counts = ok.map((p) => Math.max(inbound.get(strip(p.url))?.size || 0, inbound.get(strip(p.finalUrl || p.url))?.size || 0));
  return { rows: bucketize(counts, [1, 2, 4, 11, 51], ['0 (orphan)', '1', '2-3', '4-10', '11-50', '51 or more']), pages: ok.length };
}

export function depthHistogram(pages) {
  const by = new Map();
  for (const p of pages) by.set(p.depth, (by.get(p.depth) || 0) + 1);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([d, n]) => ({ label: `depth ${d}`, pages: n }));
}

// One page's audit detail (the Semrush Site Audit /page/{pageId} shape): the crawl row for the
// page plus every issue recorded on its URL in this crawl, with severity counts. URL match is
// exact after trimming one trailing slash, the way crawl_issues stores URLs. Returns null when
// the crawl holds neither the page nor any issue for it.
export function pageDetail(pages, issues, url) {
  const norm = (u) => String(u || '').trim().replace(/\/$/, '');
  const want = norm(url);
  if (!want) return null;
  const page = (pages || []).find((p) => norm(p.url) === want) || null;
  const mine = (issues || []).filter((i) => norm(i.url) === want);
  if (!page && !mine.length) return null;
  const counts = { error: 0, warning: 0, notice: 0 };
  for (const i of mine) if (counts[i.severity] != null) counts[i.severity]++;
  return { url: want, page, issues: mine, counts };
}

export function htmlTimingHistogram(pages) {
  const times = pages.filter((p) => p.status >= 200 && p.status < 300).map((p) => (p.loadMs ?? p.ttfbMs)).filter((v) => v != null);
  return { rows: bucketize(times, [200, 500, 1000, 2000], ['under 200 ms', '200-500 ms', '0.5-1 s', '1-2 s', 'over 2 s']), p50: percentile(times, 50), p95: percentile(times, 95), n: times.length };
}

// ---------- sitemap vs crawled ----------
export function sitemapDiff(sitemapUrls, pages, { crawlCapped = false } = {}) {
  const sm = new Map((sitemapUrls || []).map((u) => [strip(u), u]));
  const crawled = new Map();
  for (const p of pages) { crawled.set(strip(p.url), p.url); if (p.finalUrl) crawled.set(strip(p.finalUrl), p.finalUrl); }
  const notCrawled = [...sm.entries()].filter(([k]) => !crawled.has(k)).map(([, u]) => u);
  const okPages = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.noindex);
  const notInSitemap = sm.size ? okPages.filter((p) => !sm.has(strip(p.url)) && !sm.has(strip(p.finalUrl || p.url))).map((p) => p.url) : [];
  return { inSitemap: sm.size, notCrawled, notInSitemap, both: sm.size - notCrawled.length, capped: crawlCapped && notCrawled.length > 0 };
}

// ---------- markup ----------
export function markupSummary(pages) {
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error);
  const byType = new Map();
  let invalid = 0;
  let withMarkup = 0;
  for (const p of ok) {
    const types = [...new Set(p.jsonldTypes || [])];
    if (types.length) withMarkup++;
    invalid += p.jsonldInvalid || 0;
    for (const t of types) byType.set(t, (byType.get(t) || 0) + 1);
  }
  return { pages: ok.length, withMarkup, without: ok.length - withMarkup, invalidBlocks: invalid, types: [...byType.entries()].sort((a, b) => b[1] - a[1]).map(([type, n]) => ({ type, pages: n })) };
}

// ---------- robots.txt diff ----------
const robotsLines = (t) => new Set(String(t || '').split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean));
export function robotsDiff(previous, current) {
  if (previous == null && current == null) return { changed: false, added: [], removed: [], note: 'No robots.txt in either crawl.' };
  const a = robotsLines(previous);
  const b = robotsLines(current);
  const added = [...b].filter((l) => !a.has(l));
  const removed = [...a].filter((l) => !b.has(l));
  return { changed: added.length + removed.length > 0, added, removed, note: previous == null ? 'The previous crawl stored no robots.txt.' : '' };
}

// ---------- progress ----------
export function progressSeries(crawls) {
  return crawls.filter((c) => c.health_score != null).sort((a, b) => a.id - b.id).map((c) => ({ id: c.id, at: c.finished_at || c.started_at, score: Number(c.health_score), pages: Number(c.pages_crawled) }));
}
