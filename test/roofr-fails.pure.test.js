// The 17 Roofr click-check FAILs: pure checks for the stages, questions, work-order words,
// the sent-order delete guard, the six role names, and the starter email library.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CANONICAL_EXTRAS, CANONICAL_STAGES, DEFAULT_STATUSES } from '../src/field/boards.js';
import { stageCategory, STAGE_CATEGORIES } from '../src/field/board-view.js';
import { QUESTIONS, publicPitchChoices, readStructures, storiesOf, pitchFactor, BAND_RISE } from '../src/field/estimator-pages.js';
import { WO_STATUSES, WO_STATUS_LABELS } from '../src/field/work-orders.js';
import { deleteGuard, SENT_DELETE_GUARD } from '../src/field/order-list.js';
import { STANDARD_ROLES, presetFor } from '../src/field/settings-core.js';
import { listStarters, CATEGORIES } from '../src/crm/email-templates.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('RX-w1-08: 15 canonical stages cover all six categories', () => {
  assert.equal(DEFAULT_STATUSES.length, 9);
  assert.equal(CANONICAL_EXTRAS.length, 6);
  assert.equal(CANONICAL_STAGES.length, 15);
  for (const [label] of CANONICAL_EXTRAS) assert.ok(label.length <= 20, label);
  const cats = new Set(CANONICAL_STAGES.map(([label, kind, , journey]) => stageCategory({ label, kind, journey_step: journey })));
  for (const c of STAGE_CATEGORIES) assert.ok(cats.has(c), c);
});

test('RX-w7-12: 18 system questions, each with a key and a label', () => {
  assert.equal(QUESTIONS.length, 18);
  assert.equal(new Set(QUESTIONS.map((q) => q.key)).size, 18);
  for (const key of ['building_type', 'current_material', 'desired_material', 'timeline', 'financing', 'damage', 'insurance', 'solar', 'roof_age', 'referral', 'property_role', 'layers']) {
    assert.ok(QUESTIONS.some((q) => q.key === key), key);
  }
});

test('RX-w7-15 / RX-w7-16: pitch choices, footprint factor, single or multiple stories', () => {
  const choices = publicPitchChoices(false);
  assert.deepEqual(choices.map((c) => c.label), ['Not sure', 'Low', 'Moderate', 'Steep', 'Flat — not offered']);
  const moderate = choices.find((c) => c.value === 'medium');
  assert.equal(moderate.factor, Math.round(pitchFactor(BAND_RISE.medium) * 1000) / 1000);
  assert.notEqual(moderate.factor, 1.25);
  assert.equal(publicPitchChoices(true).find((c) => c.value === 'flat').label, 'Flat');
  const rows = readStructures({ structure_name: ['House', 'Garage'], structure_pitch: ['medium', 'flat'], structure_footprint: ['1800', ''] });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].pitch, 'medium');
  assert.equal(rows[0].footprint, 1800);
  assert.equal(storiesOf('multiple'), '2');
  assert.equal(storiesOf('single'), '1');
  assert.equal(storiesOf(''), '');
});

test('RX-w4-35 / RX-w1-37: the office status words include Viewed and Rejected', () => {
  assert.ok(WO_STATUSES.includes('viewed'));
  assert.equal(WO_STATUS_LABELS.draft, 'Draft');
  assert.equal(WO_STATUS_LABELS.dispatched, 'Sent');
  assert.equal(WO_STATUS_LABELS.viewed, 'Viewed');
  assert.equal(WO_STATUS_LABELS.accepted, 'Accepted');
  assert.equal(WO_STATUS_LABELS.in_progress, 'In progress');
  assert.equal(WO_STATUS_LABELS.done, 'Completed');
  assert.equal(WO_STATUS_LABELS.declined, 'Rejected');
});

test('RX-w4-25: a sent order says deletion will not cancel the order', () => {
  assert.match(SENT_DELETE_GUARD, /deletion will not cancel the order/);
  assert.match(deleteGuard('sent').warning, /If the order has 'Sent' status, deletion will not cancel the order/);
  assert.equal(deleteGuard('draft').needs_confirm, false);
});

test('RX-w6-13: the six named standard roles, with the older names still resetting', () => {
  assert.deepEqual(STANDARD_ROLES.map((r) => r.name), ['Company Admin', 'General Staff', 'Sales Representative', 'Production Manager', 'Office Admin', 'Field Technician']);
  assert.deepEqual(presetFor('Field tech'), STANDARD_ROLES.find((r) => r.name === 'Field Technician').permissions);
});

test('RX-w5-28 / RX-w5-29: 11 starters and the material-order and work-order categories', () => {
  assert.equal(listStarters().length, 11);
  assert.ok(CATEGORIES.includes('Material orders'));
  assert.ok(CATEGORIES.includes('Work orders'));
  assert.ok(CATEGORIES.includes('Invoices'));
});

test('the pages a click-check opens carry the controls', () => {
  const board = read('../views/tools/field-board.ejs');
  assert.match(board, /stage-categories/);
  const library = read('../views/tools/crm-email-library.ejs');
  assert.match(library, /Add template/);
  assert.match(library, /<select name="category"/);
  const estimator = read('../views/tools/field-estimator.ejs');
  assert.match(estimator, /roofr-estimator-financing\.ejs/);
  const financing = read('../views/partials/roofr-estimator-financing.ejs');
  assert.match(financing, /name="financing_months"/);
  assert.match(financing, /name="financing_apr"/);
  assert.match(estimator, /System questions/);
  const estimate = read('../views/public/estimate.ejs');
  assert.match(estimate, /Does any building have multiple stories/);
  assert.match(estimate, /Each building/);
  assert.match(estimate, /Request a free proposal/);
  assert.match(estimate, /Schedule a free consultation/);
  const measure = read('../views/tools/field-measure.ejs');
  for (const label of ['Left 1°', 'Right 1°', 'Left 10°', 'Right 10°', 'Snapping', 'Grid', 'Crosshair', 'Show measurements', 'Zoom in', 'Zoom out']) {
    assert.match(measure, new RegExp(label.replace(/[°]/g, '°')));
  }
  const image = read('../public/field-measure-image.js');
  assert.match(image, /rotate-left-1/);
  assert.match(image, /state\.snapOn/);
  const workspace = read('../views/settings/workspace.ejs');
  assert.match(workspace, /Job title/);
  assert.match(workspace, /About you/);
  assert.match(workspace, /name="photo_url"/);
  const team = read('../views/partials/i-team-roles.ejs');
  assert.match(team, /Manage members/);
  assert.match(team, /Reset all to defaults/);
  const orders = read('../views/tools/field-orders.ejs');
  assert.match(orders, /r\.guard\.warning/);
});
