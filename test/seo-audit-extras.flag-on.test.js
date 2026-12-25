// Site Audit extras with config.seo.auditExtras ON. No database, no network. The flag is read when rules.js
// loads, so the environment is set before the dynamic imports below (this file runs in its own process).
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SEO_AUDIT_EXTRAS = '1';
process.env.SEO_PROJECT_CONTEXT = '1';
const { RULES, evaluate, RULE_THEME, themeOf, healthScore } = await import('../src/engines/rules.js');
const { visibleTools, toRestCall, SEO_TOOL_FLAG } = await import('../src/api/mcp-tools.js');
const { CRAWL_STATUS_RULES } = await import('../src/engines/crawl-status-rules.js');

const page = (over) => ({ url: 'https://example.com/x', finalUrl: 'https://example.com/x', status: 200, title: 'A usable title for the page', metaDescription: 'A meta description that is long enough to pass the length rule easily ok.', h1Count: 1, wordCount: 400, bytes: 2000, redirectChain: [], ...over });
const at = (issues, url, ruleId) => issues.filter((i) => i.url === url && i.ruleId === ruleId);

test('flag on: the four crawl-status rules are listed with a theme; blocked_page is a note', () => {
  for (const r of CRAWL_STATUS_RULES) {
    assert.ok(RULES.some((x) => x.id === r.id), r.id);
    assert.equal(themeOf(r.id), 'crawlability');
  }
  assert.equal(RULE_THEME.blocked_page, 'crawlability');
  assert.equal(RULES.find((r) => r.id === 'blocked_page').severity, 'note');
});

test('flag on: a 403 keeps its http_error and adds blocked_page as a note that does not move the score', () => {
  const pages = [page({ url: 'https://example.com/', status: 200 }), page({ url: 'https://example.com/a', status: 403 })];
  const withNote = evaluate({ pages, summary: { home: 'https://example.com/' } });
  assert.equal(at(withNote, 'https://example.com/a', 'http_error').length, 1, 'the existing error stays');
  assert.equal(at(withNote, 'https://example.com/a', 'blocked_page').length, 1, 'the note is added');
  const without = withNote.filter((i) => i.ruleId !== 'blocked_page');
  assert.equal(healthScore(withNote, 2), healthScore(without, 2), 'the note carries no weight');
});

test('flag on: a 429 is rate_limited_page, not http_error', () => {
  const issues = evaluate({ pages: [page({ url: 'https://example.com/b', status: 429 })], summary: { home: 'https://example.com/' } });
  assert.equal(at(issues, 'https://example.com/b', 'rate_limited_page').length, 1);
  assert.equal(at(issues, 'https://example.com/b', 'http_error').length, 0);
});

test('flag on: a bot-check page served with 200 is a blocked_page note with the status in the detail', () => {
  const issues = evaluate({ pages: [page({ url: 'https://example.com/c', title: 'Just a moment...' })], summary: { home: 'https://example.com/' } });
  const hit = at(issues, 'https://example.com/c', 'blocked_page');
  assert.equal(hit.length, 1);
  assert.match(hit[0].detail, /bot check page served with HTTP 200/);
});

test('flag on: an ordinary 404 is still http_error only', () => {
  const issues = evaluate({ pages: [page({ url: 'https://example.com/gone', status: 404 })], summary: { home: 'https://example.com/' } });
  assert.equal(at(issues, 'https://example.com/gone', 'http_error').length, 1);
  assert.equal(at(issues, 'https://example.com/gone', 'blocked_page').length, 0);
});

test('flag on: crawl_page_limit needs URLs left unread, not just a full page count', () => {
  const full = evaluate({ pages: [page({ url: 'https://example.com/' })], summary: { home: 'https://example.com/', crawlCapped: true, unreadUrls: 0 } });
  assert.equal(full.filter((i) => i.ruleId === 'crawl_page_limit').length, 0, 'exactly the limit, nothing unread');
  const cut = evaluate({ pages: [page({ url: 'https://example.com/' })], summary: { home: 'https://example.com/', crawlCapped: true, unreadUrls: 2 } });
  assert.equal(cut.filter((i) => i.ruleId === 'crawl_page_limit').length, 1);
});

test('flag on: the project_context tool is listed and maps to the context route', () => {
  assert.ok(visibleTools(() => true).some((t) => t.name === 'project_context'));
  assert.equal(visibleTools(() => false).some((t) => t.name === 'project_context'), false);
  assert.equal(SEO_TOOL_FLAG.project_context, 'projectContext');
  const call = toRestCall('project_context', { project: 42 });
  assert.equal(call.method, 'GET');
  assert.equal(call.path, '/api/v1/projects/42/context');
});
