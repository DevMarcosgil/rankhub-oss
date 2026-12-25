// Item picker snapshot. An empty catalog part stays null. A typed zero stays zero.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { categoryTree, categoryPath, filterPriced, pricedRows, snapshotFromPriced } from '../src/field/item-picker.js';
import { prepareLineSave } from '../public/field-estimating-math.js';

test('the category tree follows the category path and search matches name, code, description and path', () => {
  assert.equal(categoryPath(' Interior / Walls / Paint '), 'Interior / Walls / Paint');
  const tree = categoryTree(['Interior / Walls', 'Interior / Ceiling', 'Roofing', '']);
  assert.equal(tree.length, 2);
  assert.equal(tree[0].name, 'Interior');
  assert.deepEqual(tree[0].children.map((n) => n.name), ['Ceiling', 'Walls']);
  assert.equal(tree[1].path, 'Roofing');
  const rows = pricedRows({
    id: 4, name: 'Cap', item_code: 'CAP-1', long_description: 'ridge cap', notes: 'metal', category: 'Roofing / Caps',
    default_action: 'replace', grade: '1', estimate_unit: 'LF', unit: 'lf', favourite: null,
    unit_materials_cents: null, unit_labor_cents: null, unit_equipment_cents: null, unit_market_cents: null,
    prices: [{ id: 9, action: 'remove', grade: '2', unit_labor_cents: 400, unit_materials_cents: null, unit_equipment_cents: null, unit_market_cents: null }],
  });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].price_id, null);
  assert.equal(rows[0].unit_price_cents, null);
  assert.equal(rows[1].price_id, 9);
  assert.equal(rows[1].unit_price_cents, 400);
  assert.equal(filterPriced(rows, { q: 'cap-1' }).length, 2);
  assert.equal(filterPriced(rows, { q: 'ridge cap' }).length, 2);
  assert.equal(filterPriced(rows, { category: 'Roofing' }).length, 2);
  assert.equal(filterPriced(rows, { category: 'Roofing / Caps' }).length, 2);
  assert.equal(filterPriced(rows, { category: 'Interior' }).length, 0);
  assert.equal(filterPriced(rows, { action: 'remove', grade: '2' }).length, 1);
  assert.equal(filterPriced(rows, { favourite: true }).length, 0);
});

test('a pick copies empty parts as empty and a typed zero as zero, and a later save keeps them', () => {
  const snap = snapshotFromPriced({
    catalog_id: 4, price_id: null, name: 'Cap', category: 'Roofing / Caps', category_path: 'Roofing / Caps',
    action: 'replace', grade: '1', estimate_unit: 'LF', unit: 'lf', quantity_source: 'Ridge',
    unit_materials_cents: null, unit_labor_cents: 0, unit_equipment_cents: null, unit_market_cents: 250,
    waste_pct: 0, trade: 'Roofer', description: 'ridge cap',
  });
  const first = prepareLineSave(null, snap).item;
  assert.equal(first.unit_materials_cents, null);
  assert.equal(first.orig_unit_materials_cents, null);
  assert.equal(first.unit_labor_cents, 0);
  assert.equal(first.orig_unit_labor_cents, 0);
  assert.equal(first.unit_equipment_cents, null);
  assert.equal(first.unit_market_cents, 250);
  assert.equal(first.orig_unit_market_cents, 250);
  assert.equal(first.catalog_id, 4);
  assert.equal(first.catalog_price_id, null);
  assert.equal(first.quantity_source, 'Ridge');
  assert.equal(first.quantity, 0);
  assert.equal(first.category, 'Roofing / Caps');
  const again = prepareLineSave(first, { id: 1, description: 'Cap' }).item;
  assert.equal(again.unit_materials_cents, null);
  assert.equal(again.orig_unit_materials_cents, null);
  assert.equal(again.unit_labor_cents, 0);
  assert.equal(again.unit_market_cents, 250);
  assert.equal(again.catalog_id, 4);
});
