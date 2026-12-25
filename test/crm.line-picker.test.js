// test/crm.line-picker.test.js — no database. public/line-picker.js is a plain script; evaluate it in a vm sandbox
// (same pattern as test/camera.queue.test.js) and check the pure helpers the picker uses to fill the add-line form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/line-picker.js'), 'utf8');
const sandbox = { Math, Number, String, Object, Array, encodeURIComponent };
sandbox.self = sandbox;
vm.runInNewContext(src, sandbox);
const P = sandbox.RankHubLinePicker;
const plain = (v) => JSON.parse(JSON.stringify(v));

test('a priced pick fills description, unit, price and tax; the product id rides along', () => {
  assert.deepEqual(plain(P.fillValues({ source: 'product', name: 'Ridge vent', unit: 'lf', price_cents: 1250, taxable: 1, product_id: 9 })),
    { product_id: '9', description: 'Ridge vent', unit: 'lf', unit_price: '12.50', price_required: false, taxable: true });
});

test('an unpriced pick leaves the price empty and makes it required; untaxed stays untaxed', () => {
  assert.deepEqual(plain(P.fillValues({ source: 'spec', name: 'Coping cap', unit: 'each', price_cents: null, taxable: 0, product_id: null })),
    { product_id: '', description: 'Coping cap', unit: 'each', unit_price: '', price_required: true, taxable: false });
});

test('the search URL appends q and the chip, encoded, and caps the text at 60 characters', () => {
  assert.equal(P.searchUrl('/crm/payments?project=2&format=json&action=item-search', 'tpo & pvc', 'flat'), '/crm/payments?project=2&format=json&action=item-search&q=tpo%20%26%20pvc&cat=flat');
  assert.equal(P.searchUrl('/x?a=1', 'y'.repeat(80), '').length, '/x?a=1&q='.length + 60);
});

test('labels say where an item comes from and whether it has a price', () => {
  assert.equal(P.labelOf({ source: 'pricelist', unit: 'sqft', price_cents: 775 }), 'Price list · $7.75/sqft');
  assert.equal(P.labelOf({ source: 'catalog', unit: 'each', price_cents: null }), 'Catalog · no price yet');
});
