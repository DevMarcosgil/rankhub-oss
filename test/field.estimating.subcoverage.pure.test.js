// Subcoverages and a discount that keeps its typed flat amount. No amount is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { discountCents, normalizeLayout, estimateTotals, normalizeItem } from '../src/field/estimating-math.js';
import { layoutFromForm } from '../src/field/estimating-form.js';

test('a parent must be another coverage, and a loop is dropped', () => {
  const lay = normalizeLayout({ coverages: [
    { key: 'A', name: 'Dwelling' },
    { key: 'A1', name: 'Other', parent_key: 'A' },
    { key: 'B', name: 'Self', parent_key: 'B' },
    { key: 'C', name: 'Missing', parent_key: 'Z' },
    { key: 'D', name: 'Loop', parent_key: 'E' },
    { key: 'E', name: 'Loop back', parent_key: 'D' },
  ] });
  const by = Object.fromEntries(lay.coverages.map((c) => [c.key, c.parent_key]));
  assert.equal(by.A1, 'A');
  assert.equal(by.A, '');
  assert.equal(by.B, '');
  assert.equal(by.C, '');
  assert.equal(by.D, '');
  assert.equal(by.E, 'D');
});

test('persist keeps the typed flat amount and does not add the percent', () => {
  assert.equal(discountCents({ flat_cents: 5000, pct: 10, persist: false }, 100000), 15000);
  assert.equal(discountCents({ flat_cents: 5000, pct: 10, persist: true }, 100000), 5000);
  assert.equal(discountCents({ flat_cents: 0, pct: 10, persist: true }, 100000), 0);
  const item = normalizeItem({ description: 'Shingles', quantity: 1, unit_materials_cents: 100000, coverage_key: 'A' });
  const open = estimateTotals([{ item, quantities: {} }], { discounts: { before_tax: [{ description: 'D', flat_cents: 1000, pct: 10, persist: false }] } });
  const held = estimateTotals([{ item, quantities: {} }], { discounts: { before_tax: [{ description: 'D', flat_cents: 1000, pct: 10, persist: true }] } });
  assert.equal(open.totals.discount_before_tax_cents, 1000 + 10000);
  assert.equal(held.totals.discount_before_tax_cents, 1000);
});

test('the totals form stores a parent key and the keep-flat switch', () => {
  const lay = layoutFromForm({
    l_form: '1',
    l_cov_key: ['A', 'A1'], l_cov_name: ['Dwelling', 'Other'], l_cov_type: ['', ''], l_cov_parent: ['', 'A'],
    l_cov_limit: ['', ''], l_cov_ded: ['', ''], l_cov_reserve: ['', ''],
    l_db_desc: ['Loyalty'], l_db_flat: ['25'], l_db_pct: ['10'], l_db_persist: ['1'],
    l_da_desc: ['Later'], l_da_flat: [''], l_da_pct: ['2'], l_da_persist: [''],
  });
  assert.equal(lay.coverages[1].parent_key, 'A');
  assert.equal(lay.coverages[0].parent_key, '');
  assert.equal(lay.discounts.before_tax[0].persist, true);
  assert.equal(lay.discounts.before_tax[0].flat_cents, 2500);
  assert.equal(lay.discounts.after_tax[0].persist, false);
});
