// test/simple.actions.test.js — no database. Plan 1 Task 8 (GBP keys are the real CHECKS keys: gbp.posts_30d).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCards } from '../src/simple/actions.js';

const base = { gbpFailing: [], rankRows: [], ourPages: [], crawlIssues: [], ourReviews: 12, rivalReviews: [], localLinks: { ours: [], theirs: [] }, skipped: [], done: [], services: ['roof repair'], towns: ['Richmond'] };

test('priority order: GBP fails, then a page for a 4-10 keyword, then high-impact issues, then reviews, then links; max 5', () => {
  const cards = buildCards({
    ...base,
    gbpFailing: [{ check: 'gbp.posts_30d', points: 6, earned: 0 }, { check: 'gbp.photos', points: 5, earned: 2 }],
    rankRows: [{ keyword: 'roof repair richmond ky', organic: 6, map: null, top10: [] }],
    ourPages: [{ url: 'https://x.com/', title: 'Home', h1: 'Welcome' }],
    crawlIssues: [{ rule_id: 'slow_ttfb', affected: 29, source_url: 'https://x.com/a' }, { rule_id: 'title_long', affected: 3, source_url: 'https://x.com/b' }],
    ourReviews: 10, rivalReviews: [{ name: 'Rival', reviews_count: 40 }],
    localLinks: { ours: [], theirs: [{ rival: 'rival.com', domain: 'richmondchamber.com', url: 'https://richmondchamber.com/members' }] },
  });
  assert.equal(cards.length, 5);
  assert.deepEqual(cards.map((c) => c.kind), ['gbp', 'gbp', 'page', 'issue', 'reviews']);
  assert.equal(cards[0].key, 'gbp:gbp.posts_30d');
  assert.equal(cards[0].doer, 'rankhub');
  assert.ok(cards[0].cta && /gbp/.test(cards[0].cta.href));
  assert.equal(cards[0].cta.label, 'Do it for me');
  assert.equal(cards[1].cta, null, 'photos have no RankHub draft');
  assert.equal(cards[2].key, 'page:roof repair richmond ky');
  assert.match(cards[2].title, /Write a page for roof repair in Richmond/);
  assert.match(cards[2].cta.href, /^\/content\/brief-generator\?keyword=roof%20repair%20richmond%20ky/);
  assert.equal(cards[3].key, 'issue:slow_ttfb');
  assert.match(cards[3].title, /^29 pages are slow to start loading/);
  assert.match(cards[4].title, /Ask your last 10 paid customers for a review/);
  for (const c of cards) assert.doesNotMatch(JSON.stringify(c), /\$\d/, 'cards quote no price');
});

test('a page card is not made when a page title already names the service and town; low-impact issues never appear', () => {
  const cards = buildCards({ ...base, rankRows: [{ keyword: 'roof repair richmond ky', organic: 6, map: null, top10: [] }], ourPages: [{ url: 'https://x.com/roof-repair-richmond', title: 'Roof Repair in Richmond KY', h1: '' }], crawlIssues: [{ rule_id: 'title_long', affected: 3 }] });
  assert.deepEqual(cards, []);
  // A slug alone (roof-repair-richmond) also counts as a page about it.
  assert.deepEqual(buildCards({ ...base, rankRows: [{ keyword: 'roof repair richmond ky', organic: 5, map: null }], ourPages: [{ url: 'https://x.com/roof-repair-richmond', title: 'Services', h1: '' }] }), []);
});

test('positions outside 4-10 make no page card; the better of map and organic decides', () => {
  assert.deepEqual(buildCards({ ...base, rankRows: [{ keyword: 'roof repair richmond ky', organic: 2, map: null }] }), []);
  assert.deepEqual(buildCards({ ...base, rankRows: [{ keyword: 'roof repair richmond ky', organic: 14, map: null }] }), []);
  assert.equal(buildCards({ ...base, rankRows: [{ keyword: 'roof repair richmond ky', organic: 14, map: 7 }] })[0].key, 'page:roof repair richmond ky');
});

test('one affected page reads in the singular', () => {
  const [c] = buildCards({ ...base, crawlIssues: [{ rule_id: 'slow_ttfb', affected: 1 }] });
  assert.match(c.title, /^1 page is slow to start loading/);
});

test('skipped within 30 days and done keys are left out; skipped older than 30 days comes back', () => {
  const now = Date.parse('2026-10-04T00:00:00Z');
  const input = { ...base, gbpFailing: [{ check: 'gbp.posts_30d', points: 6, earned: 0 }, { check: 'gbp.photos', points: 5, earned: 0 }] };
  let cards = buildCards({ ...input, skipped: [{ key: 'gbp:gbp.posts_30d', skipped_at: '2026-09-20T00:00:00Z' }], done: ['gbp:gbp.photos'] }, { now });
  assert.deepEqual(cards, []);
  cards = buildCards({ ...input, skipped: [{ key: 'gbp:gbp.posts_30d', skipped_at: '2026-08-01T00:00:00Z' }] }, { now });
  assert.equal(cards[0].key, 'gbp:gbp.posts_30d');
});

test('the reviews card needs a rival with at least double our reviews', () => {
  assert.equal(buildCards({ ...base, ourReviews: 30, rivalReviews: [{ name: 'R', reviews_count: 50 }] }).length, 0);
  assert.equal(buildCards({ ...base, ourReviews: null, rivalReviews: [{ name: 'R', reviews_count: 50 }] }).length, 0, 'unknown own count never triggers');
  assert.equal(buildCards({ ...base, ourReviews: 25, rivalReviews: [{ name: 'R', reviews_count: 50 }] })[0].key, 'reviews:gap');
});

test('a link we already have makes no card; one we lack does', () => {
  const links = { ours: ['richmondchamber.com'], theirs: [{ rival: 'r.com', domain: 'richmondchamber.com' }, { rival: 'r.com', domain: 'kyroofers.org', url: 'https://kyroofers.org/m' }] };
  const cards = buildCards({ ...base, localLinks: links });
  assert.deepEqual(cards.map((c) => c.key), ['link:kyroofers.org']);
});
