// Semrush finish lane (2026-11-29): the buildable API-partial closures get pure-function tests
// here — no DB, no network, no paid call. Covered: Position Tracking retag (mergeTags),
// Site Audit per-page detail (pageDetail), Top Pages URL/subfolder history from page_snapshots
// (pageHistorySeries, subfolderRollup).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeTags } from '../src/engines/ranktrack.js';
import { pageDetail } from '../src/engines/audit-reports.js';
import { pageHistorySeries, subfolderRollup, subfolderHistorySeries } from '../src/tools/seo-domain.js';

test('mergeTags adds, removes and dedupes case-insensitively', () => {
  assert.equal(mergeTags('Roofing, leads', { add: ['LEADS', 'gutters'] }), 'Roofing, leads, gutters');
  assert.equal(mergeTags('Roofing, Old, leads', { remove: ['old'] }), 'Roofing, leads');
  assert.equal(mergeTags('a, A, b', {}), 'a, b');
  assert.equal(mergeTags(null, { add: [' x ', ''] }), 'x');
  assert.equal(mergeTags('only', { remove: ['ONLY'] }), null);
  assert.equal(mergeTags('', {}), null);
});

test('mergeTags never cuts a tag at the 255-char budget', () => {
  const long = 't'.repeat(200);
  const out = mergeTags(long, { add: ['u'.repeat(100)] });
  assert.equal(out, long); // the 100-char tag would cross 255 joined, so it is left out whole
  assert.ok(out.length <= 255);
});

test('pageDetail returns the page row, its issues and severity counts', () => {
  const pages = [{ url: 'https://x.com/a/', status: 200 }, { url: 'https://x.com/b', status: 404 }];
  const issues = [
    { rule_id: 'title-missing', severity: 'error', url: 'https://x.com/a', detail: 'no title' },
    { rule_id: 'slow', severity: 'warning', url: 'https://x.com/a/', detail: '2.4s' },
    { rule_id: 'other', severity: 'notice', url: 'https://x.com/b', detail: 'x' },
  ];
  const d = pageDetail(pages, issues, 'https://x.com/a');
  assert.equal(d.page.status, 200);
  assert.equal(d.issues.length, 2);
  assert.deepEqual(d.counts, { error: 1, warning: 1, notice: 0 });
  assert.equal(pageDetail(pages, issues, 'https://x.com/nope'), null);
  assert.equal(pageDetail(pages, issues, ''), null);
  const orphan = pageDetail([], issues, 'https://x.com/b'); // issues without a page row still detail
  assert.equal(orphan.page, null);
  assert.equal(orphan.issues.length, 1);
});

test('pageHistorySeries folds snapshots to the last row of each month with deltas', () => {
  const snaps = [
    { snapshot_date: '2026-09-03', organic_etv: 100.4, organic_keywords: 10 },
    { snapshot_date: '2026-09-20', organic_etv: 130.6, organic_keywords: 12 },
    { snapshot_date: '2026-10-05', organic_etv: 90.2, organic_keywords: 9 },
    { snapshot_date: 'not-a-date', organic_etv: 999, organic_keywords: 1 },
  ];
  const s = pageHistorySeries(snaps);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0], { month: '2026-10', date: '2026-10-05', traffic: 90, keywords: 9, dTraffic: -41 });
  assert.equal(s[1].traffic, 131); // Sep takes the 20th (last in month), rounded
  assert.equal(s[1].dTraffic, null); // first month has no delta
  assert.deepEqual(pageHistorySeries([]), []);
});

test('subfolderRollup groups latest pages by first path segment', () => {
  const rows = [
    { page: 'https://x.com/roof-repair/a', organic_etv: 50.2, organic_keywords: 5 },
    { page: 'https://x.com/roof-repair/b', organic_etv: 30.4, organic_keywords: 3 },
    { page: 'https://x.com/', organic_etv: 80, organic_keywords: 9 },
    { page: 'https://x.com/about', organic_etv: null, organic_keywords: null },
  ];
  const r = subfolderRollup(rows);
  assert.deepEqual(r[0], { folder: '/roof-repair', pages: 2, traffic: 81, keywords: 8 });
  assert.deepEqual(r[1], { folder: '(root)', pages: 1, traffic: 80, keywords: 9 });
  assert.deepEqual(r[2], { folder: '/about', pages: 1, traffic: 0, keywords: 0 });
  assert.deepEqual(subfolderRollup([]), []);
});

test('subfolderHistorySeries sums each page once per month at its last snapshot', () => {
  const snaps = [
    { page: 'https://x.com/roof-repair/a', snapshot_date: '2026-09-03', organic_etv: 40, organic_keywords: 4 },
    { page: 'https://x.com/roof-repair/a', snapshot_date: '2026-09-20', organic_etv: 55, organic_keywords: 6 },
    { page: 'https://x.com/roof-repair/b', snapshot_date: '2026-09-10', organic_etv: 20, organic_keywords: 2 },
    { page: 'https://x.com/roof-repair/a', snapshot_date: '2026-10-02', organic_etv: 60, organic_keywords: 7 },
    { page: 'https://x.com/', snapshot_date: '2026-09-05', organic_etv: 80, organic_keywords: 9 },
  ];
  const s = subfolderHistorySeries(snaps);
  assert.deepEqual(s, [
    { folder: '(root)', month: '2026-09', pages: 1, traffic: 80, keywords: 9 },
    { folder: '/roof-repair', month: '2026-10', pages: 1, traffic: 60, keywords: 7 },
    { folder: '/roof-repair', month: '2026-09', pages: 2, traffic: 75, keywords: 8 },
  ]);
  assert.deepEqual(subfolderHistorySeries([]), []);
});
