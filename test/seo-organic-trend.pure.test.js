// test/seo-organic-trend.pure.test.js - no database, no network. Organic Rankings > Trend (GAP-AUDIT "Organic Rankings · trend"):
// keyword buckets over time from RankHub domain_snapshots, the same rows Domain Overview's trend reads, so a second tab costs $0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OR_TABS, trendBucketRows } from '../src/tools/seo-domain.js';

const snap = (date, pos, extra = {}) => ({ date, organic_keywords: pos.reduce((n, x) => n + x, 0), organic_etv: 10, pos_1: pos[0], pos_2_3: pos[1], pos_4_10: pos[2], pos_11_20: pos[3], pos_21_50: pos[4], pos_51_100: pos[5], source: 'labs_history', ...extra });

test('Organic Rankings has a Trend tab after Subdomains', () => {
  assert.deepEqual(OR_TABS.map((t) => t.key), ['positions', 'changes', 'competitors', 'topics', 'subdomains', 'trend']);
});

test('trendBucketRows: one row per snapshot, newest first, Top 3 = pos_1 + pos_2_3, deltas against the previous snapshot', () => {
  const rows = trendBucketRows([snap('2026-08-01', [0, 1, 2, 3, 4, 5]), snap('2026-09-01', [1, 1, 3, 3, 4, 6]), snap('2026-10-01', [1, 2, 3, 3, 4, 6], { organic_etv: 14 })]);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].date, '2026-10-01');
  assert.deepEqual([rows[0].top3, rows[0].p4_10, rows[0].p11_20, rows[0].p21_50, rows[0].p51_100, rows[0].keywords, rows[0].traffic], [3, 3, 3, 4, 6, 19, 14]);
  assert.equal(rows[0].dTop3, 1, 'Oct top 3 (3) minus Sep top 3 (2)');
  assert.equal(rows[0].dKeywords, 1);
  assert.equal(rows[0].dTraffic, 4);
  assert.equal(rows[2].dTop3, null, 'the oldest row has nothing to compare with');
  assert.equal(rows[2].top3, 1);
});

test('trendBucketRows: a snapshot without bucket data (backlinks-only row) shows nulls, never zeros', () => {
  const rows = trendBucketRows([snap('2026-09-01', [1, 1, 1, 1, 1, 1]), { date: '2026-09-15', organic_keywords: null, organic_etv: null, pos_1: null, pos_2_3: null, pos_4_10: null, pos_11_20: null, pos_21_50: null, pos_51_100: null, source: 'backlinks_summary' }]);
  assert.equal(rows[0].top3, null);
  assert.equal(rows[0].dTop3, null);
  assert.equal(rows[1].dTop3, null);
});

test('trendBucketRows: empty input gives an empty list', () => {
  assert.deepEqual(trendBucketRows([]), []);
});
