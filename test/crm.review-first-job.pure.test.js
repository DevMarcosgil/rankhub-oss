// test/crm.review-first-job.pure.test.js — the first-job review recipe and the "a|b|c" filter alternatives, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const wf = await import('../src/crm/workflows.js');

test('matches(): a filter value may list alternatives with |; plain values and days keep their meaning', () => {
  const f = { status: 'Completed|Invoiced|Paid', days: '1' };
  assert.ok(wf.matches(f, { status: 'Paid', days: 1 }));
  assert.ok(wf.matches(f, { status: 'Invoiced', days: 4 }));
  assert.ok(wf.matches(f, { status: 'Completed', days: 1 }));
  assert.ok(!wf.matches(f, { status: 'Scheduled', days: 9 }), 'other statuses never match');
  assert.ok(!wf.matches(f, { status: 'Paid', days: 0 }), 'days is still at-least');
  assert.ok(!wf.matches(f, { status: 'Completed|Invoiced|Paid', days: 2 }), 'the literal list is not a value');
  assert.ok(wf.matches({ status: 'Paid' }, { status: 'Paid' }));
  assert.ok(!wf.matches({ status: 'Paid' }, { status: 'paid' }), 'equality stays exact');
  assert.ok(wf.matches({ status: '' }, { status: 'anything' }), 'an empty filter is no filter');
  assert.ok(wf.matches({ status: ' Paid | Invoiced ' }, { status: 'Invoiced' }), 'spaces around alternatives are ignored');
});

test('recipe first_job_review_request: validates, keeps its filters, guards with the tag, ends on a known step', () => {
  const r = wf.RECIPES.find((x) => x.key === 'first_job_review_request');
  assert.ok(r, 'recipe present');
  const def = wf.validateDefinition(r.definition);
  assert.equal(def.trigger.type, 'job_stale_status');
  assert.deepEqual(def.trigger.filters, { status: 'Completed|Invoiced|Paid', days: '1' });
  assert.deepEqual(def.steps.map((s) => s.type), ['if_else', 'send_review_request', 'add_contact_tag', 'end']);
  const check = def.steps[0];
  assert.deepEqual([check.config.field, check.config.op, check.config.value, check.config.then, check.config.else], ['tag', 'has', 'review-requested', 'done', 'ask']);
  assert.equal(def.steps[1].config.channel, 'email');
  assert.equal(def.steps[2].config.tag, 'review-requested');
  assert.deepEqual(wf.stepConfigErrors(def), [], 'publishable as is');
});
