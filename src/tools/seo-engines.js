import { priceHint, priceText, showPrices } from '../simple/prices.js';
// SEO toolkit, phase C: the tools fed by our own engines (crawler + rank runs).
//   seo/site-audit        crawl_* tables, rules.js, health score, diff
//   seo/position-tracking keywords + rank_runs (replaces the phase-A placeholder handler)
//   seo/sensor            volatility from our tracked SERPs
//   seo/authority-score   domains ranked by presence across our tracked SERPs
//   seo/on-page-checker   one page vs the top-10 of a cached SERP
// Actions are GET links (?action=...&run=1) because tools cannot add routes; the handler
// enqueues the job and answers with an honest 'collecting' state.
import { registerTool, getTool } from './registry.js';
import { q, one } from '../db.js';
import { enqueue } from '../jobs.js';
import { locationName } from '../data/locations.js';
import { pageLimitFor, fetchMany, PAGES_PER_STEP } from '../engines/crawler.js';
import { sharedTerms } from '../engines/content-text.js';
import { RULES, ruleById, HEALTH_SCORE_TEXT, THEMES, themeOf, diffIssues } from '../engines/rules.js';
import { CTR_CURVE_TEXT, ctrFor, visibility, estimatedTraffic, averagePosition, competitors, cannibalization, volatility, positionBuckets, normalizeDomain, parsePositions, parseMaybe, toDateStr, potentialFor, potentialTotals, shareOfVoice, brandTokens, isBranded, unresolvedGoto, mergeTags } from '../engines/ranktrack.js';
import { buildSummary, featureOccurrence, marketShareByLocation } from '../engines/pt-summary.js';
// ---- r13-seo ----
import { locLabel, serviceAreaLocations, stateOfLocationName, zipLocationName, ZIP_RE } from '../engines/ranktrack.js';
import { localModifiers } from '../engines/keywords.js';
import { withinCap } from '../plans.js';
import { locationByCode } from '../data/locations.js';
// ---- end r13-seo ----
import { todayUtc, SERP_ENDPOINT, SERP_DEPTH } from '../jobs/rank_check.js';
import { volatilityBand, fleschReadingEase } from '../engines/text.js';
// Test seam: the On-Page Checker fetches through the SSRF-safe fetcher; tests against a local fixture server inject plain fetch here.
export const onPageDeps = { fetchImpl: null, gotoFetch: undefined }; // gotoFetch: resolves Google goto links (D-473)
import { peek } from './seo.js';
import { PRICE_ESTIMATE } from '../data/dataforseo.js';
import { resolveGotoUrlsFor, isGotoUrl, HIDDEN_PAGE } from '../data/goto-links.js';

// D-473: the Ranking URL cell of a stored run. A row whose goto link did not resolve has url NULL and our site root in
// serp_features.site_url: it shows "<site> · page hidden by Google" as plain text. A goto link stored before D-473
// is not a page either.
export function rankUrlCell(r, f = {}) {
  if (r?.url && !isGotoUrl(r.url)) return r.url;
  if (r?.url) return HIDDEN_PAGE;
  if (f.url_exact === false && f.site_url) { let host = ''; try { host = new URL(f.site_url).hostname.replace(/^www\./, ''); } catch { host = ''; } return host ? `${host} · ${HIDDEN_PAGE}` : HIDDEN_PAGE; }
  return null;
}
// ---- lane S2 (2026-10-17) ----
import { rankSettings, quoteChecks } from '../engines/rank-settings.js';
import { aioCell, packCell, ownershipView, enginesView, clustersView, settingsPanel, saveSettings, locationPicker, refreshLocationList, verifyPickedCodes } from './pt-ownership.js';
import { labelsFor } from '../data/location-list.js';
// ---- end lane S2 ----

const THEME_LABEL = Object.fromEntries(THEMES.map((t) => [t.key, t.label]));

function json(v, fallback) { return parseMaybe(v, fallback); }

function fmtDate(d) { return toDateStr(d) || '—'; }

// ---------- Site Audit ----------
registerTool('seo/site-audit', async ({ req, workspace, plan, project, input }) => {
  if (!project) return { state: 'empty', message: 'Create a project first. Site Audit crawls the project domain.', actions: [{ label: 'New project', href: '/projects/new' }] };
  const base = `/seo/site-audit?project=${project.id}`;
  const startHref = `${base}&action=start&run=1`;
  const pageLimit = pageLimitFor(plan);

  if (input.run && req.query.action === 'start') {
    const id = await enqueue('site_audit', { key: `audit:${project.id}`, projectId: project.id, pageLimit }, { workspaceId: workspace.id, dedupe: true });
    return {
      state: 'collecting',
      message: `Crawl queued as job #${id}. The job runner picks it up on the next tick (every 15 minutes) and crawls about ${PAGES_PER_STEP} pages per tick, up to ${pageLimit} pages on your plan.`,
      actions: [{ label: 'Refresh', href: base }],
      view: 'site-audit',
      extra: { startHref, running: true, crawl: null },
      source: { name: 'RankHub crawler (RankHubBot/1.0)', fetchedAt: new Date(), cost: 0 },
      computed: HEALTH_SCORE_TEXT,
    };
  }

  const active = await one('SELECT id, state, attempts, last_error, updated_at FROM jobs WHERE type = "site_audit" AND state IN ("queued","running") AND JSON_EXTRACT(payload, "$.projectId") = ? ORDER BY id DESC LIMIT 1', [project.id]);
  const crawl = await one('SELECT * FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]);
  const inflight = await one('SELECT * FROM crawls WHERE project_id = ? AND state = "running" ORDER BY id DESC LIMIT 1', [project.id]);
  const history = await q('SELECT id, state, started_at, finished_at, pages_crawled, health_score FROM crawls WHERE project_id = ? ORDER BY id DESC LIMIT 12', [project.id]);
  const historyTable = {
    title: 'Crawl history',
    columns: [{ key: 'id', label: 'Crawl', align: 'right' }, { key: 'state', label: 'State' }, { key: 'started', label: 'Started' }, { key: 'finished', label: 'Finished' }, { key: 'pages', label: 'Pages', align: 'right' }, { key: 'score', label: 'Health', align: 'right' }],
    rows: history.map((h) => ({ id: h.id, state: h.state, started: h.started_at ? new Date(h.started_at).toISOString().replace('T', ' ').slice(0, 16) : '—', finished: h.finished_at ? new Date(h.finished_at).toISOString().replace('T', ' ').slice(0, 16) : '—', pages: Number(h.pages_crawled), score: h.health_score == null ? null : Number(h.health_score) })),
    note: 'One row per crawl. Health uses the formula in the drawer below.',
  };

  if (active || inflight) {
    let remaining = null;
    if (inflight) {
      const r = await one('SELECT COUNT(*) AS n FROM crawl_queue WHERE crawl_id = ? AND state = "queued"', [inflight.id]);
      remaining = Number(r?.n || 0);
    }
    return {
      state: 'collecting',
      message: inflight
        ? `Crawl #${inflight.id} is running: ${inflight.pages_crawled} pages fetched, ${remaining} queued (cap ${inflight.page_limit}). About ${PAGES_PER_STEP} pages per tick.`
        : `Crawl job #${active.id} is ${active.state}${active.last_error ? ` (last error: ${active.last_error.slice(0, 120)})` : ''}. It starts on the next tick.`,
      kpis: inflight ? [{ label: 'Pages fetched', value: Number(inflight.pages_crawled) }, { label: 'Queued', value: remaining }, { label: 'Page cap', value: Number(inflight.page_limit) }] : [],
      tables: [historyTable],
      actions: [{ label: 'Refresh', href: base }],
      view: 'site-audit',
      extra: { startHref, running: true, crawl: crawl ? shapeCrawl(crawl) : null },
      source: { name: 'RankHub crawler (RankHubBot/1.0)', fetchedAt: new Date(), cost: 0 },
      computed: HEALTH_SCORE_TEXT,
    };
  }

  if (!crawl) {
    const failed = await one('SELECT id, summary FROM crawls WHERE project_id = ? AND state = "failed" ORDER BY id DESC LIMIT 1', [project.id]);
    return {
      state: 'empty',
      message: failed ? `The last crawl (#${failed.id}) failed: ${json(failed.summary, {}).error || 'unknown error'}. Start a new one.` : `No crawl yet for ${project.domain}. Start one: it runs in the background, about ${PAGES_PER_STEP} pages per tick, up to ${pageLimit} pages on your plan.`,
      actions: [{ label: 'Start crawl', href: startHref, method: 'post' }],
      tables: history.length ? [historyTable] : [],
      view: 'site-audit',
      extra: { startHref, running: false, crawl: null },
      source: { name: 'RankHub crawler (RankHubBot/1.0)', cost: 0 },
      computed: HEALTH_SCORE_TEXT,
    };
  }

  const summary = json(crawl.summary, {});
  const issues = await q('SELECT rule_id, severity, url, detail FROM crawl_issues WHERE crawl_id = ? ORDER BY FIELD(severity, "error", "warning", "notice"), rule_id, url', [crawl.id]);
  const pages = await q('SELECT url, final_url, status, ttfb_ms, bytes, content_type, title, meta_description, h1_count, word_count, canonical, noindex, depth, error FROM crawl_pages WHERE crawl_id = ? ORDER BY depth, url', [crawl.id]);
  const counts = summary.counts || { error: 0, warning: 0, notice: 0 };
  const prevScore = history.find((h) => h.id !== crawl.id && h.state === 'done' && h.health_score != null);
  const score = crawl.health_score == null ? null : Number(crawl.health_score);
  const verdict = score == null ? { label: 'No score', tone: 'muted' } : score >= 90 ? { label: 'Good', tone: 'good', why: `Health ${score}: 90 or above is good.` } : score >= 70 ? { label: 'Needs work', tone: 'warn', why: `Health ${score}: 70 to 89 needs work.` } : { label: 'Poor', tone: 'bad', why: `Health ${score}: under 70 is poor.` };
  const diffLine = prevScore ? `Health ${score} vs ${Number(prevScore.health_score)} in crawl #${prevScore.id} (${score - Number(prevScore.health_score) >= 0 ? '+' : ''}${Math.round((score - Number(prevScore.health_score)) * 10) / 10}).` : 'First finished crawl: nothing to compare against yet.';

  const TABS = ['overview', 'issues', 'pages', 'statistics', 'compare', 'thematic'];
  const tab = TABS.includes(input.tab) ? input.tab : 'overview';
  const tabs = [{ key: 'overview', label: 'Overview' }, { key: 'issues', label: 'Issues', count: issues.length }, { key: 'pages', label: 'Crawled pages', count: pages.length }, { key: 'statistics', label: 'Statistics' }, { key: 'compare', label: 'Compare crawls' }, { key: 'thematic', label: 'Thematic reports' }];

  // Rule filter: ?include=rule_a,rule_b (input.include is lower-cased by the app; rule ids are lower-case).
  const include = new Set(String(input.include || '').split(/[\s,]+/).filter((s) => ruleById(s)));
  const scoped = include.size ? issues.filter((i) => include.has(i.rule_id)) : issues;

  const byRule = new Map();
  for (const i of scoped) {
    const g = byRule.get(i.rule_id) || { ...ruleById(i.rule_id), count: 0, urls: [] };
    g.count++;
    if (g.urls.length < 5) g.urls.push({ url: i.url, detail: i.detail });
    byRule.set(i.rule_id, g);
  }
  const groups = { error: [], warning: [], notice: [] };
  for (const g of byRule.values()) (groups[g.severity] || groups.notice).push(g);
  for (const k of Object.keys(groups)) groups[k].sort((a, b) => b.count - a.count);
  const allRuleIds = new Set(issues.map((i) => i.rule_id));
  const passed = RULES.filter((r) => !allRuleIds.has(r.id));

  const issueCols = [{ key: 'severity', label: 'Severity', kind: 'chip' }, { key: 'rule', label: 'Issue' }, { key: 'theme', label: 'Theme' }, { key: 'url', label: 'URL' }, { key: 'detail', label: 'Detail' }];
  const issueRow = (i) => ({ severity: i.severity, rule: ruleById(i.rule_id || i.ruleId)?.title || i.rule_id || i.ruleId, theme: THEME_LABEL[themeOf(i.rule_id || i.ruleId)] || '', url: i.url, detail: i.detail });
  const diff = summary.diff || { added: 0, fixed: 0, addedSample: [], fixedSample: [] };

  const vmb = { view: 'site-audit', tabs, verdict, state: 'ok' };
  const src = { name: 'RankHub crawler (RankHubBot/1.0)', fetchedAt: crawl.finished_at || crawl.started_at, cost: 0 };
  const computed = `${HEALTH_SCORE_TEXT}\nVerdict chip: 90 or above good, 70 to 89 needs work, under 70 poor.\nCrawl settings: same host (www and bare host are one site), robots.txt honoured for RankHubBot, BFS from the homepage plus every URL in sitemap.xml (sitemap index followed two levels), ${PAGES_PER_STEP} pages per job tick, 6 parallel requests, 15 s timeout, 3 MB body cap. robots.txt: ${summary.robotsTxt || 'unknown'}; sitemap: ${summary.sitemap || 'unknown'} (${summary.sitemapUrls ?? 0} URLs); ${summary.disallowed ?? 0} sitemap URLs skipped by robots rules.`;
  const extraBase = { startHref, running: false, crawl: shapeCrawl(crawl), summary, diff, diffLine, tab };
  const actions = [{ label: 'Start a new crawl', href: startHref, method: 'post' }];

  if (tab === 'issues') {
    return { ...vmb, actions, kpis: [{ label: 'Issues shown', value: scoped.length, sub: include.size ? `filtered to ${[...include].join(', ')}` : `${issues.length} in crawl #${crawl.id}` }, { label: 'Errors', value: scoped.filter((i) => i.severity === 'error').length }, { label: 'Warnings', value: scoped.filter((i) => i.severity === 'warning').length }, { label: 'Notices', value: scoped.filter((i) => i.severity === 'notice').length }],
      tables: [{ title: `Issues (${scoped.length})`, columns: issueCols, rows: scoped.map(issueRow), note: 'Sorted by severity. Filter to specific rules with ?include=rule_id,rule_id (ids are in the Thematic tab). Export to CSV to hand the list to a developer.' }],
      extra: { ...extraBase, showGroups: true, groups, passed: include.size ? [] : passed }, source: src, computed };
  }
  if (tab === 'pages') {
    return { ...vmb, actions, kpis: [{ label: 'Pages crawled', value: pages.length }, { label: 'Returned 2xx', value: pages.filter((p) => p.status >= 200 && p.status < 300).length }, { label: 'Redirects and errors', value: pages.filter((p) => !(p.status >= 200 && p.status < 300)).length }, { label: 'Avg TTFB', value: summary.avgTtfbMs == null ? '—' : `${summary.avgTtfbMs} ms` }],
      tables: [{ title: `Crawled pages (${pages.length})`, columns: [{ key: 'url', label: 'URL' }, { key: 'status', label: 'Status', align: 'right' }, { key: 'ttfb', label: 'TTFB ms', align: 'right' }, { key: 'bytes', label: 'Bytes', align: 'right', kind: 'int' }, { key: 'title', label: 'Title' }, { key: 'words', label: 'Words', align: 'right' }, { key: 'h1', label: 'H1s', align: 'right' }, { key: 'noindex', label: 'Index' }, { key: 'depth', label: 'Depth', align: 'right' }],
        rows: pages.map((p) => ({ url: p.url, status: p.status ?? (p.error ? 'error' : null), ttfb: p.ttfb_ms, bytes: p.bytes, title: p.title, words: p.word_count, h1: p.h1_count, noindex: p.noindex ? 'noindex' : 'index', depth: p.depth })) }],
      extra: { ...extraBase, showGroups: false }, source: src, computed };
  }
  if (tab === 'statistics') {
    const bucket = (map, key) => map.set(key, (map.get(key) || 0) + 1);
    const byStatus = new Map(); const byType = new Map(); const byDepth = new Map();
    const ttfbBuckets = [['under 200 ms', 0], ['200-500 ms', 0], ['500-1000 ms', 0], ['1-1.5 s', 0], ['over 1.5 s', 0]];
    for (const p of pages) {
      bucket(byStatus, p.status == null ? (p.error ? 'error' : 'none') : `${Math.floor(p.status / 100)}xx`);
      bucket(byType, String(p.content_type || 'unknown').split(';')[0].trim().toLowerCase() || 'unknown');
      bucket(byDepth, `depth ${p.depth}`);
      if (p.ttfb_ms != null) { const t = p.ttfb_ms; ttfbBuckets[t < 200 ? 0 : t < 500 ? 1 : t < 1000 ? 2 : t <= 1500 ? 3 : 4][1]++; }
    }
    const asRows = (m, label) => [...m.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0]), undefined, { numeric: true })).map(([k, n]) => ({ [label]: k, pages: n, share: `${Math.round((n / Math.max(1, pages.length)) * 100)}%` }));
    const statusRows = asRows(byStatus, 'bucket'); const typeRows = asRows(byType, 'bucket'); const depthRows = asRows(byDepth, 'bucket');
    const cols = (label) => [{ key: 'bucket', label }, { key: 'pages', label: 'Pages', align: 'right' }, { key: 'share', label: 'Share', align: 'right' }];
    return { ...vmb, actions, kpis: [{ label: 'Pages', value: pages.length }, { label: 'Max depth', value: pages.reduce((m, p) => Math.max(m, p.depth), 0) }, { label: 'Avg TTFB', value: summary.avgTtfbMs == null ? '—' : `${summary.avgTtfbMs} ms` }, { label: 'Distinct content types', value: byType.size }],
      charts: [
        { id: 'st', type: 'bar', title: 'Pages by status class', labels: statusRows.map((r) => r.bucket), datasets: [{ label: 'Pages', data: statusRows.map((r) => r.pages) }], height: 80 },
        { id: 'ct', type: 'bar', title: 'Pages by content type', labels: typeRows.map((r) => r.bucket), datasets: [{ label: 'Pages', data: typeRows.map((r) => r.pages) }], height: 80 },
        { id: 'dp', type: 'bar', title: 'Pages by crawl depth', labels: depthRows.map((r) => r.bucket), datasets: [{ label: 'Pages', data: depthRows.map((r) => r.pages) }], height: 80 },
        { id: 'rt', type: 'bar', title: 'Response time (TTFB)', labels: ttfbBuckets.map((b) => b[0]), datasets: [{ label: 'Pages', data: ttfbBuckets.map((b) => b[1]) }], height: 80 },
      ],
      tables: [{ title: 'By status class', columns: cols('Status'), rows: statusRows }, { title: 'By content type', columns: cols('Content type'), rows: typeRows }, { title: 'By depth', columns: cols('Depth'), rows: depthRows }, { title: 'By response time', columns: cols('TTFB'), rows: ttfbBuckets.map(([b, n]) => ({ bucket: b, pages: n, share: `${Math.round((n / Math.max(1, pages.length)) * 100)}%` })) }],
      extra: { ...extraBase, showGroups: false }, source: src, computed: `${computed}\nStatistics count the crawled pages of crawl #${crawl.id} only; TTFB is time to first byte of the final response.` };
  }
  if (tab === 'compare') {
    const prev = await one('SELECT * FROM crawls WHERE project_id = ? AND state = "done" AND id < ? ORDER BY id DESC LIMIT 1', [project.id, crawl.id]);
    if (!prev) return { ...vmb, state: 'empty', message: 'Only one finished crawl so far. Run another crawl and this tab lists what is new and what got fixed between the two.', actions, tabs, extra: { ...extraBase, showGroups: false }, source: src, computed };
    const prevIssues = (await q('SELECT rule_id, severity, url, detail FROM crawl_issues WHERE crawl_id = ?', [prev.id])).map((i) => ({ ...i, ruleId: i.rule_id }));
    const d = diffIssues(prevIssues, issues.map((i) => ({ ...i, ruleId: i.rule_id })));
    const rowOf = (i) => ({ severity: i.severity, rule: ruleById(i.rule_id)?.title || i.rule_id, theme: THEME_LABEL[themeOf(i.rule_id)] || '', url: i.url, detail: i.detail });
    return { ...vmb, actions, kpis: [{ label: 'This crawl', value: `#${crawl.id}`, sub: `health ${score ?? '—'} · ${issues.length} issues` }, { label: 'Previous crawl', value: `#${prev.id}`, sub: `health ${prev.health_score == null ? '—' : Number(prev.health_score)} · ${prevIssues.length} issues` }, { label: 'New issues', value: d.added.length }, { label: 'Fixed issues', value: d.fixed.length }],
      tables: [{ title: `New since crawl #${prev.id} (${d.added.length})`, columns: issueCols, rows: d.added.map(rowOf), note: 'Issues present now that were not in the previous crawl (same rule and URL).' }, { title: `Fixed since crawl #${prev.id} (${d.fixed.length})`, columns: issueCols, rows: d.fixed.map(rowOf), note: 'Issues from the previous crawl that are gone now.' }],
      extra: { ...extraBase, showGroups: false }, source: src, computed: `${computed}\nCompare: an issue is identified by rule id + URL; new = in this crawl only, fixed = in the previous crawl only.` };
  }
  if (tab === 'thematic') {
    const themeRows = THEMES.map((t) => {
      const rules = RULES.filter((r) => themeOf(r.id) === t.key);
      const failing = rules.filter((r) => allRuleIds.has(r.id));
      return { theme: t.label, rules: rules.length, failing: failing.length, passing: rules.length - failing.length, issues: issues.filter((i) => themeOf(i.rule_id) === t.key).length, ids: failing.map((r) => r.id).join(', ') };
    });
    const ruleRows = RULES.map((r) => ({ theme: THEME_LABEL[themeOf(r.id)], rule: r.title, id: r.id, severity: r.severity, result: allRuleIds.has(r.id) ? 'fail' : 'pass', issues: issues.filter((i) => i.rule_id === r.id).length }));
    return { ...vmb, actions, kpis: themeRows.map((t) => ({ label: t.theme, value: `${t.passing}/${t.rules}`, sub: t.failing ? `${t.failing} failing · ${t.issues} issues` : 'all pass' })),
      charts: [{ id: 'th', type: 'bar', title: 'Rules passing and failing per theme', labels: themeRows.map((t) => t.theme), datasets: [{ label: 'Passing', data: themeRows.map((t) => t.passing) }, { label: 'Failing', data: themeRows.map((t) => t.failing) }], height: 80 }],
      tables: [{ title: 'Themes', columns: [{ key: 'theme', label: 'Theme' }, { key: 'rules', label: 'Rules', align: 'right' }, { key: 'passing', label: 'Pass', align: 'right' }, { key: 'failing', label: 'Fail', align: 'right' }, { key: 'issues', label: 'Issues', align: 'right' }, { key: 'ids', label: 'Failing rule ids (use ?tab=issues&include=)' }], rows: themeRows }, { title: 'Every rule', columns: [{ key: 'theme', label: 'Theme' }, { key: 'rule', label: 'Rule' }, { key: 'id', label: 'Id' }, { key: 'severity', label: 'Severity', kind: 'chip' }, { key: 'result', label: 'Result', kind: 'chip' }, { key: 'issues', label: 'Issues', align: 'right' }], rows: ruleRows }],
      extra: { ...extraBase, showGroups: false }, source: src, computed: `${computed}\nEvery rule belongs to exactly one theme (RULE_THEME in src/engines/rules.js). A rule passes when the crawl produced no issue for it.` };
  }
  // overview
  return { ...vmb, actions,
    kpis: [
      { label: 'Health score', value: score == null ? '—' : `${score}`, sub: prevScore ? `previous ${Number(prevScore.health_score)}` : 'first crawl' },
      { label: 'Errors', value: counts.error, sub: 'fix first' },
      { label: 'Warnings', value: counts.warning, sub: 'fix next' },
      { label: 'Notices', value: counts.notice, sub: 'good to have' },
      { label: 'Pages crawled', value: Number(crawl.pages_crawled), sub: `${summary.okPages ?? '—'} returned 2xx · cap ${crawl.page_limit}` },
      { label: 'Avg TTFB', value: summary.avgTtfbMs == null ? '—' : `${summary.avgTtfbMs} ms`, sub: 'server response time' },
    ],
    charts: [{ id: 'sev', type: 'bar', title: 'Issues by severity', labels: ['Errors', 'Warnings', 'Notices'], datasets: [{ label: 'Issues', data: [counts.error, counts.warning, counts.notice] }] }],
    tables: [historyTable],
    extra: { ...extraBase, showGroups: true, groups, passed },
    source: src, computed };
});

function shapeCrawl(c) {
  return { id: c.id, state: c.state, startedAt: c.started_at, finishedAt: c.finished_at, pages: Number(c.pages_crawled), score: c.health_score == null ? null : Number(c.health_score), pageLimit: Number(c.page_limit) };
}

// ---------- Position Tracking ----------
function rangeDays(date) {
  return { '7d': 7, '30d': 30, '90d': 90, '12m': 365 }[date] || 30;
}
// The 1M/6M/1Y/2Y/All trend range as a window in days over our own stored history. Applied only when the
// page was asked for a range (?range=), so the date selector keeps working for links that predate it.
export const RANGE_WINDOW_DAYS = { '1m': 30, '6m': 183, '1y': 365, '2y': 730, all: 3650 };
export function windowDays(query, input, fallback) {
  return query?.range && RANGE_WINDOW_DAYS[input.range] ? RANGE_WINDOW_DAYS[input.range] : fallback;
}
const windowLabel = (query, input, days) => (query?.range && RANGE_WINDOW_DAYS[input.range] ? input.range.toUpperCase() : `${days} days`);

/**
 * personalScore(runs) -> our own position volatility per day pair (Sensor > Personal Score).
 * For each keyword with a run on both days: |previous position - latest position|, a keyword outside the
 * fetched depth counting as depth + 1. Day value = mean move, capped at 10 (0 = our positions frozen,
 * 10 = we moved 10+ places on average). Needs 2 stored days.
 */
export function personalScore(runs, depth = SERP_DEPTH) {
  const byKw = new Map();
  const dates = new Set();
  for (const r of runs || []) {
    const d = toDateStr(r.run_date);
    if (!d) continue;
    dates.add(d);
    const m = byKw.get(r.keyword_id) || new Map();
    m.set(d, r.position == null ? depth + 1 : Number(r.position));
    byKw.set(r.keyword_id, m);
  }
  const sorted = [...dates].sort();
  const series = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]; const b = sorted[i];
    let sum = 0; let n = 0; let up = 0; let down = 0;
    for (const m of byKw.values()) {
      if (!m.has(a) || !m.has(b)) continue;
      const mv = m.get(a) - m.get(b);
      sum += Math.abs(mv); n++;
      if (mv > 0) up++; else if (mv < 0) down++;
    }
    series.push({ date: b, value: n ? Math.round(Math.min(10, sum / n) * 100) / 100 : null, keywords: n, up, down });
  }
  return { days: sorted.length, series, score: series.length ? series[series.length - 1].value : null };
}

// BUG-061 / BUG-062: "Check rankings now" as a POST action with its price in the label (owners/Advanced see dollars).
export function checkRankingsAction(href, toCheck, auth, settings = rankSettings(null)) {
  // Lane S2: priced from the project's own settings (depth, AI Overview load, extra engines): SERP pages x $0.002.
  const qte = quoteChecks(settings, toCheck);
  const usd = qte.perCheckMin;
  const what = toCheck ? `${toCheck} keyword${toCheck === 1 ? '' : 's'} not checked today` : 'everything was checked today, so it comes from the cache';
  const money = qte.perCheckMax > usd ? `about $${usd}, up to $${qte.perCheckMax} with the AI Overview load` : `about $${usd}`;
  const price = showPrices(auth) ? (toCheck ? ` (${money} for ${what})` : ` ($0: ${what})`) : (toCheck ? ` (${what})` : '');
  return { label: `Check rankings now${price}`, href, method: 'post', estimate: { keywords: toCheck, usd, usd_max: qte.perCheckMax } };
}

registerTool('seo/position-tracking', async ({ req, workspace, plan, project, input }) => {
  if (!project) return { state: 'empty', message: 'Create a project first.', actions: [{ label: 'New project', href: '/projects/new' }] };
  const base = `/seo/position-tracking?project=${project.id}`;
  const checkHref = `${base}&action=check&run=1`;
  const today = todayUtc();
  if (project.settings === undefined) project = { ...project, settings: (await one('SELECT settings FROM projects WHERE id = ? AND workspace_id = ?', [project.id, workspace.id]))?.settings ?? null };

  let notice = null;
  if (input.run && req.query.action === 'check') {
    const id = await enqueue('rank_check', { key: `rank:${project.id}:${today}`, projectId: project.id, runDate: today }, { workspaceId: workspace.id, dedupe: true });
    notice = `Rank check queued as job #${id} for ${today}. It runs on the next tick; keywords already checked today come from the cache${priceText(req?.auth, ' at $0', ' for free')}.`;
  }
  // r13-seo: "Track by ZIP or service-area city" (POST only). Adding is free; each keyword x location is its own
  // priced SERP call when the next check runs, and the check button shows that price before anyone presses it.
  const ptLocations = await trackingLocations(project);
  if (req?.method === 'POST' && req.query.action === 'add-locations') notice = await addLocationKeywords({ req, workspace, plan, project, ptLocations });
  // Lane S2: per-project check settings (POST), the free vendor location list (POST) and the picker search (GET, $0).
  if (req?.method === 'POST' && req.query.action === 'save-settings') notice = await saveSettings({ req, project, workspace });
  if (req?.method === 'POST' && req.query.action === 'retag') notice = await retagKeywords({ req, project });
  if (req?.method === 'POST' && req.query.action === 'refresh-locations') notice = await refreshLocationList({ req });
  const settings = rankSettings(project, { workspacePlan: workspace.plan });
  const depth = settings.depth;

  const all = await q('SELECT id, keyword, location_code, loc_name, device, tags, volume, cpc, difficulty, created_at FROM keywords WHERE project_id = ? ORDER BY keyword', [project.id]);
  const filterLoc = req.query.location ? Number(req.query.location) : null;
  const filterDev = req.query.device ? String(req.query.device) : null;
  const keywords = all.filter((k) => (filterLoc == null || Number(k.location_code) === filterLoc) && (filterDev == null || k.device === filterDev));
  const days = windowDays(req?.query, input, rangeDays(input.date));
  const runs = await q('SELECT * FROM rank_runs WHERE project_id = ? AND run_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY) ORDER BY run_date ASC, id ASC', [project.id, days]);
  const kwIds = new Set(keywords.map((k) => k.id));
  const inScope = runs.filter((r) => kwIds.has(r.keyword_id));

  // Latest and previous run per keyword.
  const latest = new Map();
  const previous = new Map();
  for (const r of inScope) {
    const cur = latest.get(r.keyword_id);
    if (cur) previous.set(r.keyword_id, cur);
    latest.set(r.keyword_id, r);
  }
  const activeJob = await one('SELECT id, state FROM jobs WHERE type = "rank_check" AND state IN ("queued","running") AND JSON_EXTRACT(payload, "$.projectId") = ? ORDER BY id DESC LIMIT 1', [project.id]);
  // BUG-061 / BUG-062: the check is a POST form, and its price (keywords not yet checked today x one SERP call) is on
  // the button before anyone presses it. Keywords already checked today come from the cache at $0.
  const checkedToday = new Set(runs.filter((r) => fmtDate(r.run_date) === today).map((r) => r.keyword_id));
  const toCheck = all.filter((k) => !checkedToday.has(k.id)).length;
  const checkAction = checkRankingsAction(checkHref, toCheck, req?.auth, settings);

  const extraNames = await labelsFor(all.filter((k) => !k.loc_name && !locationByCode(k.location_code)).map((k) => k.location_code));
  const locationOf = (k) => (k && !k.loc_name && extraNames.has(Number(k.location_code)) ? extraNames.get(Number(k.location_code)) : kwLocation(k || {}));
  const rows = keywords.map((k) => {
    const r = latest.get(k.id);
    const p = previous.get(k.id);
    const f = r ? json(r.serp_features, {}) : {};
    const change = r && p && r.position != null && p.position != null ? p.position - r.position : null;
    const pot = r ? potentialFor(k.volume, r.position) : { now: null, at1: null, at3: null, growth1: null };
    return {
      id: k.id, keyword: k.keyword, location: locationOf(k), device: k.device, volume: k.volume, difficulty: k.difficulty,
      position: r ? (r.position ?? (f.no_results ? 'no results' : `>${depth}`)) : null,
      change: change == null ? null : change > 0 ? `+${change}` : String(change),
      url: r ? rankUrlCell(r, f) : null,
      snippet: f.featured ? 'ours' : f.featured_snippet ? 'yes' : '',
      ai: r ? aioCell(r, f) : '',
      local: r ? packCell(r, f) : '',
      paa: f.people_also_ask ? 'yes' : '',
      video: f.video ? 'yes' : '',
      checked: r ? fmtDate(r.run_date) : null,
      tags: k.tags,
      traffic: pot.now, potTraffic: pot.at1, potTraffic3: pot.at3, potGrowth: pot.growth1,
      paid: r ? (r.paid_position ?? f.paid_position ?? '') : null,
    };
  });
  const rankingTable = {
    title: `Rankings (${rows.length})`,
    columns: [
      { key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'volume', label: 'Volume', align: 'right' }, { key: 'difficulty', label: 'KD', align: 'right' },
      { key: 'position', label: 'Position', align: 'right' }, { key: 'change', label: 'Change', align: 'right' }, { key: 'url', label: 'Ranking URL' },
      { key: 'snippet', label: 'Snippet' }, { key: 'ai', label: 'AI Overview' }, { key: 'local', label: 'Local pack' }, { key: 'paa', label: 'PAA' }, { key: 'video', label: 'Video' }, { key: 'checked', label: 'Checked' }, { key: 'tags', label: 'Tags' },
      { key: 'traffic', label: 'Est. traffic', align: 'right' }, { key: 'potTraffic', label: 'Pot. traffic (#1)', align: 'right' }, { key: 'potTraffic3', label: 'Pot. traffic (#3)', align: 'right', hidden: true }, { key: 'potGrowth', label: 'Pot. growth', align: 'right' },
      { key: 'paid', label: 'Paid', align: 'right' },
    ],
    rows,
    note: rows.length ? `Position is the organic rank (rank_group) of the first result on ${project.domain} in the top ${depth}. ">${depth}" means not in the fetched depth. Feature columns say what the SERP contained; Snippet "ours" means we own it. Pot. traffic = volume x CTR(#1) (or #3), Pot. growth = Pot. traffic (#1) minus Est. traffic; blank when the keyword has no volume or no run yet. Paid = the rank of our first ad in the same SERP (blank: no ad of ours, or a check made before paid items were parsed).` : 'No keywords yet. Add some below; starter keywords arrive with the seed job.',
  };

  const picker = await locationPicker({ req, project });
  const vmBase = { view: 'position-tracking', extra: { keywords: all, checkHref, notice, ptLocations, picker, settings, settingsPanel: settingsPanel({ project, workspace, keywordCount: all.length, notChecked: toCheck }), serpUnit: showPrices(req?.auth) ? (PRICE_ESTIMATE[SERP_ENDPOINT] ?? 0.002) : null, csrfToken: req?.csrfToken || '' } }; // csrfToken: the PR #780 pt-keyword-actions partial renders its own _csrf field from it
  if (!keywords.length) {
    return { ...vmBase, state: 'empty', message: notice || 'Add keywords to start tracking.', kpis: [{ label: 'Keywords', value: 0, sub: plan.keywords === Infinity ? 'no cap' : `cap ${plan.keywords}` }], tables: [rankingTable], source: { name: 'RankHub database (keywords) · DataForSEO SERP (positions)', fetchedAt: new Date() }, computed: computedText() };
  }
  if (!latest.size) {
    return {
      ...vmBase,
      state: 'collecting',
      message: notice || (activeJob ? `Rank check job #${activeJob.id} is ${activeJob.state}. Positions appear after it runs.` : 'Keywords are tracked. The daily rank check runs once per UTC day; queue one now if you do not want to wait.'),
      kpis: [
        { label: 'Keywords', value: keywords.length, sub: plan.keywords === Infinity ? 'no cap' : `cap ${plan.keywords}` },
        { label: 'Visibility', value: '—', sub: 'no rank data yet' },
        { label: 'Est. traffic', value: '—', sub: 'no rank data yet' },
        { label: 'Avg. position', value: '—', sub: 'no rank data yet' },
      ],
      tables: [rankingTable],
      actions: [checkAction],
      source: { name: 'RankHub database (keywords) · DataForSEO SERP (positions)', fetchedAt: new Date() },
      computed: computedText(),
    };
  }

  // KPIs from the latest run per keyword.
  const latestRows = [...latest.values()];
  const positions = latestRows.map((r) => r.position);
  const vis = visibility(positions);
  const traffic = estimatedTraffic(latestRows.map((r) => ({ position: r.position, volume: keywords.find((k) => k.id === r.keyword_id)?.volume })));
  const avg = averagePosition(positions);
  const prevRows = [...previous.values()];
  const prevVis = prevRows.length ? visibility(prevRows.map((r) => r.position)) : null;
  const top10 = positions.filter((p) => p != null && p <= 10).length;
  const aiCount = latestRows.filter((r) => json(r.serp_features, {}).ai_overview).length;
  const lastChecked = latestRows.reduce((m, r) => (!m || new Date(r.checked_at) > m ? new Date(r.checked_at) : m), null);
  const latestCost = latestRows.reduce((s, r) => s + Number(r.cost_usd || 0), 0);

  // Visibility over time: per stored day, over the keywords that have a run that day.
  const byDay = new Map();
  for (const r of inScope) {
    const d = fmtDate(r.run_date);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(r.position);
  }
  const dayLabels = [...byDay.keys()].sort();
  const visSeries = dayLabels.map((d) => visibility(byDay.get(d)));
  const avgSeries = dayLabels.map((d) => averagePosition(byDay.get(d)));
  const buckets = positionBuckets(positions);

  const volumeById = new Map(keywords.map((k) => [Number(k.id), k.volume]));
  const sov = shareOfVoice(latestRows, volumeById);
  const watched = new Set((await q('SELECT domain FROM competitor_watch WHERE project_id = ?', [project.id]).catch(() => [])).map((w) => normalizeDomain(w.domain)));
  const comp = competitors(latestRows, project.domain).slice(0, 25).map((c) => ({ ...c, sov: sov.byDomain.get(c.domain)?.sov ?? 0, sovClicks: sov.byDomain.get(c.domain)?.clicks ?? 0 }));
  const compTable = {
    title: 'Competitors discovered from your SERPs',
    columns: [{ key: 'domain', label: 'Domain' }, { key: 'keywords', label: 'Keywords in top 10', align: 'right' }, { key: 'avgPosition', label: 'Avg position', align: 'right' }, { key: 'score', label: 'Presence score', align: 'right' }, { key: 'sov', label: 'Share of voice %', align: 'right' }, { key: 'watch', label: 'Watchlist', link: 'watchHref' }, { key: 'ours', label: '' }],
    rows: comp.map((c) => ({ ...c, ours: c.ours ? 'this project' : '', watch: c.ours ? '' : watched.has(c.domain) ? 'watching' : c.keywords >= 2 ? 'add to watchlist' : '', watchHref: !c.ours && !watched.has(c.domain) && c.keywords >= 2 ? `/traffic/competitor-monitoring?project=${project.id}&add=${encodeURIComponent(c.domain)}` : null })),
    note: `Presence score = sum over your tracked SERPs of (11 - position). Share of voice = the domain's volume x CTR(rank) summed over your tracked SERPs / the same for every domain in those SERPs${sov.noVolume ? ` (${sov.noVolume} keyword(s) without a volume left out)` : ''}. Discovery: a domain in 2+ of your SERPs that is not on the Competitor Monitoring watchlist gets an "add" link. Only the top 10 of each SERP is stored.`,
  };
  // E145 branded vs non-branded split of the tracked keywords (estimated traffic = volume x CTR(position)).
  const tokens = brandTokens(project);
  const brandSplit = { branded: { n: 0, traffic: 0 }, generic: { n: 0, traffic: 0 } };
  for (const r of latestRows) {
    const k = keywords.find((x) => x.id === r.keyword_id);
    const side = isBranded(r.keyword || k?.keyword, tokens) ? 'branded' : 'generic';
    brandSplit[side].n++;
    brandSplit[side].traffic += Number(k?.volume || 0) * ctrFor(r.position);
  }
  brandSplit.branded.traffic = Math.round(brandSplit.branded.traffic);
  brandSplit.generic.traffic = Math.round(brandSplit.generic.traffic);
  const cann = cannibalization(inScope);
  const cannTable = {
    title: `Cannibalization (${cann.length})`,
    columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'urls', label: 'URLs that ranked (days)' }],
    rows: cann.map((c) => ({ keyword: c.keyword, location: locationName(c.location_code), device: c.device, urls: c.urls.map((u) => `${u.url} (${u.days})`).join(' · ') })),
    note: `A keyword where more than one of your URLs ranked across the last ${days} days. Pick one page and point the others at it.`,
  };

  const PT_TABS = ['overview', 'rankings', 'competitors', 'pages', 'cannibalization', 'devices-locations', 'featured-snippets', 'tags', 'ai', 'ownership', 'clusters', 'engines', 'settings', 'paid', 'share-of-voice'];
  const tab = PT_TABS.includes(input.tab) ? input.tab : 'overview';
  const kwById = new Map(all.map((k) => [k.id, k]));
  const normUrl = (u) => String(u || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '').replace(/#.*$/, '');

  // pages: our ranking URLs from the latest run per keyword
  const pageMap = new Map();
  for (const r of latestRows) {
    if (!r.url || r.position == null || isGotoUrl(r.url)) continue; // no page known (D-473): not a ranking page
    const key = normUrl(r.url);
    const g = pageMap.get(key) || { url: r.url, keywords: 0, posSum: 0, best: null, traffic: 0 };
    g.keywords++; g.posSum += r.position; g.best = g.best == null ? r.position : Math.min(g.best, r.position);
    g.traffic += (Number(kwById.get(r.keyword_id)?.volume) || 0) * ctrFor(r.position);
    pageMap.set(key, g);
  }
  const pageRows = [...pageMap.values()].map((g) => ({ url: g.url, keywords: g.keywords, avgPosition: Math.round((g.posSum / g.keywords) * 10) / 10, best: g.best, traffic: Math.round(g.traffic) })).sort((a, b) => b.keywords - a.keywords || a.avgPosition - b.avgPosition);

  // tags: keywords.tags is a comma list
  const tagMap = new Map();
  for (const k of keywords) {
    const r = latest.get(k.id);
    for (const tg of String(k.tags || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).concat(String(k.tags || '').trim() ? [] : ['(untagged)'])) {
      const g = tagMap.get(tg) || { tag: tg, keywords: 0, positions: [], volume: 0, rows: [] };
      g.keywords++; g.volume += Number(k.volume) || 0;
      if (r) { g.positions.push(r.position); g.rows.push({ position: r.position, volume: k.volume }); }
      tagMap.set(tg, g);
    }
  }
  const tagRows = [...tagMap.values()].map((g) => ({ tag: g.tag, keywords: g.keywords, tracked: g.positions.length, avgPosition: averagePosition(g.positions), visibility: g.positions.length ? visibility(g.positions) : null, top10: g.positions.filter((p) => p != null && p <= 10).length, traffic: estimatedTraffic(g.rows), volume: g.volume })).sort((a, b) => b.keywords - a.keywords);

  // devices & locations matrix: keyword x (location, device), latest stored position
  const comboOf = (k) => `${k.location_code}|${k.loc_name || ''}|${k.device}`;
  const combos = [...new Set(all.map(comboOf))].sort();
  const latestAll = new Map();
  for (const r of runs) latestAll.set(r.keyword_id, r);
  const matrix = new Map();
  for (const k of all) {
    const row = matrix.get(k.keyword) || { keyword: k.keyword };
    const r = latestAll.get(k.id);
    row[`c${combos.indexOf(comboOf(k))}`] = r ? (r.position ?? `>${depth}`) : null;
    matrix.set(k.keyword, row);
  }
  const matrixCols = [{ key: 'keyword', label: 'Keyword' }, ...combos.map((c, i) => { const [loc, name, dev] = c.split('|'); return { key: `c${i}`, label: `${name ? locLabel(name) : locationName(Number(loc))} · ${dev}`, align: 'right' }; })];

  // featured snippets / SERP features
  const featRows = rows.filter((r) => r.snippet || r.ai || r.local || r.paa || r.video).map((r) => ({ keyword: r.keyword, location: r.location, device: r.device, position: r.position, snippet: r.snippet, ai: r.ai, local: r.local, paa: r.paa, video: r.video }));

  // G41 potential + G42 summary, from the same latest/previous runs.
  const potential = potentialTotals(latestRows.map((r) => ({ position: r.position, volume: kwById.get(r.keyword_id)?.volume })));
  const prevDate = prevRows.length ? fmtDate(prevRows.reduce((m, r) => (!m || fmtDate(r.run_date) > m ? fmtDate(r.run_date) : m), null)) : null;
  const summaryRows = latestRows.map((r) => {
    const p = previous.get(r.keyword_id);
    const k = kwById.get(r.keyword_id);
    const row = { keyword: r.keyword, position: r.position, volume: k?.volume ?? null, url: r.url };
    if (p) { row.prevPosition = p.position; row.prevUrl = p.url; }
    return row;
  });
  const summary = buildSummary({ rows: summaryRows, vis, prevVis, prevDate, potential, latest: latestRows, previous: prevRows, projectDomain: project.domain, depth, trackedTotal: keywords.length });
  const potRows = rows.filter((r) => r.potGrowth != null && r.potGrowth > 0).sort((a, b) => b.potGrowth - a.potGrowth).slice(0, 25);
  const potTable = {
    title: `Biggest potential growth (${potRows.length})`,
    columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'traffic', label: 'Est. traffic', align: 'right' }, { key: 'potTraffic3', label: 'Pot. traffic (#3)', align: 'right' }, { key: 'potTraffic', label: 'Pot. traffic (#1)', align: 'right' }, { key: 'potGrowth', label: 'Pot. growth', align: 'right' }, { key: 'url', label: 'Ranking URL' }],
    rows: potRows,
    note: potRows.length ? 'Keywords sorted by visits a month gained if they reached #1 (volume x (CTR(1) - CTR(now))). Work the top of this list first.' : 'No keyword with a stored volume has room to grow, or none has a volume yet.',
  };
  const seePotential = potential.withVolume
    ? { label: 'See potential', value: `+${potential.growth1}`, sub: `est. traffic ${potential.now} now, ${potential.at3} at #3, ${potential.at1} at #1 · visibility ${vis}% now, ${potential.visibilityAt3}% if all reached #3${potential.withoutVolume ? ` · ${potential.withoutVolume} without volume left out` : ''}` }
    : { label: 'See potential', value: '—', sub: 'collecting: no tracked keyword has a search volume yet' };

  const tabs = [
    { key: 'overview', label: 'Overview' }, { key: 'rankings', label: 'Rankings distribution', count: rows.length }, { key: 'competitors', label: 'Competitors', count: comp.length },
    { key: 'pages', label: 'Pages', count: pageRows.length }, { key: 'cannibalization', label: 'Cannibalization', count: cann.length }, { key: 'devices-locations', label: 'Devices & locations' },
    { key: 'featured-snippets', label: 'Featured snippets', count: featRows.length }, { key: 'tags', label: 'Tags', count: tagRows.length },
    { key: 'ai', label: 'AI answers' }, { key: 'ownership', label: 'AI Overview & local pack' }, { key: 'clusters', label: 'Clusters' }, { key: 'engines', label: 'Other engines' }, { key: 'settings', label: 'Settings & cost' },
    { key: 'paid', label: 'Paid positions' }, { key: 'share-of-voice', label: 'Market share' },
  ];
  const visNow = vis;
  const verdict = prevVis == null ? { label: 'First run', tone: 'muted', why: 'Only one day of rank data; a trend needs a second run.' } : visNow > prevVis ? { label: 'Visibility up', tone: 'good', why: `Visibility ${prevVis}% to ${visNow}% since the previous run.` } : visNow < prevVis ? { label: 'Visibility down', tone: 'bad', why: `Visibility ${prevVis}% to ${visNow}% since the previous run.` } : { label: 'Visibility flat', tone: 'muted', why: `Visibility unchanged at ${visNow}%.` };
  const src = { name: `DataForSEO SERP (${settings.ownership ? 'serp/google/organic/live/advanced' : 'serp/google/organic/live/regular'}, depth ${depth}) · RankHub database`, fetchedAt: lastChecked || new Date(), cost: Math.round(latestCost * 100000) / 100000 };
  const common = { ...vmBase, extra: { ...vmBase.extra, tab, summary, potential }, tabs, verdict, state: notice ? 'collecting' : 'ok', message: notice, actions: [checkAction], source: src, computed: computedText() };
  const okKpis = [
    { label: 'Keywords', value: keywords.length, sub: `${positions.filter((p) => p != null).length} with a position of ${latest.size} checked · ${plan.keywords === Infinity ? 'no cap' : `cap ${plan.keywords}`}` },
    { label: 'Visibility', value: `${vis}%`, sub: prevVis != null ? `previous run ${prevVis}%` : 'first run' },
    { label: 'Est. traffic / mo', value: traffic, sub: 'volume x CTR(position)' },
    { label: 'Avg. position', value: avg == null ? '—' : avg, sub: `${top10} in top 10` },
    { label: 'AI Overview present', value: aiCount, sub: `of latest SERPs${latestRows.some((r) => r.aio_cited != null) ? ` · cites us in ${latestRows.filter((r) => Number(r.aio_cited) === 1).length}` : ''}` },
    seePotential,
    { label: 'Branded / non-branded', value: `${brandSplit.branded.traffic} / ${brandSplit.generic.traffic}`, sub: `est. traffic · ${brandSplit.branded.n} branded, ${brandSplit.generic.n} non-branded keywords (brand terms: ${tokens.join(', ') || 'none'})` },
  ];
  const bucketChart = { id: 'buckets', type: 'bar', title: 'Position distribution (latest)', labels: ['Top 3', '4-10', '11-20', '21-50', '51-100', `Not in top ${depth}`], datasets: [{ label: 'Keywords', data: [buckets.top3, buckets['4-10'], buckets['11-20'], buckets['21-50'], buckets['51-100'], buckets.unranked] }] };

  // E18: AI tab inside Position Tracking. Reads the stored AI answers (ai_runs, filled by Prompt Tracking runs) for
  // the same project: per prompt, how many answers name the brand or cite the domain. $0, no engine call here.
  if (tab === 'ai') {
    const aiRuns = await q('SELECT prompt, engine, mentions_brand, mentions_domain, cited_domains, run_at FROM ai_runs WHERE project_id = ? AND error IS NULL AND run_at >= DATE_SUB(NOW(), INTERVAL ? DAY) ORDER BY run_at DESC', [project.id, Math.max(days, 30)]);
    const per = new Map();
    for (const r of aiRuns) {
      const o = per.get(r.prompt) || { prompt: r.prompt, answers: 0, brand: 0, domain: 0, engines: new Set(), last: r.run_at };
      o.answers++; if (r.mentions_brand) o.brand++; if (r.mentions_domain) o.domain++; o.engines.add(r.engine);
      per.set(r.prompt, o);
    }
    const aiRows = [...per.values()].map((o) => ({ prompt: o.prompt, answers: o.answers, brandPct: Math.round((o.brand / o.answers) * 1000) / 10, domainPct: Math.round((o.domain / o.answers) * 1000) / 10, engines: [...o.engines].sort().join(', '), last: o.last })).sort((a, b) => b.answers - a.answers);
    const named = aiRuns.filter((r) => r.mentions_brand).length;
    return {
      ...common,
      state: aiRuns.length ? common.state : 'empty',
      message: aiRuns.length ? common.message : 'No AI answers stored for this project yet. Add prompts and run them in AI > Prompt Tracking; they show here for free.',
      actions: aiRuns.length ? common.actions : [{ label: 'Prompt Tracking', href: `/ai/prompt-tracking?project=${project.id}` }],
      kpis: [
        { label: 'AI answers', value: aiRuns.length, sub: `last ${Math.max(days, 30)} days` },
        { label: 'Brand named', value: aiRuns.length ? `${Math.round((named / aiRuns.length) * 1000) / 10}%` : '—', sub: `${named} of ${aiRuns.length} answers` },
        { label: 'Prompts', value: aiRows.length },
        { label: 'AI Overview in tracked SERPs', value: aiCount, sub: `of ${latestRows.length} latest Google SERPs` },
      ],
      tables: [{ title: `AI answers per prompt (${aiRows.length})`, columns: [{ key: 'prompt', label: 'Prompt' }, { key: 'answers', label: 'Answers', align: 'right' }, { key: 'brandPct', label: 'Brand named %', align: 'right' }, { key: 'domainPct', label: 'Domain cited %', align: 'right' }, { key: 'engines', label: 'Engines' }, { key: 'last', label: 'Last run', kind: 'datetime' }], rows: aiRows, note: 'From AI > Prompt Tracking runs (ai_runs). Brand named = the answer contains the project name; domain cited = the domain is in the answer or its sources.' }],
      source: { name: 'RankHub database (ai_runs) · DataForSEO SERP item_types for AI Overview', fetchedAt: new Date(), cost: 0 },
    };
  }
  if (tab === 'rankings') {
    const bucketDefs = [['Top 3', (p) => p != null && p <= 3], ['4-10', (p) => p > 3 && p <= 10], ['11-20', (p) => p > 10 && p <= 20], ['21-50', (p) => p > 20 && p <= 50], ['51-100', (p) => p > 50], [`Not in top ${depth}`, (p) => p == null || p <= 0]];
    const prevPos = new Map(prevRows.map((r) => [r.keyword_id, r.position]));
    const bucketRows = bucketDefs.map(([label, inB]) => {
      const now = latestRows.filter((r) => inB(r.position));
      const before = prevRows.length ? prevRows.filter((r) => inB(r.position)).length : null;
      return { bucket: label, keywords: now.length, previous: before, change: before == null ? null : now.length - before, newIn: prevRows.length ? now.filter((r) => prevPos.has(r.keyword_id) && !inB(prevPos.get(r.keyword_id))).length : null, examples: now.slice(0, 4).map((r) => r.keyword).join(' · ') };
    });
    return { ...common, kpis: okKpis.slice(0, 4), charts: [bucketChart], tables: [rankingTable, { title: 'Rankings distribution', columns: [{ key: 'bucket', label: 'Positions' }, { key: 'keywords', label: 'Keywords now', align: 'right' }, { key: 'previous', label: 'Previous run', align: 'right' }, { key: 'change', label: 'Change', align: 'right', kind: 'delta' }, { key: 'newIn', label: 'New in bucket', align: 'right' }, { key: 'examples', label: 'Examples' }], rows: bucketRows, note: prevRows.length ? 'Previous run = the run before the latest for each keyword. New in bucket = keywords that were in another bucket last time.' : 'Only one run stored; the previous-run columns fill after the next check.' }] };
  }
  // ---- lane S2 ----
  if (tab === 'ownership') return ownershipView({ common, project, workspace, latestRows, inScope, kwById, locationOf, settings, days });
  if (tab === 'engines') return enginesView({ common, project, workspace, latestRows, kwById, locationOf, settings });
  if (tab === 'clusters') return clustersView({ common, latestRows, volumeById, query: { ...req.query, project: project.id } });
  if (tab === 'settings') return { ...common, kpis: [], tables: [], charts: [], source: { name: 'RankHub project settings (projects.settings) · DataForSEO price pages', fetchedAt: new Date(), cost: 0, cached: true } };
  // ---- end lane S2 ----
  // ---- r13-seo ----
  if (tab === 'paid') return ptPaidTab({ common, keywords, latest, project });
  if (tab === 'share-of-voice') return ptShareTab({ common, latestRows, kwById, volumeById, project, watched });
  // ---- end r13-seo ----
  const pc = summary.competitor;
  if (tab === 'competitors') return { ...common, kpis: [{ label: 'Domains in your SERPs', value: comp.length }, { label: 'Top competitor', value: comp.find((c) => !c.ours)?.domain || '—', sub: comp.find((c) => !c.ours) ? `presence ${comp.find((c) => !c.ours).score}` : '' }, { label: pc?.kind === 'rising' ? 'Potential competitor' : 'Most present rival', value: pc?.domain || '—', sub: pc ? (pc.kind === 'rising' ? `+${pc.gain} presence since the previous run (${pc.before} to ${pc.after})` : `top 10 in ${pc.keywords} tracked SERPs; a rising rival needs two runs`) : 'no rival in 2+ of your SERPs yet' }], charts: [{ id: 'comp', type: 'bar', title: 'Presence score, top 10 domains', labels: comp.slice(0, 10).map((c) => c.domain), datasets: [{ label: 'Presence score', data: comp.slice(0, 10).map((c) => c.score) }], height: 80 }], tables: [compTable] };
  if (tab === 'pages') return { ...common, kpis: [{ label: 'Ranking pages', value: pageRows.length }, { label: 'Keywords ranking', value: pageRows.reduce((n, p) => n + p.keywords, 0) }], tables: [{ title: `Pages (${pageRows.length})`, columns: [{ key: 'url', label: 'URL', link: 'url' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'avgPosition', label: 'Avg position', align: 'right' }, { key: 'best', label: 'Best position', align: 'right' }, { key: 'traffic', label: 'Est. traffic / mo', align: 'right', kind: 'int' }], rows: pageRows, note: 'Our URLs that hold a position in the latest run of each tracked keyword. www and bare host count as one.' }] };
  if (tab === 'cannibalization') return { ...common, kpis: [{ label: 'Cannibalized keywords', value: cann.length, sub: `over ${days} days` }], tables: [cannTable] };
  if (tab === 'devices-locations') return { ...common, kpis: [{ label: 'Location / device combos', value: combos.length }, { label: 'Keywords', value: matrix.size }], tables: [{ title: 'Latest position by location and device', columns: matrixCols, rows: [...matrix.values()], note: 'Blank = that combination is not tracked. Each combination is its own keyword row and its own SERP call.' }] };
  if (tab === 'featured-snippets') return { ...common, kpis: [{ label: 'Keywords with features', value: featRows.length, sub: `of ${rows.length}` }, { label: 'Snippets we own', value: featRows.filter((r) => r.snippet === 'ours').length }, { label: 'AI Overview', value: featRows.filter((r) => r.ai).length }, { label: 'Local pack', value: featRows.filter((r) => r.local).length }], tables: [{ title: `SERP features (${featRows.length})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'snippet', label: 'Featured snippet' }, { key: 'ai', label: 'AI Overview' }, { key: 'local', label: 'Local pack' }, { key: 'paa', label: 'PAA' }, { key: 'video', label: 'Video' }], rows: featRows, note: 'Flags come from item_types of the same SERP call. Snippet "ours" means the featured snippet belongs to this project domain.' }] };
  if (tab === 'tags') return { ...common, kpis: [{ label: 'Tags', value: tagRows.filter((t) => t.tag !== '(untagged)').length }], charts: tagRows.length ? [{ id: 'tags', type: 'bar', title: 'Keywords per tag', labels: tagRows.map((t) => t.tag), datasets: [{ label: 'Keywords', data: tagRows.map((t) => t.keywords) }], height: 70 }] : undefined, tables: [{ title: 'Tags', columns: [{ key: 'tag', label: 'Tag' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'tracked', label: 'With a run', align: 'right' }, { key: 'avgPosition', label: 'Avg position', align: 'right' }, { key: 'visibility', label: 'Visibility %', align: 'right' }, { key: 'top10', label: 'In top 10', align: 'right' }, { key: 'traffic', label: 'Est. traffic / mo', align: 'right', kind: 'int' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }], rows: tagRows, note: 'Tags come from the Tags field when keywords are added (comma separated); a keyword with several tags counts in each. Retag later with the retag action (kw=<keyword ids>&add=<tags>&remove=<tags>), here or through the API run_action.' }] };
  return {
    ...common,
    kpis: okKpis,
    charts: [
      { id: 'vis', type: 'line', title: `Visibility % (${windowLabel(req?.query, input, days)})`, labels: dayLabels, datasets: [{ label: 'Visibility %', data: visSeries }], note: 'One point per stored run day.' },
      { id: 'avgpos', type: 'line', title: 'Average position', labels: dayLabels, datasets: [{ label: 'Avg position', data: avgSeries }], options: { scales: { y: { reverse: true } } } },
      bucketChart,
    ],
    tables: [rankingTable, potTable],
  };
});

function computedText() {
  return `Potential (See potential, Pot. traffic, Pot. growth) = volume x CTR(1) or CTR(3) from the same curve; growth = potential minus volume x CTR(current position), never below 0; keywords without a stored volume are left out and counted. The Summary paragraph is rule-based text built only from these numbers (visibility, traffic, movers, the page with the largest estimated-traffic change, potential); the potential competitor is the non-own domain whose presence score (sum of 11 - rank) grew most, at least 3 points, between the previous and latest run of the same keywords. Visibility % = sum over keywords of CTR(position) / number of keywords x 100, using the ${CTR_CURVE_TEXT}. Unranked keywords count with CTR 0. Estimated traffic = sum of monthly volume x CTR(position). Position = organic rank (rank_group) of the first top-${SERP_DEPTH} result on the project domain (www and bare host both match). Change = previous stored position minus the latest. SERP feature columns come from item_types on the same SERP call. Each keyword x location x device is one SERP call per UTC day ($${(SERP_DEPTH / 10) * 0.002} at depth ${SERP_DEPTH}); a repeat the same day is served from the cache at $0.`;
}

// ---------- Sensor ----------
registerTool('seo/sensor', async ({ req, project, input }) => {
  if (!project) return { state: 'empty', message: 'Create a project first. Sensor reads the SERPs of that project.' };
  const windowD = windowDays(req?.query, input, 30);
  const runs = await q('SELECT keyword_id, keyword, location_code, device, run_date, position, top10, serp_features FROM rank_runs WHERE project_id = ? AND run_date >= DATE_SUB(CURDATE(), INTERVAL ? DAY) ORDER BY run_date, id', [project.id, windowD]);
  const v = volatility(runs);
  const tabs = [{ key: 'overview', label: 'Overview' }, { key: 'personal', label: 'Personal score' }, { key: 'deviations', label: 'Deviations' }, { key: 'winners-losers', label: 'Winners & losers' }, { key: 'serp-features', label: 'SERP features' }];
  const tab = tabs.some((t) => t.key === input.tab) ? input.tab : 'overview';
  const computed = 'Volatility = for each tracked keyword and each pair of consecutive stored days, every domain in the earlier top-10 moves |old position - new position| places (a domain that dropped out counts as position 11); the day value is the mean move across all keywords. 0 = frozen SERPs, 10 = everything replaced. Needs at least 7 distinct days of rank runs; only our own tracked keywords are measured, so this is a local sensor, not a global one.\nDeviations = tracked keywords whose own position moved 5 or more places between their last two stored runs (a keyword with no position in the fetched depth counts as position 101). Winners and losers = domains whose number of tracked SERPs with a top-10 place changed between the first and last stored day in the window.';
  const source = { name: 'RankHub rank runs (own tracked SERPs)', fetchedAt: new Date(), cost: 0 };

  if (tab === 'personal') {
    const ps = personalScore(runs);
    const pcomputed = `Personal score = how much OUR positions moved: for each tracked keyword with a stored run on two consecutive days, |previous position - latest position| (outside the top ${SERP_DEPTH} counts as ${SERP_DEPTH + 1}); the day value is the mean move, capped at 10. Compare it with the Overview value (the whole top 10 moving): a high personal score on a calm SERP means the change is about us, not Google. Window: ${windowLabel(req?.query, input, windowD)} of stored rank runs, $0.`;
    if (ps.days < 2) return { state: 'collecting', message: `${ps.days} day(s) of rank runs stored; the personal score needs 2.`, tabs, kpis: [{ label: 'Days collected', value: ps.days, sub: 'of 2 needed' }], source, computed: pcomputed };
    const vals = ps.series.filter((x) => x.value != null);
    const serpByDate = new Map((v.series || []).map((x) => [x.date, x.value]));
    const last = ps.series[ps.series.length - 1];
    return {
      state: 'ok', tabs,
      kpis: [
        { label: 'Personal score', value: ps.score ?? '—', sub: `${volatilityBand(ps.score ?? 0)} · ${last.keywords} keywords compared on ${last.date}` },
        { label: 'SERP volatility same day', value: serpByDate.get(last.date) ?? '—', sub: v.state === 'ok' ? 'Overview value' : `Overview needs ${v.needed} days` },
        { label: 'Mean in window', value: vals.length ? Math.round((vals.reduce((a, x) => a + x.value, 0) / vals.length) * 100) / 100 : '—', sub: `${vals.length} day pairs` },
        { label: 'Moved up / down', value: `${last.up} / ${last.down}`, sub: 'keywords, latest day pair' },
      ],
      charts: [{ id: 'personal', type: 'line', title: 'Personal score vs SERP volatility (0-10)', labels: ps.series.map((x) => x.date), datasets: [{ label: 'Personal score', data: ps.series.map((x) => x.value) }, { label: 'SERP volatility', data: ps.series.map((x) => serpByDate.get(x.date) ?? null) }], options: { spanGaps: true } }],
      tables: [{ title: 'Daily personal score', columns: [{ key: 'date', label: 'Date' }, { key: 'value', label: 'Personal score', align: 'right' }, { key: 'serp', label: 'SERP volatility', align: 'right' }, { key: 'keywords', label: 'Keywords compared', align: 'right' }, { key: 'up', label: 'Up', align: 'right' }, { key: 'down', label: 'Down', align: 'right' }], rows: ps.series.slice().reverse().map((x) => ({ ...x, serp: serpByDate.get(x.date) ?? null })) }],
      source, computed: pcomputed,
    };
  }

  if (tab === 'deviations') {
    const byKw = new Map();
    for (const r of runs) { const l = byKw.get(r.keyword_id) || []; l.push(r); byKw.set(r.keyword_id, l); }
    const rows = [];
    for (const l of byKw.values()) {
      if (l.length < 2) continue;
      const cur = l[l.length - 1]; const prev = l[l.length - 2];
      const a = prev.position ?? 101; const b = cur.position ?? 101;
      const moved = a - b; // positive = improved
      if (Math.abs(moved) >= 5) rows.push({ keyword: cur.keyword, location: locationName(cur.location_code), device: cur.device, from: prev.position ?? `>${SERP_DEPTH}`, to: cur.position ?? `>${SERP_DEPTH}`, moved, direction: moved > 0 ? 'up' : 'down', since: fmtDate(prev.run_date), on: fmtDate(cur.run_date) });
    }
    rows.sort((x, y) => Math.abs(y.moved) - Math.abs(x.moved));
    return { state: byKw.size && [...byKw.values()].some((l) => l.length >= 2) ? 'ok' : 'collecting', message: [...byKw.values()].some((l) => l.length >= 2) ? undefined : 'Deviations need two stored days of rank runs.', tabs, kpis: [{ label: 'Deviating keywords', value: rows.length, sub: '5+ places between the last two runs' }, { label: 'Up', value: rows.filter((r) => r.moved > 0).length }, { label: 'Down', value: rows.filter((r) => r.moved < 0).length }],
      tables: [{ title: `Deviations (${rows.length})`, columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'from', label: 'Was', align: 'right' }, { key: 'to', label: 'Now', align: 'right' }, { key: 'moved', label: 'Moved', kind: 'delta', align: 'right' }, { key: 'since', label: 'Previous run' }, { key: 'on', label: 'Latest run' }], rows, note: rows.length ? 'Positive = moved up. Our own position, not the SERP as a whole.' : 'No keyword moved 5 or more places between its last two runs.' }], source, computed };
  }

  if (tab === 'serp-features') {
    const occ = featureOccurrence(runs);
    const fcomputed = `SERP feature occurrence = for the latest stored day, the share of that day's tracked SERPs (keyword x location x device) whose item_types contained the feature, anywhere in the fetched depth (top ${SERP_DEPTH}). Change = latest % minus the previous stored day's %, in points. Measured on our own tracked keywords only (${occ.serps} SERPs on ${occ.latestDate || 'no day yet'}), so it describes our market, not Google as a whole. SERPs that returned no results are left out. Cost $0: read from stored rank runs.`;
    if (!occ.days) return { state: 'collecting', message: `No rank runs stored in the last ${windowD} days. SERP feature occurrence is read from the daily rank check.`, tabs, kpis: [{ label: 'SERPs measured', value: 0 }], source, computed: fcomputed };
    const top = occ.rows.filter((r) => r.pct != null && r.pct > 0);
    const chartKeys = top.slice(0, 5).map((r) => r.key);
    return {
      state: 'ok', tabs,
      message: occ.serps < 10 ? `Only ${occ.serps} SERP(s) on ${occ.latestDate}; each one moves a percentage by ${Math.round(1000 / Math.max(1, occ.serps)) / 10} points. Read these as counts until more keywords are tracked.` : undefined,
      kpis: [
        { label: 'SERPs measured', value: occ.serps, sub: `latest day ${occ.latestDate}${occ.prevDate ? ` · ${occ.prevSerps} on ${occ.prevDate}` : ''}` },
        { label: 'Most common feature', value: top[0] ? top[0].label : '—', sub: top[0] ? `${top[0].pct}% of SERPs` : 'no features seen' },
        { label: 'AI Overview', value: `${occ.rows.find((r) => r.key === 'ai_overview')?.pct ?? 0}%`, sub: 'of tracked SERPs' },
        { label: 'Local pack', value: `${occ.rows.find((r) => r.key === 'local_pack')?.pct ?? 0}%`, sub: 'of tracked SERPs' },
        { label: 'Days stored', value: occ.days, sub: `last ${windowD} days` },
      ],
      charts: occ.days > 1 && chartKeys.length ? [{ id: 'sf-trend', type: 'line', title: 'Occurrence % by day (top features)', labels: occ.series.map((x) => x.date), datasets: chartKeys.map((k) => ({ label: occ.rows.find((r) => r.key === k).label, data: occ.byDayShare(k) })) }] : undefined,
      tables: [{ title: `SERP features occurrence (${occ.latestDate})`, columns: [{ key: 'label', label: 'Feature' }, { key: 'count', label: 'SERPs with it', align: 'right' }, { key: 'pct', label: 'Occurrence %', align: 'right' }, { key: 'prevPct', label: occ.prevDate ? `Previous day % (${occ.prevDate})` : 'Previous day %', align: 'right' }, { key: 'change', label: 'Change (points)', align: 'right', kind: 'delta' }], rows: occ.rows, note: occ.prevDate ? undefined : 'One day stored; the change column fills after the next daily check.' }],
      source, computed: fcomputed,
    };
  }

  if (tab === 'winners-losers') {
    const dates = [...new Set(runs.map((r) => fmtDate(r.run_date)))].sort();
    if (dates.length < 2) return { state: 'collecting', message: `${dates.length} day(s) of rank runs stored; winners and losers need at least 2.`, tabs, kpis: [{ label: 'Days collected', value: dates.length, sub: 'of 2 needed' }], source, computed };
    const first = dates[0]; const last = dates[dates.length - 1];
    const presence = (day) => {
      const m = new Map();
      for (const r of runs) if (fmtDate(r.run_date) === day) for (const t of json(r.top10, [])) if (t.domain && t.rank != null && !unresolvedGoto(t)) m.set(t.domain, (m.get(t.domain) || 0) + 1);
      return m;
    };
    const a = presence(first); const b = presence(last);
    const rows = [...new Set([...a.keys(), ...b.keys()])].map((d) => ({ domain: d, before: a.get(d) || 0, after: b.get(d) || 0, change: (b.get(d) || 0) - (a.get(d) || 0), ours: d === normalizeDomain(project.domain) ? 'this project' : '' })).filter((r) => r.change !== 0).sort((x, y) => y.change - x.change);
    const cols = [{ key: 'domain', label: 'Domain' }, { key: 'before', label: `Top-10 SERPs ${first}`, align: 'right' }, { key: 'after', label: `Top-10 SERPs ${last}`, align: 'right' }, { key: 'change', label: 'Change', kind: 'delta', align: 'right' }, { key: 'ours', label: '' }];
    const winners = rows.filter((r) => r.change > 0).slice(0, 25); const losers = rows.filter((r) => r.change < 0).reverse().slice(0, 25);
    return { state: 'ok', tabs, kpis: [{ label: 'Window', value: `${first} to ${last}`, sub: `${dates.length} days` }, { label: 'Winners', value: rows.filter((r) => r.change > 0).length }, { label: 'Losers', value: rows.filter((r) => r.change < 0).length }],
      tables: [{ title: 'Winners (more top-10 presence)', columns: cols, rows: winners }, { title: 'Losers (less top-10 presence)', columns: cols, rows: losers }], source, computed };
  }

  if (v.state !== 'ok') {
    return { state: 'collecting', message: `${v.days} day(s) of rank runs stored; Sensor needs ${v.needed}. The daily rank check builds the history.`, tabs, kpis: [{ label: 'Days collected', value: v.days, sub: `of ${v.needed} needed` }], source, computed };
  }
  const last = v.series[v.series.length - 1];
  const prevDay = v.series.length > 1 ? v.series[v.series.length - 2] : null;
  return {
    state: 'ok',
    tabs,
    kpis: [
      { label: 'Volatility today', value: v.score, sub: `${volatilityBand(v.score)} (0-2 low, 2-5 normal, 5-8 high, 8-10 very high)${last ? ` · ${last.keywords} keywords compared` : ''}` },
      { label: 'Yesterday', value: prevDay?.value ?? '—' },
      { label: `${windowLabel(req?.query, input, windowD)} mean`, value: Math.round((v.series.filter((s) => s.value != null).reduce((a, s) => a + s.value, 0) / Math.max(1, v.series.filter((s) => s.value != null).length)) * 100) / 100 },
      { label: 'Days of data', value: v.days },
    ],
    charts: [{ id: 'vol', type: 'line', title: 'SERP volatility (0-10)', labels: v.series.map((s) => s.date), datasets: [{ label: 'Volatility', data: v.series.map((s) => s.value) }] }],
    tables: [{ title: 'Daily values', columns: [{ key: 'date', label: 'Date' }, { key: 'value', label: 'Volatility', align: 'right' }, { key: 'keywords', label: 'Keywords compared', align: 'right' }], rows: v.series.slice().reverse() }],
    source,
    computed,
  };
});

// ---------- Authority Score (old name: Authority Rank) ----------
// Semrush Rank is a global top list from Semrush's own index; we have no global index. Two $0 views instead:
// presence across our tracked SERPs, and every domain we have looked up ranked by its latest Labs estimate.
const AR_TABS = [{ key: 'presence', label: 'Presence in our SERPs' }, { key: 'traffic', label: 'By est. traffic (domains looked up)' }];
const authorityPresence = async ({ workspace, project, projects }) => {
  // BUG-033: with a project open, only that project's tracked SERPs count (another project's keywords no longer leak in).
  const scoped = project?.id ? [project] : (projects || []);
  const ours = new Set(scoped.map((p) => String(p.domain).toLowerCase().replace(/^www\./, '')));
  const runs = project?.id
    ? await q(
      `SELECT r.project_id, r.top10 FROM rank_runs r
         JOIN (SELECT keyword_id, MAX(run_date) AS d FROM rank_runs WHERE project_id = ? GROUP BY keyword_id) m
           ON m.keyword_id = r.keyword_id AND m.d = r.run_date
        WHERE r.project_id = ?`,
      [project.id, project.id],
    )
    : await q(
      `SELECT r.project_id, r.top10 FROM rank_runs r
         JOIN (SELECT keyword_id, MAX(run_date) AS d FROM rank_runs WHERE project_id IN (SELECT id FROM projects WHERE workspace_id = ?) GROUP BY keyword_id) m
           ON m.keyword_id = r.keyword_id AND m.d = r.run_date`,
      [workspace.id],
    );
  const computed = `Presence score = sum over every tracked SERP in ${project?.id ? `project ${project.domain}` : 'this workspace'} (latest run per keyword) of (11 - position) for each domain in the top 10. Domains are ranked by that score, so a domain that sits at #1 for many of your keywords leads. This is measured on your keyword set only; it is not a global authority metric.`;
  if (!runs.length) return { state: 'empty', message: 'No rank runs yet. Authority Score is built from the SERPs of your tracked keywords; run Position Tracking first.', actions: [{ label: 'Position Tracking', href: '/seo/position-tracking' }], source: { name: 'RankHub rank runs' }, computed };
  const comp = competitors(runs, '').map((c) => ({ ...c, ours: ours.has(c.domain) }));
  return {
    state: 'ok',
    kpis: [{ label: 'SERPs measured', value: runs.length }, { label: 'Domains seen', value: comp.length }, { label: 'Our best rank', value: (comp.findIndex((c) => c.ours) + 1) || '—', sub: 'position of our first domain in this list' }],
    tables: [{ title: 'Domains by presence in our tracked SERPs', columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'domain', label: 'Domain' }, { key: 'keywords', label: 'SERPs in top 10', align: 'right' }, { key: 'avgPosition', label: 'Avg position', align: 'right' }, { key: 'score', label: 'Presence score', align: 'right' }, { key: 'label', label: '' }],
      rows: comp.slice(0, 200).map((c, i) => ({ rank: i + 1, domain: c.domain, keywords: c.keywords, avgPosition: c.avgPosition, score: c.score, label: c.ours ? 'ours' : '' })) }],
    source: { name: 'RankHub rank runs (own tracked SERPs)', fetchedAt: new Date() },
    computed,
  };
};

export async function trafficRanking(projects, { location = 2840, limit = 200 } = {}) {
  const ours = new Set((projects || []).map((p) => normalizeDomain(p.domain)));
  const rows = await q(
    `SELECT s.domain, s.snapshot_date, s.organic_keywords, s.organic_etv, s.paid_etv, s.referring_domains, s.authority
       FROM domain_snapshots s
       JOIN (SELECT domain, MAX(snapshot_date) AS d FROM domain_snapshots WHERE location_code = ? AND organic_etv IS NOT NULL GROUP BY domain) m
         ON m.domain = s.domain AND m.d = s.snapshot_date
      WHERE s.location_code = ? AND s.organic_etv IS NOT NULL
      ORDER BY s.organic_etv DESC LIMIT ?`,
    [location, location, limit],
  );
  return rows.map((r, i) => ({ rank: i + 1, domain: r.domain, traffic: Math.round(Number(r.organic_etv)), keywords: r.organic_keywords, paid: r.paid_etv == null ? null : Math.round(Number(r.paid_etv)), refDomains: r.referring_domains, authority: r.authority, asOf: toDateStr(r.snapshot_date), label: ours.has(normalizeDomain(r.domain)) ? 'ours' : '', href: `/seo/domain-overview?domain=${encodeURIComponent(r.domain)}` }));
}

registerTool('seo/authority-score', async (ctx) => {
  const tab = AR_TABS.some((t) => t.key === ctx.input?.tab) ? ctx.input.tab : 'presence';
  if (tab === 'presence') return { ...(await authorityPresence(ctx)), tabs: AR_TABS };
  const rows = await trafficRanking(ctx.projects, { location: 2840 });
  const computed = 'Every domain RankHub has looked up (Domain Overview, Compare Domains, Organic Rankings and their backfills write domain_snapshots), ranked by the organic traffic estimate of its latest US snapshot (DataForSEO Labs etv = sum of volume x CTR over its ranking keywords). It is the list of domains we have data for, not a global top list: a domain nobody has opened is not here. Cost $0: read from our table.';
  if (!rows.length) return { state: 'empty', tabs: AR_TABS, message: 'No domain snapshots yet. Open Domain Overview for a domain and it joins this list.', actions: [{ label: 'Domain Overview', href: '/seo/domain-overview' }], source: { name: 'RankHub domain_snapshots', fetchedAt: new Date(), cost: 0 }, computed };
  const ourBest = rows.find((r) => r.label === 'ours');
  return {
    state: 'ok', tabs: AR_TABS,
    kpis: [{ label: 'Domains with a snapshot', value: rows.length, sub: 'US Labs database' }, { label: 'Our best rank', value: ourBest ? ourBest.rank : '—', sub: ourBest ? `${ourBest.domain}, ${ourBest.traffic} est. visits / mo` : 'no project domain looked up yet' }, { label: 'Top domain', value: rows[0].domain, sub: `${rows[0].traffic} est. visits / mo` }],
    tables: [{ title: 'Domains we have looked up, by estimated organic traffic', columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'domain', label: 'Domain', link: 'href' }, { key: 'traffic', label: 'Est. traffic / mo', align: 'right', kind: 'int' }, { key: 'keywords', label: 'Organic keywords', align: 'right', kind: 'int' }, { key: 'paid', label: 'Paid traffic', align: 'right', kind: 'int' }, { key: 'refDomains', label: 'Ref. domains', align: 'right', kind: 'int' }, { key: 'authority', label: 'Authority', align: 'right' }, { key: 'asOf', label: 'Snapshot' }, { key: 'label', label: 'Ours' }], rows }],
    source: { name: 'RankHub domain_snapshots (DataForSEO Labs estimates already fetched)', fetchedAt: new Date(), cost: 0, cached: true },
    computed,
  };
});

// ---------- On-Page Checker ----------
// One page x keyword analysis, shared by the single-page checker and On-Page campaigns (G43/G44).
// One SERP call (depth 10, cached 7 days) + up to 11 page fetches. Returns the ideas and the measurements.
export function onPageTask(keyword, location, device = 'desktop') {
  return { keyword, location_code: location, language_code: 'en', device, os: device === 'mobile' ? 'android' : 'windows', depth: 10 };
}
export async function analyzeOnPage({ dfs, url: rawUrl, keyword, location, device = 'desktop' }) {
  const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  const res = await dfs.call(SERP_ENDPOINT, onPageTask(keyword, location, device), { ttlDays: 7 });
  const result = res.result?.[0] || null;
  // D-473: goto-wrapped results carry only their site root. The ten pages fetched below are resolved first (one request
  // each); one that keeps only its site root is left out, since its home page is not the page that ranks.
  const organic = (result?.items || []).filter((i) => i && i.type === 'organic').sort((a, b) => (a.rank_group ?? 999) - (b.rank_group ?? 999)).slice(0, 10);
  await resolveGotoUrlsFor(organic, { limit: 10, fetchImpl: onPageDeps.gotoFetch });
  const parsed = parsePositions(result, new URL(url).hostname);
  const top = parsed.top10.filter((t) => t.url && t.exact !== false).slice(0, 10);
  const fetched = await fetchMany([url, ...top.map((t) => t.url)], onPageDeps.fetchImpl ? { fetchImpl: onPageDeps.fetchImpl } : {});
  const mine = fetched[0];
  const others = fetched.slice(1);
  const kw = keyword.toLowerCase();
  const has = (s) => !!s && String(s).toLowerCase().includes(kw);
  const kwTokens = kw.split(/\s+/).filter(Boolean);
  const cover = (s) => { const l = String(s || '').toLowerCase(); return kwTokens.filter((t) => l.includes(t)).length; };
  const wordsOf = (f) => f?.parsed?.wordCount ?? null;
  const okOthers = others.filter((f) => f?.parsed && f.status >= 200 && f.status < 300);
  const counts = okOthers.map(wordsOf).sort((a, b) => a - b);
  const median = counts.length ? (counts.length % 2 ? counts[(counts.length - 1) / 2] : Math.round((counts[counts.length / 2 - 1] + counts[counts.length / 2]) / 2)) : null;
  const myWords = wordsOf(mine);
  const myTitle = mine?.parsed?.title || null;
  const myH1 = mine?.parsed?.h1s?.[0] || null;
  const pathHas = has(decodeURIComponent(new URL(mine?.finalUrl || url).pathname).replace(/[-_/]+/g, ' '));

  // Ideas: { category, text, evidence }. Categories follow Semrush's On Page SEO Checker groups.
  const ideas = [];
  const idea = (category, text, evidence) => ideas.push({ category, text, evidence });
  const mineOk = mine && !mine.error && mine.status >= 200 && mine.status < 300;
  if (!mineOk) idea('technical', `Your page returned ${mine?.status ?? mine?.error ?? 'nothing'}; fix that before anything else.`, `fetch of ${url}`);
  if (parsed.position == null) idea('strategy', `${new URL(url).hostname} is not in the top ${ON_PAGE_DEPTH} for "${keyword}". Decide whether this page is the right target or whether a new page should be built for it.`, `SERP depth ${ON_PAGE_DEPTH}, ${locationName(location)}, fetched ${fmtDate(res.fetchedAt)}`);
  else if (parsed.position > 3) idea('strategy', `You rank #${parsed.position}. The pages above you are the benchmark: compare their title, length and headings in the table below.`, `rank_group ${parsed.position} of the fetched top ${ON_PAGE_DEPTH}`);
  else idea('strategy', `You already hold #${parsed.position}. Protect it: keep the page fresh and do not rename the URL.`, `rank_group ${parsed.position}`);
  if (!has(myTitle)) idea('semantic', `Put "${keyword}" in the title${cover(myTitle) ? ` (it has ${cover(myTitle)} of its ${kwTokens.length} words, so a small rewrite gets the exact phrase in)` : ''}.`, `current title: ${myTitle || 'missing'}`);
  if (!has(myH1)) idea('semantic', `Use the keyword in the H1${cover(myH1) ? ` (it has ${cover(myH1)} of ${kwTokens.length} words)` : ''}.`, `current H1: ${myH1 || 'missing'}`);
  if (!pathHas) idea('semantic', 'The URL path does not contain the keyword; a new page could use it, do not rename an existing ranking URL.', `path: ${new URL(mine?.finalUrl || url).pathname}`);
  const titleTerms = sharedTerms(top.map((t, i) => others[i]?.parsed?.title || '').filter(Boolean), { minDocs: 3, limit: 12 }).filter((t) => !kw.split(/\s+/).includes(t.term));
  const mineBlob = `${myTitle || ''} ${myH1 || ''} ${mine?.parsed?.metaDescription || ''}`.toLowerCase();
  const missingTerms = titleTerms.filter((t) => !mineBlob.includes(t.term));
  if (missingTerms.length) idea('semantic', `Related terms most top-10 titles share that your title, H1 and description lack: ${missingTerms.slice(0, 6).map((t) => t.term).join(', ')}.`, `terms found in 3 or more of ${okOthers.length} fetched top-10 titles`);
  if (median != null && myWords != null && myWords < median * 0.8) idea('content', `Your page has ${myWords} words; the top-10 median is ${median}. Cover the topic as fully as they do.`, `${okOthers.length} top-10 pages fetched, median ${median}`);
  if (median != null && myWords != null && myWords >= median * 0.8) idea('content', `Length is in line with the top 10 (${myWords} words vs median ${median}); look at depth and freshness instead.`, `${okOthers.length} top-10 pages fetched`);
  if (parsed.featureFlags.people_also_ask) idea('serp-features', 'The SERP has People Also Ask; answer those questions in short H2 sections.', 'item_types on the SERP call');
  if (parsed.featureFlags.video) idea('serp-features', 'The SERP shows video; a short embedded video could earn that slot.', 'item_types on the SERP call');
  if (parsed.featureFlags.local_pack) idea('serp-features', 'A local pack is present; the Google Business Profile matters as much as this page for this keyword.', 'item_types on the SERP call');
  if (parsed.featureFlags.ai_overview) idea('serp-features', 'An AI Overview is present; concise, well-cited answers near the top of the page are what it quotes.', 'item_types on the SERP call');
  if (parsed.featureFlags.featured_snippet) idea('serp-features', parsed.featured ? 'You own the featured snippet; keep the answer block as is.' : 'A featured snippet is present and is not yours; a 40-60 word direct answer under a matching H2 is the usual way in.', 'item_types on the SERP call');
  idea('backlinks', 'Backlinks are not measured on this page. Compare this URL with the top-10 domains in Backlink Gap before deciding whether links, not content, are the gap.', 'no backlink call is made here (free)');
  if (mineOk && !mine.parsed?.metaDescription) idea('technical', 'Add a meta description that includes the keyword.', 'meta description missing');
  if (mineOk && !mine.parsed?.structuredData) idea('technical', 'No structured data found; the top results often carry LocalBusiness/Article/FAQ schema.', 'no JSON-LD or microdata on the page');
  if (mineOk && mine.parsed?.noindex) idea('technical', 'The page is noindex; it cannot rank.', 'robots meta');
  if (mineOk && !mine.parsed?.viewport) idea('ux', 'Add a viewport meta tag; indexing is mobile-first.', 'viewport meta missing');
  if (mineOk && mine.parsed?.imagesNoAlt > 0) idea('ux', `${mine.parsed.imagesNoAlt} image(s) have no alt text.`, `${mine.parsed.imagesNoAlt} of ${mine.parsed.images} images`);
  const myMeta = mine?.parsed?.metaDescription || null;
  if (mineOk && myMeta && !has(myMeta)) idea('semantic', `The meta description does not contain "${keyword}"; work it in naturally.`, `current description: ${myMeta.slice(0, 120)}`);
  const myText = mine?.parsed?.text || null;
  const myFlesch = myText ? fleschReadingEase(myText) : null;
  const flCounts = okOthers.map((f) => (f.parsed?.text ? fleschReadingEase(f.parsed.text).score : null)).filter((x) => x != null).sort((a, b) => a - b);
  const flMedian = flCounts.length ? flCounts[Math.floor(flCounts.length / 2)] : null;
  if (myFlesch?.score != null && flMedian != null && myFlesch.score < flMedian - 10) idea('content', `Your page reads harder than the top 10 (Flesch ${myFlesch.score} vs median ${flMedian}). Shorter sentences and plainer words.`, `Flesch Reading Ease on visible text, ${flCounts.length} top-10 pages`);
  const kwBody = myText ? (myText.toLowerCase().split(kw).length - 1) : null;
  if (kwBody === 0) idea('semantic', `"${keyword}" never appears in the body text; say it where it is natural.`, 'visible body text');
  const videoTop = okOthers.filter((f) => f.parsed?.hasVideo).length;
  if (videoTop >= 3 && !mine?.parsed?.hasVideo) idea('content', `${videoTop} of ${okOthers.length} top-10 pages embed a video and yours does not.`, 'iframe/video tags on fetched pages');
  return { url, res, parsed, top, others, mine, has, wordsOf, myTitle, myH1, pathHas, myWords, median, ideas, okOthers };
}

const ON_PAGE_DEPTH = 10; // the top 10 are what the checker fetches and compares
registerTool('seo/on-page-checker', async ({ req, input, dfs }) => {
  const computed = 'The keyword SERP (depth 10, cached 7 days) gives the top-10 URLs. Your page and each of the ten are fetched by our crawler (15 s timeout, 3 MB cap). Word count = visible body words. The benchmark is the median word count of the top-10 pages that returned HTML. Keyword checks are case-insensitive substring matches in the title, the first H1 and the URL path.';
  if (!input.run || !input.url || !input.keyword) {
    return { state: 'empty', message: 'Enter a page URL and the keyword it should rank for, then Run. One SERP call ('+priceText(req.auth, '$0.002, ', '')+'cached 7 days) plus 11 page fetches.', source: { name: 'own analysis + cached SERP' }, computed };
  }
  const a = await analyzeOnPage({ dfs, url: input.url, keyword: input.keyword, location: input.location, device: input.device });
  const { url, res, parsed, top, others, has, wordsOf, myTitle, myH1, pathHas, myWords, median, ideas } = a;
  const CAT = [['strategy', 'Strategy'], ['serp-features', 'SERP features'], ['content', 'Content'], ['semantic', 'Semantic'], ['backlinks', 'Backlinks'], ['technical', 'Technical'], ['ux', 'UX']];
  const ideaTables = CAT.map(([k, label]) => ({ title: `${label} ideas (${ideas.filter((i) => i.category === k).length})`, columns: [{ key: 'text', label: 'Idea' }, { key: 'evidence', label: 'Evidence' }], rows: ideas.filter((i) => i.category === k), note: ideas.some((i) => i.category === k) ? undefined : 'Nothing to flag in this group.' }));

  return {
    state: 'ok',
    kpis: [
      { label: 'Your position', value: parsed.position ?? `>${ON_PAGE_DEPTH}`, sub: parsed.url ? parsed.url.slice(0, 60) : `${new URL(url).hostname} not in top ${ON_PAGE_DEPTH}` },
      { label: 'Keyword in title', value: has(myTitle) ? 'yes' : 'no' },
      { label: 'Keyword in H1', value: has(myH1) ? 'yes' : 'no' },
      { label: 'Keyword in URL', value: pathHas ? 'yes' : 'no' },
      { label: 'Your words', value: myWords ?? '—', sub: median != null ? `top-10 median ${median}` : 'no top-10 pages fetched' },
    ],
    tables: [
      ...ideaTables,
      { title: `Top ${top.length} for "${input.keyword}"`, columns: [{ key: 'rank', label: '#', align: 'right' }, { key: 'domain', label: 'Domain' }, { key: 'title', label: 'Title' }, { key: 'words', label: 'Words', align: 'right' }, { key: 'kwTitle', label: 'KW in title' }, { key: 'kwH1', label: 'KW in H1' }, { key: 'status', label: 'Fetch', align: 'right' }],
        rows: top.map((t, i) => { const f = others[i]; return { rank: t.rank, domain: t.domain, title: f?.parsed?.title || null, words: wordsOf(f), kwTitle: has(f?.parsed?.title) ? 'yes' : 'no', kwH1: has(f?.parsed?.h1s?.[0]) ? 'yes' : 'no', status: f?.status ?? f?.error ?? null }; }),
        note: 'Pages that blocked our crawler show an error in Fetch and are left out of the median.' },
    ],
    extra: { ideas },
    source: { name: 'DataForSEO SERP + RankHub crawler', fetchedAt: res.fetchedAt, cost: res.cost, cached: res.cached },
    computed,
  };
});

// ---------- On-Page SEO Checker campaigns (gaps G43 / G44) ----------
// A campaign = a stored list of URL + keyword pairs for one project. Each pair is checked by analyzeOnPage()
// in the onpage_campaign job (chunked), never on page render. Priority and potential traffic come from the
// documented CTR curve; a page without a keyword volume gets no priority instead of a guessed one.
export const ONPAGE_CAMPAIGN_MAX_PAGES = 100;
export const ONPAGE_UNIT = PRICE_ESTIMATE[SERP_ENDPOINT] ?? 0.002;

// "url | keyword" (or "url, keyword" / tab) per line. Bad lines are reported, not guessed.
export function parsePagePairs(text) {
  const pairs = [];
  const bad = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.split(/\s*[|\t]\s*|\s*,\s*(?=[^,]*$)/);
    const url = (m[0] || '').trim();
    const keyword = (m.slice(1).join(' ') || '').trim().toLowerCase();
    if (!/^(https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(url) || !keyword) { bad.push(line.slice(0, 80)); continue; }
    pairs.push({ url: /^https?:\/\//i.test(url) ? url : `https://${url}`, keyword: keyword.slice(0, 250) });
  }
  return { pairs, bad };
}

/**
 * campaignRows(pages) -> rows with traffic now, potential (#1), growth and priority.
 *   priority raw  = Pot. growth (visits/mo at #1 minus now) x number of ideas (at least 1)
 *   priority      = raw / campaign max x 100, rounded; band high >= 66, medium >= 33, else low
 * Pages without a volume, or not checked yet, get no priority.
 */
export function campaignRows(pages) {
  const rows = pages.map((p) => {
    const pot = potentialFor(p.volume, p.position);
    const ideas = p.ideas_count == null ? null : Number(p.ideas_count);
    const raw = pot.growth1 != null && ideas != null ? pot.growth1 * Math.max(1, ideas) : null;
    return { id: p.id, url: p.url, keyword: p.keyword, source: p.source, volume: p.volume, position: p.checked_at ? (p.position ?? '>10') : (p.position ?? null), ideas, traffic: pot.now, potTraffic: pot.at1, potGrowth: pot.growth1, raw, myWords: p.my_words, medianWords: p.median_words, checked: p.checked_at ? toDateStr(p.checked_at) : null, error: p.error };
  });
  const max = Math.max(0, ...rows.map((r) => r.raw || 0));
  for (const r of rows) {
    r.priority = r.raw == null ? null : max > 0 ? Math.round((r.raw / max) * 100) : 0;
    r.band = r.priority == null ? (r.checked ? 'needs volume' : 'not checked') : r.priority >= 66 ? 'high' : r.priority >= 33 ? 'medium' : 'low';
  }
  return rows.sort((a, b) => (b.priority ?? -1) - (a.priority ?? -1));
}

// Price of a (re-)run: one SERP call per page whose SERP is not already in the 7-day cache.
export async function priceCampaign(campaign, pages) {
  let uncached = 0;
  for (const p of pages) if (!(await peek(SERP_ENDPOINT, onPageTask(p.keyword, campaign.location_code, campaign.device)))) uncached++;
  return { pages: pages.length, uncached, cached: pages.length - uncached, estimate: Math.round(uncached * ONPAGE_UNIT * 10000) / 10000, unit: ONPAGE_UNIT };
}

// Ranking URL of each tracked keyword (latest stored run with a URL), for "Import from Position Tracking".
export async function trackingPairs(projectId) {
  return q(
    `SELECT r.url, r.keyword, r.position, k.volume FROM rank_runs r
       JOIN (SELECT keyword_id, MAX(run_date) AS d FROM rank_runs WHERE project_id = ? AND url IS NOT NULL AND url NOT LIKE '%google.com/goto%' GROUP BY keyword_id) m ON m.keyword_id = r.keyword_id AND m.d = r.run_date
       JOIN keywords k ON k.id = r.keyword_id
      WHERE r.project_id = ? AND r.url IS NOT NULL AND r.url NOT LIKE '%google.com/goto%' ORDER BY k.volume DESC, r.position ASC`,
    [projectId, projectId],
  );
}

const ONPAGE_TABS = [{ key: 'page', label: 'Single page' }, { key: 'campaign', label: 'Campaigns' }];
const onPageBase = getTool('seo/on-page-checker');
registerTool('seo/on-page-checker', async (ctx) => {
  const { input, project, workspace, req } = ctx;
  if (input.tab !== 'campaign') {
    const vm = await onPageBase.handler(ctx);
    return { ...vm, tabs: ONPAGE_TABS };
  }
  const computed = `Each page x keyword is checked like the single-page tool: one SERP call (depth 10, $${ONPAGE_UNIT} list price, cached 7 days) plus fetches of your page and the top 10. Re-runs only pay for SERPs no longer in the cache. Est. traffic = volume x CTR(position); Pot. traffic = volume x CTR(1); Pot. growth = the difference (${CTR_CURVE_TEXT}). Priority = Pot. growth x number of ideas, scaled so the top page of the campaign is 100 (high 66+, medium 33+, low below). Pages without a volume get no priority; volume comes from Position Tracking when the page was imported from there. Position ">10" = not in the checked top 10 (an imported deeper position is kept until a check finds the page in the top 10).`;
  const base = { tabs: ONPAGE_TABS, view: 'seo-onpage-campaign', computed };
  if (!project) return { ...base, state: 'empty', message: 'Create a project first. Campaigns belong to a project.' };
  const campaigns = await q('SELECT * FROM onpage_campaigns WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC', [workspace.id, project.id]);
  const wanted = Number(req?.query?.campaign || 0);
  const campaign = campaigns.find((c) => c.id === wanted) || campaigns[0] || null;
  const trackable = (await trackingPairs(project.id)).length;
  const extraBase = { campaigns, campaign, trackable, max: ONPAGE_CAMPAIGN_MAX_PAGES, flash: req?.query?.op || null };
  if (!campaign) return { ...base, state: 'empty', message: 'No campaign yet. Create one below: paste URL | keyword pairs, or import the ranking URLs of your Position Tracking keywords.', extra: extraBase, source: { name: 'RankHub database', fetchedAt: new Date(), cost: 0, cached: true } };
  const pages = await q('SELECT * FROM onpage_campaign_pages WHERE campaign_id = ? ORDER BY id', [campaign.id]);
  const rows = campaignRows(pages);
  const price = await priceCampaign(campaign, pages);
  const job = await one('SELECT id, state, result FROM jobs WHERE type = "onpage_campaign" AND JSON_EXTRACT(payload, "$.campaignId") = ? ORDER BY id DESC LIMIT 1', [campaign.id]);
  const running = job && ['queued', 'running'].includes(job.state);
  const checked = rows.filter((r) => r.checked);
  const withVol = rows.filter((r) => r.potTraffic != null && r.checked);
  const cats = new Map();
  for (const p of pages) for (const i of parseMaybe(p.ideas, []) || []) cats.set(i.category, (cats.get(i.category) || 0) + 1);
  const catRows = [...cats.entries()].map(([category, ideas]) => ({ category, ideas })).sort((a, b) => b.ideas - a.ideas);
  const spent = pages.reduce((n, p) => n + Number(p.cost_usd || 0), 0);
  return {
    ...base,
    state: !checked.length ? 'collecting' : 'ok',
    message: running ? `Campaign job #${job.id} is ${job.state}; pages fill in as it runs (chunked, a few pages per tick).` : !checked.length ? `${pages.length} page(s) stored, none checked yet. Run the campaign to check them (priced below).` : undefined,
    kpis: [
      { label: 'Pages', value: pages.length, sub: `${checked.length} checked · cap ${ONPAGE_CAMPAIGN_MAX_PAGES}` },
      { label: 'Ideas', value: checked.length ? rows.reduce((n, r) => n + (r.ideas || 0), 0) : '—', sub: checked.length ? `${catRows.length} categories` : 'collecting' },
      { label: 'Est. traffic now', value: withVol.length ? Math.round(withVol.reduce((n, r) => n + r.traffic, 0)) : '—', sub: withVol.length ? `${withVol.length} checked pages with a volume` : 'needs a checked page with a volume' },
      { label: 'Potential traffic (#1)', value: withVol.length ? Math.round(withVol.reduce((n, r) => n + r.potTraffic, 0)) : '—', sub: withVol.length ? `+${Math.round(withVol.reduce((n, r) => n + r.potGrowth, 0))} if every page ranked #1` : 'collecting' },
      ...(showPrices(req?.auth) ? [{ label: 'Re-run price', value: `$${price.estimate.toFixed(4)}`, sub: `${price.uncached} SERP call(s) to buy, ${price.cached} cached` }] : [{ label: 'Re-run', value: price.uncached, sub: `SERP call(s) to buy, ${price.cached} cached` }]),
    ],
    tables: [
      { title: `Pages by priority (${rows.length})`, columns: [{ key: 'band', label: 'Priority' }, { key: 'priority', label: 'Score', align: 'right' }, { key: 'url', label: 'URL' }, { key: 'keyword', label: 'Keyword' }, { key: 'position', label: 'Position', align: 'right' }, { key: 'volume', label: 'Volume', align: 'right', kind: 'int' }, { key: 'ideas', label: 'Ideas', align: 'right' }, { key: 'traffic', label: 'Est. traffic', align: 'right' }, { key: 'potTraffic', label: 'Pot. traffic (#1)', align: 'right' }, { key: 'potGrowth', label: 'Pot. growth', align: 'right' }, { key: 'myWords', label: 'Words', align: 'right', hidden: true }, { key: 'medianWords', label: 'Top-10 median', align: 'right', hidden: true }, { key: 'source', label: 'Source', hidden: true }, { key: 'checked', label: 'Checked' }, { key: 'error', label: 'Error', hidden: true }, { key: 'detail', label: 'Ideas', link: 'detailHref' }],
        rows: rows.map((r) => ({ ...r, detail: 'open', detailHref: `/seo/on-page-checker?project=${project.id}&url=${encodeURIComponent(r.url)}&keyword=${encodeURIComponent(r.keyword)}&location=${campaign.location_code}&device=${campaign.device}&run=1` })),
        note: 'Open = the single-page view for that pair (served from the same 7-day SERP cache when the campaign already checked it).' },
      { title: 'Ideas by category', columns: [{ key: 'category', label: 'Category' }, { key: 'ideas', label: 'Ideas', align: 'right' }], rows: catRows, note: catRows.length ? undefined : 'No page checked yet.' },
    ],
    extra: { ...extraBase, price, running, jobId: job?.id || null, pages: rows.length, spent: Math.round(spent * 100000) / 100000 },
    source: { name: 'DataForSEO SERP + RankHub crawler (stored campaign results)', fetchedAt: campaign.last_run_at || campaign.created_at, cost: Math.round(spent * 100000) / 100000, cached: true },
  };
});

// ---- r13-seo ----
// Position Tracking additions (round 13 track 1): ZIP / service-area locations, paid positions, market share of voice.
function kwLocation(k) {
  return k.loc_name ? locLabel(k.loc_name) : locationName(k.location_code);
}

// The locations a project can track from besides its location codes: service-area cities and ZIPs (DataForSEO
// location_name strings), and the state a typed ZIP belongs to.
export async function trackingLocations(project) {
  const base = locationByCode(project.location_code)?.name || project.location_name || '';
  const state = stateOfLocationName(base);
  // The page's project row carries no settings column (app.js projectsFor), so service areas are read here.
  const row = project.settings !== undefined ? project : await one('SELECT settings FROM projects WHERE id = ?', [project.id]);
  const mods = localModifiers({ ...project, settings: row?.settings ?? null });
  return { state, options: state ? serviceAreaLocations(mods, state) : [], custom: mods.custom };
}

export const ADD_LOCATIONS_MAX = 200;
// Semrush Projects API parity (campaign tags): retag or untag tracked keywords after they were
// added — until now tags could only be set in the add-keyword form. Fields arrive as form/query
// fields, so the page and MCP run_action reach the same code: kw = keyword ids (comma list),
// add = tags to add, remove = tags to remove. Project-scoped, stored rows only, $0.
export async function retagKeywords({ req, project }) {
  const b = req.query || {};
  const ids = [...new Set(String(b.kw || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 500);
  const add = String(b.add || '').split(',').map((s) => s.trim()).filter(Boolean);
  const remove = String(b.remove || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!ids.length) return 'Nothing retagged: name at least one keyword id (kw=12,13).';
  if (!add.length && !remove.length) return 'Nothing retagged: give tags to add (add=roofing,leads) or to remove (remove=old).';
  const rows = await q(`SELECT id, keyword, tags FROM keywords WHERE project_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [project.id, ...ids]);
  let changed = 0;
  for (const k of rows) {
    const next = mergeTags(k.tags, { add, remove });
    if (next !== (k.tags || null)) { await q('UPDATE keywords SET tags = ? WHERE id = ? AND project_id = ?', [next, k.id, project.id]); changed++; }
  }
  return `Retagged ${changed} of ${rows.length} keyword(s) in this project${add.length ? `; added: ${add.join(', ')}` : ''}${remove.length ? `; removed: ${remove.join(', ')}` : ''}.`;
}

export async function addLocationKeywords({ req, workspace, plan, project, ptLocations }) {
  const b = req.query || {};
  const list = [...new Set(String(b.keywords || '').split(/\r?\n|,/).map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 100);
  const allowed = new Set(ptLocations.options.map((o) => o.value));
  const picked = [].concat(b.loc || []).map(String).filter((v) => allowed.has(v));
  const typed = String(b.zips || '').split(/[\s,;]+/).map((z) => z.trim()).filter(Boolean);
  // Lane S2: locations picked from the location picker (built-in verified list or the cached DataForSEO list). A code that
  // is in neither is dropped, never used.
  const fromPicker = await verifyPickedCodes(b.dfsloc);
  if (!ptLocations.state && (picked.length || typed.length) && !fromPicker.length) return 'This project has no city or state location, so a ZIP cannot be placed. Set the project location first.';
  const badZips = typed.filter((z) => !ZIP_RE.test(z));
  const locs = [...new Set([...picked, ...(ptLocations.state ? typed.filter((z) => ZIP_RE.test(z)).map((z) => zipLocationName(z, ptLocations.state)) : [])].filter(Boolean))];
  const targets = [...locs.map((v) => ({ code: project.location_code, name: v })), ...fromPicker.map((l) => ({ code: l.code, name: '' }))];
  if (!list.length || !targets.length) return `Nothing added: enter at least one keyword and pick or type at least one ZIP or city${badZips.length ? ` (not a 5-digit ZIP: ${badZips.slice(0, 5).join(', ')})` : ''}.`;
  const device = b.device === 'mobile' ? 'mobile' : 'desktop';
  const tags = String(b.tags || '').trim().slice(0, 255) || null;
  const cnt = await one('SELECT COUNT(*) AS n FROM keywords k JOIN projects p ON p.id = k.project_id WHERE p.workspace_id = ?', [workspace.id]);
  let current = Number(cnt.n);
  let added = 0; let dup = 0; let capped = 0;
  const pairs = list.flatMap((kw) => targets.map((t) => [kw, t])).slice(0, ADD_LOCATIONS_MAX);
  for (const [kw, t] of pairs) {
    if (!withinCap(plan, 'keywords', current).ok) { capped++; continue; }
    const r = await q('INSERT IGNORE INTO keywords (project_id, keyword, location_code, device, tags, loc_name) VALUES (?, ?, ?, ?, ?, ?)', [project.id, kw, t.code, device, tags, t.name]);
    if (r.affectedRows) { added++; current++; } else dup++;
  }
  const each = quoteChecks(rankSettings(project, { workspacePlan: workspace.plan }), 1).perKeywordMin;
  const price = showPrices(req?.auth) && added ? ` Each pair is one SERP call per check, about $${Math.round(added * each * 10000) / 10000} per check for these ${added} (more with the AI Overview load or Bing; see Settings & cost).` : added ? ' Each pair is one SERP call per check.' : '';
  return `Added ${added} keyword x location pair${added === 1 ? '' : 's'}${dup ? `, ${dup} already tracked` : ''}${capped ? `, ${capped} over the plan keyword cap` : ''}${pairs.length < list.length * targets.length ? ` (first ${ADD_LOCATIONS_MAX} pairs only)` : ''}.${price} Nothing was checked yet: press Check rankings now to buy today's positions.${badZips.length ? ` Skipped (not a 5-digit ZIP): ${badZips.slice(0, 5).join(', ')}.` : ''}`;
}

async function ptPaidTab({ common, keywords, latest, project }) {
  const rows = [];
  let withAds = 0; let ours = 0;
  const advertisers = new Map();
  for (const k of keywords) {
    const r = latest.get(k.id);
    if (!r) continue;
    const f = json(r.serp_features, {}) || {};
    const top = Array.isArray(f.paid_top) ? f.paid_top : null;
    if (top == null && !f.paid) continue; // a check from before paid items were parsed, with no ads flag either
    const pos = r.paid_position ?? f.paid_position ?? null;
    if (top?.length || f.paid) withAds++;
    if (pos != null) ours++;
    for (const t of top || []) if (t.domain) advertisers.set(t.domain, (advertisers.get(t.domain) || 0) + 1);
    rows.push({ keyword: k.keyword, location: kwLocation(k), device: k.device, position: pos, url: f.paid_url || null, ads: top ? top.length : null, advertisers: (top || []).slice(0, 4).map((t) => t.domain).join(' · '), checked: fmtDate(r.run_date) });
  }
  rows.sort((a, b) => (a.position ?? 999) - (b.position ?? 999) || (b.ads ?? 0) - (a.ads ?? 0));
  const topAdv = [...advertisers.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const byUrl = new Map();
  const ownAd = new Set();
  for (const r of rows) {
    if (r.position == null || !r.url) continue;
    try { ownAd.add(new URL(r.url).hostname.replace(/^www\./, '')); } catch { /* not a URL */ }
    const g = byUrl.get(r.url) || { url: r.url, keywords: 0, best: null, list: [] };
    g.keywords++; g.best = g.best == null ? r.position : Math.min(g.best, r.position);
    if (!g.list.includes(r.keyword)) g.list.push(r.keyword);
    byUrl.set(r.url, g);
  }
  // Semrush tracking_visibility_adwords: per check date over the last 90 days, the share of tracked checks with paid
  // data in which our ad showed. Stored runs only ($0); runs from before paid parsing carry no paid data and are skipped.
  const trendRows = project ? await q('SELECT run_date, paid_position, serp_features FROM rank_runs WHERE project_id = ? AND run_date >= DATE_SUB(CURDATE(), INTERVAL 90 DAY) ORDER BY run_date', [project.id]).catch(() => []) : [];
  const byDay = new Map();
  for (const r of trendRows) {
    const f = json(r.serp_features, {}) || {};
    if (!Array.isArray(f.paid_top) && !f.paid) continue;
    const d = fmtDate(r.run_date);
    const g = byDay.get(d) || { date: d, checks: 0, withAds: 0, ours: 0 };
    g.checks++;
    if ((Array.isArray(f.paid_top) && f.paid_top.length) || f.paid) g.withAds++;
    if ((r.paid_position ?? f.paid_position) != null) g.ours++;
    byDay.set(d, g);
  }
  const trend = [...byDay.values()].map((g) => ({ ...g, visibility: g.checks ? Math.round((g.ours / g.checks) * 1000) / 10 : null }));
  const landing = [...byUrl.values()].sort((a, b) => b.keywords - a.keywords || a.best - b.best).map((g) => ({ url: g.url, keywords: g.keywords, best: g.best, sample: g.list.slice(0, 4).join(' · ') }));
  return {
    ...common,
    kpis: [
      { label: 'SERPs with ads', value: withAds, sub: `of ${rows.length} latest checks with paid data` },
      { label: 'Our paid positions', value: ours, sub: 'keywords where our ad showed' },
      { label: 'Top advertiser', value: topAdv[0] ? (topAdv[0][0].length > 26 ? `${topAdv[0][0].slice(0, 25)}…` : topAdv[0][0]) : '—', sub: topAdv[0] ? `${topAdv[0][0]} · ads in ${topAdv[0][1]} tracked SERPs` : 'no ads seen yet', title: topAdv[0]?.[0] },
    ],
    tables: [{
      title: `Paid positions (${rows.length})`,
      columns: [{ key: 'keyword', label: 'Keyword' }, { key: 'location', label: 'Location' }, { key: 'device', label: 'Device' }, { key: 'position', label: 'Paid position', align: 'right' }, { key: 'url', label: 'Ad URL' }, { key: 'ads', label: 'Ads in SERP', align: 'right' }, { key: 'advertisers', label: 'Advertisers' }, { key: 'checked', label: 'Checked' }],
      rows,
      note: 'Paid items (type "paid") are read from the same SERP response the rank check already bought: no extra call, $0. Paid position = rank_group of our first ad; blank when no ad of ours showed. Checks made before paid parsing was added carry no paid data and are left out.',
    }, {
      // Semrush tracking_competitors_adwords: who advertises on the tracked SERPs, from the same stored checks ($0).
      title: `Advertisers on tracked keywords (${topAdv.length})`,
      columns: [{ key: 'domain', label: 'Advertiser' }, { key: 'serps', label: 'Tracked SERPs with their ad', align: 'right' }, { key: 'share', label: 'Share of SERPs with ads', align: 'right', kind: 'pct' }, { key: 'who', label: '' }],
      rows: topAdv.map(([domain, n]) => ({ domain, serps: n, share: withAds ? Math.round((n / withAds) * 1000) / 10 : null, who: ownAd.has(domain) ? 'this project' : '' })),
      note: 'Each advertiser counts once per tracked keyword x location x device whose latest stored check showed its ad. Share = those SERPs / SERPs with any ad. Stored checks only, $0.',
    }, {
      // Semrush tracking_landing_pages_adwords: our ad URLs and the keywords that showed them ($0).
      title: `Our ad landing pages (${landing.length})`,
      columns: [{ key: 'url', label: 'Ad URL' }, { key: 'keywords', label: 'Keywords', align: 'right' }, { key: 'best', label: 'Best paid position', align: 'right' }, { key: 'sample', label: 'Keywords (first 4)' }],
      rows: landing,
      note: 'Grouped from the Paid positions rows where our ad showed. Blank when no ad of ours showed in the latest checks.',
    }, {
      title: `Paid visibility by check date (${trend.length})`,
      columns: [{ key: 'date', label: 'Checked' }, { key: 'checks', label: 'Checks with paid data', align: 'right', kind: 'int' }, { key: 'withAds', label: 'SERPs with ads', align: 'right', kind: 'int' }, { key: 'ours', label: 'Our ad showed', align: 'right', kind: 'int' }, { key: 'visibility', label: 'Paid visibility', align: 'right', kind: 'pct' }],
      rows: trend,
      note: 'Paid visibility = checks where our ad showed / checks with paid data that day, last 90 days of stored rank checks. A share of checks, not a click estimate.',
    }],
    charts: trend.length > 1 ? [{ id: 'paid-vis', type: 'line', title: 'Paid visibility %', labels: trend.map((t) => t.date), datasets: [{ label: 'Paid visibility %', data: trend.map((t) => t.visibility) }] }] : undefined,
  };
}

function ptShareTab({ common, latestRows, kwById, volumeById, project, watched }) {
  const withLoc = latestRows.map((r) => ({ ...r, loc_name: kwById.get(r.keyword_id)?.loc_name || '' }));
  const groups = marketShareByLocation(withLoc, volumeById, { projectDomain: project.domain, watched: [...watched] });
  const label = (g) => (g.locName ? locLabel(g.locName) : locationName(g.locationCode));
  const rows = groups.flatMap((g) => g.rows.map((r) => ({ location: label(g), domain: r.domain, sov: r.sov, clicks: r.clicks, keywords: r.keywords, who: r.ours ? 'this project' : r.watched ? 'watched competitor' : '' })));
  const mineBest = groups.map((g) => ({ g, r: g.rows.find((x) => x.ours) })).filter((x) => x.r).sort((a, b) => b.r.sov - a.r.sov)[0];
  const first = groups[0];
  return {
    ...common,
    kpis: [
      { label: 'Locations', value: groups.length, sub: `${latestRows.length} latest checks` },
      { label: 'Our best market share', value: mineBest ? `${mineBest.r.sov}%` : '—', sub: mineBest ? label(mineBest.g) : 'no tracked keyword with a volume yet' },
      { label: 'Watched competitors', value: watched.size, sub: 'Competitor Monitoring watchlist' },
    ],
    charts: first ? [{ id: 'sov', type: 'bar', title: `Share of voice, ${label(first)}`, labels: first.rows.map((r) => r.domain), datasets: [{ label: 'Share of voice %', data: first.rows.map((r) => r.sov) }], height: 80 }] : undefined,
    tables: [{
      title: `Market share of voice by location (${groups.length})`,
      columns: [{ key: 'location', label: 'Location' }, { key: 'domain', label: 'Domain' }, { key: 'sov', label: 'Share of voice %', align: 'right' }, { key: 'clicks', label: 'Est. clicks / mo', align: 'right' }, { key: 'keywords', label: 'Keywords in top 10', align: 'right' }, { key: 'who', label: '' }],
      rows,
      note: `Per location (each ZIP, city or location code the checks ask from): every domain in a stored top 10 earns volume x CTR(rank) for that SERP; its share = its clicks / the clicks of every domain in that location's SERPs, so one location adds up to 100%. Rows: this project, every watched competitor (0 when absent) and the 5 largest other domains. Keywords without a volume are left out${groups.some((g) => g.noVolume) ? ` (${groups.reduce((n, g) => n + g.noVolume, 0)} here)` : ''}. Stored checks only, $0.`,
    }],
  };
}
// ---- end r13-seo ----
