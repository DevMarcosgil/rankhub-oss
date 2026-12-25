// Roof waste on a line: typed cells only. Use this copies a typed waste percent.
// A typed length times a typed coefficient fills a blank amount. No default coefficient is applied, and that product is not a waste percent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyRoofWaste, emptyRoofWaste, normalizeItem, normalizeRoofWaste } from '../src/field/estimating-math.js';
import { itemFromForm } from '../src/field/estimating-form.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const row = (key, over = {}) => ({ key, length: null, coefficient: null, amount: null, ...over });

test('an empty roof waste table is empty cells, not zeros', () => {
  const w = emptyRoofWaste();
  assert.equal(w.use, false);
  assert.equal(w.valley_type, '');
  assert.equal(w.eave_starter, false);
  assert.equal(w.rake_starter, false);
  assert.equal(w.waste_pct, null);
  for (const r of w.rows) {
    assert.equal(r.length, null);
    assert.equal(r.coefficient, null);
    assert.equal(r.amount, null);
  }
  assert.deepEqual(w.rows.map((r) => r.key), ['valley', 'eave_starter', 'rake_starter']);
});

test('typed cells are kept and a length times a coefficient does not become a waste percent', () => {
  const w = normalizeRoofWaste({
    use: true, valley_type: 'open', eave_starter: true, rake_starter: false,
    rows: [row('valley', { length: 40, coefficient: 0.276 }), row('eave_starter', { length: 12 }), row('rake_starter', {})],
    waste_pct: '',
  });
  assert.equal(w.error, undefined);
  assert.equal(w.valley_type, 'open');
  assert.equal(w.rows[0].length, 40);
  assert.equal(w.rows[0].coefficient, 0.276);
  assert.equal(w.rows[0].amount, 11.04);
  assert.equal(w.rows[1].amount, null);
  assert.equal(w.waste_pct, null);
  const item = normalizeItem({ description: 'Shingles', quantity: 100, waste_pct: 10, roof_waste: w });
  const held = applyRoofWaste(item, { apply: false });
  assert.equal(held.applied, false);
  assert.equal(held.reason, 'not_asked');
  assert.equal(held.item.waste_pct, 10);
  assert.equal(held.item.roof_waste.use, true);
  const empty = applyRoofWaste(item, { apply: true });
  assert.equal(empty.applied, false);
  assert.equal(empty.reason, 'empty');
  assert.equal(empty.item.waste_pct, 10, 'a blank percent is not written as 0');
  assert.equal(empty.item.roof_waste.waste_pct, null);
});

test('Use this copies only a typed waste percent and turns Use on', () => {
  const item = normalizeItem({
    description: 'Shingles', quantity: 100, waste_pct: 10,
    roof_waste: { use: false, valley_type: 'closed', waste_pct: '12.5', rows: [row('valley', { length: '8', amount: '3' })] },
  });
  const off = applyRoofWaste(item, { apply: false });
  assert.equal(off.item.waste_pct, 10);
  assert.equal(off.item.roof_waste.waste_pct, 12.5);
  assert.equal(off.item.roof_waste.use, false);
  const on = applyRoofWaste(item, { apply: true });
  assert.equal(on.applied, true);
  assert.equal(on.reason, 'typed');
  assert.equal(on.item.waste_pct, 12.5);
  assert.equal(on.item.roof_waste.use, true);
  assert.equal(on.item.roof_waste.rows[0].length, 8);
  assert.equal(on.item.roof_waste.rows[0].amount, 3);
  assert.equal(on.item.roof_waste.rows[0].coefficient, null);
  const zero = applyRoofWaste(normalizeItem({ description: 'Shingles', waste_pct: 10, roof_waste: { waste_pct: 0 } }), { apply: true });
  assert.equal(zero.applied, true);
  assert.equal(zero.item.waste_pct, 0, 'a typed 0 is kept');
});

test('a waste percent outside 0 to 1000 and a non-number are refused, not clamped to 0', () => {
  assert.equal(normalizeRoofWaste({ waste_pct: -1 }).error, 'out_of_range');
  assert.equal(normalizeRoofWaste({ waste_pct: 1001 }).error, 'out_of_range');
  assert.equal(normalizeRoofWaste({ waste_pct: 'nope' }).error, 'bad_number');
  assert.equal(normalizeRoofWaste({ rows: [{ key: 'valley', coefficient: '1e20' }] }).error, 'bad_number');
  const bad = applyRoofWaste({ waste_pct: 4, roof_waste: { waste_pct: 'nope' } }, { apply: true });
  assert.equal(bad.applied, false);
  assert.equal(bad.reason, 'bad_number');
  assert.equal(bad.item.waste_pct, 4);
});

test('the line form builds the table and does not apply unless Use this was pressed', () => {
  const plain = itemFromForm({ i_description: 'Shingles', i_waste_pct: '10' });
  assert.equal(plain.roof_waste, undefined);
  assert.equal(plain.roof_waste_apply, undefined);
  const saved = itemFromForm({
    i_description: 'Shingles', i_waste_pct: '10', i_rw_use: '1', i_rw_valley_type: 'woven', i_rw_eave: '0', i_rw_rake: '1',
    i_rw_len: ['40', '', ''], i_rw_coef: ['0.276', '', ''], i_rw_amt: ['', '', ''], i_rw_waste: '',
  });
  assert.equal(saved.roof_waste_apply, undefined);
  assert.equal(saved.roof_waste.use, true);
  assert.equal(saved.roof_waste.valley_type, 'woven');
  assert.equal(saved.roof_waste.eave_starter, false);
  assert.equal(saved.roof_waste.rake_starter, true);
  assert.equal(saved.roof_waste.rows[0].coefficient, 0.276);
  assert.equal(saved.roof_waste.rows[0].amount, undefined);
  assert.equal(saved.waste_pct, 10);
  const used = itemFromForm({ i_description: 'Shingles', i_waste_pct: '10', i_rw_waste: '15', i_rw_apply: '1' });
  assert.equal(used.roof_waste_apply, true);
  assert.equal(used.roof_waste.waste_pct, 15);
  assert.equal(used.waste_pct, 10, 'the form itself does not copy; the save does, and only when asked');
});

test('field_estimate_roof_waste is the line Use this action and refuses without confirm', () => {
  const no = toRestCall('field_estimate_roof_waste', { id: 3, revision: 2, item_id: 9, roof_waste: { waste_pct: 12 } });
  assert.equal(no.local.isError, true);
  const yes = toRestCall('field_estimate_roof_waste', { confirm: true, id: 3, revision: 2, item_id: 9, apply: true, roof_waste: { waste_pct: 12, rows: [] } });
  assert.equal(yes.body.action, 'roof-waste');
  assert.equal(yes.body.params.apply, '1');
  assert.equal(typeof yes.body.params.roof_waste, 'string');
  assert.equal(JSON.parse(yes.body.params.roof_waste).waste_pct, 12);
  const store = toRestCall('field_estimate_roof_waste', { confirm: true, id: 3, revision: 2, item_id: 9, apply: false, roof_waste: { valley_type: 'open' } });
  assert.equal(store.body.params.apply, undefined);
});

test('the math module does not carry a valley or starter coefficient', () => {
  const src = fs.readFileSync(new URL('../public/field-estimating-math.js', import.meta.url), 'utf8');
  assert.equal(src.includes('0.276'), false);
  assert.equal(src.includes('breakage'), false);
});
