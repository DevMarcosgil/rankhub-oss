import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewEngineChanges } from '../src/seo/aiseo-engine-changes.js';

const month = '2026-11';
const sample = (overrides = {}) => ({
  id: 'eng-1', engine: 'Example Engine', date: '2026-11-06', category: 'citation_mix',
  observed: 'Two tracked prompts showed a different citation source in the US test profile.',
  source: { url: 'https://example.com/evidence/01', title: 'Prompt capture', accessedOn: '2026-11-06' },
  ...overrides,
});
const proof = (overrides = {}) => ({
  reviewedOn: '2026-11-12', method: 'repeat_observation',
  summary: 'Retested the same two prompts signed out in the same region. The citations changed on one prompt.',
  source: { url: 'https://example.com/evidence/02', title: 'Repeat capture', accessedOn: '2026-11-12' },
  ...overrides,
});

test('monthly report presents verified operator evidence plus pending observations', () => {
  const log = reviewEngineChanges([sample(), sample({ id: 'eng-2', date: '2026-11-09', verification: proof() })], { month });
  assert.deepEqual(log.counts, { verified: 1, pending: 1, excluded: 0 });
  assert.deepEqual(log.entries.map(x => [x.id, x.status]), [['eng-2', 'verified'], ['eng-1', 'pending']]);
  assert.equal(log.entries[0].verification.source.url, 'https://example.com/evidence/02');
  assert.deepEqual(log.actions.map(x => x.id), ['verify_pending', 'review_verified']);
  assert.match(log.method, /not proof of an engine-wide rollout/);
});

test('empty and prior-month-only logs do not imply no engine changes', () => {
  const empty = reviewEngineChanges([], { month });
  assert.equal(empty.status, 'no_observations_logged');
  assert.equal(empty.actions[0].id, 'check_baseline');
  const older = sample({ date: '2026-10-23', source: { url: 'https://example.com/older' } });
  const log = reviewEngineChanges([older, sample({ id: 'recent', date: '2026-12-01' })], { month });
  assert.equal(log.status, 'no_observations_logged');
  assert.deepEqual(log.unresolvedPrior.map(x => x.id), ['eng-1']);
  assert.equal(log.actions[0].id, 'verify_pending');
});

test('future review cannot mark a historical observation verified in the prior month', () => {
  const future = proof({ reviewedOn: '2026-12-02', source: { url: 'https://example.com/recheck', accessedOn: '2026-12-01' } });
  const observations = [sample({ verification: future })];
  assert.equal(reviewEngineChanges(observations, { month }).entries[0].status, 'pending');
  assert.equal(reviewEngineChanges(observations, { month: '2026-12' }).unresolvedPrior.length, 0);
});

test('checks evidence and real dates while giving unsupported claims no credit', () => {
  const observations = [
    sample({ id: 'bad-date', date: '2026-11-31' }),
    sample({ id: 'bad-url', source: { url: 'javascript:alert(1)' } }),
    sample({ id: 'credential', source: { url: 'https://user:pass@example.com/data' } }),
    sample({ id: 'bad-proof', verification: proof({ source: { url: 'https://example.com/recheck', accessedOn: '2026-11-06' } }) }),
    sample({ id: 'unsubstantiated', verification: true }),
  ];
  const log = reviewEngineChanges(observations, { month });
  assert.deepEqual(log.counts, { verified: 0, pending: 2, excluded: 3 });
  assert.equal(log.issues.length, 5);
  assert.deepEqual(log.actions.map(x => x.id), ['verify_pending', 'repair_evidence']);
});

test('duplicate IDs are excluded rather than silently preferring a claim', () => {
  const log = reviewEngineChanges([sample(), sample({ verification: proof() })], { month });
  assert.deepEqual(log.counts, { verified: 0, pending: 0, excluded: 2 });
  assert.ok(log.issues.every(issue => issue.errors.includes('duplicate_id')));
  const future = sample({ date: '2026-12-04' });
  assert.equal(reviewEngineChanges([sample(), future], { month }).counts.pending, 1);
});

test('primary source review must be explicit and months must be canonical', () => {
  const official = proof({ method: 'primary_source', source: { url: 'https://example.com/official' } });
  assert.equal(reviewEngineChanges([sample({ verification: official })], { month }).entries[0].status, 'verified');
  for (const bad of [null, '2026-1', '2026-13', '2026-11-01']) {
    assert.throws(() => reviewEngineChanges([], { month: bad }), /month must be YYYY-MM/);
  }
});
