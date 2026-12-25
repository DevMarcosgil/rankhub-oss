// Checklist evaluation against a crawl: pass / fail / manual / n-a, score = passed / evaluable.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPack } from '../src/harvest/rules.js';
import { evaluateChecklist, evaluateRule } from '../src/harvest/checklist.js';

const rules = loadPack('seo-checklist-276').rules;
const page = (o = {}) => ({ url: 'https://x.test/', status: 200, error: null, structured_data: 1, ...o });

test('a clean crawl passes every evaluable rule and lists the rest as to-do', () => {
  const ev = evaluateChecklist({ rules, crawl: { pages: [page()], issues: [], summary: { home: 'https://x.test/', robotsTxt: 'present', sitemap: 'present', robotsSitemaps: ['https://x.test/sitemap.xml'] } } });
  assert.equal(ev.total, rules.length);
  assert.equal(ev.failed, 0);
  assert.equal(ev.score, 100);
  assert.ok(ev.evaluable >= 30, `evaluable ${ev.evaluable}`);
  assert.ok(ev.manual > 250);
  assert.equal(ev.passed + ev.failed + ev.manual + ev.na, ev.total);
});

test('issues fail the rules that map to them and the score drops', () => {
  const issues = [{ rule_id: 'title_missing', url: 'https://x.test/a' }, { rule_id: 'noindex', url: 'https://x.test/b' }, { rule_id: 'img_alt_missing', url: 'https://x.test/a' }];
  const ev = evaluateChecklist({ rules, crawl: { pages: [page(), page({ url: 'https://x.test/a' })], issues, summary: { home: 'http://x.test/', robotsTxt: 'http 503', sitemap: 'missing', robotsSitemaps: [] } } });
  const by = Object.fromEntries(ev.results.map((r) => [r.id, r]));
  assert.equal(by['S-E1'].status, 'fail');
  assert.equal(by['S-A5'].status, 'fail');
  assert.equal(by['S-E7'].status, 'fail');
  assert.equal(by['S-A1'].status, 'fail', 'robots.txt 5xx');
  assert.equal(by['S-A7'].status, 'fail', 'home on http');
  assert.equal(by['S-A8'].status, 'fail', 'no sitemap');
  assert.equal(by['S-A3'].status, 'pass');
  assert.ok(ev.score < 100);
  assert.match(by['S-E1'].detail, /1 URL/);
});

test('rules that need Search Console, DataForSEO or a human are manual, never counted', () => {
  const ev = evaluateChecklist({ rules, crawl: { pages: [page()], issues: [], summary: {} } });
  const by = Object.fromEntries(ev.results.map((r) => [r.id, r]));
  assert.equal(by['S-C0'].status, 'manual');
  assert.equal(by['S-C0'].lane, 'needs Search Console');
  assert.equal(by['S-F5'].lane, 'needs DataForSEO');
  assert.equal(by['S-D17'].status, 'manual');
  const denominator = ev.passed + ev.failed;
  assert.equal(ev.evaluable, denominator);
});

test('an empty crawl makes crawler rules n-a, not failures', () => {
  const ev = evaluateChecklist({ rules, crawl: { pages: [], issues: [], summary: {} } });
  assert.equal(ev.failed, 0);
  assert.equal(ev.score, null);
  assert.ok(ev.na > 20);
});

test('structured data presence is a partial check and says so', () => {
  const r = rules.find((x) => x.id === 'S-E11');
  const ok = evaluateRule(r, { pages: [page()], issues: [], summary: {} });
  assert.equal(ok.status, 'pass');
  assert.match(ok.detail, /presence only/);
  assert.equal(evaluateRule(r, { pages: [page({ structured_data: 0 })], issues: [], summary: {} }).status, 'fail');
});
