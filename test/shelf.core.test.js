// Shelf v1 pure logic: the price-change guardrail (§26, the Walmart rule), the role
// matrix (§§2-8), sell-through (§40) and the CSV parser (§11). No database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { priceChangeGuard, roleCan, sellThroughPct, parseCsv, SHELF_ROLES } from '../src/merch/core.js';

test('price guardrail: floor staff may mark down within the limit, never up (§26)', () => {
  assert.deepEqual(priceChangeGuard('dept_employee', 1000, 850), { ok: true }); // 15% down, limit 20
  assert.deepEqual(priceChangeGuard('dept_employee', 1000, 700), { ok: false, code: 'markdown_limit' }); // 30% down
  assert.deepEqual(priceChangeGuard('dept_employee', 1000, 1001), { ok: false, code: 'raise_forbidden' });
  assert.deepEqual(priceChangeGuard('cashier', 1000, 900), { ok: false, code: 'price_forbidden' });
  assert.deepEqual(priceChangeGuard('stocking', 1000, 900), { ok: false, code: 'price_forbidden' });
});

test('price guardrail: managers may raise, lower past the floor limit, with any reason code', () => {
  for (const role of ['gm', 'assistant_gm', 'dept_head']) {
    assert.deepEqual(priceChangeGuard(role, 1000, 1200), { ok: true }, role);
    assert.deepEqual(priceChangeGuard(role, 1000, 100), { ok: true }, role);
  }
  assert.deepEqual(priceChangeGuard('gm', 1000, 1000), { ok: false, code: 'same_price' });
});

test('role matrix: approvals and selling actions sit with the right roles (§§2-8)', () => {
  assert.equal(SHELF_ROLES.length, 6);
  assert.ok(roleCan('gm', 'role_assign'));
  assert.ok(!roleCan('assistant_gm', 'role_assign'));
  for (const role of ['gm', 'assistant_gm', 'dept_head']) assert.ok(roleCan(role, 'count_approve'), role);
  for (const role of ['dept_employee', 'stocking', 'cashier']) assert.ok(!roleCan(role, 'count_approve'), role);
  assert.ok(roleCan('cashier', 'checkout'));
  assert.ok(!roleCan('dept_employee', 'checkout'));
  assert.ok(roleCan('stocking', 'receive'));
  assert.ok(!roleCan('cashier', 'receive'));
  assert.ok(roleCan('gm', 'po_approve') && roleCan('assistant_gm', 'po_approve'));
  assert.ok(!roleCan('dept_employee', 'po_create'));
});

test('sellThroughPct is sold over everything that was available (§40)', () => {
  assert.equal(sellThroughPct(4, 6), 40);
  assert.equal(sellThroughPct(10, 0), 100);
  assert.equal(sellThroughPct(0, 5), 0);
  assert.equal(sellThroughPct(0, 0), null);
});

test('parseCsv handles quotes, commas inside quotes and CRLF (§11)', () => {
  assert.deepEqual(parseCsv('name,price\n"Mix, Trail",10.00\r\nJam,8.00\n'), [['name', 'price'], ['Mix, Trail', '10.00'], ['Jam', '8.00']]);
  assert.deepEqual(parseCsv('a\n"He said ""hi"""\n'), [['a'], ['He said "hi"']]);
  assert.deepEqual(parseCsv(''), []);
});
