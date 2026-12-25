import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewCitationPair, scoreCrossSurface } from '../src/seo/aiseo-citation-review.js';

const pair = {
  page: 'https://example.com/leaks', engine: 'Google AI', query: 'roof leak repair',
  location: 'Lexington, KY', before: '2026-08-01', after: '2026-11-01',
  beforeSource: 'August saved answer', afterSource: 'November saved answer',
  beforeState: 'present', afterState: 'absent', reviewed: '1',
  visitsBefore: '110', visitsAfter: '50', visitsSource: 'GA4 equal 28-day windows',
};
const review = values => reviewCitationPair({ ...pair, ...values }, 'example.com', '2026-11-30');

test('observed loss retains the page and asks for diagnosis before action', () => {
  const result = review();
  assert.equal(result.status, 'citation-reviewed');
  assert.equal(result.change, 'lost');
  assert.equal(result.trafficDelta, -60);
  assert.match(result.copy, /Keep the URL/);
  assert.match(result.copy, /November saved answer/);
  assert.doesNotMatch(result.copy, /Cause:/);
});

test('blank, incomplete, different dates and unrelated pages give no loss decision', () => {
  for (const values of [
    {afterState: ''}, {afterState: 'unknown'}, {afterSource: ''}, {reviewed: ''},
    {after: '2026-08-01'}, {after: '2026-12-01'}, {page: 'https://other.com/leaks'},
    {page: 'https://name:pass@example.com/leaks'}, {page: 'https://example.com/leaks#1'},
    {visitsBefore: ''}, {visitsAfter: '-1'},
  ]) {
    const result = review(values);
    assert.equal(result.status, 'citation-gaps');
    assert.equal(result.copy, '');
  }
});

test('gained, retained and absent comparisons keep their evidence distinct', () => {
  assert.equal(review({ beforeState: 'absent', afterState: 'present' }).change, 'gained');
  assert.equal(review({ afterState: 'present' }).change, 'retained');
  assert.equal(review({ beforeState: 'absent' }).change, 'absent');
});

const scores = ['organic', 'ai', 'local', 'bing', 'apple', 'video'].map((key, i) =>
  [key, i === 0 ? 0 : 1, 2, 'Sample threshold and dated source'].join('\t'));

test('score is an equal-weighted coverage rate and preserves measured zero', () => {
  const result = scoreCrossSurface({ checks: scores.join('\n'), cohort: 'One market in November' });
  assert.equal(result.score, 42);
  assert.equal(result.components[0].percent, 0);
  assert.match(result.copy, /Sample threshold and dated source/);
});

test('partial or duplicate evidence never produces a composite', () => {
  for (const checks of [scores.slice(1), [...scores, scores[1]], scores.map(s => s.replace('\t2\t', '\t0\t'))]) {
    const result = scoreCrossSurface({ checks: checks.join('\n'), cohort: 'One market in November' });
    assert.equal(result.score, null);
  }
});
