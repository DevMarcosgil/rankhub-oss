// test/crm.line-items.pure.test.js — no database. Field quick wins (A): the line-item picker's pure helpers and the
// roofing price list seed (data/roofing-price-list.json). The public seed ships fully unpriced — operators set their own unit prices.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const li = await import('../src/crm/line-items.js');
const seed = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../data/roofing-price-list.json'), 'utf8'));

test('price list seed: every item unpriced, units the editor knows', () => {
  assert.ok(Array.isArray(seed), 'readSeed only reads a top-level array');
  const priced = seed.filter((r) => r.price_cents != null);
  assert.deepEqual(priced, [], 'the public seed carries no prices');
  for (const r of seed) assert.match(r.description, /No price on file/, r.key);
  assert.equal(new Set(seed.map((r) => r.key)).size, seed.length, 'keys are unique');
  for (const r of seed) assert.ok(['each', 'hour', 'sq', 'sqft', 'lf', 'day', 'job', 'month'].includes(r.unit), r.key);
});

test('unitFor maps catalog and spec units onto the editor units', () => {
  assert.equal(li.unitFor('SQ'), 'sq');
  assert.equal(li.unitFor('ea'), 'each');
  assert.equal(li.unitFor('bundle'), 'each');
  assert.equal(li.unitFor('ft'), 'lf');
  assert.equal(li.unitFor('sq ft'), 'sqft');
  assert.equal(li.unitFor(''), 'each');
});

test('categoryOf: a known hint wins, then the words, then other', () => {
  assert.equal(li.categoryOf('anything', 'flat-tpo'), 'flat');
  assert.equal(li.categoryOf('anything', 'edge-metal'), 'flashing');
  assert.equal(li.categoryOf('Tear off existing roofing to the deck and haul away debris'), 'disposal');
  assert.equal(li.categoryOf('Gutter, color-matched, installed'), 'gutters');
  assert.equal(li.categoryOf('Drip edge at all eaves and rakes'), 'flashing');
  assert.equal(li.categoryOf('TPO 60 mil membrane, fully adhered, seams hot-air welded'), 'flat');
  assert.equal(li.categoryOf('26-gauge standing seam panels, concealed clip, installed'), 'metal');
  assert.equal(li.categoryOf('Decking replacement, 7/16 in OSB, per sheet if needed'), 'deck');
  assert.equal(li.categoryOf('Repair labor, two-man crew'), 'labor');
  assert.equal(li.categoryOf('Restroom clean and sanitize, vacant space'), 'other');
  assert.equal(li.categoryOf('Restroom clean', 'not-a-hint'), 'other');
});

test('rankItems: every word must match, name hits outrank, products beat the same name elsewhere, chips filter', () => {
  const items = [
    { source: 'spec', name: 'Carlisle TPO 60 mil membrane', description: '', unit: 'sqft', price_cents: null, category: 'flat' },
    { source: 'product', name: 'TPO membrane roof, installed', description: '', unit: 'sqft', price_cents: 800, category: 'flat', product_id: 7 },
    { source: 'pricelist', name: 'TPO membrane roof, installed', description: '', unit: 'sqft', price_cents: 775, category: 'flat' },
    { source: 'template', name: 'Gutter, color-matched, installed', description: 'From template: Gutters', unit: 'lf', price_cents: 4350, category: 'gutters' },
  ];
  assert.deepEqual(li.rankItems(items, { q: 'tpo membrane' }).map((x) => [x.source, x.name]), [['product', 'TPO membrane roof, installed'], ['spec', 'Carlisle TPO 60 mil membrane']]);
  assert.deepEqual(li.rankItems(items, { q: 'gutters' }).map((x) => x.source), ['template'], 'a description word matches too');
  assert.deepEqual(li.rankItems(items, { category: 'gutters' }).map((x) => x.source), ['template']);
  assert.deepEqual(li.rankItems(items, {}).map((x) => x.source), ['product', 'template', 'spec'], 'empty search: weight order, duplicates dropped');
  assert.equal(li.rankItems(items, { limit: 1 }).length, 1);
  assert.deepEqual(li.rankItems(items, { q: '%_' }).length, 3, 'wildcards are not words');
});

test('seed rows become items: template lines priced 0 are unpriced, the price list ships unpriced', () => {
  const t = li.templateLineItems([{ name: 'Shingle full', category: 'shingle-replacement', lines: [
    { description: 'Drip edge at all eaves and rakes', unit: 'lf', unit_price_cents: 0, taxable: 1 },
    { description: 'Dumpster and disposal', unit: 'each', unit_price_cents: 70000, taxable: 0 },
  ] }]);
  assert.deepEqual(t.map((x) => [x.name, x.price_cents, x.category, x.taxable]), [['Drip edge at all eaves and rakes', null, 'shingle', 1], ['Dumpster and disposal', 70000, 'shingle', 0]]);
  const p = li.priceListItems(seed);
  assert.equal(p.filter((x) => x.price_cents != null).length, 0, 'the public seed is unpriced');
  assert.ok(p.every((x) => x.source === 'pricelist' && x.product_id === null));
  const c = li.catalogItems([{ id: 3, name: 'Synthetic underlayment', type: 'material', unit: 'roll', supplier: 'ABC Supply', category: null, cost_cents: 9900 }]);
  assert.deepEqual([c[0].price_cents, c[0].unit, c[0].category], [null, 'each', 'shingle'], 'a cost is never a price');
  const s = li.specItems([{ sku_key: 'x-1', name: 'Coping cap', manufacturer: 'Other', category: 'coping', unit: 'ea', spec_line: 'Line' }]);
  assert.deepEqual([s[0].name, s[0].price_cents, s[0].category, s[0].spec_key], ['Coping cap', null, 'flashing', 'x-1']);
  const pr = li.productItems([{ id: 9, name: 'Ridge vent', description: '', unit: 'lf', price_cents: '1250', taxable: 1 }]);
  assert.deepEqual([pr[0].product_id, pr[0].price_cents, pr[0].category], [9, 1250, 'flashing']);
});
