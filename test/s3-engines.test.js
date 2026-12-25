// Lane S3 engines (no database): row paging + quotes, backlink history, Content Analysis rows, page-level gap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheKey } from '../src/data/dataforseo.js';
import { pageOf, pagedTask, pageHref, quoteUsd, buildPager, lastPageAllowed, MAX_OFFSET, PRICE } from '../src/engines/paging.js';
import { historyRows, historySummary, sinceFor, LOSS_SHARE } from '../src/backlinks/history.js';
import * as ca from '../src/engines/content-analysis.js';
import * as gap from '../src/engines/page-gap.js';

test('pageOf: only a whole number of 1 or more is a page', () => {
  assert.equal(pageOf({}), 1);
  assert.equal(pageOf({ page: '3' }), 3);
  assert.equal(pageOf({ page: '0' }), 1);
  assert.equal(pageOf({ page: '-4' }), 1);
  assert.equal(pageOf({ page: 'abc' }), 1);
  assert.equal(pageOf({ page: '2.9' }), 2);
  assert.equal(pageOf(null), 1);
});

test('pagedTask: page 1 keeps the exact task (same cache key), later pages add offset', () => {
  const task = { target: 'a.com', limit: 100 };
  const p1 = pagedTask(task, 1, 100);
  assert.equal(p1, task);
  assert.equal('offset' in p1, false);
  assert.equal(cacheKey('backlinks/backlinks/live', p1), cacheKey('backlinks/backlinks/live', task));
  const p3 = pagedTask(task, 3, 100);
  assert.equal(p3.offset, 200);
  assert.notEqual(cacheKey('backlinks/backlinks/live', p3), cacheKey('backlinks/backlinks/live', task));
  assert.equal(task.offset, undefined, 'input task is not mutated');
  assert.equal(pagedTask(task, 9999, 100).offset, MAX_OFFSET, 'offset never passes the ceiling');
});

test('quoteUsd: vendor list prices per lane', () => {
  assert.equal(quoteUsd('backlinks/backlinks/live', 100), 0.0276); // 0.024 + 100 * 0.000036
  assert.equal(quoteUsd('dataforseo_labs/google/ranked_keywords/live', 200), 0.036); // 0.012 + 200 * 0.00012
  assert.equal(quoteUsd('content_analysis/search/live', 1000), 0.06); // the vendor page's own example
  assert.equal(quoteUsd('serp/google/organic/live/regular', 10), null, 'no price table = no invented quote');
  assert.match(PRICE.content.url, /dataforseo\.com\/pricing\/content-analysis/);
});

test('pageHref keeps filters, drops one-shot params, sets run only when asked', () => {
  const q = { domain: 'a.com', tab: 'backlinks', page: '2', run: '1', format: 'json', action: 'x', n: undefined };
  assert.equal(pageHref('/seo/backlinks', q, 3), '/seo/backlinks?domain=a.com&tab=backlinks&page=3');
  assert.equal(pageHref('/seo/backlinks', q, 1), '/seo/backlinks?domain=a.com&tab=backlinks');
  assert.equal(pageHref('/seo/backlinks', q, 4, { run: true }), '/seo/backlinks?domain=a.com&tab=backlinks&page=4&run=1');
  assert.equal(pageHref('/x', {}, 1), '/x');
});

test('buildPager: next page is a quoted Run unless cached; prev from page 2; stops at the ceiling', () => {
  const a = buildPager({ basePath: '/seo/backlinks', query: { domain: 'a.com' }, page: 1, size: 100, shown: 100, total: 250, endpoint: 'backlinks/backlinks/live', auth: { kind: 'api' } });
  assert.equal(a.from, 1); assert.equal(a.to, 100); assert.equal(a.pages, 3);
  assert.equal(a.prev, null);
  assert.equal(a.next.cached, false);
  assert.equal(a.next.quote, 0.0276);
  assert.match(a.next.href, /page=2&run=1$/);
  assert.match(a.next.label, /Fetch page 2.*\$0\.0276/);
  const b = buildPager({ basePath: '/seo/backlinks', query: { domain: 'a.com' }, page: 2, size: 100, shown: 100, total: 250, endpoint: 'backlinks/backlinks/live', nextCached: true });
  assert.equal(b.next.cached, true);
  assert.doesNotMatch(b.next.href, /run=1/);
  assert.equal(b.prev.page, 1);
  const last = buildPager({ basePath: '/x', query: {}, page: 3, size: 100, shown: 50, total: 250, endpoint: 'backlinks/backlinks/live' });
  assert.equal(last.next, null, 'no next past the last row');
  assert.equal(last.to, 250);
  const capped = buildPager({ basePath: '/x', query: {}, page: lastPageAllowed(100), size: 100, shown: 100, total: 90000, endpoint: 'backlinks/backlinks/live' });
  assert.equal(capped.next, null);
  assert.match(capped.capped, /Paging stops at row 10,000/);
  const hidden = buildPager({ basePath: '/x', query: {}, page: 1, size: 100, shown: 100, total: 250, endpoint: 'backlinks/backlinks/live', auth: { kind: 'session', user: { ui_mode: 'simple', role: 'member' } } });
  assert.doesNotMatch(hidden.next.label, /\$/, 'Simple mode viewers see no price in the label');
});

const H = (date, o) => ({ date, rank: 400, backlinks: 100, referring_domains: 20, ...o });

test('historyRows: sorted by month, lost counts only where the provider gave them, big-loss flag is a stated rule', () => {
  const rows = historyRows([
    H('2021-07-15 00:00:00 +00:00', { backlinks: 80, new_backlinks: 5, lost_backlinks: 30, new_referring_domains: 1, lost_referring_domains: 4 }),
    H('2019-02-01 00:00:00 +00:00', { backlinks: 40 }),
    H('2021-06-15 00:00:00 +00:00', { backlinks: 105, new_backlinks: 10, lost_backlinks: 2 }),
  ]);
  assert.deepEqual(rows.map((r) => r.month), ['2019-02', '2021-06', '2021-07']);
  assert.equal(rows[0].lostBacklinks, null, 'pre-2021 months have no lost count and show none');
  assert.equal(rows[0].netBacklinks, null);
  assert.equal(rows[1].netBacklinks, 8);
  assert.equal(rows[2].lostShare, 28.6); // 30 / 105
  assert.equal(rows[2].bigLoss, true);
  assert.equal(rows[1].bigLoss, false);
  assert.equal(LOSS_SHARE, 0.2);
  assert.deepEqual(historyRows([H('2021-06-15', {}), H('2021-07-15', {})], { sinceMonth: '2021-07' }).map((r) => r.month), ['2021-07']);
});

test('historySummary: current, peak, 12-month change and worst month come straight from the rows', () => {
  const items = [];
  for (let m = 0; m < 14; m++) {
    const d = new Date(Date.UTC(2025, 6 + m, 15));
    items.push(H(d.toISOString(), { backlinks: 100 + m * 10, new_backlinks: 12, lost_backlinks: m === 5 ? 40 : 2, lost_referring_domains: 1 }));
  }
  const s = historySummary(historyRows(items));
  assert.equal(s.current.backlinks, 230);
  assert.equal(s.peak.backlinks, 230);
  assert.equal(s.worstLossMonth.lostBacklinks, 40);
  assert.equal(s.lostLast12, 40 + 11 * 2);
  assert.equal(s.change12, 230 - s.yearAgo.backlinks);
  assert.equal(historySummary([]), null);
  assert.equal(sinceFor('all'), null);
  assert.equal(sinceFor('6m', new Date(Date.UTC(2026, 9, 17))), '2026-04');
});

test('content-analysis searchTask: exact phrase kept, own domain excluded, sorted by domain rank', () => {
  const t = ca.searchTask({ keyword: '"Acme Roofing"', pageTypes: ['news', 'bogus', 'blogs'], excludeDomain: 'https://www.acmeroofing.example/', mode: 'one_per_domain' });
  assert.equal(t.keyword, '"Acme Roofing"');
  assert.deepEqual(t.page_type, ['news', 'blogs']);
  assert.deepEqual(t.filters, ['main_domain', '<>', 'acmeroofing.example']);
  assert.deepEqual(t.order_by, ['domain_rank,desc']);
  assert.equal(t.search_mode, 'one_per_domain');
  assert.equal(t.limit, 100);
  assert.equal('page_type' in ca.searchTask({ keyword: 'x' }), false);
  assert.equal('filters' in ca.searchTask({ keyword: 'x' }), false);
  assert.equal(ca.searchTask({ keyword: 'x', mode: 'as_is' }).search_mode, 'as_is');
  assert.equal(ca.mentionTasks(['"A B"', 'a.com', 'a.com', ''], 'a.com').length, 2);
});

test('content-analysis citationRow: authority is rank / 10, sentiment is the largest probability, nothing is invented', () => {
  const row = ca.citationRow({ url: 'https://wkyt.com/x', main_domain: 'wkyt.com', domain_rank: 612, spam_score: '4', page_types: ['news'], content_info: { main_title: 'Local roofer', snippet: '  a   b  ', date_published: '2026-09-30 10:00:00 +00:00', connotation_types: { positive: 0.7, negative: 0.1, neutral: 0.2 } } });
  assert.equal(row.authority, 61);
  assert.equal(row.sentiment, 'positive');
  assert.equal(row.sentimentScore, 0.7);
  assert.equal(row.snippet, 'a b');
  assert.equal(row.published, '2026-09-30');
  assert.equal(row.spam, 4);
  const bare = ca.citationRow({ url: 'https://x.com' });
  assert.equal(bare.authority, null); assert.equal(bare.sentiment, null); assert.equal(bare.published, null);
  assert.equal(ca.dominantSentiment({}), null);
  assert.equal(ca.prospectFlag({ spam: 70, pageTypes: ['news'] }), 'spam score high');
  assert.match(ca.prospectFlag({ spam: 3, pageTypes: ['ecommerce'] }), /not a news/);
  assert.equal(ca.prospectFlag({ spam: 3, pageTypes: ['blogs'] }), '');
  assert.deepEqual(ca.sentimentCounts([{ sentiment: 'positive' }, { sentiment: null }, { sentiment: 'negative' }]), { positive: 1, negative: 1, neutral: 0, unknown: 1 });
});

test('page-gap: URL list keeps case and wildcards, tasks use exclude_pages for the missing set', () => {
  assert.deepEqual(gap.parsePageList('https://Rival.com/Roof-Repair/*, https://rival.com/roof-repair/* ftp://x.com/a nope https://b.org/p', 4), ['https://Rival.com/Roof-Repair/*', 'https://b.org/p']);
  assert.deepEqual(gap.parsePageList('', 4), []);
  assert.equal(gap.parsePageList('https://a.com/1 https://b.com/2 https://c.com/3', 2).length, 2);
  const m = gap.missingTask({ ours: 'https://us.com/a', competitors: ['https://r.com/a', 'https://q.com/b'], loc: 2840, lang: 'en' });
  assert.deepEqual(m.pages, { 1: 'https://r.com/a', 2: 'https://q.com/b' });
  assert.deepEqual(m.exclude_pages, ['https://us.com/a']);
  assert.equal(m.intersection_mode, 'union');
  const s = gap.sharedTask({ ours: 'https://us.com/a', competitors: ['https://r.com/a'], loc: 2840, lang: 'en' });
  assert.deepEqual(s.pages, { 1: 'https://us.com/a', 2: 'https://r.com/a' });
  assert.equal(s.intersection_mode, 'intersect');
  assert.equal('exclude_pages' in s, false);
});

test('page-gap rows: positions per page, flat or nested serp element', () => {
  const kw = (kd) => ({ keyword: kd.keyword, volume: kd.keyword_info?.search_volume ?? null });
  const items = [
    { keyword_data: { keyword: 'roof repair', keyword_info: { search_volume: 900 } }, intersection_result: { 1: { rank_group: 4, url: 'https://r.com/a' }, 2: { organic: { rank_group: 2, url: 'https://q.com/b' } } } },
    { keyword_data: { keyword: 'metal roof', keyword_info: { search_volume: 50 } }, intersection_result: { 1: null, 2: { rank_group: 9, url: 'https://q.com/b' } } },
  ];
  const comps = ['https://r.com/a', 'https://q.com/b'];
  const rows = gap.missingRows(items, comps, kw);
  assert.equal(rows[0].bestPos, 2);
  assert.equal(rows[0].theirUrl, 'https://q.com/b');
  assert.equal(rows[0].theirPositions, 'r.com/a #4, q.com/b #2');
  assert.equal(rows[1].bestPos, 9);
  assert.equal(rows[1].theirPositions, 'q.com/b #9');
  const shared = gap.sharedRows([{ keyword_data: { keyword: 'roof repair', keyword_info: {} }, intersection_result: { 1: { rank_group: 12, url: 'https://us.com/a' }, 2: { rank_group: 3 } } }], 'https://us.com/a', ['https://r.com/a'], kw);
  assert.equal(shared[0].myPos, 12);
  assert.equal(shared[0].bestPos, 3);
  assert.equal(shared[0].behind, 9);
});
