// Unified optimizer + citations (2026-11-30): catalog integrity, citation-gap actions, GBP/backlink
// normalization, and the merged queue. Pure: no DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { CITATION_SOURCES, citationActions, citationSource } = await import('../src/seo/citations.js');
const { mergeQueues, backlinkActions, normalizeGbpItems, summarizeQueue, GBP_POINT_GAIN } = await import('../src/seo/unified-optimizer.js');
const { napCheck, DIRECTORIES } = await import('../src/tools/local.js');

test('catalog: ~80 sources, unique domains, https signup URLs, valid enums', () => {
  assert.ok(CITATION_SOURCES.length >= 78, `expected ~80 sources, got ${CITATION_SOURCES.length}`);
  const domains = new Set(CITATION_SOURCES.map((s) => s.domain));
  assert.equal(domains.size, CITATION_SOURCES.length, 'domains unique');
  for (const s of CITATION_SOURCES) {
    assert.match(s.signup, /^https:\/\//, `${s.domain} signup must be https`);
    assert.ok([1, 2, 3].includes(s.tier), `${s.domain} tier`);
    assert.ok(['free', 'freemium', 'paid'].includes(s.cost), `${s.domain} cost`);
    assert.ok(['required', 'hideable', 'none'].includes(s.address), `${s.domain} address`);
    assert.ok(['serp', 'manual'].includes(s.checkVia), `${s.domain} checkVia`);
  }
  // the anchors a local business cannot skip
  for (const d of ['google.com', 'bingplaces.com', 'apple.com', 'yelp.com', 'bbb.org', 'angi.com', 'thumbtack.com', 'houzz.com', 'nextdoor.com', 'facebook.com', 'mapquest.com']) {
    assert.ok(citationSource(d), `${d} present`);
    assert.equal(citationSource(d).tier, 1, `${d} is tier 1`);
  }
  assert.equal(DIRECTORIES.length, CITATION_SOURCES.length, 'Listings tool reads the same catalog');
});

test('napCheck: manual-check sources are never SERP-judged; serp sources still match', () => {
  const biz = { name: 'Acme Roofing', phone: '+1 555-010-0100', address: '' };
  const { rows, summary } = napCheck([], biz);
  const google = rows.find((r) => r.domain === 'google.com');
  assert.equal(google.status, 'not checked');
  const yelp = rows.find((r) => r.domain === 'yelp.com');
  assert.equal(yelp.found, false);
  assert.equal(summary.checked, rows.filter((r) => r.status !== 'not checked').length);
  const hit = napCheck([{ domain: 'yelp.com', url: 'https://www.yelp.com/biz/Acme Roofing', title: 'Acme Roofing', description: 'Call (555) 010-0100' }], biz);
  assert.equal(hit.rows.find((r) => r.domain === 'yelp.com').found, true);
});

test('citationActions: one action per missing source, tier order, NAP + signup in the draft', () => {
  const rows = [
    { directory: 'Yelp', domain: 'yelp.com', found: true, status: 'match' },
    { directory: 'BBB', domain: 'bbb.org', found: false, status: 'not found' },
  ];
  const biz = { name: 'Acme Roofing', phone: '(555) 010-0100', website: 'acmeroofing.example' };
  const actions = citationActions(rows, biz);
  assert.ok(!actions.some((a) => a.domain === 'yelp.com'), 'listed sources produce no action');
  const bbb = actions.find((a) => a.domain === 'bbb.org');
  assert.equal(bbb.source, 'citations');
  assert.equal(bbb.tier, 1);
  assert.match(bbb.fix.draft, /\(555) 010-0100/);
  assert.match(bbb.fix.draft, /bbb\.org/);
  assert.match(bbb.fix.draft, /street address — owner decision/);
  const tiers = actions.map((a) => a.tier);
  assert.deepEqual(tiers, [...tiers].sort((x, y) => x - y), 'tier ascending');
  assert.equal(actions.length, CITATION_SOURCES.length - 1, 'every unlisted source appears');
});

test('normalizeGbpItems: points become labeled heuristic gains, drafts carried', () => {
  const [a] = normalizeGbpItems([{ check: 'Services listed', detail: '0 services', fix: 'List every real service', pointsLost: 3, minutes: 30, drafts: [{ text: 'Roof repair…' }] }]);
  assert.equal(a.source, 'gbp');
  assert.equal(a.gain, 3 * GBP_POINT_GAIN);
  assert.match(a.gainBasis, /heuristic/);
  assert.match(a.fix.draft, /Roof repair/);
});

test('backlinkActions: zero independent links is the headline; mentions and spam follow', () => {
  const acts = backlinkActions({ liveIndependent: 0, liveOwnNetwork: 21, mentions: 13, liveSpam: 4 });
  assert.equal(acts[0].type, 'backlink-first-independent');
  assert.equal(acts[1].type, 'backlink-mention-outreach');
  assert.equal(acts[1].gain, 13);
  assert.equal(acts[2].type, 'backlink-spam-review');
  assert.deepEqual(backlinkActions({ liveIndependent: 5, liveOwnNetwork: 2, mentions: 0, liveSpam: 0 }), []);
});

test('mergeQueues: one ranked list, sources kept, duplicates dropped', () => {
  const seo = [{ type: 'striking-distance', source: 'google', title: 'Push "x"', why: '', gain: 10, gainBasis: 'f', fix: {} }];
  const q = mergeQueues({
    seo,
    gbp: [{ check: 'c', fix: 'Fix it', pointsLost: 4 }],
    backlinks: backlinkActions({ liveIndependent: 0, liveOwnNetwork: 1, mentions: 0, liveSpam: 0 }),
    citations: citationActions([], { name: 'B', phone: 'p', website: 'w' }).slice(0, 2),
  });
  assert.deepEqual(q.map((a) => a.rank), q.map((_, i) => i + 1));
  const gains = q.map((a) => a.gain);
  assert.deepEqual(gains, [...gains].sort((x, y) => y - x));
  assert.equal(q[0].source, 'backlinks'); // gain 15 beats gbp 12, google 10, citations 6
  const s = summarizeQueue(q);
  assert.equal(s.total, q.length);
  assert.ok(s.bySource.google === 1 && s.bySource.gbp === 1 && s.bySource.citations === 2);
  const dup = mergeQueues({ seo: [...seo, ...seo] });
  assert.equal(dup.length, 1, 'identical rows dedupe');
});
