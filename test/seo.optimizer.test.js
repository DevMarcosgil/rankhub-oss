// SEO Optimizer action queue: pure prioritization + draft generation. No DB, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildQueue, draftTitles, draftMeta, expectedCtr } from '../src/seo/optimizer.js';

const QP = [
  { query: 'roof repair richmond ky', page: 'https://acmeroofing.example/repair', clicks: 12, impressions: 900, ctr: 0.013, position: 6.2 },
  { query: 'roof repair richmond ky', page: 'https://acmeroofing.example/', clicks: 2, impressions: 300, ctr: 0.007, position: 11.5 },
  { query: 'gutter guards lexington', page: 'https://acmeroofing.example/gutters', clicks: 60, impressions: 500, ctr: 0.12, position: 2.1 },
  { query: 'tiny query', page: 'https://acmeroofing.example/x', clicks: 0, impressions: 3, ctr: 0, position: 8 },
];
const PAGES = [
  { page: 'https://acmeroofing.example/repair', clicks: 12, impressions: 900, ctr: 0.013, position: 6.2 },
  { page: 'https://acmeroofing.example/gutters', clicks: 60, impressions: 500, ctr: 0.12, position: 2.1 },
];

test('queue: striking distance + cannibalization surface, tiny queries do not', () => {
  const q = buildQueue({ queryPages: QP, pages: PAGES, brand: 'Acme Roofing' });
  const types = q.map((a) => a.type);
  assert.ok(types.includes('striking-distance'), 'position 6.2 with 900 impressions is striking distance');
  assert.ok(types.includes('cannibalization'), 'one query on two pages is cannibalization');
  assert.ok(!q.some((a) => a.query === 'tiny query'), 'impressions < 10 never queue');
  assert.ok(!q.some((a) => a.type === 'striking-distance' && a.query === 'gutter guards lexington'), 'position 2.1 is not striking distance');
  for (const a of q) { assert.ok(a.gainBasis, 'every gain shows its formula'); assert.ok(a.fix, 'every action carries a fix'); }
  assert.deepEqual(q.map((a) => a.rank), q.map((_, i) => i + 1), 'ranks are 1..n in gain order');
  const gains = q.map((a) => a.gain);
  assert.deepEqual(gains, [...gains].sort((x, y) => y - x), 'sorted by gain desc');
});

test('queue: low-CTR page gets a drafted title + meta, healthy page does not', () => {
  const q = buildQueue({ queryPages: QP, pages: PAGES, titles: { 'https://acmeroofing.example/repair': { title: 'Repair', description: null } }, brand: 'Acme Roofing' });
  const ctr = q.find((a) => a.type === 'ctr-rewrite');
  assert.ok(ctr, 'CTR 1.3% at #6 (expected ~5%) queues a rewrite');
  assert.ok(ctr.fix.draftTitles.length >= 1 && ctr.fix.draftTitles[0].length <= 60);
  assert.match(ctr.fix.draftTitles[0], /Roof Repair Richmond Ky/);
  assert.ok(ctr.fix.draftMeta && ctr.fix.draftMeta.length <= 155);
  assert.ok(!q.some((a) => a.type === 'ctr-rewrite' && a.page.endsWith('/gutters')), 'CTR 12% at #2 is within 60% of the expected 15%');
});

test('queue: orphan pages get internal-link insertions from the strongest pages', () => {
  const q = buildQueue({
    queryPages: QP, pages: PAGES, brand: 'Acme Roofing',
    inlinks: [{ page: 'https://acmeroofing.example/repair', inlinks: 0 }, { page: 'https://acmeroofing.example/gutters', inlinks: 5 }],
    topPages: ['https://acmeroofing.example/gutters', 'https://acmeroofing.example/'],
  });
  const orphans = q.filter((a) => a.type === 'internal-links');
  assert.equal(orphans.length, 1);
  assert.match(orphans[0].fix.draft, /gutters/);
  assert.match(orphans[0].fix.draft, /roof repair richmond ky/);
});

test('queue: audit issues group by rule with severity weight', () => {
  const q = buildQueue({ issues: [
    { ruleId: 'title-missing', severity: 'error', url: 'https://acmeroofing.example/a' },
    { ruleId: 'title-missing', severity: 'error', url: 'https://acmeroofing.example/b' },
    { ruleId: 'slow-ttfb', severity: 'notice', url: 'https://acmeroofing.example/a' },
  ] });
  const audits = q.filter((a) => a.type === 'audit-fix');
  assert.equal(audits.length, 2);
  assert.equal(audits[0].gain, 50, 'error x2 pages = 25 x 2');
});

test('drafts: deterministic, capped, and never equal to the current title', () => {
  const t = draftTitles({ query: 'roof repair richmond ky', brand: 'Acme Roofing', currentTitle: 'Roof Repair Richmond Ky | Acme Roofing' });
  assert.ok(t.every((x) => x.length <= 60));
  assert.ok(!t.includes('Roof Repair Richmond Ky | Acme Roofing'));
  assert.ok(draftMeta({ query: 'roof repair richmond ky', brand: 'Acme Roofing' }).length <= 155);
  assert.equal(expectedCtr(1), 0.28);
  assert.equal(expectedCtr(25), 0.02, 'positions past 10 clamp to the #10 rate');
});
