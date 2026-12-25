// test/journey.test.js: the journey mapping both ways. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JOURNEYS, STEP_OF_STATUS, stepOfJob, stepOfStage, fieldStatusFor, nextStep, actionsFor, stepperOf, bookForDomain, stepHalf, isSoldStep, PIPELINE_NAME } from '../src/journey.js';
import { STATUSES } from '../src/field/store.js';
import { DEFAULT_STATUSES, JOURNEY_STEPS } from '../src/field/boards.js';

test('every Field status maps to one journey step and back', () => {
  const want = { 'Needs Bid': 'visit_scheduled', 'Bid Submitted': 'bid_sent', Sold: 'won', Scheduled: 'scheduled', 'In Progress': 'in_progress', Completed: 'done', Invoiced: 'invoiced', Paid: 'paid', Canceled: 'lost' };
  for (const s of STATUSES) {
    assert.equal(stepOfJob({ status: s }), want[s], s);
    assert.equal(fieldStatusFor(want[s]), s, `step ${want[s]} → ${s}`);
  }
  assert.deepEqual(STEP_OF_STATUS, want);
  // boards.js seeds the same mapping for built-in statuses (migration 104); the two must never drift.
  for (const [label, , , step] of DEFAULT_STATUSES) assert.equal(STEP_OF_STATUS[label], step, label);
  for (const k of JOURNEY_STEPS) assert.ok(JOURNEYS.roofing.some(s => s.key === k), `boards.JOURNEY_STEPS ${k} is a roofing step`);
});

test('steps without a Field status never name one; review steps are derived from Paid', () => {
  for (const k of ['new_lead', 'contacted', 'review_asked', 'review_received']) assert.equal(fieldStatusFor(k), null, k);
  assert.equal(stepOfJob({ status: 'Paid' }, { reviewAsked: true }), 'review_asked');
  assert.equal(stepOfJob({ status: 'Paid' }, { reviewAsked: true, reviewReceived: true }), 'review_received');
  assert.equal(stepOfJob({ status: 'Sold' }, { reviewReceived: true }), 'won', 'review flags only matter once Paid');
  assert.equal(stepOfJob({ status: '' }), null);
  assert.equal(stepOfJob({ status: 'Waiting on HOA' }, { statusStep: 'scheduled' }), 'scheduled', 'a custom status keys on its journey_step');
  assert.equal(stepOfJob({ status: 'Waiting on HOA' }), null, 'unknown label without a step = no step');
});

test('roofing and realty journeys: order, halves, next steps and actions', () => {
  assert.deepEqual(JOURNEYS.roofing.map(s => s.key), ['new_lead', 'contacted', 'visit_scheduled', 'bid_sent', 'won', 'lost', 'scheduled', 'in_progress', 'done', 'invoiced', 'paid', 'review_asked', 'review_received']);
  assert.deepEqual(JOURNEYS.realty.map(s => s.key), ['new_lead', 'contacted', 'consult', 'listed_or_showing', 'under_contract', 'closed', 'lost', 'review_asked', 'review_received']);
  assert.equal(stepHalf('won'), 'crm'); assert.equal(stepHalf('scheduled'), 'field');
  assert.equal(nextStep('bid_sent'), 'won'); assert.equal(nextStep('won'), 'scheduled', 'lost is off the main path');
  assert.equal(nextStep('review_received'), null); assert.equal(nextStep('lost'), null);
  assert.deepEqual(actionsFor('new_lead'), [{ step: 'contacted', label: 'Mark contacted' }]);
  assert.deepEqual(actionsFor('contacted'), [{ step: 'visit_scheduled', label: 'Schedule visit' }]);
  assert.deepEqual(actionsFor('visit_scheduled'), [{ step: 'bid_sent', label: 'Mark bid sent' }]);
  assert.deepEqual(actionsFor('bid_sent'), [{ step: 'won', label: 'Won' }, { step: 'lost', label: 'Lost' }]);
  assert.deepEqual(actionsFor('under_contract', 'realty'), [{ step: 'closed', label: 'Closed' }, { step: 'lost', label: 'Lost' }]);
  assert.equal(nextStep('closed', 'realty'), 'review_asked');
  assert.equal(isSoldStep('in_progress'), true); assert.equal(isSoldStep('bid_sent'), false); assert.equal(isSoldStep('lost'), false);
  assert.equal(stepOfStage({ journey_step: 'bid_sent' }), 'bid_sent'); assert.equal(stepOfStage({ journey_step: null }), null); assert.equal(stepOfStage({ journey_step: 'nope' }), null);
  assert.equal(PIPELINE_NAME, 'Customer journey');
});

test('book from the project domain matches src/routes/simple.js verticalFor (repair folds into roofing)', () => {
  assert.equal(bookForDomain('acmeroofing.example'), 'roofing');
  assert.equal(bookForDomain('acmeproperty.example'), 'realty');
  assert.equal(bookForDomain('acmerepair.example'), 'roofing');
  assert.equal(bookForDomain('RoofHomes.com'), 'roofing', 'roof wins, as in verticalFor');
  assert.equal(bookForDomain(''), 'roofing');
});

test('stepper: done / current / todo, Lost shown as its own state', () => {
  const s = stepperOf('in_progress');
  assert.equal(s.label, 'In progress'); assert.equal(s.total, 12); assert.equal(s.index, 6);
  assert.deepEqual(s.steps.slice(4, 8).map(x => x.state), ['done', 'done', 'current', 'todo']);
  const l = stepperOf('lost');
  assert.equal(l.lost, true); assert.equal(l.label, 'Lost'); assert.ok(l.steps.every(x => x.state === 'todo'));
  assert.equal(stepperOf(null).label, 'Not started');
});
