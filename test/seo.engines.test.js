// Pure-engine tests: no DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as difficulty from '../src/engines/difficulty.js';
import * as authority from '../src/engines/authority.js';
import * as text from '../src/engines/text.js';

// ---- difficulty ----
test('difficulty weights are the documented ones and sum to 1 (FAILS if anyone changes them)', () => {
  assert.deepEqual(difficulty.WEIGHTS, { referringDomains: 0.41, authority: 0.17, volume: 0.095, followRatio: 0.09, serpFeatures: 0.235 });
  const sum = Object.values(difficulty.WEIGHTS).reduce((n, v) => n + v, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `weights sum to ${sum}`);
  assert.ok(Object.isFrozen(difficulty.WEIGHTS));
});

test('difficulty: fixed inputs give a fixed KD (locks the formula, not just the weights)', () => {
  // referringDomains 100 -> log10(101)/log10(10001) = 0.5006 -> 50.06
  // authority 500/10 = 50; volume 1000 -> log10(1001)/log10(1000001)= 0.5 -> 50
  // followRatio 80/100 = 80; serpFeatures featured_snippet + people_also_ask = 0.35 -> 35
  const r = difficulty.compute({ referringDomains: 100, authorityRank: 500, volume: 1000, dofollow: 80, backlinks: 100, serpFeatures: ['organic', 'featured_snippet', 'people_also_ask'] });
  assert.equal(r.method, 'rankhub');
  assert.equal(r.coverage, 1);
  // 0.41*50.06 + 0.17*50 + 0.095*50 + 0.09*80 + 0.235*35 = 20.52+8.5+4.75+7.2+8.225 = 49.2 -> 49
  assert.equal(r.kd, 49);
});

test('difficulty: missing components re-normalise and report coverage', () => {
  const r = difficulty.compute({ volume: 1000, serpFeatures: [] });
  assert.equal(r.coverage, 0.33);
  assert.equal(r.kd, Math.round((0.095 * 50 + 0.235 * 0) / 0.33));
  assert.equal(difficulty.compute({}).kd, null);
});

test('difficulty.fromLabsItem uses our formula with averages and falls back to DataForSEO without them', () => {
  const withAvg = { keyword: 'x', keyword_info: { search_volume: 5000 }, keyword_properties: { keyword_difficulty: 70 }, serp_info: { serp_item_types: ['organic', 'local_pack'] }, avg_backlinks_info: { backlinks: 200, dofollow: 150, referring_domains: 40, rank: 300, main_domain_rank: 500 } };
  const a = difficulty.fromLabsItem(withAvg);
  assert.equal(a.method, 'rankhub');
  assert.ok(a.kd >= 0 && a.kd <= 100);
  assert.equal(a.dataforseoKd, 70);
  assert.match(difficulty.explain(a), /RankHub formula/);
  const b = difficulty.fromLabsItem({ keyword: 'y', keyword_properties: { keyword_difficulty: 33 } });
  assert.equal(b.method, 'dataforseo');
  assert.equal(b.kd, 33);
  assert.match(difficulty.explain(b), /DataForSEO's keyword_difficulty/);
  const c = difficulty.fromLabsItem({ keyword_data: { keyword: 'z' } });
  assert.equal(c.method, 'none');
  assert.equal(c.kd, null);
  assert.equal(difficulty.label(10), 'very easy');
  assert.equal(difficulty.label(90), 'very hard');
});

// ---- authority ----
test('authority normalises 0-1000 to 0-100 and never invents a number', () => {
  assert.equal(authority.authority(371), 37);
  assert.equal(authority.authority(1000), 100);
  assert.equal(authority.authority(0), 0);
  assert.equal(authority.authority(null), null);
  assert.equal(authority.authority(55, 'one_hundred'), 55);
});

test('toxicity: clean link scores 0, spam signals add documented points, level thresholds hold', () => {
  const clean = authority.score({ domain_from: 'nytimes.com', tld_from: 'com', domain_from_rank: 800, anchor: 'roof repair guide', page_from_external_links: 12, backlink_spam_score: 0 });
  assert.deepEqual(clean, { score: 0, level: 'clean', reasons: [] });
  const bad = authority.score({ domain_from: 'cheap-pills.xyz', tld_from: 'xyz', domain_from_rank: 10, anchor: 'buy viagra online', page_from_external_links: 250, backlink_spam_score: 80, links_count: 300 });
  assert.equal(bad.level, 'toxic');
  assert.equal(bad.score, 100); // 30+20+25+15+20+5 = 115 capped
  assert.ok(bad.reasons.some((r) => /\.xyz/.test(r)));
  assert.ok(bad.reasons.some((r) => /spam anchor/.test(r)));
  const mid = authority.score({ domain_from: 'blog.example.net', tld_from: 'net', domain_from_rank: 150, anchor: 'here', page_from_external_links: 5 });
  assert.equal(mid.score, authority.POINTS.weakAuthority);
  assert.equal(mid.level, 'clean');
});

test('toxicity: shared IP / subnet is counted across the set', () => {
  const set = [
    { domain_from: 'a.com', domain_from_ip: '1.2.3.4', domain_from_rank: 400 },
    { domain_from: 'b.com', domain_from_ip: '1.2.3.4', domain_from_rank: 400 },
    { domain_from: 'c.com', domain_from_ip: '1.2.3.4', domain_from_rank: 400 },
    { domain_from: 'd.com', domain_from_ip: '1.2.3.9', domain_from_rank: 400 },
    { domain_from: 'e.com', domain_from_ip: '1.2.3.10', domain_from_rank: 400 },
  ];
  const { scored, counts } = authority.audit(set);
  assert.equal(scored[0].score, authority.POINTS.sharedIp);
  assert.ok(scored[0].reasons[0].includes('3 referring domains on one IP'));
  // d.com: not on the shared IP, but 5 domains on the /24
  assert.equal(scored[3].score, authority.POINTS.sharedSubnet);
  assert.equal(counts.clean, 5);
  assert.equal(authority.subnetOf('10.0.0.1'), '10.0.0');
  assert.equal(authority.subnetOf('nope'), null);
});

// ---- text ----
test('flesch reading ease: simple text scores higher than dense text', () => {
  const simple = text.fleschReadingEase('The roof leaks. We fix it fast. Call us today.');
  const dense = text.fleschReadingEase('Comprehensive elastomeric membrane rehabilitation methodologies necessitate multidisciplinary coordination throughout implementation.');
  assert.ok(simple.score > 80, `simple ${simple.score}`);
  assert.ok(dense.score < 30, `dense ${dense.score}`);
  assert.equal(simple.sentences, 3);
  assert.equal(text.fleschReadingEase('').score, null);
  assert.equal(text.syllables('roof'), 1);
  assert.equal(text.syllables('repair'), 2);
});

test('keyword density counts phrase occurrences', () => {
  const d = text.keywordDensity('Roof repair in Lexington. Our roof repair crew handles roof repair fast.', 'roof repair');
  assert.equal(d.count, 3);
  assert.equal(d.words, 12);
  assert.equal(d.density, 50);
});

test('term extraction ranks by document frequency and coverage marks used/missing', () => {
  const docs = ['Roof repair cost guide 2026', 'Average roof repair cost by material', 'Roof leak repair near me', 'How much does roof repair cost'];
  const terms = text.extractTerms(docs, { top: 10 });
  assert.equal(terms[0].term, 'repair');
  assert.ok(terms.some((t) => t.term === 'roof repair'));
  assert.ok(terms.some((t) => t.term === 'cost'));
  assert.ok(!terms.some((t) => t.term === 'the'));
  const cov = text.termCoverage('We explain roof repair pricing.', terms);
  assert.equal(cov.find((t) => t.term === 'roof repair').status, 'used');
  assert.equal(cov.find((t) => t.term === 'cost').status, 'missing');
});

test('headline patterns and questions', () => {
  assert.equal(text.headlinePattern('7 Ways to Fix a Leaking Roof'), 'listicle');
  assert.equal(text.headlinePattern('How to Patch a Roof'), 'how-to');
  assert.equal(text.headlinePattern('TPO vs PVC roofing'), 'comparison');
  assert.equal(text.headlinePattern('Roof Repair Cost in 2026'), 'cost');
  assert.equal(text.isQuestion('how much does a roof cost'), true);
  assert.equal(text.isQuestion('roof cost'), false);
});

test('clusterKeywords groups by common modifier, pillar = highest volume', () => {
  const rows = Object.assign([
    { keyword: 'roof repair cost', volume: 500 },
    { keyword: 'roof repair cost calculator', volume: 100 },
    { keyword: 'average roof repair cost', volume: 300 },
    { keyword: 'emergency roof repair', volume: 200 },
    { keyword: 'emergency roof repair near me', volume: 150 },
    { keyword: 'roof repair', volume: 5000 },
  ], { seed: 'roof repair' });
  const clusters = text.clusterKeywords(rows);
  const cost = clusters.find((c) => c.name === 'cost');
  assert.ok(cost, 'cost cluster exists');
  assert.equal(cost.size, 3);
  assert.equal(cost.pillar.keyword, 'roof repair cost');
  const em = clusters.find((c) => c.name === 'emergency');
  assert.equal(em.size, 2);
  assert.ok(clusters.every((c) => c.keywords.length === c.subpages.length + 1));
});
