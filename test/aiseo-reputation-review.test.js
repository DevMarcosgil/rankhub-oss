import { test } from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { reviewReputation } from '../src/seo/aiseo-reputation-review.js';

const project = { name: 'Roof Repair Co', domain: 'example.com' };
const base = { repStart: '2026-10-01', repEnd: '2026-11-30', repAsOf: '2026-11-30' };
const evidence = [
  ['a', 'Google', 'ours', '2026-10-15', '1', '2026-10-16', 'No cleanup. Price changed.', 'Google capture A'],
  ['b', 'Google', 'ours', '2026-11-29', '5', '', 'Fast repair, cleanup and a warranty.', 'Google capture B'],
  ['c', 'Yelp', 'Competitor Inc', '2026-11-14', '4', '', 'Honest quote.', 'Yelp capture C'],
].map(row => row.join('\t')).join('\n');

test('keeps the full rating distribution, counts each lexical theme once per review and reports response delays', () => {
  const result = reviewReputation({ ...base, reviewLog: evidence }, project);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.own.stars, [1, 0, 0, 0, 1]);
  assert.equal(result.own.themes.find(row => row.theme === 'Cleanup').count, 2);
  assert.deepEqual(result.own.months.map(row => row.count), [1, 1]);
  assert.equal(result.complaints[0].status, 'late');
  assert.equal(result.comparison, 'separate-samples');
  assert.equal(result.competitors[0].business, 'Competitor Inc');
  assert.equal(result.copyJson.includes('No cleanup. Price changed.'), false);
});

test('continues to hold Yelp asks and testimonial reuse without approval', () => {
  const fields = { ...base, askPlatform: 'Yelp', askService: 'Roof repair', askTown: 'Richmond', askEligible: '1', assetQuote: 'A fair repair', assetSource: 'Public review capture' };
  const result = reviewReputation(fields, project);
  assert.equal(result.ask.status, 'hold');
  assert.equal(result.ask.draft, '');
  assert.equal(result.testimonial.quote, '');
  const ready = reviewReputation({ ...fields, askPlatform: 'Google', assetPermission: 'Reviewed permission reference', assetChannels: 'site|video' }, project);
  assert.equal(ready.ask.status, 'draft');
  assert.doesNotMatch(ready.ask.draft, /stars|photo|mention|warranty/i);
  assert.deepEqual(ready.testimonial.channels, ['site', 'video']);
  assert.equal(ready.testimonial.quote, 'A fair repair');
});

test('reputation view shows actual sample totals and escapes evidence', async () => {
  const fields = { ...base, reviewLog: evidence, assetQuote: '<private> synthetic', assetSource: 'Verified', assetPermission: 'Granted', assetChannels: 'site' };
  const template = 'views/partials/aiseo-reputation-review.ejs';
  const input = await ejs.renderFile(template, { tr, phase: 'fields', fields });
  assert.match(input, /same rule applied regardless of feedback/u);
  const html = await ejs.renderFile(template, { tr, phase: 'result', result: reviewReputation(fields, project) });
  assert.match(html, /2 reviews, 3 average rating/u);
  assert.match(html, /&lt;private&gt; synthetic/u);
  assert.doesNotMatch(html, /<private>/u);
});
