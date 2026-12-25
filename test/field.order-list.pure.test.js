// test/field.order-list.pure.test.js - Roofr walk lane K (RX-w4-22, 25), no database: order totals in integer cents from
// decimal quantities (half-up on the line), status filter, search, sort, paging, and the delete guard. Fixtures only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { milliOf, lineCents, orderTotal, parseStatuses, parseSort, queryOrders, deleteGuard, STATUS_KEYS } from '../src/field/order-list.js';

test('quantity thousandths and line cents round half up', () => {
  assert.equal(milliOf('12.500'), 12500n); assert.equal(milliOf('3'), 3000n); assert.equal(milliOf(0.5), 500n); assert.equal(milliOf('x'), 0n);
  assert.equal(lineCents('12.5', 4699), 58738n, '12.5 x $46.99 = $587.375 rounds up to $587.38');
  assert.equal(lineCents('0.001', 500), 1n, '0.5 cents rounds up to 1');
  assert.equal(lineCents('0.001', 499), 0n, '0.499 cents rounds down');
  assert.equal(lineCents('10', null), null, 'a line with no cost is unpriced, not zero dollars');
  assert.equal(lineCents('2.000', 100000000000), 200000000000n, 'large costs stay exact');
});

test('order total sums priced lines and counts the unpriced ones', () => {
  const t = orderTotal([{ qty: '10', unit_cost_cents: 2500 }, { qty: '2.5', unit_cost_cents: 1999 }, { qty: '4', unit_cost_cents: null }]);
  assert.equal(t.total_cents, String(25000 + 4998)); // 2.5 x 19.99 = 49.975 -> 49.98
  assert.equal(t.unpriced, 1);
});

const row = (o) => ({ id: 1, job_id: 1, status: 'draft', supplier_ref: '', created_at: '2026-10-01T10:00:00Z', job_address: '12 Elm St', job_code: '26-01', suppliers: ['ABC'], total_cents: '10000', unpriced: 0, ...o });
const rows = () => [
  row({ id: 1, status: 'draft', total_cents: '10000', job_address: '9 Oak', created_at: '2026-10-01T00:00:00Z' }),
  row({ id: 2, status: 'sent', total_cents: '250050', job_address: '1 Pine', suppliers: ['SRS', 'ABC'], supplier_ref: 'PO-77', created_at: '2026-10-05T00:00:00Z' }),
  row({ id: 3, status: 'delivered', total_cents: '5000', job_address: null, job_code: '26-03', suppliers: [], created_at: '2026-10-03T00:00:00Z' }),
  row({ id: 4, status: 'invoiced', total_cents: '99999', job_address: '7 Ash', created_at: '2026-10-04T00:00:00Z' }),
];

test('filters, counts and the total over the matching set', () => {
  const r = queryOrders(rows(), { statuses: ['sent', 'delivered'] });
  assert.deepEqual(r.rows.map((x) => x.id).sort(), [2, 3]);
  assert.equal(r.total_cents, '255050'); assert.equal(r.counts.draft, 1); assert.equal(r.all_count, 4);
  assert.deepEqual(parseStatuses('sent,bogus,sent,draft'), ['sent', 'draft']);
  assert.equal(queryOrders(rows(), { search: 'po-77' }).total, 1, 'supplier order number is searchable');
  assert.equal(queryOrders(rows(), { search: 'srs' }).total, 1, 'so is a supplier name');
  assert.equal(queryOrders(rows(), { search: '26-03' }).total, 1, 'and the job ID');
  assert.equal(queryOrders(rows(), { search: 'nothing' }).total, 0);
});

test('sorting: text, money, dates, empty last', () => {
  const ids = (sort) => queryOrders(rows(), { sort }).rows.map((x) => x.id);
  assert.deepEqual(ids('total:desc'), [2, 4, 1, 3]);
  assert.deepEqual(ids('total:asc'), [3, 1, 4, 2]);
  assert.deepEqual(ids('created:desc'), [2, 4, 3, 1]);
  assert.deepEqual(ids('address:asc'), [2, 4, 1, 3], '1 Pine, 7 Ash, 9 Oak; no address last');
  assert.deepEqual(ids('address:desc'), [1, 4, 2, 3], 'and still last reversed');
  assert.deepEqual(ids('status:asc'), [1, 2, 3, 4]);
  assert.deepEqual(parseSort('nope'), { key: 'created', dir: 'desc' });
});

test('paging is 30 per page', () => {
  const many = Array.from({ length: 31 }, (_, i) => row({ id: i + 1 }));
  const r = queryOrders(many, { page: 2 });
  assert.equal(r.pages, 2); assert.equal(r.rows.length, 1); assert.equal(STATUS_KEYS.length, 5);
});

test('delete guard: draft free, sent needs a tick, delivered and invoiced refused', () => {
  assert.deepEqual(deleteGuard('draft'), { allowed: true, needs_confirm: false });
  for (const s of ['sent', 'confirmed']) { const g = deleteGuard(s); assert.equal(g.allowed, true); assert.equal(g.needs_confirm, true); assert.match(g.warning, /If the order has 'Sent' status, deletion will not cancel the order/); assert.match(g.warning, /does not cancel it with the supplier/); }
  assert.equal(deleteGuard('delivered').allowed, false);
  const inv = deleteGuard('invoiced'); assert.equal(inv.allowed, false); assert.match(inv.reason, /Books/);
});
