import { safeFetch } from '../util/safe-fetch.js';
import { priceHint, priceText, showPrices } from '../simple/prices.js';
// Site Audit depth (lane A). Wraps the base handler in seo-engines.js: it keeps the crawl state machine,
// Overview / Issues / Pages / Statistics / Compare, and adds
//   Crawl now (owner runs one job tick), Rerun, issue sentences + "how to fix" + "new since last crawl",
//   thematic report cards with scores, benchmark line, AI Search Health, Crawl budget + sitemap diff,
//   Progress, JS Impact (paid, Run only, priced first) and Core Web Vitals (PageSpeed Insights key).
// Every block carries source, fetched-at, cost and the formula (vm.source / vm.computed).
import { registerTool, getTool } from './registry.js';
import { q, one } from '../db.js';
import { tick } from '../jobs.js';
import { loadCrawl } from '../engines/crawler.js';
import { diffIssues, themeOf, ruleById, RULES, THEMES, HEALTH_SCORE_TEXT } from '../engines/rules.js';
import * as rep from '../engines/audit-reports.js';
import { issueSentence, howToFix } from '../engines/audit-copy.js';
import { estimateJsImpactCost, pickSample, runJsImpact, JS_SAMPLE_MAX, JS_CRAWL_MAX } from '../engines/js-impact.js';
import { enqueue } from '../jobs.js';
import { projectSettings } from '../engines/audit-alerts.js';
import { diffPages } from '../engines/audit-compare.js';
import { handleAuditAction, auditPanel, taskBadges, psiPagesBlock, canManageAudit, activeWebhookCount } from './seo-audit-extras.js';
import { psiKey, runPsi } from '../integrations/psi.js';
import { runAiCrawlerProbe } from '../engines/ai-crawler-audit.js';

import * as il from '../engines/internal-links.js';
// ---- r13-links ----
import { r13AuditTab, R13_AUDIT_TABS } from '../backlinks/audit-explorer.js';
// ---- end r13-links ----

export const auditDeps = { fetchImpl: undefined };

const NEW_TABS = [
  { key: 'links', label: 'Internal links' }, // BQ-35 + BQ-09
  { key: 'ai', label: 'AI Search Health' },
  { key: 'budget', label: 'Crawl budget' },
  { key: 'progress', label: 'Progress' },
  { key: 'js', label: 'JS Impact' },
  { key: 'vitals', label: 'Core Web Vitals' },
];
// r13-links: Page explorer, Link explorer, Structure, Crawl log, External pages, CSS, Patches route like the deep tabs but sit
// in their own row (vm.moreTabs), so the main tab row is unchanged.
const NEW_KEYS = [...NEW_TABS.map((t) => t.key), ...R13_AUDIT_TABS.map((t) => t.key)];
const SRC = 'RankHub crawler (RankHubBot/1.0)';

const parseJson = (v, d) => { if (v == null) return d; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return d; } };
const isOwner = (user) => !user || user.role === 'owner';
const rows = (list, fn) => list.map(fn);

async function latestProbe(crawlId, kind) {
  const r = await one('SELECT result, cost_usd, fetched_at FROM audit_probes WHERE crawl_id = ? AND kind = ? ORDER BY id DESC LIMIT 1', [crawlId, kind]);
  return r ? { result: parseJson(r.result, null), cost: Number(r.cost_usd), fetchedAt: r.fetched_at } : null;
}
async function saveProbe(crawlId, kind, result, cost) {
  await q('INSERT INTO audit_probes (crawl_id, kind, result, cost_usd) VALUES (?, ?, ?, ?)', [crawlId, kind, JSON.stringify(result), cost || 0]);
}

async function benchmarkFor(score) {
  const all = (await q('SELECT health_score FROM crawls WHERE state = "done" AND health_score IS NOT NULL')).map((r) => Number(r.health_score));
  return rep.benchmark(all, score);
}

function cardsFor(themes) {
  return themes.map((t) => ({ key: t.key, label: t.label, score: t.score, tone: rep.scoreTone(t.score), sub: t.failing ? `${t.failing} of ${t.rules} checks failing` : `${t.rules} checks passing` }));
}

function httpsRows(summary) {
  const t = summary.tls;
  if (!t) return [{ item: 'TLS and HSTS probe', value: 'not run (the home URL is not https, or this crawl predates the probe)' }];
  if (t.error) return [{ item: 'TLS handshake', value: `failed: ${t.error}` }];
  return [
    { item: 'Certificate trusted', value: t.authorized ? 'yes' : `no (${t.authError || 'unknown'})` },
    { item: 'Issuer', value: t.issuer || '—' },
    { item: 'Expires', value: t.validTo ? `${t.validTo.slice(0, 10)} (${t.daysLeft} days)` : '—' },
    { item: 'Protocol', value: `${t.protocol || '—'}${t.weakProtocol ? ' (outdated)' : ''}` },
    { item: 'HSTS', value: t.hsts ? `${t.hsts.raw}` : 'not sent' },
  ];
}

export async function buildDeepTab({ key, crawl, summary, pages, links, issues, prevCrawl, ctx }) {
  // ---- r13-links ----
  if (R13_AUDIT_TABS.some((t) => t.key === key)) return r13AuditTab({ key, crawl, summary, pages, links, issues, ctx, src: { name: SRC, fetchedAt: crawl.finished_at || crawl.started_at, cost: 0 } });
  // ---- end r13-links ----
  // BQ-35: internal links per page + anchor table; BQ-09: internal-link opportunities from the crawl + rankings ($0).
  if (key === 'links') {
    const per = il.linksPerPage(pages, links);
    const anchors = il.anchorTable(links);
    const pid = ctx?.project?.id;
    const ranks = pid ? await q(`SELECT r.keyword, r.url, r.position FROM rank_runs r
        JOIN (SELECT keyword_id, MAX(run_date) AS d FROM rank_runs WHERE project_id = ? GROUP BY keyword_id) m ON m.keyword_id = r.keyword_id AND m.d = r.run_date
       WHERE r.project_id = ? AND r.position IS NOT NULL AND r.url IS NOT NULL`, [pid, pid]).catch(() => []) : [];
    const opps = il.linkOpportunities(pages, links, ranks);
    const orphans = per.filter((r) => r.incoming === 0).length;
    const generic = anchors.rows.filter((r) => r.flag === 'generic' || r.flag === 'no text').reduce((n, r) => n + r.links, 0);
    const internalLinks = (links || []).filter((l) => Number(l.internal)).length;
    return {
      kpis: [
        { label: 'Internal links', value: internalLinks, sub: `${per.length} pages crawled (2xx)` },
        { label: 'Orphan pages', value: orphans, sub: 'no internal link points at them' },
        { label: 'Distinct anchors', value: anchors.rows.length, sub: `${generic} links with generic or no text` },
        { label: 'Link opportunities', value: opps.length, sub: ranks.length ? `from ${ranks.length} ranking keywords` : 'needs a Position Tracking run' },
      ],
      tables: [
        { title: `Internal links per page (${per.length})`, columns: [{ key: 'url', label: 'Page' }, { key: 'title', label: 'Title' }, { key: 'incoming', label: 'Links in', align: 'right', kind: 'int' }, { key: 'outgoing', label: 'Internal links out', align: 'right', kind: 'int' }, { key: 'external', label: 'External links out', align: 'right', kind: 'int' }, { key: 'flag', label: 'Note' }], rows: per, note: 'Links in = distinct crawled pages linking here; links out = distinct internal pages this page links to (self-links ignored, fragments stripped, www and http/https as one). Fewest links in first.' },
        { title: `Anchor text of internal links (${anchors.rows.length})`, columns: [{ key: 'anchor', label: 'Anchor text' }, { key: 'links', label: 'Links', align: 'right', kind: 'int' }, { key: 'pages', label: 'Pages using it', align: 'right', kind: 'int' }, { key: 'targets', label: 'Target pages', align: 'right', kind: 'int' }, { key: 'example', label: 'Example target' }, { key: 'flag', label: 'Note' }], rows: anchors.rows, note: anchors.missing ? `${anchors.missing} internal links were recorded before anchors were stored; run a new crawl to fill them.` : 'generic = words like "click here" or "read more" that tell Google nothing about the target.' },
        { title: `Internal link opportunities (${opps.length})`, columns: [{ key: 'from', label: 'Add a link on' }, { key: 'mentionedIn', label: 'It mentions the keyword in' }, { key: 'keyword', label: 'Keyword (use as anchor)' }, { key: 'to', label: 'Link to (ranking page)' }, { key: 'position', label: 'Position now', align: 'right' }], rows: opps, note: ranks.length ? 'A crawled page names a tracked keyword in its title, H1 or meta description but does not link to the page that ranks for it. A contextual link with that keyword as anchor helps the ranking page.' : 'Needs the latest Position Tracking run (ranking URL per keyword) for this project.' },
      ],
      source: { name: SRC, fetchedAt: crawl.finished_at, cost: 0 },
      computed: `From crawl #${crawl.id}: crawl_pages (2xx pages) and crawl_links (one row per page and target, first anchor kept). Orphan = a crawled page no other crawled page links to (the home page counts as linked when another page links back). Opportunities: for each tracked keyword's ranking URL in the latest rank run, every other crawled page whose title, H1 or meta description contains the keyword and has no internal link to that URL. Nothing is fetched; $0.`,
    };
  }
  const { input, req, dfs, project, user } = ctx;
  const base = `/seo/site-audit?project=${project.id}`;
  const src = { name: SRC, fetchedAt: crawl.finished_at || crawl.started_at, cost: 0 };
  const okPages = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error).length;
  const cap = Number(crawl.page_limit);

  if (key === 'ai') {
    const bots = rep.aiBotAccess(crawl.robots_txt);
    const ready = rep.aiContentReadiness(pages);
    const blocked = bots.filter((b) => b.status === 'blocked').length;
    // AISEO-129: live crawler-access probe. robots.txt says what SHOULD happen; this fetches the
    // home page as each AI crawler and records what ACTUALLY happens (WAF/CDN blocks included).
    // Owner-run POST only, stored as an audit probe on the latest crawl; $0.
    let probe = await latestProbe(crawl.id, 'ai-crawler-access');
    let probeFlash = null;
    if (input.run && req.query.action === 'ai-crawlers') {
      if (!isOwner(user)) probeFlash = 'Only the workspace owner can run the AI crawler test.';
      else {
        const fresh = await runAiCrawlerProbe({ baseUrl: `https://${project.domain}`, fetchImpl: auditDeps.fetchImpl });
        await saveProbe(crawl.id, 'ai-crawler-access', fresh, 0);
        probe = { result: fresh, cost: 0, fetchedAt: fresh.fetchedAt };
        probeFlash = `AI crawler test ran: ${fresh.summary.open} open, ${fresh.summary.accidentalBlocks.length} blocked at the server despite robots.txt allowing them${fresh.summary.accidentalBlocks.length ? ` (${fresh.summary.accidentalBlocks.join(', ')})` : ''}.`;
      }
    }
    const probeTables = [];
    if (probe?.result) {
      const pr = probe.result;
      probeTables.push({
        title: `Live crawler test — fetched as each bot (${new Date(pr.fetchedAt).toISOString().slice(0, 10)})`,
        columns: [{ key: 'agent', label: 'Bot' }, { key: 'robotsStatus', label: 'robots.txt says' }, { key: 'fetchClass', label: 'Live fetch' }, { key: 'httpStatus', label: 'HTTP', align: 'right' }, { key: 'verdict', label: 'Verdict', kind: 'chip' }, { key: 'fix', label: 'Fix draft (apply by hand)' }],
        rows: rows(pr.bots, (b) => ({ ...b, fetchClass: b.fetchClass || 'not fetched (robots token only)', httpStatus: b.httpStatus ?? '—', fix: b.fix || '—' })),
        note: pr.summary.accidentalBlocks.length
          ? `Accidental blocks found: ${pr.summary.accidentalBlocks.join(', ')} — robots.txt allows them, but the server/CDN stopped the live fetch. That is the block that hides a site from AI answers without anyone noticing. Fixes are drafts; nothing was changed on the site.`
          : 'No accidental blocks: every bot robots.txt allows also got the page live. Fixes are drafts; nothing was changed on the site.',
      });
    }
    return {
      kpis: [
        { label: 'AI bots allowed', value: `${bots.filter((b) => b.status === 'allowed').length} of ${bots.length}`, sub: `${blocked} blocked · ${bots.filter((b) => b.status === 'partial').length} partly restricted` },
        { label: 'Answer-ready pages', value: ready.share == null ? '—' : `${ready.share}%`, sub: `${ready.ready} of ${ready.eligible} indexable pages with 150+ words` },
        { label: 'robots.txt', value: crawl.robots_txt ? 'found' : 'missing', sub: 'read at the start of the crawl' },
        ...(probe?.result ? [{ label: 'Live test: blocked at server', value: String(probe.result.summary.accidentalBlocks.length), sub: probe.result.summary.accidentalBlocks.length ? probe.result.summary.accidentalBlocks.join(', ') : 'no accidental WAF/CDN blocks' }] : []),
      ],
      tables: [
        { title: 'Crawler access by AI bot', columns: [{ key: 'agent', label: 'Bot' }, { key: 'owner', label: 'Operator' }, { key: 'status', label: 'Status', kind: 'chip' }, { key: 'via', label: 'Decided by' }, { key: 'blocked', label: 'Blocked paths' }, { key: 'use', label: 'What it does' }], rows: rows(bots, (b) => ({ ...b, blocked: b.blocked.join(' ') || '—' })), note: 'Read from the robots.txt fetched at crawl start. A named rule beats the * rule. Google-Extended is a robots token only. Blocking a bot here does not remove pages already in an index.' },
        ...probeTables,
        { title: `Pages an answer engine cannot easily quote (${ready.notReady.length})`, columns: [{ key: 'url', label: 'URL' }, { key: 'gaps', label: 'Missing' }], rows: rows(ready.notReady.slice(0, 200), (r) => ({ url: r.url, gaps: r.gaps.join('; ') })), note: 'Heuristic, not a ranking signal: a page is ready when it has two or more H2 sections and either FAQ / article / how-to markup or a question heading.' },
      ],
      actions: isOwner(user) ? [{ label: probe ? 'Re-run AI crawler test' : 'Test AI crawler access (live)', href: `${base}&tab=ai&action=ai-crawlers&run=1`, method: 'post' }] : [],
      ...(probeFlash ? { flash: probeFlash } : {}),
      source: src,
      computed: 'AI bot access: parse robots.txt groups; the bot\'s own group wins, else the * group, else default allow. blocked = "Disallow: /" with no "Allow: /"; partial = other Disallow paths. Answer-ready share = ready / eligible where eligible = HTTP 2xx, not noindex, 150 or more words; ready = 2 or more H2 and (FAQPage / Article / HowTo / QAPage JSON-LD or a heading ending in "?"). Live crawler test (AISEO-129): one plain fetch of the home page per AI crawler user-agent + robots.txt; verdict combines the robots rule with the live response (403/401 = blocked at server, challenge page = challenged, 429 = rate-limited). No paid call was made.',
    };
  }

  if (key === 'budget') {
    const waste = rep.crawlBudgetWaste(pages);
    const inc = rep.incomingLinkHistogram(pages, links);
    const depth = rep.depthHistogram(pages);
    const sm = rep.sitemapDiff(parseJson(crawl.sitemap_urls, []), pages, { crawlCapped: pages.length >= cap });
    return {
      kpis: [
        { label: 'Crawl budget wasted', value: `${waste.share}%`, sub: `${waste.wasted} of ${waste.total} fetched URLs` },
        { label: 'In sitemap', value: sm.inSitemap, sub: `${sm.both} crawled` },
        { label: 'Sitemap URLs not crawled', value: sm.notCrawled.length, sub: sm.capped ? 'the page cap may explain some' : 'not reached by the crawl' },
        { label: 'Crawled, not in sitemap', value: sm.notInSitemap.length, sub: 'indexable pages missing from sitemap.xml' },
      ],
      charts: [
        { id: 'inc', type: 'bar', title: 'Pages by number of internal links pointing at them', labels: inc.rows.map((r) => r.label), datasets: [{ label: 'Pages', data: inc.rows.map((r) => r.pages) }], height: 80 },
        { id: 'dep', type: 'bar', title: 'Pages by click depth from the home page', labels: depth.map((r) => r.label), datasets: [{ label: 'Pages', data: depth.map((r) => r.pages) }], height: 80 },
      ],
      tables: [
        { title: 'Crawl budget waste', columns: [{ key: 'reason', label: 'Where budget goes' }, { key: 'pages', label: 'URLs', align: 'right' }, { key: 'share', label: 'Share of crawl', align: 'right', kind: 'pct' }, { key: 'example', label: 'Example' }], rows: waste.rows, note: 'Each URL is counted once, under the first reason that applies, top to bottom.' },
        { title: 'Incoming internal links', columns: [{ key: 'label', label: 'Links pointing here' }, { key: 'pages', label: 'Pages', align: 'right' }], rows: inc.rows },
        { title: `In sitemap.xml but not crawled (${sm.notCrawled.length})`, columns: [{ key: 'url', label: 'URL' }], rows: sm.notCrawled.slice(0, 300).map((url) => ({ url })), note: sm.capped ? `The crawl stopped at its ${cap}-page cap, so some of these were simply not reached.` : 'These are listed in the sitemap but no crawled page links to them and the crawl never fetched them.' },
        { title: `Crawled but not in sitemap.xml (${sm.notInSitemap.length})`, columns: [{ key: 'url', label: 'URL' }], rows: sm.notInSitemap.slice(0, 300).map((url) => ({ url })), note: sm.inSitemap ? 'Indexable 2xx pages the sitemap does not list.' : 'No sitemap URLs were stored for this crawl.' },
      ],
      source: src,
      computed: `Waste share = URLs that are redirects, errors, noindex, canonicalised elsewhere or parameter URLs / all URLs fetched. Incoming links = distinct internal pages linking to a crawled page (self-links ignored, fragments stripped, www and http/https treated as one). Depth = clicks from the start URL (sitemap-only URLs count as depth 1). Sitemap diff compares normalised URLs (case, trailing slash, scheme and www ignored). Sitemap URLs are the seed list of every crawl (${parseJson(crawl.sitemap_urls, []).length} stored). No paid call was made.`,
    };
  }

  if (key === 'progress') {
    const hist = await q('SELECT id, state, started_at, finished_at, pages_crawled, health_score FROM crawls WHERE project_id = ? ORDER BY id DESC LIMIT 30', [project.id]);
    const series = rep.progressSeries(hist);
    const bench = await benchmarkFor(crawl.health_score == null ? null : Number(crawl.health_score));
    const first = series[0];
    const last = series[series.length - 1];
    return {
      kpis: [
        { label: 'Latest health', value: last ? last.score : '—', sub: `crawl #${last?.id ?? '—'}` },
        { label: 'Change since first crawl', value: series.length > 1 ? `${last.score - first.score >= 0 ? '+' : ''}${rep.percentile([last.score - first.score], 50)}` : '—', sub: series.length > 1 ? `crawl #${first.id} to #${last.id}` : 'needs two crawls' },
        { label: 'Crawls', value: series.length, sub: 'scored crawls stored' },
        { label: 'Top 10% score', value: bench.ok ? bench.p90 : '—', sub: bench.ok ? `across ${bench.n} stored crawls` : bench.line },
      ],
      charts: series.length ? [{ id: 'prog', type: 'line', title: 'Health score per crawl', labels: series.map((s) => `#${s.id}`), datasets: [{ label: 'Health', data: series.map((s) => s.score) }], height: 80 }] : [],
      tables: [{ title: 'Crawls', columns: [{ key: 'id', label: 'Crawl', align: 'right' }, { key: 'at', label: 'Finished', kind: 'datetime' }, { key: 'score', label: 'Health', align: 'right' }, { key: 'pages', label: 'Pages', align: 'right' }], rows: series.slice().reverse().map((s) => ({ id: s.id, at: s.at, score: s.score, pages: s.pages })) }],
      benchmarkLine: bench.line,
      source: src,
      computed: `${HEALTH_SCORE_TEXT}\nBenchmark: 90th percentile (linear interpolation) of health_score over every finished crawl stored in RankHub; refused below 5 crawls.`,
    };
  }

  if (key === 'js') {
    const jsOn = projectSettings(project).audit_js_render === true; // lane S1: setting, default off
    const sample = pickSample(pages, Number(req.query.sample || 3), jsOn ? JS_CRAWL_MAX : JS_SAMPLE_MAX);
    const est = estimateJsImpactCost(sample.length);
    const stored = await latestProbe(crawl.id, 'js_impact');
    let result = stored?.result || null;
    let cost = stored?.cost ?? 0;
    let cached = true;
    let fetchedAt = stored?.fetchedAt || null;
    let flash;
    if (input.run && req.query.action === 'js' && jsOn) {
      // Larger JS-rendered check: a background job (many paid calls do not fit in one request). Owner/admin only, priced above.
      if (!canManageAudit(user)) flash = 'Only owners and admins can start a JavaScript-rendered check.';
      else {
        await enqueue('site_audit_js', { key: `js:${crawl.id}`, crawlId: crawl.id, projectId: project.id, urls: sample }, { workspaceId: ctx.workspace.id, dedupe: true });
        flash = `Queued a JavaScript-rendered check of ${sample.length} page(s)${priceText(ctx.req.auth, `, ceiling $${est}`)}. Refresh in a few minutes; findings are added to Issues.`;
      }
    } else if (input.run && req.query.action === 'js') {
      const run = await runJsImpact(dfs, sample);
      await saveProbe(crawl.id, 'js_impact', run, run.cost);
      result = run; cost = run.cost; cached = run.cached; fetchedAt = run.fetchedAt;
      flash = `JS Impact ran on ${sample.length} page(s)${priceText(ctx.req.auth, `, cost $${run.cost}`)}.`;
    }
    return {
      flash,
      kpis: [
        { label: 'Sample size', value: sample.length, sub: jsOn ? `up to ${JS_CRAWL_MAX} pages (JavaScript-rendered check is on)` : `up to ${JS_SAMPLE_MAX} pages; turn on the JavaScript-rendered check in Audit settings for up to ${JS_CRAWL_MAX}` },
        ...(showPrices(ctx.req?.auth) ? [{ label: 'Price to run (ceiling)', value: `$${est}`, sub: `${sample.length * 2} on_page/instant_pages calls, list price` }] : []),
        { label: 'Verdicts', value: result ? result.rows.map((r) => r.verdict).filter((v, i, a) => a.indexOf(v) === i).join(', ') : 'not run', sub: result ? 'from the last run' : 'nothing is fetched until you press Run' },
      ],
      tables: [
        { title: result ? 'JS Impact results' : 'Pages that would be rendered', columns: result ? [{ key: 'url', label: 'URL' }, { key: 'w0', label: 'Words without JS', align: 'right' }, { key: 'w1', label: 'Words with JS', align: 'right' }, { key: 'l0', label: 'Links without JS', align: 'right' }, { key: 'l1', label: 'Links with JS', align: 'right' }, { key: 'verdict', label: 'Verdict', kind: 'chip' }] : [{ key: 'url', label: 'URL' }], rows: result ? result.rows.map((r) => ({ url: r.url, w0: r.without.words, w1: r.withJs.words, l0: r.without.internalLinks, l1: r.withJs.internalLinks, verdict: r.verdict })) : sample.map((url) => ({ url })), note: result ? 'Words = visible text words; links = internal links found in the rendered HTML.' : 'The sample is the home page and the most content-rich shallow pages of the latest crawl.' },
      ],
      actions: sample.length ? [{ label: `Run JS Impact${priceText(ctx.req.auth, ` (about $${est})`)}`, href: `${base}&tab=js&action=js&sample=${sample.length}&run=1`, method: 'post' }] : [],
      source: { name: result ? 'DataForSEO on_page/instant_pages (JS off vs JS on)' : SRC, fetchedAt: fetchedAt || src.fetchedAt, cost, cached: !!cached },
      computed: 'Each sampled page is rendered twice through DataForSEO on_page/instant_pages, once with enable_javascript false and once true. Verdict: needs JavaScript when rendering adds 30% or more visible words (or takes a near-empty page to 150+ words); partly JavaScript at 10% or more words or 5+ extra internal links; otherwise same. The price shown is a ceiling from the list price; the real cost is logged after the run. Results are cached 7 days.',
    };
  }

  if (key === 'vitals') {
    const homeUrl = summary.home || `https://${project.domain}/`;
    if (!psiKey()) {
      return { state: 'needs', message: 'Core Web Vitals come from Google PageSpeed Insights, which needs a free API key.', needs: { what: 'PageSpeed Insights API key (free)', envVar: 'PSI_API_KEY', how: 'Create a key in the Google Cloud console (APIs & Services, PageSpeed Insights API) and set PSI_API_KEY in the app environment. Nothing is estimated in the meantime.' }, source: { name: 'Google PageSpeed Insights', cost: 0 }, computed: 'No call was made. Core Web Vitals (LCP, INP, CLS) are field data from Chrome users when Google has enough traffic for the URL, plus a lab run for diagnosis; RankHub does not synthesise either.' };
    }
    const stored = await latestProbe(crawl.id, 'psi');
    let result = stored?.result || null;
    let fetchedAt = stored?.fetchedAt || null;
    let flash;
    if (input.run && req.query.action === 'psi') {
      const out = {};
      for (const strategy of ['mobile', 'desktop']) out[strategy] = await runPsi(homeUrl, { strategy, fetchImpl: auditDeps.fetchImpl || fetch });
      result = { url: homeUrl, ...out };
      fetchedAt = new Date();
      await saveProbe(crawl.id, 'psi', result, 0);
      flash = 'PageSpeed Insights finished for mobile and desktop.';
    }
    const psiPages = await psiPagesBlock({ crawl, pages, req, input, project, workspace: ctx.workspace, base }); // lane S1: per-page Core Web Vitals, job-backed
    if (psiPages.flash) flash = flash ? `${flash} ${psiPages.flash}` : psiPages.flash;
    const fmtM = (m, unit = '') => (m && m.value != null ? `${m.value}${unit}${m.category ? ` (${m.category})` : ''}` : 'no field data');
    const tableRows = result ? ['mobile', 'desktop'].map((s) => ({ device: s, lcp: fmtM(result[s]?.lcp, ' ms'), inp: fmtM(result[s]?.inp, ' ms'), cls: fmtM(result[s]?.cls), labScore: result[s]?.lab?.score ?? '—', labLcp: result[s]?.lab?.lcpMs ?? '—', tbt: result[s]?.lab?.tbtMs ?? '—' })) : [];
    return {
      flash,
      kpis: result ? [{ label: 'Mobile LCP (field)', value: fmtM(result.mobile?.lcp, ' ms') }, { label: 'Mobile INP (field)', value: fmtM(result.mobile?.inp, ' ms') }, { label: 'Mobile CLS (field)', value: fmtM(result.mobile?.cls) }, { label: 'Lab performance (mobile)', value: result.mobile?.lab?.score ?? '—', sub: 'Lighthouse, 0-100' }] : [],
      tables: [{ title: `Core Web Vitals for ${homeUrl}`, columns: [{ key: 'device', label: 'Device' }, { key: 'lcp', label: 'LCP (field)' }, { key: 'inp', label: 'INP (field)' }, { key: 'cls', label: 'CLS (field)' }, { key: 'labScore', label: 'Lab score', align: 'right' }, { key: 'labLcp', label: 'Lab LCP ms', align: 'right' }, { key: 'tbt', label: 'Lab TBT ms', align: 'right' }], rows: tableRows, note: result ? 'Field data is what Google uses; "no field data" means the URL has too little Chrome traffic.' : 'Not fetched yet. The API is free; press Run.' }, ...psiPages.tables],
      actions: [{ label: 'Run PageSpeed Insights (free)', href: `${base}&tab=vitals&action=psi&run=1` }, ...psiPages.actions],
      source: { name: 'Google PageSpeed Insights API (home page)', fetchedAt: fetchedAt || src.fetchedAt, cost: 0, cached: !!stored && !(input.run && req.query.action === 'psi') },
      computed: 'PageSpeed Insights v5 runPagespeed for the home URL, strategy mobile and desktop. Field values are the 75th percentile of Chrome users over 28 days (LCP in ms, INP in ms, CLS unitless). Good means LCP 2500 ms or less, INP 200 ms or less, CLS 0.1 or less. Lab values are a single Lighthouse run. Free API, cost $0.',
    };
  }
  return null;
}

// Thematic report cards (the Thematic tab and the Overview strip).
async function thematicBlocks({ crawl, summary, pages, links, issues, prevCrawl }) {
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error).length;
  const themes = rep.themeScores({ issues: issues.map((i) => ({ ruleId: i.rule_id, url: i.url })), okPages: ok });
  const timing = rep.htmlTimingHistogram(pages);
  const inc = rep.incomingLinkHistogram(pages, links);
  const markup = rep.markupSummary(pages);
  const rdiff = rep.robotsDiff(prevCrawl?.robots_txt ?? null, crawl.robots_txt ?? null);
  const bench = await benchmarkFor(crawl.health_score == null ? null : Number(crawl.health_score));
  return { themes, timing, inc, markup, rdiff, bench, ok };
}

function thematicVm(tb, crawl, summary, prevCrawl, issues) {
  const { themes, timing, inc, markup, rdiff, bench } = tb;
  const label = Object.fromEntries(THEMES.map((t) => [t.key, t.label]));
  const failing = new Set(issues.map((i) => i.rule_id));
  const themeRows = themes.map((t) => ({ theme: t.label, score: t.score, rules: t.rules, failing: t.failing, issues: t.issues, ids: t.failingIds.join(', ') }));
  return {
    kpis: themes.map((t) => ({ label: t.label, value: t.score, sub: t.failing ? `${t.failing} failing · ${t.issues} issues` : 'all checks pass' })),
    charts: [
      { id: 'timing', type: 'bar', title: 'HTML response time (page load, ms buckets)', labels: timing.rows.map((r) => r.label), datasets: [{ label: 'Pages', data: timing.rows.map((r) => r.pages) }], height: 80, note: timing.n ? `Median ${timing.p50} ms, 95th percentile ${timing.p95} ms over ${timing.n} pages (HTML only, not images, scripts or rendering).` : undefined },
      { id: 'links', type: 'bar', title: 'Internal linking: pages by incoming internal links', labels: inc.rows.map((r) => r.label), datasets: [{ label: 'Pages', data: inc.rows.map((r) => r.pages) }], height: 80 },
    ],
    tables: [
      { title: 'Report cards', columns: [{ key: 'theme', label: 'Theme' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'rules', label: 'Checks', align: 'right' }, { key: 'failing', label: 'Failing', align: 'right' }, { key: 'issues', label: 'Issues', align: 'right' }, { key: 'ids', label: 'Failing rule ids (filter Issues with ?include=)' }], rows: themeRows },
      { title: 'HTTPS: certificate and HSTS', columns: [{ key: 'item', label: 'Check' }, { key: 'value', label: 'Result' }], rows: httpsRows(summary), note: 'One TLS handshake and one HEAD request per crawl, on the home host.' },
      { title: 'Markups: JSON-LD found', columns: [{ key: 'type', label: 'Type' }, { key: 'pages', label: 'Pages', align: 'right' }], rows: markup.types, note: `${markup.withMarkup} of ${markup.pages} pages carry JSON-LD, ${markup.without} carry none, ${markup.invalidBlocks} block(s) fail to parse. Types outside our schema.org list are flagged in Issues.` },
      { title: 'Robots.txt changes since the previous crawl', columns: [{ key: 'change', label: 'Change' }, { key: 'line', label: 'Line' }], rows: [...rdiff.removed.map((line) => ({ change: 'removed', line })), ...rdiff.added.map((line) => ({ change: 'added', line }))], note: rdiff.note || (rdiff.changed ? '' : 'No difference in directives (comments and blank lines ignored).') },
      { title: 'Every rule', columns: [{ key: 'theme', label: 'Theme' }, { key: 'rule', label: 'Rule' }, { key: 'id', label: 'Id' }, { key: 'severity', label: 'Severity', kind: 'chip' }, { key: 'result', label: 'Result', kind: 'chip' }, { key: 'issues', label: 'Issues', align: 'right' }], rows: RULES.map((r) => ({ theme: label[themeOf(r.id)], rule: r.title, id: r.id, severity: r.severity, result: failing.has(r.id) ? 'fail' : 'pass', issues: issues.filter((i) => i.rule_id === r.id).length })) },
    ],
    benchmarkLine: bench.line,
    cards: cardsFor(themes),
  };
}

registerTool('seo/site-audit', (() => {
  const base = getTool('seo/site-audit')?.handler;
  return async (ctx) => {
    const { input, req, project, user, workspace } = ctx;
    let flash;
    if (project && input.run && req.query.action === 'tick') {
      if (!isOwner(user)) flash = 'Only the workspace owner can run a crawl tick by hand.';
      else {
        const s = await tick({ budgetMs: 20000 });
        flash = `Ran one job tick: ${s.ran} job(s) advanced, ${s.done} finished, ${s.requeued} continue on the next tick${s.failed ? `, ${s.failed} failed` : ''}.`;
      }
    }
    if (project && input.run) {
      const extraFlash = await handleAuditAction({ project, workspace, user, req, input }); // lane S1: settings, share link, issue -> task
      if (extraFlash) flash = flash ? `${flash} ${extraFlash}` : extraFlash;
    }
    // AI-SEO Parity #4: drift baseline action (Set as baseline for the project home page).
    const ownerRun = req.method === 'POST' && user?.role === 'owner' && input.run;
    if (project && ownerRun && req.query.action === 'set-drift-baseline') {
      try {
        const { extractCitabilitySnapshot, saveDriftSnapshot } = await import('../seo/aiseo-deploy-drift.js');
        const homeUrl = `https://${project.domain}/`;
        const response = await safeFetch(homeUrl, { timeoutMs: 8000 });
        if (!response.ok) throw new Error('Home page unavailable');
        const html = await response.text();
        await saveDriftSnapshot({ workspaceId: workspace.id, projectId: project.id }, homeUrl, extractCitabilitySnapshot(homeUrl, html), { isBaseline: true });
        flash = flash ? `${flash} Drift baseline saved for ${homeUrl}.` : `Drift baseline saved for ${homeUrl}.`;
      } catch (e) { flash = `Could not save a drift baseline: ${e.message}`; }
    }
    const vm = await base(ctx);
    if (!vm) return vm;
    if (flash) vm.flash = flash;
    if (!project) return vm;
    if (!input.tab || input.tab === 'overview' || vm.state !== 'ok') vm.extra = { ...(vm.extra || {}), auditPanel: await auditPanel({ project, workspace, user, req }) };
    // AI-SEO Parity #4: agentic readiness (robots/llms) + citability drift vs. the saved baseline.
    if (vm.state === 'ok' && project.domain && ownerRun && req.query.action === 'check-readiness') {
      try {
        const fetchText = async (path) => { try { const r = await safeFetch(`https://${project.domain}${path}`, { timeoutMs: 4000 }); return r.ok ? await r.text() : ''; } catch { return ''; } };
        const [robotsTxt, llmsTxt] = await Promise.all([fetchText('/robots.txt'), fetchText('/llms.txt')]);
        const { auditRobotsForAiBots, auditLlmsTxt, generateLlmsTxtDraft } = await import('../seo/aiseo-agentic-readiness.js');
        vm.extra = { ...(vm.extra || {}), agentic_audit: { robots: auditRobotsForAiBots(robotsTxt), llms: auditLlmsTxt(llmsTxt), llmsDraft: llmsTxt ? null : generateLlmsTxtDraft({ businessName: project.name, domain: project.domain }) } };
        const { extractCitabilitySnapshot, getBaselineDriftSnapshot, diffCitabilitySnapshots } = await import('../seo/aiseo-deploy-drift.js');
        const scope = { workspaceId: workspace.id, projectId: project.id };
        const homeUrl = `https://${project.domain}/`;
        const baseline = await getBaselineDriftSnapshot(scope, homeUrl).catch(() => null);
        if (baseline) {
          const html = await fetchText('/');
          if (html) vm.extra = { ...vm.extra, drift_diff: diffCitabilitySnapshots(baseline, extractCitabilitySnapshot(homeUrl, html)) };
        }
      } catch { /* parity panels are additive */ }
    }
    vm.actions = vm.actions || [];
    const pbase = `/seo/site-audit?project=${project.id}`;
    if (user?.role === 'owner' && vm.state === 'ok' && project.domain) {
      vm.actions.push({ label: 'Check AI readiness (live)', href: `${pbase}&action=check-readiness&run=1`, method: 'post' });
    }
    if (isOwner(user)) vm.actions.push({ label: 'Crawl now', href: `${pbase}&action=tick&run=1`, method: 'post' }); // BUG-062: a form POST, never a GET side effect
    vm.actions = vm.actions.map((a) => (a.label === 'Start a new crawl' ? { ...a, label: 'Rerun' } : a));
    if (vm.extra) vm.extra.startLabel = 'Rerun';
    if (!vm.tabs || vm.state !== 'ok') return vm;

    const crawl = await one('SELECT * FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]);
    if (!crawl) return vm;
    const prevCrawl = await one('SELECT * FROM crawls WHERE project_id = ? AND state = "done" AND id < ? ORDER BY id DESC LIMIT 1', [project.id, crawl.id]);
    const loaded = await loadCrawl(crawl.id);
    const { pages, links, summary } = loaded;
    const issues = await q('SELECT rule_id, severity, url, detail FROM crawl_issues WHERE crawl_id = ? ORDER BY FIELD(severity, "error", "warning", "notice"), rule_id, url', [crawl.id]);

    // Semrush Site Audit /page/{pageId} parity: a page field (page=<url>, here or via the API)
    // returns that page's own detail — its crawl row plus every issue recorded on its URL —
    // ahead of the tab tables below. Stored crawl data only, $0.
    const pd = input.page ? rep.pageDetail(pages, issues, input.page) : null;

    vm.tabs = [...vm.tabs.map((t) => (t.key === 'thematic' ? { ...t, label: 'Thematic reports' } : t)), ...NEW_TABS];
    vm.moreTabs = R13_AUDIT_TABS; // r13-links
    const t = input.tab;

    // Deep tabs.
    if (NEW_KEYS.includes(t)) {
      const deep = await buildDeepTab({ key: t, crawl, summary, pages, links, issues, prevCrawl, ctx });
      const extra = { ...(vm.extra || {}), ...(deep.extra || {}), showGroups: false, benchmarkLine: deep.benchmarkLine }; // r13-links: deep.extra (filter builder)
      return { ...vm, ...deep, flash: deep.flash || vm.flash, tabs: vm.tabs, verdict: vm.verdict, view: 'site-audit', extra, actions: [...(deep.actions || []), ...vm.actions.filter((a) => !/^Run /.test(a.label))], state: deep.state || 'ok' };
    }
    if (t === 'compare' && prevCrawl) {
      const prevLoaded = await loadCrawl(prevCrawl.id);
      const pd = diffPages(prevLoaded.pages, pages);
      vm.tables = [...(vm.tables || []),
        { title: `Pages that changed since crawl #${prevCrawl.id} (${pd.counts.changed})`, columns: [{ key: 'url', label: 'Page' }, { key: 'what', label: 'What changed' }, { key: 'detail', label: 'Before -> after' }], rows: pd.changed, note: `${pd.counts.textChanged} page(s) have different main text. ${pd.counts.added} page(s) are new in this crawl and ${pd.counts.removed} were not reached this time. Compared fields: status, redirect target, title, meta description, H1, canonical, index/noindex, word count (15% or 30 words) and a hash of the main text.` },
        ...(pd.added.length ? [{ title: `New pages (${pd.counts.added})`, columns: [{ key: 'url', label: 'Page' }], rows: pd.added.map((url) => ({ url })) }] : []),
        ...(pd.removed.length ? [{ title: `Pages not reached this time (${pd.counts.removed})`, columns: [{ key: 'url', label: 'Page' }], rows: pd.removed.map((url) => ({ url })), note: 'Removed, or beyond the page cap or no longer linked.' }] : [])];
    }
    if (t === 'thematic') {
      const tb = await thematicBlocks({ crawl, summary, pages, links, issues, prevCrawl });
      const tv = thematicVm(tb, crawl, summary, prevCrawl, issues);
      return { ...vm, ...tv, extra: { ...(vm.extra || {}), showGroups: false, cards: tv.cards, benchmarkLine: tv.benchmarkLine }, source: { name: SRC, fetchedAt: crawl.finished_at, cost: 0 }, computed: `${HEALTH_SCORE_TEXT}\nTheme score = the same formula over that theme's rules only. HTML response time is the full HTML download time of each 2xx page. Every rule belongs to exactly one theme (RULE_THEME). Top-10% benchmark = 90th percentile of every finished crawl stored in RankHub, refused below 5 crawls. No paid call was made.` };
    }

    // Overview / Issues: sentences, how-to-fix, new badge, cards strip, benchmark.
    if (vm.extra?.groups) {
      let newBy = null;
      if (prevCrawl) {
        const prevIssues = (await q('SELECT rule_id, severity, url, detail FROM crawl_issues WHERE crawl_id = ?', [prevCrawl.id])).map((i) => ({ ...i, ruleId: i.rule_id }));
        const d = diffIssues(prevIssues, issues.map((i) => ({ ...i, ruleId: i.rule_id })));
        newBy = new Map();
        for (const i of d.added) newBy.set(i.ruleId, (newBy.get(i.ruleId) || 0) + 1);
      }
      const taskBy = await taskBadges(workspace.id, project.id);
      vm.extra.canTask = canManageAudit(user) && (!req.apps || req.apps.has('crm'));
      vm.extra.canHook = canManageAudit(user) && (await activeWebhookCount(workspace.id, project.id)) > 0; // lane S5: "Send to webhook" on an issue
      for (const list of Object.values(vm.extra.groups)) for (const g of list) {
        g.taskId = taskBy.get(g.id) || null;
        g.sentence = issueSentence(g.id, g.count);
        g.how = howToFix(g.id);
        g.newCount = newBy ? newBy.get(g.id) || 0 : null;
        g.theme = themeOf(g.id);
      }
      vm.extra.previousCrawlId = prevCrawl?.id ?? null;
    }
    if (!t || t === 'overview') {
      const tb = await thematicBlocks({ crawl, summary, pages, links, issues, prevCrawl });
      vm.extra = { ...(vm.extra || {}), cards: cardsFor(tb.themes), benchmarkLine: tb.bench.line };
    }
    if (pd) {
      const p = pd.page || {};
      const facts = [
        ...(p.status != null ? [{ field: 'Status', value: String(p.status) }] : []),
        ...(p.title ? [{ field: 'Title', value: p.title }] : []),
        ...(p.h1 ? [{ field: 'H1', value: p.h1 }] : []),
        ...(p.wordCount != null ? [{ field: 'Words', value: String(p.wordCount) }] : []),
        ...(p.depth != null ? [{ field: 'Click depth', value: String(p.depth) }] : []),
        ...(p.ttfbMs != null ? [{ field: 'TTFB', value: `${p.ttfbMs} ms` }] : []),
        ...(p.canonical ? [{ field: 'Canonical', value: p.canonical }] : []),
        { field: 'Indexing', value: p.noindex ? 'noindex' : 'indexable' },
      ];
      vm.tables = [
        { title: `Page detail — ${pd.url}`, columns: [{ key: 'field', label: 'Field' }, { key: 'value', label: 'Value' }], rows: facts, note: `From crawl #${crawl.id}: ${pd.counts.error} error(s), ${pd.counts.warning} warning(s), ${pd.counts.notice} notice(s) recorded on this URL.` },
        ...(pd.issues.length ? [{ title: `Issues on this page (${pd.issues.length})`, columns: [{ key: 'severity', label: 'Severity', kind: 'chip' }, { key: 'rule_id', label: 'Rule' }, { key: 'detail', label: 'Detail' }], rows: pd.issues }] : []),
        ...(vm.tables || []),
      ];
    } else if (input.page) {
      vm.flash = [vm.flash, `No page ${input.page} in crawl #${crawl.id}; the page detail needs a crawled URL.`].filter(Boolean).join(' ');
    }
    return vm;
  };
})());
