import test from 'node:test';
import assert from 'node:assert/strict';
import {buildReputationIncident} from '../src/seo/aiseo-reputation-incident.js';

const observed = {
  observedOn: '2026-11-30',
  surface: 'Example review platform',
  problem: 'Sudden negative posts mention an unresolved appointment.',
  evidence: 'Restricted incident folder AB-040',
  owner: 'Customer care lead',
};
const ai = {
  ...observed,
  kind: 'wrong-ai-fact',
  surface: 'Example Engine',
  problem: 'The answer states we provide a service we don’t offer.',
  verifiedFact: 'Our estimate appointments are available Monday through Thursday.',
  verificationSource: 'Internal service schedule, approved Nov. 27',
};

test('rejects missing fields, unsupported kind, impossible calendar dates and invalid text', () => {
  assert.deepEqual(buildReputationIncident(), {
    status: 'invalid',
    errors: [
      'Choose bad-review surge or incorrect AI fact.',
      'Enter a real observation date in YYYY-MM-DD format.',
      'Enter the affected surface (up to 140 characters).',
      'Enter the observed problem (up to 1000 characters).',
      'Enter the evidence reference (up to 800 characters).',
      'Enter the internal owner (up to 120 characters).',
    ],
    steps: [],
    draft: '',
  });
  for (const patches of [
    {observedOn: '2026-02-29'}, {observedOn: '2026-12-01T00:00:00Z'}, {observedOn: '0000-01-01'},
    {evidence: '   '}, {problem: 'x'.repeat(1001)}, {surface: 'one\x00two'}, {verifiedFact: {}},
    {verificationSource: 'x'.repeat(501)},
  ]) assert.equal(buildReputationIncident({...ai, ...patches}).status, 'invalid');
  assert.equal(buildReputationIncident({...ai, observedOn: '2028-02-29'}).status, 'ready');
});

test('review-surge playbook separates criticism from independently evidenced policy violations', () => {
  const result = buildReputationIncident({...observed, kind: 'review-storm'});
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.steps.map(s => s.label), [
    'Preserve the review timeline', 'Separate service issues from policy concerns',
    'Prepare a holding reply', 'Recheck the pattern',
  ]);
  assert.ok(result.steps[0].action.includes(observed.problem));
  assert.ok(result.steps[0].action.includes(observed.evidence));
  assert.match(result.steps[1].action, /only if specific evidence supports a policy violation, never solely for a low rating or criticism/);
  assert.match(result.steps[2].action, /do not ask anyone to edit or remove an honest review/);
  assert.match(result.draft, /private details/);
  for (const value of [observed.problem, observed.evidence, observed.owner]) assert.ok(!result.draft.includes(value));
});

test('wrong-AI-fact playbook drafts a correction only with a sourced operator fact', () => {
  const result = buildReputationIncident(ai);
  assert.deepEqual(result.steps.map(s => s.label), [
    'Capture the answer as shown', 'Confirm the fact and where it comes from',
    'Prepare a factual correction', 'Recheck the same answer',
  ]);
  assert.ok(result.steps[1].action.includes(ai.verificationSource));
  assert.match(result.steps[1].action, /operator-supplied/);
  assert.match(result.steps[3].action, /separately authorized correction/);
  assert.ok(result.draft.includes(ai.verifiedFact));
  for (const value of [ai.problem, ai.evidence, ai.verificationSource, ai.owner]) assert.ok(!result.draft.includes(value));

  for (const fields of [{verifiedFact: ''}, {verificationSource: ''}, {verifiedFact: '', verificationSource: ''}]) {
    const holding = buildReputationIncident({...ai, ...fields});
    assert.equal(holding.status, 'ready');
    assert.equal(holding.steps[1].label, 'Find authoritative evidence first');
    assert.equal(holding.steps[2].label, 'Prepare a holding note');
    assert.ok(!holding.draft.includes(ai.verifiedFact));
    assert.ok(!holding.draft.includes(ai.problem));
  }
});

test('requires the incident evidence even when the correction pair is supplied', () => {
  const result = buildReputationIncident({...ai, evidence: ''});
  assert.equal(result.status, 'invalid');
  assert.deepEqual(result.steps, []);
  assert.equal(result.draft, '');
});

test('draft is deterministic and review-surge output never echoes the supplied correction text', () => {
  const surge = {...ai, kind: 'review-storm', surface: '  Example\n  Review   Platform  '};
  const result = buildReputationIncident(Object.freeze(surge));
  assert.deepEqual(result, buildReputationIncident(surge));
  assert.match(result.steps[0].action, /Example Review Platform/);
  assert.ok(!result.draft.includes(ai.verifiedFact));
  assert.deepEqual(result.errors, []);
});
