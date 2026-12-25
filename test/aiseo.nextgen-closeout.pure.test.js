// test/aiseo.nextgen-closeout.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyFanoutFamily,
  matchOwnedPageForSubQuery,
  buildFanoutCoverageReport,
} from '../src/seo/aiseo-query-fanout.js';
import {
  auditRobotsForAiBots,
  auditLlmsTxt,
  generateLlmsTxtDraft,
} from '../src/seo/aiseo-agentic-readiness.js';
import {
  extractCitabilitySnapshot,
  diffCitabilitySnapshots,
} from '../src/seo/aiseo-deploy-drift.js';
import {
  classifyAiBotUserAgent,
  buildAiBotFunnel,
} from '../src/seo/aiseo-bot-rollup.js';
import {
  MISSING_PLAYBOOK_ENTRIES,
  repairPlaybookCatalog,
} from '../src/seo/aiseo-playbook-repair.js';

test('query fan-out: classifies 6 families and maps owned page coverage without inventing queries', () => {
  assert.equal(classifyFanoutFamily('TPO vs EPDM flat roof repair'), 'comparative');
  assert.equal(classifyFanoutFamily('commercial roof repair Lexington KY', { areas: ['Lexington'] }), 'local_personalized');
  assert.equal(classifyFanoutFamily('Acme Roofing reviews', { brandName: 'Acme Roofing' }), 'entity_expansion');
  assert.equal(classifyFanoutFamily('how much does commercial roof leak repair cost'), 'implicit');

  const pages = [
    { url: 'https://acmeroofing.example/tpo-roof-repair/', title: 'TPO Roof Repair in Lexington KY', h1: 'Commercial TPO Roof Repair' },
  ];
  const hit = matchOwnedPageForSubQuery('commercial tpo roof repair Lexington', pages);
  assert.equal(hit.covered, true);
  assert.equal(hit.matched_url, 'https://acmeroofing.example/tpo-roof-repair/');

  const miss = matchOwnedPageForSubQuery('EPDM membrane seam warranty cost', pages);
  assert.equal(miss.covered, false);

  const report = buildFanoutCoverageReport([
    { sub_query: 'commercial tpo roof repair Lexington', engine: 'chatgpt' },
    { sub_query: 'EPDM membrane seam warranty cost', engine: 'perplexity' },
  ], pages, { areas: ['Lexington'] });
  assert.equal(report.total_sub_queries, 2);
  assert.equal(report.covered_count, 1);
  assert.equal(report.uncovered_count, 1);
});

test('agentic readiness: flags blocked search/citation bots, validates and generates stored-facts llms.txt', () => {
  const robots = `
User-agent: OAI-SearchBot
Disallow: /

User-agent: GPTBot
Disallow: /
`;
  const res = auditRobotsForAiBots(robots);
  assert.equal(res.search_bots_ready, false);
  assert.equal(res.critical_blocks.length, 1);
  assert.equal(res.critical_blocks[0].token, 'OAI-SearchBot');
  // Blocking GPTBot (training) is optional, not critical
  assert.equal(res.bots.find((b) => b.token === 'GPTBot').severity, 'ok');

  const draft = generateLlmsTxtDraft({
    businessName: 'Acme Roofing',
    domain: 'acmeroofing.example',
    summary: 'Commercial and residential roof repair serving Central and Eastern Kentucky.',
    services: ['Commercial Roof Repair', 'TPO Roof Repair'],
    areas: ['Lexington', 'Richmond', 'Beattyville'],
    pages: [{ title: 'Commercial Roof Repair', url: 'https://acmeroofing.example/' }],
  });
  assert.equal(draft.unfinished, false);
  const check = auditLlmsTxt(draft.draft);
  assert.equal(check.valid, true);
  assert.equal(check.link_count, 1);
});

test('deploy drift monitor: detects noindex, dropped schema, and collapsed opening answers', () => {
  const goodHtml = `
    <html><head>
      <title>Commercial Roof Repair Lexington KY</title>
      <link rel="canonical" href="https://acmeroofing.example/">
      <meta name="author" content="Workspace Owner">
      <script type="application/ld+json">{"@type":"RoofingContractor","dateModified":"2026-12-01","speakable":{"@type":"SpeakableSpecification"}}</script>
    </head><body>
      <h1>Commercial Roof Repair</h1>
      <p>${'word '.repeat(48)}</p>
      <p>${'extra '.repeat(50)}</p>
    </body></html>
  `;
  const brokenHtml = `
    <html><head>
      <title>Commercial Roof Repair Lexington KY</title>
      <meta name="robots" content="noindex, nofollow">
    </head><body>
      <p>Short text only.</p>
    </body></html>
  `;
  const base = extractCitabilitySnapshot('https://acmeroofing.example/', goodHtml);
  const curr = extractCitabilitySnapshot('https://acmeroofing.example/', brokenHtml);
  const diff = diffCitabilitySnapshots(base, curr);

  assert.equal(diff.ok, false);
  const rules = diff.regressions.map((r) => r.rule);
  assert.ok(rules.includes('noindex_added'));
  assert.ok(rules.includes('h1_dropped'));
  assert.ok(rules.includes('schema_dropped'));
  assert.ok(rules.includes('ssr_words_collapsed'));
  assert.ok(rules.includes('opening_answer_shrunk'));
});

test('bot rollup: separates search/citation, user_browse, and training hits and spots crawled-never-cited pages', () => {
  assert.equal(classifyAiBotUserAgent('Mozilla/5.0 OAI-SearchBot/1.0').bot_class, 'search_citation');
  assert.equal(classifyAiBotUserAgent('ChatGPT-User/1.0').bot_class, 'user_browse');
  assert.equal(classifyAiBotUserAgent('GPTBot/1.2').bot_class, 'training');

  const funnel = buildAiBotFunnel([
    { ua: 'OAI-SearchBot/1.0', path: '/tpo-roof-repair/', hits: 12 },
    { ua: 'PerplexityBot/1.0', path: '/flat-roof-leaks/', hits: 8 },
    { ua: 'GPTBot/1.0', path: '/tpo-roof-repair/', hits: 5 },
  ], ['https://acmeroofing.example/tpo-roof-repair/']);

  assert.equal(funnel.by_class.search_citation, 20);
  assert.equal(funnel.by_class.training, 5);
  assert.equal(funnel.crawled_never_cited.length, 1);
  assert.equal(funnel.crawled_never_cited[0].path, '/flat-roof-leaks/');
});

test('playbook repair: adds all 9 missing tools and backfills missing cost_note entries idempotently', () => {
  const existing = [{ key: 'seo/research-desk', toolkit: 'seo', slug: 'research-desk', title: 'Research Desk' }];
  const r1 = repairPlaybookCatalog(existing);
  assert.equal(r1.added, MISSING_PLAYBOOK_ENTRIES.length);
  assert.equal(r1.patchedCostNotes, 1);
  assert.ok(r1.entries.every((e) => typeof e.cost_note === 'string' && e.cost_note.length > 0));

  const r2 = repairPlaybookCatalog(r1.entries);
  assert.equal(r2.added, 0);
  assert.equal(r2.patchedCostNotes, 0);
});
