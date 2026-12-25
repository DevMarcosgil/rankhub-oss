import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCrawlFunnel } from '../src/seo/aiseo-crawl-funnel.js';

const window = { from: '2026-11-01', to: '2026-11-30' };
const fields = { funnel_engine: 'chatgpt', funnel_pages: '/\nhttps://www.example.test/services\n/guide\n/faq' };
const rows = [{ bot: 'OAI-SearchBot', path: '/', status: 200, hits: 3 },
  { bot: 'OAI-SearchBot', path: '/services', status: 500, hits: 1 },
  { bot: 'GPTBot', path: '/guide', status: 200, hits: 1 },
  { bot: 'OAI-SearchBot', path: '/other', status: 200, hits: 1 }];

test('independent evidence stages share a cohort and ignore training bots and errors', () => {
  const out = buildCrawlFunnel({ domain: 'example.test', hits: rows, window, fields: { ...fields,
    funnel_index_urls: '/services\n/services', funnel_index_source: 'Index report', funnel_index_date: '2026-11-12',
    funnel_citation_urls: '/guide', funnel_citation_source: 'Citation tracker', funnel_citation_date: '2026-11-20', funnel_citation_complete: '1',
  } });
  assert.equal(out.engine.bot, 'OAI-SearchBot');
  assert.deepEqual(out.counts, { cohort: 4, crawled: 1, indexed: 1, cited: 1 });
  assert.deepEqual(out.rows, [
    { path: '/', crawl: 'Observed', index: 'Unknown', citation: 'Not observed' },
    { path: '/services', crawl: 'Not observed', index: 'Observed', citation: 'Not observed' },
    { path: '/guide', crawl: 'Not observed', index: 'Unknown', citation: 'Observed' },
    { path: '/faq', crawl: 'Not observed', index: 'Unknown', citation: 'Not observed' },
  ]);
});

test('empty unmeasured stages are unknown and a complete checked stage may show zero', () => {
  const first = buildCrawlFunnel({ domain: 'example.test', fields });
  assert.deepEqual(first.counts, { cohort: 4, crawled: null, indexed: null, cited: null });
  const checked = buildCrawlFunnel({ domain: 'example.test', fields: { ...fields,
    funnel_index_complete: '1', funnel_index_source: 'Inspection export', funnel_index_date: '2026-11-10',
  } });
  assert.equal(checked.counts.indexed, 0);
  assert.ok(checked.rows.every(row => row.index === 'Not observed'));
});

test('foreign, ambiguous and unproven evidence fails validation', () => {
  const build = (extra) => buildCrawlFunnel({ domain: 'example.test', hits: rows, window, fields: { ...fields, ...extra } });
  assert.throws(() => build({ funnel_pages: '//foreign.invalid/path' }), /project domain/);
  assert.throws(() => build({ funnel_pages: '/a?secret=value' }), /project domain/);
  assert.throws(() => build({ funnel_index_urls: '/' }), /source and a date/);
  assert.throws(() => build({ funnel_index_urls: '/', funnel_index_source: 'Inspection', funnel_index_date: '2026-02-30' }), /source and a date/);
  assert.throws(() => build({ funnel_index_urls: '/', funnel_index_source: 'Inspection', funnel_index_date: '2026-10-30' }), /logged date range/);
  assert.throws(() => build({ funnel_index_urls: '/outside', funnel_index_source: 'Inspection', funnel_index_date: '2026-11-30' }), /outside the page cohort/);
});
