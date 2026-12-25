import test from 'node:test';
import assert from 'node:assert/strict';
import { actionBriefKey, buildActionBrief } from '../src/seo/aiseo-action-brief.js';

const clock = '2026-11-30T12:00:00Z';
const target = (patch = {}) => ({
  source: 'google', type: 'striking-distance', title: 'Improve the leak repair page', page: 'https://contractor.test/leaks',
  query: 'roof leak repair', why: '120 impressions in the queue’s 28-day window', gain: 0, gainBasis: 'Impressions × CTR estimate',
  fix: { draft: 'Add an owner-approved first-party example.' },
  ...patch,
});
const brief = (patch = {}) => ({
  id: 21, project_id: 15, created_at: '2026-11-07 09:11:01',
  meta: JSON.stringify({ keyword: ' ROOF  LEAK Repair ', location: '2840', serp: { paa: ['Who locates a roof leak?'], related: ['roof leak contractors'] } }),
  ...patch,
});
const citation = (patch = {}) => ({
  id: 43, project_id: 15, run_at: '2026-11-10T10:00:00Z', location: 2840,
  prompt: 'Roof leak repair', engine: 'chatgpt_ui', model: 'chatgpt-scraper', via: 'dataforseo', error: null,
  cited_urls: JSON.stringify(['https://source.test/a?from=source']),
  ...patch,
});
const scope = (patch = {}) => ({ projectId: 15, location: 2840, ownDomain: 'contractor.test', now: clock, ...patch });

test('deterministic key is bounded and reflects the action tuple, not rank or metrics', () => {
  const first = actionBriefKey(target({ rank: 1, gain: 20 }));
  assert.match(first, /^[a-f0-9]{64}$/);
  assert.equal(first, actionBriefKey(target({ rank: 900, gain: 99 })));
  for (const patch of [{ source: 'bing' }, { type: 'technical' }, { page: 'https://contractor.test/new' }, { query: 'roof replacement' }, { title: 'Other' }]) {
    assert.notEqual(first, actionBriefKey(target(patch)));
  }
  assert.equal(actionBriefKey(target({ page: 'x'.repeat(3000) })), null);
  assert.equal(buildActionBrief({}), null);
});

test('picked questions, searches and structured source links retain provenance and never become facts', () => {
  const result = buildActionBrief(target(), scope({ savedBriefs: [brief()], citationRuns: [citation()] }));
  assert.deepEqual(result.questions.peopleAlsoAsk, [{
    text: 'Who locates a roof leak?', source: 'Google People Also Ask', briefId: '21', observedAt: '2026-11-07T09:11:01.000Z',
  }]);
  assert.equal(result.questions.relatedSearches[0].source, 'Google related searches');
  assert.deepEqual(result.questions.suggested, []);
  assert.equal(result.competitorCitations[0].url, 'https://source.test/a?from=source');
  assert.equal(result.competitorCitations[0].runId, '43');
  assert.equal(result.estimatedGain, 0);
  assert.deepEqual(result.dataToInclude.map(row => row.status), ['queue_evidence', 'estimate', 'verify_before_use', 'verify_before_use']);
  assert.equal(result.nextSteps[0].href, 'https://contractor.test/leaks');
  assert.equal(result.missing.length, 0);
  assert.match(result.disclaimer, /not model fan-outs/);
});

test('cross-project, wrong locale/query, stale, invalid date, and future evidence do not leak', () => {
  const foreignMeta = (keyword, location) => ({ keyword, location, serp: { paa: ['Private source question?'] } });
  const savedBriefs = [
    brief({ project_id: 909 }), brief({ meta: foreignMeta('roof repair', 2840) }), brief({ meta: foreignMeta('roof leak repair', 1234) }),
    brief({ created_at: '2026-04-01' }), brief({ created_at: '2026-12-01' }), brief({ created_at: '2026-11-31' }),
  ];
  const citationRuns = [
    citation({ project_id: 909 }), citation({ prompt: 'roof repair' }), citation({ location: 1234 }), citation({ location: null }),
    citation({ run_at: '2026-04-01' }), citation({ run_at: '2026-12-01' }), citation({ run_at: '2026-11-31' }),
  ];
  const result = buildActionBrief(target(), scope({ savedBriefs, citationRuns }));
  assert.deepEqual(result.questions.peopleAlsoAsk, []);
  assert.deepEqual(result.questions.relatedSearches, []);
  assert.match(result.questions.suggested[0].source, /not observed/);
  assert.deepEqual(result.competitorCitations, []);
  assert.equal(result.missing.length, 2);
  assert.ok(!JSON.stringify(result).includes('Private source question'));
  assert.equal(buildActionBrief(target(), scope({ location: null, citationRuns: [citation({ location: null })] })).competitorCitations.length, 0);
});

test('ignores non-scraper URLs, failures, self-domains, and URL disguises; counts one newest link', () => {
  const arbitrary = 'https://unsafe.test/excluded';
  const decoded = [
    'javascript:alert(1)', '//evil.test/path', 'https://author:password@evil.test/', 'https://good.test\\@bad.test',
    'http://127.1/private', 'https://db.internal/admin', 'https://contractor.test/', 'https://www.contractor.test/', 'https://roof.contractor.test/',
    'https://source.test/a#one', 'https://source.test/a#two',
  ];
  const citationRuns = [
    citation({ cited_urls: [arbitrary], engine: 'chatgpt' }),
    citation({ cited_urls: [arbitrary], via: 'anthropic' }),
    citation({ cited_urls: [arbitrary], error: 'job failed' }),
    citation({ cited_urls: [], answer: arbitrary }),
    citation({ id: 30, run_at: '2026-10-09', cited_urls: ['https://source.test/a'] }),
    citation({ id: 31, cited_urls: decoded }),
  ];
  const result = buildActionBrief(target({ page: 'javascript:alert(1)' }), scope({ citationRuns }));
  assert.deepEqual(result.competitorCitations.map(x => [x.runId, x.url]), [['31', 'https://source.test/a']]);
  assert.equal(result.target.page, null);
  assert.ok(result.nextSteps.every(step => step.href.startsWith('/')));
  assert.ok(result.missing.some(row => /safe HTTP/.test(row)));
});

test('deduplicates recent questions independently and keeps unknown gain absent', () => {
  const duplicate = brief({ id: 22, created_at: '2026-11-29', meta: {
    keyword: 'Roof Leak Repair', location: 2840,
    serp: { paa: ['  who locates a roof leak?  ', 'How soon should I call?'], related: ['WHO LOCATES A ROOF LEAK?'] },
  } });
  const result = buildActionBrief(target({ gain: null }), scope({ savedBriefs: [brief(), duplicate] }));
  assert.equal(result.estimatedGain, null);
  assert.deepEqual(result.questions.peopleAlsoAsk.map(x => x.briefId), ['22', '22']);
  assert.equal(result.questions.relatedSearches.length, 2);
});

test('operational action drafts remain usable without known query, external access or fake questions', () => {
  const cases = [
    ['gbp', 'gbp-fix', 'profile', '/local/gbp-optimizer'],
    ['citations', 'citation-gap', 'directory', '/local/listings'],
    ['backlinks', 'backlink-mention-outreach', 'link', '/seo/backlink-audit'],
    ['google', 'crawl-issue', 'technical', '/seo/site-audit'],
  ];
  for (const [source, type, briefType, path] of cases) {
    const result = buildActionBrief(target({ source, type, query: null, page: null, gain: NaN }), scope());
    assert.equal(result.briefType, briefType);
    assert.equal(result.nextSteps[0].href, `${path}?project=15`);
    assert.deepEqual(result.questions, { peopleAlsoAsk: [], relatedSearches: [], suggested: [] });
    assert.deepEqual(result.competitorCitations, []);
    assert.equal(result.estimatedGain, null);
    assert.ok(result.dataToInclude.some(x => x.status === 'verify_before_use'));
  }
});

test('site-wide Bing action with known own domain can use only matching project evidence', () => {
  const action = target({ source: 'bing', page: null });
  const citationRuns = [citation({ cited_urls: ['https://contractor.test/', 'https://source.test/'] })];
  assert.deepEqual(buildActionBrief(action, scope({ ownDomain: null, citationRuns })).competitorCitations, []);
  assert.deepEqual(buildActionBrief(action, scope({ citationRuns })).competitorCitations.map(x => x.domain), ['source.test']);
});
