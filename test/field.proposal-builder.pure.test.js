// Proposal Builder v2 — pure tests for src/field/proposal-builder.js (steps, progress, measurement chips, cover).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILDER_STEPS, measureChips, builderProgress, coverPreview } from '../src/field/proposal-builder.js';

test('steps are the six builder steps in document order', () => {
  assert.deepEqual(BUILDER_STEPS.map(s => s.key), ['cover', 'estimate', 'measurements', 'photos', 'terms', 'send']);
});

test('measureChips orders area keys first and formats values', () => {
  const chips = measureChips({ valley: 42.5, squares: 21.333, pitch: '6/12', ridge: 30 }, { squares: 'Squares', valley: 'Valley (ft)' });
  assert.deepEqual(chips.map(c => c.key), ['squares', 'pitch', 'ridge', 'valley']);
  assert.equal(chips[0].value, '21.33');
  assert.equal(chips[0].label, 'Squares');
  assert.equal(chips[3].label, 'Valley (ft)');
});

test('measureChips skips nulls, objects and empty input', () => {
  assert.deepEqual(measureChips(null), []);
  assert.deepEqual(measureChips({ squares: null, meta: { a: 1 }, eave: '' }), []);
});

test('progress: a priced draft with everything set is ready to send', () => {
  const r = builderProgress({ status: 'draft', cover_photo_id: 7, options: [{ ready: true }], measure_id: 3, photo_ids: [7, 8], intro: 'a', terms: 'b', warranty: 'c' });
  assert.equal(r.ready_to_send, true);
  assert.equal(r.done, 5); // send itself is still todo on a draft
  assert.equal(r.steps.find(s => s.key === 'estimate').state, 'done');
});

test('progress: an unpriced option blocks the estimate and the send', () => {
  const r = builderProgress({ status: 'draft', options: [{ ready: false }], intro: '', terms: '', warranty: '' });
  assert.equal(r.ready_to_send, false);
  assert.equal(r.steps.find(s => s.key === 'estimate').state, 'blocked');
  assert.equal(r.steps.find(s => s.key === 'send').state, 'blocked');
  assert.match(r.steps.find(s => s.key === 'terms').detail, /intro/);
});

test('progress: below-minimum margin blocks, a missing measure does not', () => {
  const r = builderProgress({ status: 'draft', options: [{ ready: true, below_min_margin: true }] });
  assert.equal(r.steps.find(s => s.key === 'estimate').state, 'blocked');
  const ok = builderProgress({ status: 'draft', options: [{ ready: true }] });
  assert.equal(ok.steps.find(s => s.key === 'measurements').state, 'todo');
  assert.equal(ok.ready_to_send, true);
});

test('progress: a sent proposal marks send done', () => {
  const r = builderProgress({ status: 'sent', options: [{ ready: true }] });
  assert.equal(r.steps.find(s => s.key === 'send').state, 'done');
  assert.equal(r.ready_to_send, false);
});

test('coverPreview falls back to classic and a default title', () => {
  assert.equal(coverPreview('nope', '').layout, 'classic');
  assert.equal(coverPreview('photo_top', '  ').title, 'Proposal');
  assert.equal(coverPreview('minimal', 'Roof Proposal').title, 'Roof Proposal');
});
