// G-18 offline field mode — pure rules: action classes and the named conflict rules.
// Money is never merged: it applies only on an exact base-revision match. Notes append-merge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyOfflineAction, decideOfflineSync } from '../src/field/offline-field.js';

test('G-18 classify: legacy note actions, money actions, state actions, and the rest refused', () => {
  assert.equal(classifyOfflineAction('job', 'add-note'), 'note');
  assert.equal(classifyOfflineAction('job', 'toggle-item'), 'note');
  assert.equal(classifyOfflineAction('job', 'add-cost'), 'money');
  assert.equal(classifyOfflineAction('job', 'add-ar'), 'money');
  assert.equal(classifyOfflineAction('job', 'mark-paid'), 'money');
  assert.equal(classifyOfflineAction('job', 'edit-line'), 'money');
  assert.equal(classifyOfflineAction('job', 'update'), 'state');
  assert.equal(classifyOfflineAction('board', 'move'), 'state');
  assert.equal(classifyOfflineAction('job', 'purge'), null);
  assert.equal(classifyOfflineAction('job', 'delete'), null);
  assert.equal(classifyOfflineAction('crm', 'add-note'), null);
});

test('G-18 decide: notes always append-merge, even with no base', () => {
  assert.deepEqual(decideOfflineSync({ syncClass: 'note', baseRevision: null, serverRevision: null }), { apply: true, rule: 'append_merge' });
  assert.deepEqual(decideOfflineSync({ syncClass: 'note', baseRevision: 1, serverRevision: 9 }), { apply: true, rule: 'append_merge' });
});

test('G-18 decide: money applies only on an exact base match', () => {
  const ok = decideOfflineSync({ syncClass: 'money', baseRevision: 3, serverRevision: 3 });
  assert.equal(ok.apply, true); assert.equal(ok.rule, 'money_base_match');
  const stale = decideOfflineSync({ syncClass: 'money', baseRevision: 3, serverRevision: 4 });
  assert.equal(stale.apply, false); assert.equal(stale.rule, 'money_base_mismatch');
  const missing = decideOfflineSync({ syncClass: 'money', baseRevision: null, serverRevision: 4 });
  assert.equal(missing.apply, false); assert.equal(missing.rule, 'money_base_missing');
  const gone = decideOfflineSync({ syncClass: 'money', baseRevision: 3, serverRevision: null });
  assert.equal(gone.apply, false); assert.equal(gone.rule, 'job_not_visible');
});

test('G-18 decide: state uses the base rules with state names', () => {
  assert.equal(decideOfflineSync({ syncClass: 'state', baseRevision: 2, serverRevision: 2 }).rule, 'base_match');
  assert.equal(decideOfflineSync({ syncClass: 'state', baseRevision: 2, serverRevision: 5 }).rule, 'state_base_mismatch');
  assert.equal(decideOfflineSync({ syncClass: 'state', baseRevision: null, serverRevision: 5 }).rule, 'state_base_missing');
});
