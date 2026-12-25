// test/field.template-carry.pure.test.js — Roofr L2 RX-w3-33 (save as template), no database: the pure shaping that
// turns a proposal's option edits into a template's option defaults (templates.js defaultsFromEdits). The shape is the
// one the template option save documents: a base option keeps only its upgrades, minimum rate and the two switches; an
// added option keeps the option it copies plus its own label, description, profit and upgrades; estimate settings ride
// along; everything else in an edit (lines, notes, per-proposal state) is not template material.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultsFromEdits } from '../src/field/templates.js';

const upgrade = { id: 'uabc1234', name: 'Impact-resistant shingles', description: '', price_cents: 45000, cost_cents: null, default_on: true };

test('a base option carries only its upgrades, minimum rate and switches — never its lines or rate', () => {
  const out = defaultsFromEdits({ options: { good: { upgrades: [upgrade], min_rate_bp: 2500, min_on: false, default_on: false, lines: { 7: { qty: 3 } }, rate_bp: 4000, label: 'Good' } } });
  assert.deepEqual(out.options.good, { upgrades: [upgrade], min_rate_bp: 2500, min_on: false, default_on: false });
});

test('a base option with nothing template-shaped in its edit carries nothing', () => {
  const out = defaultsFromEdits({ options: { better: { lines: { 7: { qty: 3 } }, note: 'x' }, best: {} } });
  assert.deepEqual(out, { options: {} });
});

test('an added option carries the option it copies, its label, description, profit and upgrades — with empty lines', () => {
  const out = defaultsFromEdits({ options: { x1: { copy_of: 'better', label: 'Premium', description: 'Everything in Better, plus', profit_type: 'markup', rate_bp: 3000, upgrades: [upgrade], lines: { 9: { qty: 1 } } } } });
  assert.deepEqual(out.options.x1, { copy_of: 'better', label: 'Premium', description: 'Everything in Better, plus', profit_type: 'markup', rate_bp: 3000, mode: 'line', lines: {}, upgrades: [upgrade] });
});

test('an added option whose edit lost the option it copies cannot be held by a template and is skipped', () => {
  const out = defaultsFromEdits({ options: { x2: { label: 'Orphan', upgrades: [upgrade] } } });
  assert.deepEqual(out, { options: {} });
});

test('estimate settings carry only the four template keys, booleans only', () => {
  const out = defaultsFromEdits({ options: {}, settings: { show_line_subtotals: false, multi_select: true, expires: false, round_qty: 'yes' } });
  assert.deepEqual(out.settings, { show_line_subtotals: false, multi_select: true });
});

test('garbage in, empty defaults out', () => {
  for (const bad of [null, undefined, 'x', 4, [], { options: 'no' }, { options: { good: 'no' } }]) assert.deepEqual(defaultsFromEdits(bad), { options: {} });
});
