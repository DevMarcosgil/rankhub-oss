// test/field.proposal-line-edits.pure.test.js — Roofr lane L2 (2026-11-01). No database. Per-line edits on a proposal option
// (RC-F), the adjusted subtotal (RX-w8-20), sales tax per line / option / override (RX-w8-22), the show toggles (RX-w8-23,
// RX-w3-33), duplicate option (RX-w3-29), minimum % (RX-w3-32). Check values come from docs/re/roofr/walk-2026-11-01/CLICKS.md:
// 1,726.11 sq ft, coverage 32.8, $38, waste 10%, 30% margin -> qty 52.63, adjusted 58, COGS $2,204.00, price $3,148.57; an
// adjusted subtotal of $3,200.00 on that COGS gives gross profit $996.00.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const G = await import('../src/field/geometry.js');
const PR = await import('../src/field/proposals.js');
const LE = await import('../src/field/line-edits.js');

const totals = G.manualTotals({ area_pitched_sqft: '1726.11' });
const hdz = (extra = {}) => ({ id: 7, name: 'Timberline HDZ', type: 'material', active: 1, pitch_band: 'any', measure_keys: ['area_pitched_sqft'], measure_key: 'area_pitched_sqft', coverage: 32.8, unit: 'bundle', waste_pct: 0, tax_pct: 0, cost_cents: 3800, tax_rates: [], ...extra });
const tpl = (rate_bp = 3000) => ({ options: { good: { label: 'Good', pricing: 'margin', rate_bp } }, items: [{ id: 1, option: 'good', catalog_id: 7, qty_override: null, sort: 0 }] });
const byId = (item = hdz()) => new Map([[7, item]]);
const edits = (o) => ({ options: { good: o } });
const build = (e, waste = null, round = 1, item) => PR.buildOption(tpl(), 'good', totals, byId(item), waste, e, round);
const L = (o) => o.lines[0];

test('Roofr check values: coverage 32.8, $38, waste 10% typed on the line -> qty 52.63, adjusted 58, COGS $2,204.00, price $3,148.57', () => {
  const o = build(edits({ lines: { 7: { waste_pct: 10 } } }));
  assert.equal(L(o).quantity, 52.63); assert.equal(L(o).qty, 58); assert.equal(L(o).unit_cost_cents, 3800);
  assert.equal(o.cost_cents, 220400); assert.equal(o.subtotal_cents, 314857); assert.equal(o.gross_profit_cents, 94457);
  assert.equal(L(o).waste_pct, 10); assert.equal(L(o).typed.waste_pct, 10);
});

test('every line field is typed on the proposal and wins over the catalog; the catalog row is not touched', () => {
  const cat = hdz(); const before = JSON.stringify(cat);
  const o = build(edits({ lines: { 7: { coverage: 40, waste_pct: 0, unit_cost_cents: 5000 } } }), null, 1, cat);
  assert.equal(L(o).quantity, 43.15); assert.equal(L(o).qty, 44); assert.equal(L(o).unit_cost_cents, 5000); assert.equal(o.cost_cents, 220000);
  assert.equal(JSON.stringify(cat), before);
  const q = build(edits({ parts: { add: [], remove: [], qty: { 7: 12 } } }));
  assert.equal(L(q).qty, 12); assert.equal(q.cost_cents, 45600);
  const map = build(edits({ lines: { 7: { measure_keys: ['squares_pitched'], coverage: 10 } } }));
  assert.deepEqual(L(map).measure_keys, ['squares_pitched']); assert.equal(L(map).qty, 2);
});

test('waste is typed: the proposal waste does not replace a line waste, and the measure recommendation is never auto-applied', () => {
  const typed = build(edits({ lines: { 7: { waste_pct: 10 } } }), 8);
  assert.equal(L(typed).qty, 58, 'line 10% beats the proposal 8%');
  const proposalOnly = build(null, 8);
  assert.equal(L(proposalOnly).qty, 57, 'a typed proposal waste still applies to a line that has none typed');
  const none = build(null, null);
  assert.equal(L(none).qty, 53, 'blank waste: the item keeps its own (0%)');
});

test('a proposal with no edits prices exactly as before (bit for bit)', () => {
  const plain = build(null, 8); const empty = build({ options: {} }, 8); const stripped = build(edits({}), 8);
  for (const o of [empty, stripped]) { assert.equal(o.subtotal_cents, plain.subtotal_cents); assert.equal(o.cost_cents, plain.cost_cents); assert.equal(L(o).qty, L(plain).qty); }
  assert.equal(plain.subtotal_cents, 309429, 'the 8% default case from the walk: 57 bundles, $3,094.29');
  assert.equal(plain.adjustment_cents, 0); assert.equal(plain.tax_override_cents, null);
  const t = PR.optionTotals(plain, { tax_rate_bp: 600 });
  assert.equal(t.tax_cents, Math.round(309429 * 600 / 10000)); assert.equal(t.total_cents, 309429 + t.tax_cents);
});

test('RX-w8-20 adjusted subtotal: override 3,200.00 on COGS 2,204.00 gives gross profit 996.00 and the margin follows', () => {
  const o = build(edits({ lines: { 7: { waste_pct: 10 } }, subtotal_override_cents: 320000 }));
  assert.equal(o.calc_subtotal_cents, 314857); assert.equal(o.subtotal_cents, 320000); assert.equal(o.adjustment_cents, 5143);
  assert.equal(o.cost_cents, 220400); assert.equal(o.gross_profit_cents, 99600);
  const t = PR.optionTotals(o, { tax_rate_bp: 0 });
  assert.equal(t.margin_bp, 3113, '996 / 3,200 = 31.13%'); assert.equal(t.total_cents, 320000);
  const cleared = build(edits({ lines: { 7: { waste_pct: 10 } } }));
  assert.equal(cleared.subtotal_cents, 314857, 'blank clears the override');
});

test('RX-w8-22 sales tax: one rate on the proposal; a line with its own rate; an exempt line; a typed option tax', () => {
  const two = { options: { good: { label: 'Good', pricing: 'margin', rate_bp: 3000 } }, items: [{ id: 1, option: 'good', catalog_id: 7, qty_override: null, sort: 0 }, { id: 2, option: 'good', catalog_id: 8, qty_override: null, sort: 1 }] };
  const items = new Map([[7, hdz()], [8, hdz({ id: 8, name: 'Nails', measure_keys: [], measure_key: 'each', coverage: 1, cost_cents: 1000, unit: 'box' })]]);
  const make = (e) => PR.buildOption(two, 'good', totals, items, null, e, 1);
  const base = make(null);
  assert.equal(base.lines.length, 2);
  const flat = PR.optionTotals(base, { tax_rate_bp: 600 });
  assert.equal(flat.tax_cents, Math.round(flat.subtotal_cents * 600 / 10000), 'no line rates: the original formula');
  const mixed = make(edits({ lines: { 8: { tax_bp: 0 } } }));
  const m = PR.optionTotals(mixed, { tax_rate_bp: 600 });
  const l0 = mixed.lines[0].line_total_cents;
  assert.equal(m.tax_cents, Math.round(l0 * 600 / 10000), 'the exempt line adds no tax; the other pays 6%'); assert.equal(m.tax_mixed, true);
  assert.equal(m.total_cents, m.subtotal_cents + m.tax_cents);
  const own = make(edits({ lines: { 8: { tax_bp: 1000 } } }));
  const w = PR.optionTotals(own, { tax_rate_bp: 600 });
  assert.equal(w.tax_cents, Math.round(own.lines[0].line_total_cents * 0.06) + Math.round(own.lines[1].line_total_cents * 0.10));
  const typed = make(edits({ tax_override_cents: 12345 }));
  const ty = PR.optionTotals(typed, { tax_rate_bp: 600 });
  assert.equal(ty.tax_cents, 12345); assert.equal(ty.tax_overridden, true); assert.equal(ty.total_cents, ty.subtotal_cents + 12345);
  const disc = PR.optionTotals(mixed, { tax_rate_bp: 600, discount_cents: 10000 });
  assert.equal(disc.total_cents, disc.subtotal_cents - 10000 + disc.tax_cents, 'discount spreads over the lines before tax');
});

test('editsFromInput: every new line field, option field and setting reads from the form and clears when blank', () => {
  const e = PR.editsFromInput({
    oe__good__line__7__coverage: '32.8', oe__good__line__7__waste_pct: '10', oe__good__line__7__unit_cost: '$38.00', oe__good__line__7__qty: '12', oe__good__line__7__mapping: 'area_pitched_sqft', oe__good__line__7__tax_pct: '6.5',
    oe__good__subtotal_override: '3,200.00', oe__good__tax_override: '150', oe__good__min_rate_pct: '25', setting__show_line_subtotals: '0', setting__show_section_subtotals: '1',
  }, { options: {} });
  const o = e.options.good; const l = o.lines['7'];
  assert.equal(l.coverage, 32.8); assert.equal(l.waste_pct, 10); assert.equal(l.unit_cost_cents, 3800); assert.deepEqual(l.measure_keys, ['area_pitched_sqft']); assert.equal(l.tax_bp, 650);
  assert.equal(o.parts.qty['7'], 12); assert.equal(o.subtotal_override_cents, 320000); assert.equal(o.tax_override_cents, 15000); assert.equal(o.min_rate_bp, 2500);
  assert.deepEqual(e.settings, { show_line_subtotals: false, show_section_subtotals: true });
  const back = PR.editsFromInput({ oe__good__line__7__coverage: '', oe__good__line__7__waste_pct: '', oe__good__line__7__unit_cost: '', oe__good__line__7__qty: '', oe__good__line__7__mapping: '', oe__good__line__7__tax_pct: '', oe__good__subtotal_override: '', oe__good__tax_override: '' }, e);
  assert.deepEqual(back.options.good.lines['7'], { rate_bp: null, linked: true, show: true, section: '' });
  assert.equal(back.options.good.parts, undefined); assert.equal(back.options.good.subtotal_override_cents, undefined); assert.equal(back.options.good.tax_override_cents, undefined);
  assert.deepEqual(back.settings, e.settings, 'settings survive an unrelated edit');
  assert.throws(() => PR.editsFromInput({ oe__good__line__7__coverage: '0' }, { options: {} }), /Coverage/);
  assert.throws(() => PR.editsFromInput({ oe__good__line__7__waste_pct: '101' }, { options: {} }), /Waste/);
  assert.throws(() => PR.editsFromInput({ oe__good__line__7__mapping: 'nope_ft' }, { options: {} }), /unknown measurement field/);
  assert.throws(() => PR.editsFromInput({ oe__good__line__7__tax_pct: 'x' }, { options: {} }), /number/);
});

test('remove a line and bring it back from the Roof parts ticks; settings and edits survive editsOf', () => {
  const gone = PR.editsFromInput({ oe__good__line__7__remove: '1' }, { options: {} });
  assert.deepEqual(gone.options.good.parts.remove, [7]);
  assert.equal(PR.optionSpecs(tpl(), gone).find(s => s.key === 'good').items.length, 0, 'the only line is gone');
  const back = PR.applyPicks(gone, tpl(), 'good', new Set([7]), new Set([7]));
  assert.equal(PR.optionSpecs(tpl(), back).find(s => s.key === 'good').items.length, 1);
  const withSettings = { options: {}, settings: { show_line_subtotals: false } };
  assert.deepEqual(PR.editsOf(JSON.stringify(withSettings)).settings, { show_line_subtotals: false });
  assert.deepEqual(LE.settingsOf(withSettings), { show_line_subtotals: false, show_section_subtotals: true, expires: true, expires_days: 30, trip_credit_cents: null, priority_pct: null, offer_financing: false });
  assert.deepEqual(LE.settingsOf(null), { show_line_subtotals: true, show_section_subtotals: true, expires: true, expires_days: 30, trip_credit_cents: null, priority_pct: null, offer_financing: false });
});

test('RX-w3-32 minimum %: an option under its own minimum is flagged, in its own profit type', () => {
  const o = build(edits({ min_rate_bp: 3500 }));
  const t = PR.optionTotals(o, { tax_rate_bp: 0 });
  assert.equal(t.margin_bp, 3000); assert.equal(t.below_min_margin, true, '30% margin under a 35% minimum');
  assert.equal(PR.optionTotals(build(edits({ min_rate_bp: 3000 })), {}).below_min_margin, false, 'at the minimum is fine');
  assert.equal(PR.optionTotals(build(edits({})), {}).below_min_margin, false);
});

test('RX-w6-10 workspace default: a blank rate on a new option takes the default % and minimum; a typed one wins; no default changes nothing', () => {
  const template = { options: { good: { label: 'Good', pricing: 'margin', rate_bp: 3000 } }, items: [{ id: 1, option: 'good', catalog_id: 7, qty_override: null, sort: 0 }] };
  const prof = { proposal_profit_type: 'markup', proposal_default_rate_bp: 3500, proposal_min_rate_bp: 2000 };
  const add = (input) => PR.addOptionEdit({ options: {} }, template, PR.withProfitDefaults({ label: 'Metal', copy_of: 'good', ...input }, prof)).options.x1;
  const blank = add({ profit_type: 'markup', rate_pct: '' });
  assert.equal(blank.profit_type, 'markup'); assert.equal(blank.rate_bp, 3500); assert.equal(blank.min_rate_bp, 2000);
  const typed = add({ profit_type: 'margin', rate_pct: '28', min_rate_pct: '22' });
  assert.equal(typed.rate_bp, 2800); assert.equal(typed.min_rate_bp, 2200);
  const none = PR.addOptionEdit({ options: {} }, template, PR.withProfitDefaults({ label: 'Metal', copy_of: 'good' }, { proposal_profit_type: 'margin', proposal_default_rate_bp: null, proposal_min_rate_bp: null })).options.x1;
  assert.equal(none.rate_bp, 3000, 'the template rate stands'); assert.equal(none.min_rate_bp, undefined);
});

test('2026-11-13 trip fee credit and priority scheduling: parsed from the editor, blank clears, bad values refused, other settings kept', () => {
  const e = PR.editsFromInput({ setting__trip_credit: '$125.00', setting__priority_pct: '15%', setting__expires_days: '14' }, { options: {} });
  assert.equal(e.settings.trip_credit_cents, 12500); assert.equal(e.settings.priority_pct, 15); assert.equal(e.settings.expires_days, 14);
  const s = LE.settingsOf(e);
  assert.equal(s.trip_credit_cents, 12500); assert.equal(s.priority_pct, 15);
  const kept = PR.editsFromInput({ oe__good__label: 'Option A' }, e);
  assert.equal(kept.settings.trip_credit_cents, 12500, 'an unrelated edit keeps them'); assert.equal(kept.settings.priority_pct, 15);
  const off = PR.editsFromInput({ setting__trip_credit: '', setting__priority_pct: ' ' }, e);
  assert.equal(off.settings.trip_credit_cents, undefined); assert.equal(off.settings.priority_pct, undefined); assert.equal(off.settings.expires_days, 14);
  assert.equal(LE.settingsOf(off).trip_credit_cents, null); assert.equal(LE.settingsOf(off).priority_pct, null);
  assert.throws(() => PR.editsFromInput({ setting__trip_credit: '0' }, { options: {} }), /Trip fee credit/);
  assert.throws(() => PR.editsFromInput({ setting__trip_credit: '10000.01' }, { options: {} }), /Trip fee credit/);
  assert.throws(() => PR.editsFromInput({ setting__trip_credit: 'abc' }, { options: {} }), /Trip fee credit/);
  assert.throws(() => PR.editsFromInput({ setting__priority_pct: '0' }, { options: {} }), /Priority scheduling/);
  assert.throws(() => PR.editsFromInput({ setting__priority_pct: '100.5' }, { options: {} }), /Priority scheduling/);
  assert.equal(PR.editsFromInput({ setting__priority_pct: '100' }, { options: {} }).settings.priority_pct, 100);
  assert.equal(LE.settingsOf({ settings: { trip_credit_cents: -5, priority_pct: 101 } }).trip_credit_cents, null, 'a bad stored value reads as off');
  assert.equal(LE.settingsOf({ settings: { trip_credit_cents: -5, priority_pct: 101 } }).priority_pct, null);
});

test('2026-11-13 offer notes: the two lines, priority priced per ready option from its customer total, nothing when off', () => {
  const options = [{ key: 'good', label: 'Option A', ready: true, total_cents: 150606 }, { key: 'better', label: 'Option B', ready: true, total_cents: 99999 }, { key: 'best', label: 'Best', ready: false, total_cents: null }];
  const n = LE.offerNotes({ trip_credit_cents: 12500, priority_pct: 15, options });
  assert.deepEqual(n, [
    'Trip fee: $125.00 for the visit and inspection, credited in full toward the option you approve.',
    'Priority scheduling: add 15% to any option (Option A $1,731.97; Option B $1,149.99) and we finish by the end of the week we start, or the priority fee is waived.',
  ]);
  assert.equal(LE.priorityCents(150606, 15), 173197); assert.equal(LE.priorityCents(99999, 15), 114999, '114998.85 rounds to cents');
  assert.match(LE.offerNotes({ priority_pct: 12.5, options })[0], /add 12\.5% to any option \(Option A \$1,694\.32;/);
  assert.deepEqual(LE.offerNotes({ trip_credit_cents: null, priority_pct: null, options }), []);
  assert.deepEqual(LE.offerNotes({ priority_pct: 15, options: [options[2]] }), [], 'no ready option: no priority line');
  assert.equal(options[0].total_cents, 150606, 'totals untouched');
});

test('2026-11-13 two options: a template with items only on Good and Better gives a two-option proposal, labels typed per proposal', () => {
  const template = { options: { good: { label: 'Good', pricing: 'margin', rate_bp: 3000 }, better: { label: 'Better', pricing: 'margin', rate_bp: 3000 }, best: { label: 'Best', pricing: 'margin', rate_bp: 3000 } },
    items: [{ id: 1, option: 'good', catalog_id: 7, qty_override: null, sort: 0 }, { id: 2, option: 'better', catalog_id: 7, qty_override: null, sort: 0 }] };
  const e = PR.editsFromInput({ oe__good__label: 'Option A', oe__better__label: 'Option B' }, { options: {} });
  assert.deepEqual(PR.optionSpecs(template, e).map(s => [s.key, s.label]), [['good', 'Option A'], ['better', 'Option B']]);
});

test('RX-w3-32 switches: only the off state is stored; an untouched option reads and prices exactly as before', () => {
  const off = PR.editsFromInput({ oe__good__default_on: ['0', '1'], oe__good__min_on: ['0'] }, { options: {} });
  assert.equal(off.options.good.default_on, undefined, 'hidden 0 then checked 1 means on, nothing stored');
  assert.equal(off.options.good.min_on, false);
  const both = PR.editsFromInput({ oe__good__default_on: '0', oe__good__min_on: '0' }, { options: {} });
  assert.deepEqual([both.options.good.default_on, both.options.good.min_on], [false, false]);
  const back = PR.editsFromInput({ oe__good__default_on: ['0', '1'], oe__good__min_on: ['0', '1'] }, both);
  assert.equal(back.options.good.default_on, undefined); assert.equal(back.options.good.min_on, undefined);
  const spec = PR.optionSpecs(tpl(), { options: {} }).find(s => s.key === 'good');
  assert.deepEqual([spec.default_on, spec.min_on], [true, true]);
  const plain = build({ options: {} }); const same = build(edits({ min_rate_bp: null }));
  assert.equal(plain.subtotal_cents, same.subtotal_cents); assert.equal(plain.default_on, true); assert.equal(plain.min_on, true);
});

test('RX-w3-32 Minimum off: neither the option minimum nor the template minimum flags it or blocks Ready to share', () => {
  const own = build(edits({ min_rate_bp: 3500, min_on: false }));
  assert.equal(own.min_rate_bp, 3500, 'the typed number is kept');
  assert.equal(PR.optionTotals(own, {}).below_min_margin, false);
  assert.equal(PR.optionTotals(build(edits({ min_rate_bp: 3500 })), {}).below_min_margin, true, 'same option with the switch on is flagged');
  const tplMin = { ...tpl(), min_margin_bp: 3500 };
  const tOn = PR.buildOption(tplMin, 'good', totals, byId(), null, edits({}), 1);
  const tOff = PR.buildOption(tplMin, 'good', totals, byId(), null, edits({ min_on: false }), 1);
  assert.equal(PR.optionTotals(tOn, {}).below_min_margin, true, 'template minimum 35% over a 30% option');
  assert.equal(PR.optionTotals(tOff, {}).below_min_margin, false);
  assert.equal(PR.optionTotals(tOff, { discount_cents: 50000 }).below_min_margin, false, 'a discount does not bring it back');
});

test('RX-w3-32 Default off: no line follows the option rate; lines keep their own typed rate (no reprice), a bare line is incomplete', () => {
  const line = { mode: 'line', rate_bp: 3000 };
  const on = build(edits({ ...line }));
  const frozen = build(edits({ ...line, default_on: false, lines: { 7: { rate_bp: 3000, linked: true, show: true, section: '' } } }));
  assert.equal(frozen.subtotal_cents, on.subtotal_cents, 'switching the default off at the same rates changes no price');
  assert.equal(frozen.ready, true); assert.equal(L(frozen).rate_bp, 3000);
  const moved = build(edits({ mode: 'line', rate_bp: 4000, default_on: false, lines: { 7: { rate_bp: 3000, linked: true, show: true, section: '' } } }));
  assert.equal(moved.subtotal_cents, on.subtotal_cents, 'editing the off default reprices nothing');
  const followed = build(edits({ mode: 'line', rate_bp: 4000 }));
  assert.notEqual(followed.subtotal_cents, on.subtotal_cents, 'control: with the default on the line follows 40%');
  const bare = build(edits({ ...line, default_on: false }));
  assert.equal(bare.ready, false); assert.equal(bare.subtotal_cents, null);
  assert.ok(bare.incomplete.some(t => /no rate of its own/.test(t)));
  const markup = build(edits({ mode: 'line', profit_type: 'markup', rate_bp: 3000, default_on: false, lines: { 7: { rate_bp: 5000, linked: false, show: true, section: '' } } }));
  assert.equal(L(markup).rate_bp, 5000); assert.equal(markup.pricing, 'markup');
});
