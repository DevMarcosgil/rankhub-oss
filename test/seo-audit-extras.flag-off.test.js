// Site Audit extras with config.seo.auditExtras OFF (the default). The rule list and the audit output must be
// the same as on main: no new rule ids, and a blocked or rate-limited page is still an http_error.
// No database, no network. This file runs in its own process, so the flag is read as off here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { RULES, evaluate, RULE_THEME } from '../src/engines/rules.js';
import { CRAWL_STATUS_RULES, pageRefusal, crawlStatusIssues } from '../src/engines/crawl-status-rules.js';

const NEW_IDS = CRAWL_STATUS_RULES.map((r) => r.id);
const page = (over) => ({ url: 'https://example.com/x', finalUrl: 'https://example.com/x', status: 200, title: 'A usable title for the page', metaDescription: 'A meta description that is long enough to pass the length rule easily ok.', h1Count: 1, wordCount: 400, bytes: 2000, redirectChain: [], ...over });

test('flag off: the four crawl-status rules are not in the rule list or the theme map', () => {
  assert.equal(config.seo.auditExtras, false, 'this file must run with SEO_AUDIT_EXTRAS unset');
  for (const id of NEW_IDS) {
    assert.equal(RULES.some((r) => r.id === id), false, id);
    assert.equal(RULE_THEME[id], undefined, id);
  }
});

test('flag off: a 403 page is still http_error and a 429 page is still http_error', () => {
  const issues = evaluate({ pages: [page({ url: 'https://example.com/a', status: 403 }), page({ url: 'https://example.com/b', status: 429 })], summary: { home: 'https://example.com/' } });
  assert.equal(issues.find((i) => i.url === 'https://example.com/a').ruleId, 'http_error');
  assert.equal(issues.find((i) => i.url === 'https://example.com/b').ruleId, 'http_error');
  assert.ok(!issues.some((i) => NEW_IDS.includes(i.ruleId)));
});

test('flag off: a bot-check page served with 200, and a page-limit summary, add no issue', () => {
  const issues = evaluate({ pages: [page({ url: 'https://example.com/c', title: 'Just a moment...' })], summary: { home: 'https://example.com/', crawlCapped: true, unreadUrls: 3 } });
  assert.ok(!issues.some((i) => NEW_IDS.includes(i.ruleId)), 'summary flags are ignored while off');
});

test('the pure helpers classify a refusal and report a partial crawl the same way whatever the flag', () => {
  assert.equal(pageRefusal({ status: 429 }), 'rate_limited');
  assert.equal(pageRefusal({ status: 403 }), 'blocked');
  assert.equal(pageRefusal({ status: 200, title: 'Attention Required! | Cloudflare' }), 'blocked');
  assert.equal(pageRefusal({ status: 200, title: 'Ordinary page' }), null);
  assert.deepEqual(crawlStatusIssues({ summary: { crawlCapped: true, unreadUrls: 2 }, home: 'https://example.com/' }).map((i) => i.ruleId), ['crawl_page_limit']);
});
