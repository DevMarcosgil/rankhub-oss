// test/field.estimator-core.pure.test.js — no database. Roofr parity rows RF-01..RF-03 (2026-10-30): the 14-field
// measurement contract with its squares ↔ sq ft link, the catalog item's mapping (a list of fields of one unit group) and
// the quantity formula, reproduced against the two worked tables in docs/re/roofr/walk-2026-10-30/HOW-IT-WORKS-estimator.md
// 1c (manual 2,500 sq ft set) and 1c-ii (report set, DIY 11771950). Every expected number below is copied from those tables.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const G = await import('../src/field/geometry.js');
const C = await import('../src/field/catalog.js');
const T = await import('../src/field/templates.js');
const P = await import('../src/field/pdf.js');

// The Jumpstart GAF set as catalog items (mapping + coverage from the walk's 1b table; costs are the walk's test values).
const item = (name, measure_keys, coverage, unit, extra = {}) => ({ id: 0, name, type: 'material', active: 1, pitch_band: 'any', measure_keys, coverage, unit, waste_pct: 0, tax_pct: 0, cost_cents: null, tax_rates: [], ...extra });
const SET = {
  starter: item('Pro-Start starter', ['eave_ft', 'rake_ft'], 120.33, 'bundle'),
  ice: item('WeatherWatch ice & water', ['eave_ft', 'valley_ft'], 66.7, 'roll'),
  synthetic: item('Feltbuster synthetic', ['squares_pitched'], 10, 'roll'),
  hdz: item('Timberline HDZ', ['area_pitched_sqft'], 32.8, 'bundle'),
  camelot: item('Camelot', ['area_pitched_sqft'], 25, 'bundle'),
  sequoia: item('Grand Sequoia', ['area_pitched_sqft'], 20, 'bundle'),
  sar: item('Seal-A-Ridge hip & ridge', ['hip_ft', 'ridge_ft'], 25, 'bundle'),
  timbertex: item('Timbertex hip & ridge', ['hip_ft', 'ridge_ft'], 20, 'bundle'),
  cobra: item('Cobra ridge vent', ['ridge_ft'], 4, 'piece'),
  base: item('SA base sheet', ['squares_flat'], 2, 'roll'),
};
const qa = (it, totals, opts) => { const r = C.quantityOf(it, totals, opts); return r == null ? null : [r.quantity_2dp, r.adjusted]; };

test('RF-01: the contract is 14 fields in three unit groups; MEASURE_KEYS keeps the old eleven first, then the additions', () => {
  assert.equal(G.MEASURE_FIELDS.length, 14);
  assert.deepEqual(G.MEASURE_GROUPS.lf, ['eave_ft', 'valley_ft', 'wall_ft', 'step_ft', 'curb_ft', 'ridge_ft', 'rake_ft', 'hip_ft', 'transition_ft', 'parapet_ft']);
  assert.deepEqual(G.MEASURE_GROUPS.sqft, ['area_pitched_sqft', 'area_flat_sqft', 'area_sqft']);
  assert.deepEqual(G.MEASURE_GROUPS.squares, ['squares_pitched', 'squares_flat', 'squares']);
  assert.deepEqual(G.MEASURE_KEYS.slice(0, 11), G.LEGACY_MEASURE_KEYS, 'the CSV header and older rows keep their order');
  assert.deepEqual(G.MEASURE_KEYS.slice(11), ['curb_ft', 'area_pitched_sqft', 'area_flat_sqft', 'squares_pitched', 'squares_flat']);
  assert.deepEqual(C.MEASURE_KEYS, G.MEASURE_KEYS, 'one list for the measure and the catalog');
  for (const k of G.MEASURE_KEYS) { assert.ok(C.MEASURE_LABELS[k], `catalog label ${k}`); assert.ok(P.TOTAL_LABEL[k], `PDF label ${k}`); }
  assert.deepEqual(G.GROUP_UNIT, { lf: 'ft', sqft: 'sqft', squares: 'squares' });
  assert.equal(G.groupOfKey('curb_ft'), 'lf'); assert.equal(G.groupOfKey('squares'), 'squares'); assert.equal(G.groupOfKey('nope'), null);
  assert.ok(G.EDGE_TYPES.includes('curb') && G.EDGE_TYPES[G.EDGE_TYPES.length - 1] === 'curb', 'curb flashing is an edge type, last so the 1-9 shortcuts keep their edge');
  assert.equal(P.EDGE_LABEL.curb, 'Curb flashing');
});

test('RF-01: squares ↔ sq ft link — pitched and flat each carry both units, totals are pitched + flat, older input still works', () => {
  const a = G.manualTotals({ squares_pitched: '25' });
  assert.equal(a.area_pitched_sqft, 2500); assert.equal(a.area_sqft, 2500); assert.equal(a.squares, 25); assert.equal(a.area_flat_sqft, 0); assert.equal(a.squares_flat, 0);
  const b = G.manualTotals({ area_flat_sqft: '300', squares_pitched: '20', pitch: '6' });
  assert.equal(b.squares_flat, 3); assert.equal(b.area_pitched_sqft, 2000); assert.equal(b.area_sqft, 2300); assert.equal(b.squares, 23);
  assert.deepEqual(b.by_pitch, [{ pitch: 0, area_sqft: 300, squares: 3 }, { pitch: 6, area_sqft: 2000, squares: 20 }]); assert.equal(b.predominant_pitch, '6/12');
  const legacyPitched = G.manualTotals({ squares: '25', pitch: '7' });
  assert.equal(legacyPitched.area_pitched_sqft, 2500); assert.equal(legacyPitched.area_flat_sqft, 0); assert.equal(legacyPitched.predominant_pitch, '7/12');
  const legacyFlat = G.manualTotals({ area_sqft: '1200', pitch: '0' });
  assert.equal(legacyFlat.area_flat_sqft, 1200); assert.equal(legacyFlat.squares_flat, 12); assert.equal(legacyFlat.area_pitched_sqft, 0); assert.equal(legacyFlat.predominant_pitch, '0/12');
  assert.equal(G.manualTotals({ area_pitched_sqft: '2000', squares_pitched: '30' }).squares_pitched, 20, 'sq ft wins when both units are typed');
  assert.deepEqual(Object.keys(G.manualTotals({})).filter(k => G.MEASURE_KEYS.includes(k)).sort(), [...G.MEASURE_KEYS].sort(), 'every contract key is stored');
  assert.throws(() => G.manualTotals({ curb_ft: '-1' }), /curb_ft must be a number of 0 or more/);
  assert.deepEqual(T.totalsFromInput({ squares: '24.6' }), { squares: 24.6, area_pitched_sqft: 2460, area_flat_sqft: 0, area_sqft: 2460, squares_pitched: 24.6, squares_flat: 0 });
  assert.equal(T.totalsFromInput({ eave_ft: '120' }).area_sqft, undefined, 'a preview with no area typed stays sparse');
});

test('RF-01: a drawn measure stores pitched / flat area and curb flashing from its facets and edges', () => {
  const o = [-84.3, 37.75];
  const ring = [o, G.offsetLngLat(o, 0, 15), G.offsetLngLat(o, 40, 15), G.offsetLngLat(o, 40, 0)];
  const flat = [G.offsetLngLat(o, 50, 0), G.offsetLngLat(o, 50, 10), G.offsetLngLat(o, 70, 10), G.offsetLngLat(o, 70, 0)];
  const facets = [{ id: 'a', ring, pitch: 6, area_sqft: G.trueArea(G.planAreaSqft(ring), 6) }, { id: 'f', ring: flat, pitch: 0, area_sqft: G.planAreaSqft(flat) }];
  let edges = G.deriveEdges(facets);
  const curbId = edges.find(e => e.facet_ids[0] === 'f' && Math.abs(e.length_ft - 20) < 0.05).id;
  edges = G.deriveEdges(facets, { [curbId]: 'curb' });
  const t = G.totalsOf(facets, edges);
  assert.ok(Math.abs(t.curb_ft - 20) < 0.05, `curb ${t.curb_ft}`);
  assert.ok(Math.abs(t.area_flat_sqft - 200) < 0.2); assert.ok(Math.abs(t.area_pitched_sqft - 600 * Math.sqrt(1.25)) < 0.5);
  assert.ok(Math.abs(t.area_pitched_sqft + t.area_flat_sqft - t.area_sqft) < 0.02, 'pitched + flat = total');
  assert.equal(t.squares_flat, G.round2(t.area_flat_sqft / 100)); assert.equal(t.squares_pitched, G.round2(t.area_pitched_sqft / 100));
  assert.deepEqual(Object.keys(t).sort(), [...G.MEASURE_KEYS, 'facets', 'predominant_pitch', 'by_pitch', 'waste'].sort(), 'totals JSON has exactly the contract keys');
});

test('RF-02: a catalog item maps to a list of fields of one unit group; legacy single keys map to a one-element list', () => {
  assert.deepEqual(C.itemKeysOf({ measure_key: 'squares' }), ['squares']);
  assert.deepEqual(C.itemKeysOf({ measure_key: 'each' }), []);
  assert.deepEqual(C.itemKeysOf({ measure_key: 'eave_ft', measure_keys: '["eave_ft","rake_ft"]' }), ['eave_ft', 'rake_ft'], 'the list wins over the key (MariaDB returns JSON as a string)');
  assert.deepEqual(C.itemKeysOf({ measure_key: 'eave_ft', measure_keys: null }), ['eave_ft'], 'a row that predates migration 322');
  assert.equal(C.groupOfItem({ measure_keys: ['hip_ft', 'ridge_ft'] }), 'lf'); assert.equal(C.groupOfItem({ measure_key: 'each' }), null);
  assert.deepEqual(C.measureKeysOf('eave_ft+rake_ft'), ['eave_ft', 'rake_ft']);
  assert.deepEqual(C.measureKeysOf(['', 'squares_pitched', 'squares_pitched']), ['squares_pitched']);
  assert.deepEqual(C.measureKeysOf('[\"ridge_ft\"]'), ['ridge_ft']); assert.deepEqual(C.measureKeysOf(''), []); assert.deepEqual(C.measureKeysOf(undefined), []);
  assert.throws(() => C.measureKeysOf(['eave_ft', 'squares']), e => e.statusCode === 400 && /one unit group/.test(e.message));
  assert.throws(() => C.measureKeysOf('eave_ft+gutters'), e => e.statusCode === 400 && /unknown measurement field gutters/.test(e.message));
  const viaList = C.itemFields({ name: 'Starter', measure_keys: ['eave_ft', 'rake_ft'], coverage: '120.33', unit: 'bundle' });
  assert.deepEqual(viaList.measure_keys, ['eave_ft', 'rake_ft']); assert.equal(viaList.measure_key, 'eave_ft', 'the single key follows the list');
  const viaKey = C.itemFields({ name: 'Shingles', measure_key: 'squares', coverage: '0.3333', unit: 'bundle' });
  assert.deepEqual(viaKey.measure_keys, ['squares']);
  assert.deepEqual(C.itemFields({ name: 'Nails', measure_keys: '', coverage: '1', unit: 'box' }).measure_keys, []);
  assert.equal(C.itemFields({ name: 'Nails', measure_keys: '', coverage: '1', unit: 'box' }).measure_key, 'each');
  const kept = C.itemFields({ cost: '12' }, { ...viaList, cost_cents: null, measure_keys: null, supplier: null, sku: null, notes: null, category: null, pitch_band: 'any', type: 'material', waste_pct: 0, tax_pct: 0 });
  assert.deepEqual(kept.measure_keys, ['eave_ft'], 'nothing sent keeps the row mapping, derived from its key when the list is NULL');
  for (const g of C.MAPPING_GROUPS) assert.ok(g.keys.length && g.unit && g.label, g.key);
  assert.deepEqual(C.CSV_COLUMNS.slice(2, 4), ['measure_key', 'measure_keys']);
  assert.equal(C.wasteFor({ type: 'material', measure_keys: ['area_pitched_sqft'] }, 12), 12, 'the proposal waste reaches the square-feet group');
  assert.equal(C.wasteFor({ type: 'material', measure_keys: ['squares_flat'] }, 12), 12);
  assert.equal(C.wasteFor({ type: 'material', measure_keys: ['eave_ft', 'rake_ft'] }, 12), null, 'linear items keep their own waste');
  assert.equal(C.wasteFor({ type: 'labor', measure_key: 'squares' }, 12), null);
});

test('RF-03 (1c): the manual 2,500 sq ft set — quantity = Σ fields ÷ coverage (2 dp), adjusted = ceil(quantity × (1 + waste))', () => {
  const totals = G.manualTotals({ squares_pitched: '25', hip_ft: '20', eave_ft: '120', rake_ft: '80', ridge_ft: '40', valley_ft: '30' });
  assert.equal(totals.area_pitched_sqft, 2500, 'the sq ft field auto-fills from 25 squares');
  assert.deepEqual(qa(SET.starter, totals), [1.66, 2], '120 + 80 = 200 ft / 120.33');
  assert.deepEqual(qa(SET.ice, totals), [2.25, 3], '120 + 30 = 150 ft / 66.7');
  assert.deepEqual(qa(SET.synthetic, totals), [2.5, 3], '25 squares / 10');
  assert.deepEqual(qa(SET.hdz, totals), [76.22, 77], '2,500 sqft / 32.8');
  assert.deepEqual(qa(SET.camelot, totals), [100, 100]);
  assert.deepEqual(qa(SET.sequoia, totals), [125, 125]);
  assert.deepEqual(qa(SET.sar, totals), [2.4, 3], '20 + 40 = 60 ft / 25');
  assert.deepEqual(qa(SET.timbertex, totals), [3, 3], '60 ft / 20');
  assert.deepEqual(qa(SET.cobra, totals), [10, 10], '40 ft / 4');
  assert.deepEqual(qa(SET.base, totals), [0, 0], '0 flat squares / 2');
  // Waste and cost on the HDZ row: unit cost 38, waste 10 % → quantity stays 76.22, adjusted 84 (83.84 → 84), COGS 3,192.
  const hdz = { ...SET.hdz, id: 1, cost_cents: 3800, waste_pct: 10 };
  const r = C.quantityOf(hdz, totals);
  assert.equal(r.quantity_2dp, 76.22); assert.equal(r.adjusted, 84); assert.equal(r.adjusted * hdz.cost_cents, 319200);
  assert.equal(r.text, 'Mapped to: pitched roof area (sq ft) · Coverage: 32.8 sqft per bundle · 2,500 sqft ÷ 32.8 = 76.22 · + 10% waste = 83.84 → rounded up to 84');
  const tpl = (rate_bp) => ({ options: { good: { label: 'Good', pricing: 'margin', rate_bp } }, items: [{ id: 1, option: 'good', catalog_id: 1, qty_override: null, sort: 0 }] });
  const at0 = T.priceOption(tpl(0), 'good', totals, new Map([[1, hdz]]));
  assert.equal(at0.ready, true); assert.equal(at0.lines[0].qty, 84); assert.equal(at0.lines[0].quantity, 76.22); assert.equal(at0.lines[0].cost_cents, 319200); assert.equal(at0.price_cents, 319200, 'subtotal 3,192 at margin 0');
  assert.deepEqual(at0.lines[0].measure_keys, ['area_pitched_sqft']); assert.equal(at0.lines[0].qty_text, r.text);
  const at30 = T.priceOption(tpl(3000), 'good', totals, new Map([[1, hdz]]));
  assert.equal(at30.price_cents, 456000, 'subtotal 4,560 = 3,192 / 0.7'); assert.equal(at30.price_cents - at30.cost_cents, 136800, 'gross profit 1,368');
});

test('RF-03 (1c-ii): the same formula fed by the report set (DIY 11771950) — every row of the walk table', () => {
  const totals = G.manualTotals({ area_pitched_sqft: '1726.11', eave_ft: '147.79', rake_ft: '95.1', ridge_ft: '108.33', valley_ft: '53.48', step_ft: '18.1' });
  assert.equal(totals.squares_pitched, 17.26);
  assert.deepEqual(qa(SET.starter, totals), [2.02, 3], '147.79 + 95.1 = 242.89 ft / 120.33');
  assert.deepEqual(qa(SET.ice, totals), [3.02, 4], '147.79 + 53.48 = 201.27 ft / 66.7');
  assert.deepEqual(qa(SET.synthetic, totals), [1.73, 2], '17.26 squares / 10');
  assert.deepEqual(qa({ ...SET.hdz, waste_pct: 10 }, totals), [52.63, 58], '1,726.11 / 32.8 = 52.63; × 1.1 = 57.89 → 58');
  assert.deepEqual(qa(SET.hdz, totals), [52.63, 53], 'Natural Shadow / AS II / UHDZ at 0 waste');
  assert.deepEqual(qa(SET.camelot, totals), [69.04, 70]);
  assert.deepEqual(qa(SET.sequoia, totals), [86.31, 87]);
  assert.deepEqual(qa(SET.sar, totals), [4.33, 5], '108.33 + 0 = 108.33 ft / 25');
  assert.deepEqual(qa(SET.timbertex, totals), [5.42, 6]);
  assert.deepEqual(qa(SET.cobra, totals), [27.08, 28], '108.33 ft / 4');
  assert.deepEqual(qa(SET.base, totals), [0, 0]);
  const hdz = { ...SET.hdz, id: 1, cost_cents: 3800, waste_pct: 10 };
  const r = C.quantityOf(hdz, totals);
  assert.equal(r.text, 'Mapped to: pitched roof area (sq ft) · Coverage: 32.8 sqft per bundle · 1,726.11 sqft ÷ 32.8 = 52.63 · + 10% waste = 57.89 → rounded up to 58');
  assert.equal(C.quantityOf(SET.starter, totals).text, 'Mapped to: eaves (ft) + rakes (ft) · Coverage: 120.33 ft per bundle · 147.79 + 95.1 = 242.89 ft ÷ 120.33 = 2.02 → rounded up to 3');
  const tpl = { options: { good: { label: 'Good', pricing: 'margin', rate_bp: 3000 } }, items: [{ id: 1, option: 'good', catalog_id: 1, qty_override: null, sort: 0 }] };
  const o = T.priceOption(tpl, 'good', totals, new Map([[1, hdz]]));
  assert.equal(o.cost_cents, 220400, 'COGS 2,204 = 58 × 38'); assert.equal(o.price_cents, 314857, 'subtotal 3,148.57 = 2,204 / 0.7');
  // The proposal's waste (wasteFor) replaces the item's own on area items only; the report's step flashing goes unused (no item maps to it).
  assert.equal(C.qtyFor(SET.hdz, totals, null, 10), 58); assert.equal(C.qtyFor(SET.starter, totals, null, 10), 3);
});

test('RF-03: the rounding switch off keeps quantity × (1 + waste) at 2 dp, and COGS follows the adjusted quantity', () => {
  const report = G.manualTotals({ area_pitched_sqft: '1726.11' });
  const manual = G.manualTotals({ squares_pitched: '25' });
  const hdz = { ...SET.hdz, id: 1, cost_cents: 3800, waste_pct: 10 };
  const off = C.quantityOf(hdz, report, { round: false });
  assert.equal(off.quantity_2dp, 52.63); assert.equal(off.adjusted, 57.89); assert.equal(off.round, false);
  assert.equal(off.text, 'Mapped to: pitched roof area (sq ft) · Coverage: 32.8 sqft per bundle · 1,726.11 sqft ÷ 32.8 = 52.63 · + 10% waste = 57.89 (not rounded: 57.89)');
  assert.equal(C.quantityOf(hdz, manual, { round: false }).adjusted, 83.84);
  assert.equal(C.quantityOf(SET.hdz, manual, { round: false }).adjusted, 76.22, 'no waste: the raw quantity');
  assert.equal(C.qtyFor(hdz, report, null, null, { round: false }), 57.89);
  const tpl = { options: { good: { label: 'Good', pricing: 'margin', rate_bp: 0 } }, items: [{ id: 1, option: 'good', catalog_id: 1, qty_override: null, sort: 0 }] };
  const o = T.priceOption(tpl, 'good', report, new Map([[1, hdz]]), null, { round: false });
  assert.equal(o.lines[0].qty, 57.89); assert.equal(o.lines[0].cost_cents, Math.round(57.89 * 3800), 'COGS = adjusted × unit cost');
  assert.equal(T.priceOption(tpl, 'good', report, new Map([[1, hdz]])).lines[0].qty, 58, 'default: rounding on');
});

test('RF-03: typed quantities, float noise, not-measured and older records keep their meaning', () => {
  assert.equal(C.qtyFor({ measure_key: 'squares', coverage: 1, waste_pct: 10 }, { squares: 50 }), 55, '50 × 1.1 orders 55, not 56');
  assert.equal(C.qtyFor({ measure_key: 'squares', coverage: 0.3333, waste_pct: 10 }, { squares: 24.6 }), 82, 'the catalog suite fixture');
  assert.equal(C.qtyFor({ measure_key: 'valley_ft', coverage: 1 }, { squares: 20 }), null, 'a field not in a sparse record is not measured, never 0');
  assert.equal(C.qtyFor({ measure_keys: ['eave_ft', 'rake_ft'], coverage: 10 }, { eave_ft: 100 }), null, 'every mapped field must be measured');
  assert.equal(C.qtyFor({ measure_key: 'each', coverage: 1 }, {}), 1); assert.equal(C.qtyFor({ measure_key: 'each', coverage: 1 }, {}, 4), 4);
  assert.equal(C.qtyFor({ measure_keys: ['area_pitched_sqft'], coverage: 32.8, waste_pct: 10 }, {}, 90), 90, 'a typed quantity wins, waste untouched');
  assert.equal(C.qtyFor({ measure_key: 'each', coverage: 1 }, {}, -1), null); assert.equal(C.qtyFor({ measure_key: 'eave_ft', coverage: 0 }, { eave_ft: 10 }), null, 'coverage 0 never divides');
  assert.equal(C.quantityOf({ measure_key: 'each', coverage: 1, unit: 'box' }, {}).text, 'Quantity typed by hand (no measurement mapping): 1');
  assert.equal(C.quantityOf({ measure_key: 'each', coverage: 1 }, {}, { override: '12' }).text, 'Quantity typed by hand: 12');
  // A measure saved before 2026-10-30 (eleven keys + by_pitch, the proposals fixture) reads on the current contract.
  const legacy = { area_sqft: 2460, squares: 24.6, eave_ft: 120, rake_ft: 80, ridge_ft: 40, hip_ft: 0, valley_ft: 0, step_ft: 0, wall_ft: 0, transition_ft: 0, parapet_ft: 0, facets: 2, predominant_pitch: '6/12', by_pitch: [{ pitch: 6, area_sqft: 2460, squares: 24.6 }], waste: [] };
  const n = G.normalizeTotals(legacy);
  assert.equal(n.area_pitched_sqft, 2460); assert.equal(n.squares_pitched, 24.6); assert.equal(n.area_flat_sqft, 0); assert.equal(n.curb_ft, 0, 'a complete older measure has no curb (nothing could be drawn as one)');
  assert.equal(legacy.curb_ft, undefined, 'the stored record itself is untouched');
  assert.equal(C.qtyFor(SET.hdz, legacy), 75, '2,460 / 32.8 = 75 on an older measure');
  assert.equal(C.qtyFor({ measure_keys: ['curb_ft'], coverage: 10 }, legacy), 0, 'curb on an older complete measure is 0, not "not measured"');
  assert.equal(C.qtyFor({ measure_keys: ['curb_ft'], coverage: 10 }, { squares: 20 }), null, 'but a sparse record still says not measured');
  const flatLegacy = G.normalizeTotals({ ...legacy, predominant_pitch: '0/12', by_pitch: [{ pitch: 0, area_sqft: 2460, squares: 24.6 }] });
  assert.equal(flatLegacy.area_flat_sqft, 2460); assert.equal(flatLegacy.area_pitched_sqft, 0);
  assert.equal(G.normalizeTotals(null), null); assert.equal(G.normalizeTotals({}), null); assert.equal(G.normalizeTotals({ facets: 3 }), null);
});
