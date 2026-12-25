// test/field.proposal-margins.pure.test.js — RF-04 (Roofr re-audit 2026-10-30): option-level profit type (margin | markup),
// per-line margins linked to the option margin, unlink/relink, live COGS / subtotal / gross profit. Pure: no database.
// Numbers follow HOW-IT-WORKS-estimator.md 1c: HDZ 84 bundles x $38 = COGS $3,192; at 30 % margin subtotal $4,560 and
// gross profit $1,368; the markup variant at 30 % gives $4,149.60 and $957.60.
import test from 'node:test';
import assert from 'node:assert/strict';
import { priceLinesByMargin, lineRateOf, unlinkLine, relinkLine, profitOf, marginToMarkupBp, markupToMarginBp, PROFIT_TYPES } from '../src/field/templates.js';
import { editsFromInput, editsOf, PRICING_MODES } from '../src/field/proposals.js';

const hdz = () => ({ key: '7', catalog_id: 7, name: 'Timberline HDZ', qty: 84, unit_cost_cents: 3800, cost_cents: 319200 });
const starter = () => ({ key: '8', catalog_id: 8, name: 'Pro-Start starter', qty: 2, unit_cost_cents: 6000, cost_cents: 12000 });

test('HDZ example: COGS 3,192.00 at 30 % margin prices 4,560.00 with gross profit 1,368.00; markup 30 % prices 4,149.60 (GP 957.60)', () => {
  const m = priceLinesByMargin([hdz()], { profit_type: 'margin', rate_bp: 3000 });
  assert.equal(m.ready, true);
  assert.equal(m.cost_cents, 319200);
  assert.equal(m.price_cents, 456000);
  assert.equal(m.gross_profit_cents, 136800);
  assert.equal(m.effective_margin_bp, 3000);
  assert.equal(m.lines[0].price_cents, 456000);
  assert.equal(m.lines[0].gross_profit_cents, 136800);
  assert.equal(m.lines[0].unit_price_cents, 5429, 'unit price = line price / qty, rounded');
  assert.equal(m.lines[0].rate_bp, 3000);
  assert.equal(m.lines[0].linked, true);
  const k = priceLinesByMargin([hdz()], { profit_type: 'markup', rate_bp: 3000 });
  assert.equal(k.price_cents, 414960);
  assert.equal(k.gross_profit_cents, 95760);
  assert.equal(k.effective_margin_bp, 2308, 'a 30 % markup is a 23.08 % margin');
  assert.equal(k.effective_markup_bp, 3000);
});

test('every line carries its own margin, linked to the option by default: changing the option rate moves every linked line', () => {
  const at30 = priceLinesByMargin([hdz(), starter()], { profit_type: 'margin', rate_bp: 3000 });
  assert.deepEqual(at30.lines.map(l => [l.rate_bp, l.linked, l.price_cents]), [[3000, true, 456000], [3000, true, 17143]]);
  assert.equal(at30.price_cents, 456000 + 17143);
  const at40 = priceLinesByMargin([hdz(), starter()], { profit_type: 'margin', rate_bp: 4000 });
  assert.deepEqual(at40.lines.map(l => [l.rate_bp, l.price_cents]), [[4000, 532000], [4000, 20000]]);
});

test('unlink keeps the line at the rate it had; the option rate then moves only the linked lines; relink follows the option again', () => {
  let edits = {};
  edits = unlinkLine(edits, '8', 3000);
  assert.deepEqual(edits['8'], { rate_bp: 3000, linked: false });
  assert.equal(lineRateOf(edits['8'], 4000), 3000, 'unlinked: its own rate');
  assert.equal(lineRateOf(edits['7'], 4000), 4000, 'linked (no edit): the option rate');
  const r = priceLinesByMargin([hdz(), starter()], { profit_type: 'margin', rate_bp: 4000, line_edits: edits });
  assert.deepEqual(r.lines.map(l => [l.rate_bp, l.linked, l.price_cents]), [[4000, true, 532000], [3000, false, 17143]]);
  assert.equal(r.gross_profit_cents, (532000 - 319200) + (17143 - 12000));
  assert.equal(r.effective_margin_bp, Math.round((549143 - 331200) * 10000 / 549143));
  // its own rate can be changed while unlinked
  const own = priceLinesByMargin([hdz(), starter()], { profit_type: 'margin', rate_bp: 4000, line_edits: { 8: { rate_bp: 1000, linked: false } } });
  assert.equal(own.lines[1].price_cents, 13333);
  edits = relinkLine(edits, '8');
  assert.equal(edits['8'].linked, true);
  const back = priceLinesByMargin([hdz(), starter()], { profit_type: 'margin', rate_bp: 4000, line_edits: edits });
  assert.equal(back.lines[1].price_cents, 20000);
});

test('not ready: no option rate, or a line without a cost; a margin at or over 100 % and a bad profit type are refused', () => {
  const none = priceLinesByMargin([hdz()], { profit_type: 'margin', rate_bp: null });
  assert.equal(none.ready, false); assert.equal(none.price_cents, null); assert.equal(none.lines[0].price_cents, null);
  const noCost = priceLinesByMargin([{ ...hdz(), cost_cents: null }], { profit_type: 'margin', rate_bp: 3000 });
  assert.equal(noCost.ready, false);
  assert.throws(() => priceLinesByMargin([hdz()], { profit_type: 'margin', rate_bp: 10000 }), e => e.statusCode === 400);
  assert.throws(() => priceLinesByMargin([hdz()], { profit_type: 'discount', rate_bp: 100 }), e => e.statusCode === 400);
  assert.deepEqual(PROFIT_TYPES, ['margin', 'markup']);
});

test('margin and markup convert both ways in basis points; profitOf reads them back from cost and price', () => {
  assert.equal(marginToMarkupBp(3000), 4286);
  assert.equal(markupToMarginBp(3000), 2308);
  assert.equal(markupToMarginBp(marginToMarkupBp(2500)), 2500);
  assert.deepEqual(profitOf(319200, 456000), { gross_profit_cents: 136800, margin_bp: 3000, markup_bp: 4286 });
  assert.deepEqual(profitOf(null, 456000), { gross_profit_cents: null, margin_bp: null, markup_bp: null });
});

test('editor fields: oe__<option>__profit_type / rate_pct / mode and oe__<option>__line__<id>__rate_pct / linked / show / section parse into edits; blanks keep the current edit', () => {
  const current = { options: { good: { mode: 'line', profit_type: 'margin', rate_bp: 2500, lines: { 7: { linked: false, rate_bp: 1000 } } } } };
  const e = editsFromInput({
    oe__good__mode: 'line', oe__good__profit_type: 'markup', oe__good__rate_pct: '30',
    oe__good__line__7__rate_pct: '12.5', oe__good__line__7__linked: ['0', '0'], oe__good__line__7__show: ['0', '1'], oe__good__line__7__section: ' Tear-off ',
    oe__good__line__8__linked: '1', oe__good__line__8__show: '0',
  }, current);
  assert.equal(e.options.good.profit_type, 'markup'); assert.equal(e.options.good.rate_bp, 3000); assert.equal(e.options.good.mode, 'line');
  assert.deepEqual(e.options.good.lines['7'], { rate_bp: 1250, linked: false, show: true, section: 'Tear-off' });
  assert.deepEqual(e.options.good.lines['8'], { rate_bp: null, linked: true, show: false, section: '' });
  assert.throws(() => editsFromInput({ oe__good__profit_type: 'margin', oe__good__rate_pct: '100' }, {}), e => e.statusCode === 400, 'margin under 100 %');
  assert.throws(() => editsFromInput({ oe__good__profit_type: 'fee' }, {}), e => e.statusCode === 400);
  assert.deepEqual(editsOf(null), { options: {} });
  assert.deepEqual(editsOf('{"options":{"best":{"rate_bp":3000}}}').options.best.rate_bp, 3000);
  assert.deepEqual(PRICING_MODES, ['share', 'line']);
  // nothing typed: the current edits stand (migration default: proportional share, no per-line margins)
  assert.deepEqual(editsFromInput({ intro: 'x' }, current), current);
});
