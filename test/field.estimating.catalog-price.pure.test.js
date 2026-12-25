// Catalog estimate price, no database. Empty parts stay empty. The unit price is the sum of the parts that have a number.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { unitPriceCents } from '../src/field/estimating-math.js';
import { catalogCsv, EXPORT_COLUMNS } from '../src/field/settings-core.js';

test('unit price is empty when every part is empty, and a typed zero is not empty', () => {
  assert.equal(unitPriceCents({}), null);
  assert.equal(unitPriceCents({ unit_materials_cents: null, unit_labor_cents: null, unit_equipment_cents: null, unit_market_cents: null }), null);
  assert.equal(unitPriceCents({ unit_materials_cents: 1250, unit_labor_cents: null }), 1250);
  assert.equal(unitPriceCents({ unit_materials_cents: 100, unit_labor_cents: 50, unit_equipment_cents: 25, unit_market_cents: 5 }), 180);
  assert.equal(unitPriceCents({ unit_materials_cents: 0, unit_labor_cents: null }), 0);
  assert.equal(unitPriceCents({ unit_materials_cents: '12.5' }), null);
});

test('catalog CSV keeps the old columns first and writes an empty price as a blank cell', () => {
  const csv = catalogCsv([{ public_id: '11111111-1111-1111-1111-111111111111', name: 'Ridge cap', type: 'material', measure_key: 'ridge_ft', measure_keys: ['ridge_ft'], coverage: 20, unit: 'bundle', cost_cents: null, waste_pct: 0, tax_pct: 0, supplier: '', sku: '', pitch_band: 'any', category: null, unit_materials_cents: null, unit_labor_cents: null, prices: [{ action: 'remove', grade: '2', unit_labor_cents: 400, unit_materials_cents: null }] }]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines[0], EXPORT_COLUMNS.join(','));
  assert.ok(lines[0].startsWith('uuid,name,type,measure_key,measure_keys,coverage,unit,cost,'));
  assert.equal(lines.length, 3);
  assert.ok(!lines[1].includes('0.00'), lines[1]);
  assert.match(lines[2], /,remove,2,,4\.00,/);
});

test('migration 381 adds one column per statement and does not drop or rename', () => {
  const sql = fs.readFileSync(new URL('../migrations/381_field_catalog_prices.sql', import.meta.url), 'utf8');
  const body = sql.replace(/--.*$/gm, '');
  assert.ok(!/DROP |RENAME |MODIFY |TRUNCATE/i.test(body));
  const alters = body.split(';').map(s => s.trim()).filter(s => /^ALTER\s+TABLE/i.test(s));
  assert.ok(alters.length >= 20);
  for (const a of alters) assert.equal((a.match(/ADD COLUMN/gi) || []).length, 1, a);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS field_catalog_prices/);
});
