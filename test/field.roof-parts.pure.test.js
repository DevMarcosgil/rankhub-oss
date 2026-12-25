// test/field.roof-parts.pure.test.js - no database. The roof parts lists (src/field/roof-parts.js) as data: every part valid for
// the catalog, no price anywhere, the 109 brand products carried over from Roofr's material list with their SKUs and coverage,
// the picker's grouping, and the pure parts of the proposal edit (src/field/proposals.js applyPicks / itemsWithParts / partialOf).
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3307/rankhub_test';
process.env.NODE_ENV = 'test';
const R = await import('../src/field/roof-parts.js');
const C = await import('../src/field/catalog.js');
const PR = await import('../src/field/proposals.js');

test('every part is a valid catalog item: name, category, type, unit, mapping in one unit group, coverage above 0, cost NULL', () => {
  assert.ok(R.ROOF_PARTS.length >= 109 + 50, 'generic parts plus the brand products');
  for (const part of R.ROOF_PARTS) {
    const f = C.itemFields({ ...R.partRow(part), cost: undefined });
    assert.equal(f.cost_cents, null, `${part.name}: no price`);
    assert.ok(R.CATEGORIES.includes(part.category), `${part.name}: category ${part.category}`);
    assert.ok(C.UNITS.includes(part.unit), `${part.name}: unit ${part.unit}`);
    assert.ok(f.coverage > 0, part.name);
    assert.deepEqual(C.measureKeysOf(part.measure_keys), part.measure_keys, `${part.name}: mapping`);
    assert.equal(f.measure_key, part.measure_keys[0] || 'each');
    assert.ok(part.name.length <= 120 && part.category.length <= 40, part.name);
    if (!part.measure_keys.length) assert.equal(part.coverage, 1, `${part.name}: a typed part has coverage 1`);
  }
  assert.equal(new Set(R.ROOF_PARTS.map(p => p.name.toLowerCase())).size, R.ROOF_PARTS.length, 'names are unique');
});

test('the Jumpstart list is untouched and none of its names is repeated here', () => {
  assert.equal(C.JUMPSTART.length, 29);
  const names = new Set(C.JUMPSTART.map(j => j.name.toLowerCase()));
  assert.deepEqual(R.ROOF_PARTS.filter(p => names.has(p.name.toLowerCase())).map(p => p.name), []);
});

test('the parts the brief names are all there, each in a sensible category', () => {
  const by = new Map(R.ROOF_PARTS.map(p => [p.name, p]));
  const want = {
    'Ice and water shield - eaves': 'Ice and water', 'Valley metal': 'Flashing', 'Apron flashing': 'Flashing', 'Headwall flashing': 'Flashing', 'Counter flashing': 'Flashing',
    'Chimney flashing': 'Flashing', 'Skylight flashing kit': 'Flashing', 'Wall flashing': 'Flashing', 'Transition flashing': 'Flashing',
    'Box vents (static)': 'Vents', 'Turbine vents': 'Vents', 'Power vents (attic fan)': 'Vents', 'Soffit vents': 'Vents',
    'Fascia board replacement': 'Decking', 'Soffit replacement': 'Decking', 'Gutters - seamless aluminum': 'Other', 'Downspouts': 'Other',
    'Decking replacement - plywood': 'Decking', 'Second-layer tear-off': 'Labor', 'Dormer charge': 'Labor', 'Two-story charge': 'Labor', 'Steep charge': 'Labor',
    'Dumpster': 'Disposal and permits', 'Cleanup and magnet sweep': 'Disposal and permits',
  };
  for (const [name, cat] of Object.entries(want)) { assert.ok(by.has(name), `${name} is in the list`); assert.equal(by.get(name).category, cat, name); }
  for (const c of R.CATEGORIES) assert.ok(R.ROOF_PARTS.some(p => p.category === c), `category ${c} has parts`);
});

test('the 109 brand products: brands, SKUs, coverage and the mapping translated to our measurement fields', () => {
  assert.equal(R.BRAND_PARTS.length, 109);
  const brands = new Set(R.BRAND_PARTS.map(p => /^Brand: ([^.]+)\./.exec(p.notes)[1]));
  assert.deepEqual([...brands].sort(), ['Atlas', 'CertainTeed', 'GAF', 'Generic', 'IKO', 'Lomanco', 'Malarkey', 'Owens Corning', 'TRI-BUILT', 'Tamko', 'Topshield']);
  const p = n => R.BRAND_PARTS.find(x => x.name === n);
  const starter = p('GAF Pro-Start Starter Shingles');
  assert.deepEqual([starter.measure_keys, starter.coverage, starter.unit, starter.sku, starter.category], [['eave_ft', 'rake_ft'], 120.33, 'bundle', '04GAPST', 'Starter']);
  assert.match(starter.notes, /ABC 04GAPST · QXO 353731 · SRS GAFSTPS/);
  const hdz = p('GAF Timberline HDZ Shingles SG');
  assert.deepEqual([hdz.measure_keys, hdz.coverage, hdz.category], [['area_pitched_sqft'], 32.8, 'Shingles']);
  assert.deepEqual(p('GAF Feltbuster Synthetic Underlayment').measure_keys, ['squares_pitched']);
  assert.deepEqual(p('Atlas Weathermaster 200 Ice & Water').measure_keys, ['eave_ft', 'valley_ft']);
  assert.deepEqual(p('GAF Seal-A-Ridge Hip and Ridge Shingles').measure_keys, ['ridge_ft', 'hip_ft']);
  assert.deepEqual(p('Atlas TruRidge Ridge Vent').measure_keys, ['ridge_ft']);
  assert.equal(p('Atlas TruRidge Ridge Vent').category, 'Vents');
  assert.deepEqual(p('TRI-BUILT SA Cap Sheet').measure_keys, ['squares_flat']);
  // a blank mapping in the source: the quantity is typed, coverage 1, never the source's 0
  for (const n of ['Lomanco 750 Roof Vent', 'Top Shield Coil Roofing Nails 1-1/4"', '3/8" plywood']) assert.deepEqual([p(n).measure_keys, p(n).coverage], [[], 1], n);
  assert.equal(p('TRI-BUILT Coil Roofing Nails').unit, 'box', 'a carton is a box in our units');
  assert.equal(p('7/16" OSB').sku, '50MIOSB716');
  // no encoding damage; the stray apostrophe of the source is gone, the registered marks stay
  assert.ok(R.BRAND_PARTS.every(x => !/[�]/.test(x.name)), 'no replacement characters');
  assert.ok(p('GAF WeatherWatch Ice and Water Shield') && p('Atlas StormMaster® Hip & Ridge Shingles'));
});

test('a part ticked by hand and measured at 0 stays listed (zero), and does not count as missing', () => {
  const lines = [{ catalog_id: 1, cost_cents: 100 }];
  const r = PR.partialOf(lines, { mode: 'share', pricing: 'markup', rate_bp: 1000 }, [{ catalog_id: 2, name: 'Curb', unit_cost_cents: null, zero: true }, { catalog_id: 3, name: 'Hip', unit_cost_cents: null }]);
  assert.deepEqual([r.unpriced_count, r.unquantified.map(u => [u.name, u.zero])], [1, [['Curb', true], ['Hip', false]]]);
});

test('categoryOf: an item with a category keeps it; an older item (Jumpstart, typed by hand) is grouped by its name and type', () => {
  assert.equal(R.categoryOf({ name: 'x', category: 'flashing' }), 'Flashing');
  assert.equal(R.categoryOf({ name: 'Custom group item', category: 'Gutter work' }), 'Gutter work');
  const j = Object.fromEntries(C.JUMPSTART.map(x => [x.name, R.categoryOf(x)]));
  assert.equal(j['Architectural shingles'], 'Shingles'); assert.equal(j['Starter strip'], 'Starter'); assert.equal(j['Hip and ridge cap - ridges'], 'Hip and ridge');
  assert.equal(j['Synthetic underlayment'], 'Underlayment'); assert.equal(j['Ice and water shield - valleys'], 'Ice and water'); assert.equal(j['Drip edge - eaves'], 'Drip edge');
  assert.equal(j['Step flashing'], 'Flashing'); assert.equal(j['Ridge vent'], 'Vents'); assert.equal(j['Roofing nails'], 'Fasteners and sealants');
  assert.equal(j['Tear-off labor - low pitch'], 'Labor'); assert.equal(j['Dump fee'], 'Disposal and permits'); assert.equal(j['TPO membrane'], 'Flat roof');
});

test('groupParts: categories in roofing order, ticked first, search and brand filter', () => {
  const items = [
    { id: 1, name: 'Zed vent', type: 'material', category: 'Vents', cost_cents: null, notes: 'Brand: GAF. x' },
    { id: 2, name: 'Alpha vent', type: 'material', category: 'Vents', cost_cents: 500, notes: null },
    { id: 3, name: 'Roof nails', type: 'material', category: null, cost_cents: null, notes: null },
    { id: 4, name: 'Odd thing', type: 'material', category: 'Zebra group', cost_cents: null, notes: null },
  ];
  const g = R.groupParts(items, { ticked: new Set([1]) });
  assert.deepEqual(g.map(x => x.name), ['Vents', 'Fasteners and sealants', 'Zebra group']);
  assert.deepEqual(g[0].items.map(i => i.name), ['Zed vent', 'Alpha vent'], 'ticked first');
  assert.deepEqual([g[0].ticked, g[0].unpriced], [1, 1]);
  assert.deepEqual(R.groupParts(items, { search: 'ALPHA' }).map(x => x.name), ['Vents']);
  assert.deepEqual(R.groupParts(items, { brand: 'GAF' }).flatMap(x => x.items.map(i => i.id)), [1]);
  assert.deepEqual(R.brandsOf(items), ['GAF', 'No brand']);
});

const tpl = (items) => ({ options: { good: { label: 'Good', pricing: 'margin', rate_bp: 3000 } }, items });
const ti = (catalog_id, option = 'good', extra = {}) => ({ id: catalog_id, option, catalog_id, qty_override: null, sort: catalog_id, section: '', ...extra });

test('applyPicks: add a part, remove a template part, put it back, and clean up when nothing is left to say', () => {
  const t = tpl([ti(1), ti(2)]);
  const active = new Set([1, 2, 3, 4]);
  let e = PR.applyPicks(null, t, 'good', new Set([1, 3]), active);
  assert.deepEqual(e.options.good.parts, { add: [3], remove: [2], qty: {} });
  assert.deepEqual(PR.optionSpecs(t, e)[0].items.map(i => i.catalog_id), [1, 3]);
  e = PR.setPartQtyEdit(e, t, 'good', 3, '4');
  assert.deepEqual(PR.optionSpecs(t, e)[0].items.find(i => i.catalog_id === 3).qty_override, 4);
  e = PR.applyPicks(e, t, 'good', new Set([1, 2, 3]), active);
  assert.deepEqual(e.options.good.parts, { add: [3], remove: [], qty: { 3: 4 } });
  e = PR.applyPicks(e, t, 'good', new Set([1, 2]), active);
  assert.deepEqual(e, { options: {} }, 'back to the template: nothing stored');
  // an item that is not in the panel's list (archived) is never removed
  assert.deepEqual(PR.optionSpecs(t, PR.applyPicks(null, t, 'good', new Set([1]), new Set([1, 3])))[0].items.map(i => i.catalog_id), [1, 2]);
  assert.throws(() => PR.applyPicks(null, t, 'nope', new Set(), active), /Pick one of/);
  assert.throws(() => PR.setPartQtyEdit(null, t, 'good', 9, '1'), /not on this option/);
  assert.throws(() => PR.setPartQtyEdit(null, t, 'good', 1, '-2'), /more than 0/);
});

test('applyPicks: an option with no template items takes parts; an added option copies the template list and keeps its own parts', () => {
  const t = tpl([ti(1)]);
  let e = PR.applyPicks(null, t, 'best', new Set([5]), new Set([1, 5]));
  assert.deepEqual(PR.optionSpecs(t, e).map(s => [s.key, s.items.map(i => i.catalog_id)]), [['good', [1]], ['best', [5]]]);
  const withX = PR.addOptionEdit(null, t, { label: 'Extra', copy_of: 'good' });
  e = PR.applyPicks(withX, t, 'x1', new Set([1, 6]), new Set([1, 6]));
  const x1 = PR.optionSpecs(t, e).find(s => s.key === 'x1');
  assert.deepEqual(x1.items.map(i => i.catalog_id), [1, 6]);
  assert.deepEqual(PR.optionSpecs(t, e).find(s => s.key === 'good').items.map(i => i.catalog_id), [1], 'the template option is not changed');
  assert.deepEqual(PR.partIdsOf(e), [6]);
});

test('partialOf: the price of what has a cost, the count still without one', () => {
  const lines = [{ catalog_id: 1, cost_cents: 10000 }, { catalog_id: 2, cost_cents: null }, { catalog_id: 3, cost_cents: 5000 }];
  const share = PR.partialOf(lines, { mode: 'share', pricing: 'markup', rate_bp: 2500 }, [{ catalog_id: 4, name: 'x', unit_cost_cents: null }, { catalog_id: 5, name: 'y', unit_cost_cents: 100 }]);
  assert.deepEqual([share.partial_cost_cents, share.partial_price_cents, share.unpriced_count, share.unquantified.length], [15000, 18750, 2, 2]);
  const noRate = PR.partialOf(lines, { mode: 'share', pricing: 'margin', rate_bp: null });
  assert.deepEqual([noRate.partial_cost_cents, noRate.partial_price_cents, noRate.unpriced_count], [15000, null, 1]);
  const line = PR.partialOf(lines, { mode: 'line', pricing: 'margin', rate_bp: 5000, line_edits: {} });
  assert.equal(line.partial_price_cents, 30000);
  assert.equal(PR.partialOf([{ catalog_id: 1, cost_cents: null }], { mode: 'share', pricing: 'margin', rate_bp: 3000 }).partial_cost_cents, null);
});
