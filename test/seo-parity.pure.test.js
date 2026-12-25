import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractFullSerpRows,
  computeCompetitorCurves,
  computeDualVisibility,
  discoverCompetitors,
  reconcileIssueState,
  computeIssueAgeDays,
  evaluateWorkOutcome,
  buildWorkItemFromIssue,
  buildWorkItemFromGap,
  buildWeeklyInsightFacts,
  renderWeeklyInsightText,
  generateAutoPageKeywordPairs,
  matchGapsToClosestPage,
  buildPagePlanFromClusters,
  scoreSearchOpportunities,
  validatePublicUrl,
  diffChangedUrls,
  submitIndexNow,
  detectHeadingLevelSkips,
  CrawlThrottle,
  evaluateGa4MeasurementHealth,
  countBrandMentions,
  computeCrossBrandShareOfVoice,
  createEmptyProjectContext,
  applyContextPatch,
} from '../src/engines/seo-parity/index.js';

test('M5: extractFullSerpRows keeps depth > 10, pack, and AI citations + retroactive curves & discovery', () => {
  const raw = [
    { type: 'organic', rank_group: 1, domain: 'www.rival-a.com', url: 'https://www.rival-a.com/roof' },
    { type: 'organic', rank_group: 14, domain: 'acmeroofing.example', url: 'https://acmeroofing.example/lexington' },
    { type: 'organic', rank_group: 28, domain: 'rival-b.com', url: 'https://rival-b.com/repair' },
    { type: 'local_pack', items: [{ rank_group: 2, domain: 'acmeroofing.example', title: 'Acme Roofing' }] },
    { type: 'ai_overview', references: [{ domain: 'acmeroofing.example', url: 'https://acmeroofing.example/lexington' }] },
  ];

  const extracted = extractFullSerpRows(raw, 100);
  assert.equal(extracted.organic.length, 3);
  assert.equal(extracted.depthStored, 28);
  assert.equal(extracted.localPack[0].slot, 2);
  assert.equal(extracted.aiCitations[0].domain, 'acmeroofing.example');

  const runs = [{ date: '2026-12-05', keyword: 'roof repair lexington ky', serp_rows: extracted }];
  const curves = computeCompetitorCurves(runs, 'acmeroofing.example');
  assert.equal(curves.length, 1);
  assert.equal(curves[0].avgOrganicPosition, 14);
  assert.ok(curves[0].packInclusiveVisibilityPct > curves[0].organicVisibilityPct);

  const rivals = discoverCompetitors(runs, { excludeDomain: 'acmeroofing.example', maxRank: 100 });
  assert.equal(rivals.length, 2);
  assert.equal(rivals[1].domain, 'rival-b.com');
  assert.equal(rivals[1].bestRank, 28);
});

test('M5: computeDualVisibility handles unranked keywords and coverage % honestly', () => {
  const kpis = computeDualVisibility([
    { organicRank: 1, packSlot: null },
    { organicRank: null, packSlot: 2 },
  ]);
  assert.equal(kpis.coveragePct, 50);
  assert.equal(kpis.avgOrganicPosition, 1);
  assert.equal(kpis.organicVisibilityPct, 50);
  assert.ok(kpis.packInclusiveVisibilityPct > 50);
});

test('M2: reconcileIssueState handles open -> fixed -> regressed and muted states + task actions', () => {
  const run1 = reconcileIssueState(
    [],
    [
      { rule_id: 'invalid_schema', url_key: '/lexington', severity: 'error' },
      { rule_id: 'low_text', url_key: '/about', severity: 'warning' },
    ],
    { crawlId: 10, crawledAt: '2026-12-01T00:00:00Z' }
  );
  assert.equal(run1.counts.opened, 2);
  assert.equal(run1.tasksToCreate.length, 1);
  assert.equal(run1.tasksToCreate[0].rule_id, 'invalid_schema');

  // Attach task_id and mute /about
  const stateAfter1 = run1.nextStates.map((s) =>
    s.rule_id === 'invalid_schema' ? { ...s, task_id: 99 } : { ...s, status: 'muted', muted_reason: 'accepted' }
  );

  // Crawl 11: invalid_schema fixed
  const run2 = reconcileIssueState(stateAfter1, [{ rule_id: 'low_text', url_key: '/about', severity: 'warning' }], {
    crawlId: 11,
    crawledAt: '2026-12-03T00:00:00Z',
  });
  assert.equal(run2.counts.fixed, 1);
  assert.equal(run2.counts.muted, 1);
  assert.equal(run2.tasksToClose[0].task_id, 99);

  // Crawl 12: invalid_schema regresses
  const run3 = reconcileIssueState(
    run2.nextStates,
    [{ rule_id: 'invalid_schema', url_key: '/lexington', severity: 'error' }],
    { crawlId: 12, crawledAt: '2026-12-05T00:00:00Z' }
  );
  assert.equal(run3.counts.regressed, 1);
  assert.equal(run3.tasksToReopen[0].task_id, 99);
  assert.equal(computeIssueAgeDays('2026-12-01T00:00:00Z', '2026-12-05T00:00:00Z'), 4);
});

test('M3: work outcome evaluation detects moved, worse, no_change, and pending', () => {
  const issueItem = buildWorkItemFromIssue({ rule_id: 'invalid_schema', url_key: '/lexington' }, { baselineErrors: 93, checkAfterDays: 7, now: '2026-12-01T00:00:00Z' });
  const early = evaluateWorkOutcome(issueItem, 0, { now: '2026-12-03T00:00:00Z' });
  assert.equal(early.ready, false);
  assert.equal(early.verdict, 'pending');

  const done = evaluateWorkOutcome(issueItem, 0, { now: '2026-12-10T00:00:00Z' });
  assert.equal(done.ready, true);
  assert.equal(done.verdict, 'moved');

  const gapItem = buildWorkItemFromGap({ keyword: 'metal roof lexington', current_position: 18, action_kind: 'improve' }, { checkAfterDays: 14, now: '2026-12-01T00:00:00Z' });
  const worse = evaluateWorkOutcome(gapItem, 25, { now: '2026-12-20T00:00:00Z' });
  assert.equal(worse.verdict, 'worse');
});

test('M13: weekly timeline facts and renderer ground explanations in nearby events', () => {
  const facts = buildWeeklyInsightFacts({
    weekStart: '2026-12-05',
    rankMovers: [
      { keyword: 'roof repair lexington', prev_rank: 14, curr_rank: 7, delta: -7 },
      { keyword: 'commercial roofing ky', prev_rank: 5, curr_rank: 9, delta: 4 },
    ],
    events: [
      { event_at: '2026-12-03T12:00:00Z', kind: 'crawl', summary: 'Fixed 93 schema errors' },
      { event_at: '2026-11-01T12:00:00Z', kind: 'link', summary: 'Old link event outside window' },
    ],
    windowDays: 7,
  });

  assert.equal(facts.counters.improved, 1);
  assert.equal(facts.counters.declined, 1);
  assert.equal(facts.nearby_events.length, 1);
  const text = renderWeeklyInsightText(facts);
  assert.match(text, /roof repair lexington/);
  assert.match(text, /Fixed 93 schema errors/);
});

test('M7 & M4: auto page-keyword pairs attach crawl issues, and page plan maps clusters to crawled URLs', () => {
  const pairs = generateAutoPageKeywordPairs({
    trackedKeywords: [{ url: '/lexington-roofing', keyword: 'roof repair lexington', position: 8 }],
    gscRows: [{ url: '/lexington-roofing', query: 'roof repair lexington', impressions: 600, ctr: 0.015, position: 8 }],
    openCrawlIssues: [{ url_key: '/lexington-roofing', rule_id: 'dup_h1_title', severity: 'warning' }],
  });
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].source, 'rank_and_gsc');
  assert.equal(pairs[0].open_crawl_issues.length, 1);

  const pages = [{ url: '/commercial-tpo-roofing', title: 'Commercial TPO Roofing Lexington KY', h1: 'TPO Roof Repair' }];
  const matches = matchGapsToClosestPage(['commercial tpo roofing', 'slate roof historic home'], pages);
  assert.equal(matches[0].action_kind, 'improve');
  assert.equal(matches[0].closest_url, '/commercial-tpo-roofing');
  assert.equal(matches[1].action_kind, 'create');

  const plan = buildPagePlanFromClusters([{ primary_keyword: 'commercial tpo roofing', keywords: ['commercial tpo roofing', 'tpo roof repair'] }], pages);
  assert.equal(plan[0].action_kind, 'improve');
});

test('open-seo: Search Opportunities scores pages 0-100 using GSC + GA4 normalized paths', () => {
  const ranked = scoreSearchOpportunities(
    [
      { page: 'https://acmeroofing.example/roof-repair/', impressions: 2000, clicks: 40, position: 6 },
      { page: 'https://acmeroofing.example/about', impressions: 80, clicks: 2, position: 19 },
    ],
    [
      { pagePath: '/roof-repair', sessions: 100, keyEvents: 12, engagementRate: 0.7 },
      { pagePath: '/about/', sessions: 20, keyEvents: 0, engagementRate: 0.3 },
    ]
  );
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].path, '/roof-repair');
  assert.equal(ranked[0].opportunityScore, 100);
  assert.equal(ranked[1].opportunityScore, 0);
});

test('open-seo: IndexNow blocks private SSRF hosts, diffs changed URLs, and falls back across engines', async () => {
  assert.equal(validatePublicUrl('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validatePublicUrl('http://127.0.0.1:3000/admin').ok, false);
  assert.equal(validatePublicUrl('https://acmeroofing.example/lexington').ok, true);

  const ledger = new Map([['https://acmeroofing.example/old', 'hash-same']]);
  const { changed, rejected } = diffChangedUrls(
    [
      { url: 'https://acmeroofing.example/old', contentHash: 'hash-same' },
      { url: 'https://acmeroofing.example/new', contentHash: 'hash-new' },
      { url: 'http://localhost/internal', contentHash: 'x' },
    ],
    ledger
  );
  assert.equal(changed.length, 1);
  assert.equal(rejected.length, 1);

  let callCount = 0;
  const stubFetch = async () => {
    callCount += 1;
    return { status: callCount === 1 ? 500 : 202 };
  };
  const res = await submitIndexNow({
    host: 'acmeroofing.example',
    key: 'abc123key',
    urlList: ['https://acmeroofing.example/new'],
    fetchImpl: stubFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.engine, 'yandex');
  assert.equal(res.submitted, 1);
});

test('open-seo: heading skip detector, HTTP 429 throttle circuit breaker, and GA4 health check', () => {
  const skip = detectHeadingLevelSkips('<h1>Title</h1><h3>Skipped H2</h3>');
  assert.equal(skip.hasSkip, true);
  assert.equal(skip.skips[0].from, 'h1');
  assert.equal(skip.skips[0].to, 'h3');

  const throttle = new CrawlThrottle({ maxConsecutiveRefusals: 3, maxCooldownMs: 60000 });
  assert.equal(throttle.recordResponse(429, '10').action, 'pause_and_retry');
  assert.equal(throttle.recordResponse(429, '10').action, 'pause_and_retry');
  assert.equal(throttle.recordResponse(429, '10').action, 'stop_crawl');

  const broken = evaluateGa4MeasurementHealth({ sessions28d: 120, keyEvents: [{ name: 'page_view', count: 120 }] });
  assert.equal(broken.status, 'warning');
  assert.equal(broken.findings[0].code, 'no_lead_events_firing');
});

test('open-seo: AI Share of Voice strips URLs/emails and computes leaderboard + project context patches', () => {
  const mentions = countBrandMentions(
    'Visit https://acmeroofing.example or email Acme Roofing@example.com. Acme Roofing is top rated.',
    ['Acme Roofing']
  );
  assert.equal(mentions, 1);

  const sov = computeCrossBrandShareOfVoice(
    [
      { prompt: 'best roofer lexington', responseText: 'Acme Roofing and Rival Roof Co are popular.', citedDomains: ['acmeroofing.example'] },
    ],
    [
      { brand: 'Acme Roofing', domain: 'acmeroofing.example' },
      { brand: 'Rival Roof Co', domain: 'rivalroof.com' },
    ]
  );
  assert.equal(sov.leaderboard[0].brand, 'Acme Roofing');
  assert.equal(sov.leaderboard[0].shareOfVoicePct, 50);
  assert.equal(sov.leaderboard[0].citedCount, 1);

  const ctx = applyContextPatch(createEmptyProjectContext(), [
    { op: 'set', field: 'positioning', value: 'Commercial & residential roofing in Central KY' },
    { op: 'add', field: 'brand_rules', value: 'Never say Licensed; use Insured' },
  ]);
  assert.equal(ctx.version, 2);
  assert.equal(ctx.context.brand_rules.length, 1);
});

import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runSeoAuditAndFixPack, writeReportBundle } from '../src/engines/seo-parity/report-runner.js';
import { registerSeoFixPackRoutes, SEO_FIX_PACK_MCP_TOOLS } from '../src/routes/seo-fix-pack.js';

test('Fix-Pack Runner: produces 4 MD/JSON reports + gated 05-agent-deploy-manifest.json and writes 9 files', async () => {
  const bundle = runSeoAuditAndFixPack(
    {
      crawlId: 20,
      weekStart: '2026-12-05',
      project: { id: 2, name: 'Test Project', domain: 'example-roof.com' },
      projectContext: { context: { brand_rules: ['Use Insured, never Licensed'] } },
      currentCrawlIssues: [{ rule_id: 'invalid_schema', url_key: '/services', severity: 'error' }],
      gscPages: [{ page: 'https://example-roof.com/services', impressions: 1000, clicks: 20, position: 8 }],
      ga4Pages: [{ pagePath: '/services', sessions: 50, keyEvents: 4, engagementRate: 0.6 }],
      trackedKeywords: [{ url: '/services', keyword: 'roof repair', position: 8 }],
      crawledPages: [{ url: '/services', title: 'Roof Repair', h1: 'Roof Repair' }],
      keywordClusters: [{ primary_keyword: 'roof repair', keywords: ['roof repair'] }],
      ga4HealthInput: { sessions28d: 0, keyEvents: [] },
      publishedUrls: [{ url: 'https://example-roof.com/services', lastmod: '2026-12-05' }],
    },
    { now: '2026-12-05T12:00:00Z' }
  );

  assert.equal(Object.keys(bundle.markdown).length, 4);
  assert.equal(Object.keys(bundle.json).length, 5);
  assert.ok(bundle.manifest.action_count >= 3);
  assert.equal(bundle.manifest.brand_compliance_rails[0], 'Use Insured, never Licensed');
  assert.ok(bundle.manifest.actions.some((a) => a.gate_tier === 'auto_stage_pr'));
  assert.ok(bundle.manifest.actions.some((a) => a.gate_tier === 'requires_owner_approval'));

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'rh-fixpack-'));
  try {
    const written = await writeReportBundle(bundle, tmpDir);
    assert.equal(written.length, 9);
    const files = await readdir(tmpDir);
    assert.ok(files.includes('05-agent-deploy-manifest.json'));
    assert.ok(files.includes('01-executive-summary.md'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('Fastify Routes & MCP Tools: registers 3 routes and 3 MCP tools with tenant scope check', async () => {
  assert.equal(SEO_FIX_PACK_MCP_TOOLS.length, 3);
  const routes = {};
  const fakeFastify = {
    post: (url, handler) => { routes[`POST ${url}`] = handler; },
    get: (url, handler) => { routes[`GET ${url}`] = handler; },
  };
  let saved = null;
  registerSeoFixPackRoutes(fakeFastify, {
    loadProjectSnapshot: async () => ({
      project: { id: 2, name: 'CRR', domain: 'acmeroofing.example' },
      currentCrawlIssues: [{ rule_id: 'dup_h1', url_key: '/roof', severity: 'warning' }],
    }),
    saveBundle: async (_scope, bundle) => { saved = bundle; },
    getLatestBundle: async () => saved,
  });

  const reply = {
    statusCode: 200,
    payload: null,
    code(c) { this.statusCode = c; return this; },
    send(p) { this.payload = p; return this; },
  };

  await routes['POST /api/seo/fix-pack/run'](
    { scope: { workspaceId: 1, projectId: 2 }, body: { persist: true } },
    reply
  );
  assert.equal(reply.statusCode, 200);
  assert.equal(reply.payload.ok, true);
  assert.ok(saved !== null);
});
