// test/field.proposal-options.pure.test.js — RF-05 + RF-06 (Roofr re-audit 2026-10-30): unlimited options per proposal,
// section headings, upgrades (optional add-on lines, default on/off, customer-selectable), customer multi-select, the
// hide-line flag, and the confirm step before measurements replace every mapped quantity. Pure: no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { optionSpecs, addOptionEdit, removeOptionEdit, upgradeOf, addUpgradeEdit, removeUpgradeEdit, upgradeTotals, chosenSummary, pickedOptions, needsReplaceConfirm, REPLACE_CONFIRM, buildOption, optionTotals, MAX_OPTIONS, MAX_UPGRADES } from '../src/field/proposals.js';

const cat = (id, o = {}) => ({ id, name: `Item ${id}`, type: 'material', measure_key: 'each', coverage: 1, unit: 'each', cost_cents: 10000, waste_pct: 0, tax_pct: 0, pitch_band: 'any', active: 1, supplier: null, sku: null, ...o });
const byId = (...items) => new Map(items.map(i => [i.id, i]));
const line = (catalogId, option = 'good', o = {}) => ({ id: catalogId, option, catalog_id: catalogId, qty_override: null, sort: catalogId, section: '', ...o });
const template = () => ({
  id: 1, name: 'T', min_margin_bp: null, show_qty: 1, show_unit_price: 1,
  options: { good: { option: 'good', label: 'Good', pricing: 'margin', rate_bp: 3000, description: '' }, better: { option: 'better', label: 'Better', pricing: 'margin', rate_bp: 3500, description: '' }, best: { option: 'best', label: 'Best', pricing: 'markup', rate_bp: 3000, description: '' } },
  items: [line(1), line(2, 'good', { section: 'Tear-off' }), line(1, 'better'), line(2, 'better'), line(3, 'better')],
});

test('optionSpecs: the template options that have items, in order, plus every extra option from the edits (a copy of another option with its own label and rate); the cap is enforced', () => {
  const t = template();
  assert.deepEqual(optionSpecs(t, { options: {} }).map(s => [s.key, s.label, s.items.length, s.extra]), [['good', 'Good', 2, false], ['better', 'Better', 3, false]]);
  let edits = addOptionEdit({ options: {} }, t, { label: 'Metal accent', copy_of: 'better', profit_type: 'margin', rate_pct: '45' });
  const x = Object.keys(edits.options).find(k => k.startsWith('x'));
  assert.ok(x, 'extra options get their own key');
  const specs = optionSpecs(t, edits);
  assert.deepEqual(specs.map(s => s.key), ['good', 'better', x]);
  const extra = specs[2];
  assert.equal(extra.label, 'Metal accent'); assert.equal(extra.extra, true); assert.equal(extra.copy_of, 'better');
  assert.deepEqual(extra.items.map(i => i.catalog_id), [1, 2, 3], 'the copied option lines');
  assert.equal(extra.pricing, 'margin'); assert.equal(extra.rate_bp, 4500); assert.equal(extra.mode, 'line');
  assert.throws(() => addOptionEdit(edits, t, { label: '', copy_of: 'good' }), e => e.statusCode === 400, 'a label is required');
  assert.throws(() => addOptionEdit(edits, t, { label: 'X', copy_of: 'nope' }), e => e.statusCode === 400, 'copy_of must be an option on this proposal');
  edits = removeOptionEdit(edits, x);
  assert.deepEqual(optionSpecs(t, edits).map(s => s.key), ['good', 'better']);
  assert.throws(() => removeOptionEdit(edits, 'good'), e => e.statusCode === 400, 'template options are not removed, they are priced from the template');
  let many = { options: {} };
  for (let i = 0; i < MAX_OPTIONS - 2; i++) many = addOptionEdit(many, t, { label: `O${i}`, copy_of: 'good' });
  assert.throws(() => addOptionEdit(many, t, { label: 'one more', copy_of: 'good' }), e => e.statusCode === 400 && /at most/.test(e.message));
});

test('buildOption with edits: per-line margins (mode line), a hidden line stays in the total but is flagged, a section heading set from the editor groups the line, an extra option prices its copied lines at its own rate', () => {
  const t = template();
  const items = byId(cat(1, { cost_cents: 319200 }), cat(2, { cost_cents: 12000 }), cat(3, { cost_cents: 5000 }));
  const edits = { options: { good: { mode: 'line', profit_type: 'margin', rate_bp: 3000, lines: { 2: { linked: false, rate_bp: 1000, show: false, section: 'Extras' } } } } };
  const good = buildOption(t, 'good', {}, items, null, edits);
  assert.equal(good.pricing, 'margin'); assert.equal(good.rate_bp, 3000); assert.equal(good.mode, 'line');
  assert.deepEqual(good.lines.map(l => [l.catalog_id, l.rate_bp, l.linked, l.show, l.section, l.line_total_cents, l.gross_profit_cents]), [[1, 3000, true, true, undefined, 456000, 136800], [2, 1000, false, false, 'Extras', 13333, 1333]]);
  assert.equal(good.cost_cents, 331200); assert.equal(good.subtotal_cents, 469333); assert.equal(good.gross_profit_cents, 138133);
  // migration default: no edits = the proportional share of the template price, exactly as before (lines still carry rate/linked for the editor)
  const legacy = buildOption(t, 'good', {}, items, null, { options: {} });
  assert.equal(legacy.mode, 'share'); assert.equal(legacy.subtotal_cents, Math.round(331200 * 10000 / 7000));
  assert.deepEqual(legacy.lines.map(l => [l.rate_bp, l.linked, l.show]), [[3000, true, true], [3000, true, true]]);
  // an extra option copies Better and prices at 45 % margin
  const withX = addOptionEdit({ options: {} }, t, { label: 'Metal accent', copy_of: 'better', profit_type: 'margin', rate_pct: '45' });
  const x = Object.keys(withX.options)[0];
  const xo = buildOption(t, x, {}, items, null, withX);
  assert.equal(xo.key, x); assert.equal(xo.label, 'Metal accent'); assert.equal(xo.extra, true);
  assert.equal(xo.cost_cents, 336200); assert.equal(xo.subtotal_cents, Math.round(319200 / 0.55) + Math.round(12000 / 0.55) + Math.round(5000 / 0.55));
});

test('upgrades: validated add-on lines with their own price and default on/off; totals add the selected ones (sales tax at the option rate, no discount)', () => {
  const u = upgradeOf({ name: ' Ridge vent upgrade ', description: 'Cobra vent along every ridge', price: '450.00', cost: '200', default_on: '1' });
  assert.equal(u.name, 'Ridge vent upgrade'); assert.equal(u.price_cents, 45000); assert.equal(u.cost_cents, 20000); assert.equal(u.default_on, true); assert.match(u.id, /^u[a-z0-9]{6,}$/);
  assert.throws(() => upgradeOf({ name: '', price: '1' }), e => e.statusCode === 400);
  assert.throws(() => upgradeOf({ name: 'x', price: '0' }), e => e.statusCode === 400, 'price must be more than $0');
  assert.throws(() => upgradeOf({ name: 'x', price: '-5' }), e => e.statusCode === 400);
  let edits = { options: {} };
  edits = addUpgradeEdit(edits, 'good', { name: 'Ridge vent upgrade', price: '450', default_on: '1' });
  edits = addUpgradeEdit(edits, 'good', { name: 'Gutter guards', price: '1200.50', default_on: '0' });
  const [a, b] = edits.options.good.upgrades;
  const option = optionTotals({ key: 'good', label: 'Good', ready: true, subtotal_cents: 100000, cost_cents: 70000, lines: [], upgrades: edits.options.good.upgrades }, { tax_rate_bp: 600 });
  assert.equal(option.total_cents, 106000);
  const def = upgradeTotals(option, null);
  assert.deepEqual(def.selected.map(x => x.id), [a.id], 'null = the defaults (on)');
  assert.equal(def.upgrades_cents, 45000); assert.equal(def.upgrades_tax_cents, 2700); assert.equal(def.total_cents, 106000 + 45000 + 2700);
  const both = upgradeTotals(option, [a.id, b.id]);
  assert.equal(both.upgrades_cents, 165050); assert.equal(both.total_cents, 106000 + 165050 + 9903);
  const none = upgradeTotals(option, []);
  assert.equal(none.total_cents, 106000); assert.deepEqual(none.selected, []);
  assert.deepEqual(upgradeTotals(option, ['nope']).selected, [], 'unknown ids are ignored');
  edits = removeUpgradeEdit(edits, 'good', a.id);
  assert.deepEqual(edits.options.good.upgrades.map(x => x.id), [b.id]);
  let full = { options: {} };
  for (let i = 0; i < MAX_UPGRADES; i++) full = addUpgradeEdit(full, 'good', { name: `U${i}`, price: '1' });
  assert.throws(() => addUpgradeEdit(full, 'good', { name: 'more', price: '1' }), e => e.statusCode === 400 && /at most/.test(e.message));
});

test('multi-select: pickedOptions takes one key (single) or several (multi, deduplicated, in proposal order); chosenSummary adds the chosen totals and upgrades', () => {
  const options = [
    optionTotals({ key: 'good', label: 'Good', ready: true, subtotal_cents: 100000, cost_cents: 60000, lines: [], upgrades: [{ id: 'u1', name: 'U', price_cents: 1000, default_on: false }] }, {}),
    optionTotals({ key: 'better', label: 'Better', ready: true, subtotal_cents: 200000, cost_cents: 120000, lines: [], upgrades: [] }, {}),
    optionTotals({ key: 'best', label: 'Best', ready: false, subtotal_cents: null, cost_cents: null, lines: [], upgrades: [] }, {}),
  ];
  assert.deepEqual(pickedOptions(options, { option: 'better' }, false), ['better']);
  assert.deepEqual(pickedOptions(options, { options: ['best', 'good', 'good'], option: 'better' }, true), ['good', 'best'], 'multi: options[] wins, proposal order, no duplicates');
  assert.deepEqual(pickedOptions(options, { options: 'good,better' }, true), ['good', 'better'], 'a comma list from a plain form');
  assert.throws(() => pickedOptions(options, { options: ['good', 'better'] }, false), e => e.statusCode === 400 && /one option/.test(e.message), 'single-select refuses two');
  assert.throws(() => pickedOptions(options, { option: 'nope' }, false), e => e.statusCode === 400);
  assert.throws(() => pickedOptions(options, {}, true), e => e.statusCode === 400, 'nothing picked');
  const s = chosenSummary(options, ['good', 'better'], { good: ['u1'] });
  assert.deepEqual(s.keys, ['good', 'better']); assert.equal(s.total_cents, 100000 + 1000 + 200000); assert.equal(s.label, 'Good + Better');
  assert.deepEqual(s.parts.map(p => [p.key, p.total_cents, p.upgrades.selected.map(u => u.id)]), [['good', 101000, ['u1']], ['better', 200000, []]]);
  assert.throws(() => chosenSummary(options, ['best'], {}), e => e.statusCode === 400 && /not priced/.test(e.message));
});

test('RF-06: replacing quantities (a measure switch or typed measurements) needs an explicit confirm; the message says it replaces every mapped quantity and cannot be undone', () => {
  assert.equal(needsReplaceConfirm({ measureChanged: false, manualTyped: false, confirmed: false }), null, 'nothing replaced: no confirm');
  assert.equal(needsReplaceConfirm({ measureChanged: true, manualTyped: false, confirmed: false }), REPLACE_CONFIRM);
  assert.equal(needsReplaceConfirm({ measureChanged: false, manualTyped: true, confirmed: false }), REPLACE_CONFIRM);
  assert.equal(needsReplaceConfirm({ measureChanged: true, manualTyped: true, confirmed: true }), null);
  assert.equal(needsReplaceConfirm({ measureChanged: true, manualTyped: false, confirmed: '1' }), null);
  assert.match(REPLACE_CONFIRM, /replaces every mapped quantity/i);
  assert.match(REPLACE_CONFIRM, /cannot be undone/i);
});
