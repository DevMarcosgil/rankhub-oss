// test/crm.invoice-list.pure.test.js - Roofr walk lane K (RX-w4-01..06, 08, 09, 11), no database: derived invoice statuses,
// multi-status filter, search, sort, 30-per-page paging, balance and total arithmetic in integer cents, the CSV, the
// starting-number rule, the customer-copy column choices and the PDF that follows them. Every figure is a fixture.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  derivedStatus, parseStatuses, parseSort, matchesSearch, sortRows, paginate, queryInvoices, invoiceCsv, balanceOf, dollars, PER_PAGE, STATUS_KEYS,
} from '../src/crm/invoice-list.js';
import { checkStartingNumber, highestUsed, lineColumns } from '../src/crm/invoice-defaults.js';
import { documentPdf } from '../src/crm/invoice-pdf.js';

const TODAY = '2026-10-30';
const inv = (o) => ({ id: 1, number: 'INV-0001', title: 'Roof', status: 'issued', total_cents: 100000, paid_cents: 0, credited_cents: 0, due_date: '2026-11-15', issue_date: '2026-10-01', contact_name: 'Pat Doe', job_address: '12 Elm St', line_count: 2, ...o });
const throws = (fn, re) => assert.throws(fn, (e) => { assert.ok(e.crm, 'a CrmError'); assert.match(e.message, re); return true; });

test('statuses: seven working states from the invoice itself', () => {
  assert.equal(derivedStatus(inv({ status: 'draft', due_date: null }), TODAY), 'draft');
  assert.equal(derivedStatus(inv({ status: 'draft', line_count: 0 }), TODAY), 'draft', 'a due date alone is not enough');
  assert.equal(derivedStatus(inv({ status: 'draft' }), TODAY), 'ready_to_send', 'due date + a line moves a draft by itself');
  assert.equal(derivedStatus(inv({}), TODAY), 'pending_payment');
  assert.equal(derivedStatus(inv({ status: 'partial', paid_cents: 40000 }), TODAY), 'partial_payment');
  assert.equal(derivedStatus(inv({ due_date: '2026-10-29' }), TODAY), 'past_due');
  assert.equal(derivedStatus(inv({ due_date: TODAY }), TODAY), 'pending_payment', 'due today is not yet past due');
  assert.equal(derivedStatus(inv({ status: 'partial', paid_cents: 40000, due_date: '2026-10-01' }), TODAY), 'past_due', 'part paid and late is past due');
  assert.equal(derivedStatus(inv({ status: 'issued', due_date: '2026-10-01', paid_cents: 0, credited_cents: 100000 }), TODAY), 'pending_payment', 'a credit that clears the balance is not past due');
  assert.equal(derivedStatus(inv({ status: 'paid', paid_cents: 100000, due_date: '2026-01-01' }), TODAY), 'paid');
  assert.equal(derivedStatus(inv({ status: 'void' }), TODAY), 'voided');
  assert.equal(derivedStatus(inv({ due_date: null }), TODAY), 'pending_payment', 'no due date never means past due');
});

test('balance is total - paid - credits in cents, never below zero', () => {
  assert.equal(balanceOf(inv({ total_cents: 123456, paid_cents: 23456, credited_cents: 100 })), 99900n);
  assert.equal(balanceOf(inv({ total_cents: 100, paid_cents: 100, credited_cents: 50 })), 0n);
  assert.equal(balanceOf(inv({ total_cents: '99999999999', paid_cents: '1' })), 99999999998n, 'big values stay exact');
  assert.equal(balanceOf(inv({ status: 'void', total_cents: 5000 })), 0n, 'a voided invoice owes nothing');
});

test('parsing: status list, sort word, search text', () => {
  assert.deepEqual(parseStatuses('past_due, paid,bogus,paid'), ['past_due', 'paid']);
  assert.deepEqual(parseStatuses(['draft', 'voided']), ['draft', 'voided'], 'a repeated query word arrives as an array');
  assert.deepEqual(parseStatuses(''), []);
  assert.deepEqual(parseSort('total:asc'), { key: 'total', dir: 'asc' });
  assert.deepEqual(parseSort('nope:asc'), { key: 'issued', dir: 'desc' });
  assert.equal(matchesSearch(inv({}), 'elm'), true);
  assert.equal(matchesSearch(inv({}), 'INV-0001'), true);
  assert.equal(matchesSearch(inv({}), 'doe'), true);
  assert.equal(matchesSearch(inv({}), 'oak'), false);
  assert.equal(matchesSearch(inv({ job_address: null }), 'x'), false);
});

const sample = () => [
  inv({ id: 1, number: 'INV-0001', status: 'paid', paid_cents: 100000, total_cents: 100000, contact_name: 'Zed', job_address: '9 Oak', due_date: '2026-09-01' }),
  inv({ id: 2, number: 'INV-0002', status: 'issued', total_cents: 250050, contact_name: 'Amy', job_address: '1 Pine', due_date: '2026-10-01' }),
  inv({ id: 3, number: 'INV-0003', status: 'partial', paid_cents: 10000, total_cents: 60000, contact_name: 'Bob', job_address: '5 Elm', due_date: '2026-12-01' }),
  inv({ id: 4, number: 'INV-0004', status: 'draft', total_cents: 5000, contact_name: 'Cy', job_address: null, due_date: null, line_count: 0 }),
  inv({ id: 5, number: 'INV-0005', status: 'void', total_cents: 99999, contact_name: 'Di', job_address: '7 Ash', due_date: '2026-11-20' }),
];

test('filter by several statuses at once, with counts over everything', () => {
  const r = queryInvoices(sample(), { statuses: ['past_due', 'partial_payment'], today: TODAY });
  assert.deepEqual(r.matched.map((x) => x.id).sort(), [2, 3]);
  assert.equal(r.counts.past_due, 1); assert.equal(r.counts.paid, 1); assert.equal(r.counts.voided, 1); assert.equal(r.counts.draft, 1);
  assert.equal(Object.values(r.counts).reduce((a, b) => a + b, 0), 5);
  assert.equal(r.all_count, 5);
  // totals over the filtered set: 250050 + 60000 = 310050; owed 250050 + 50000 = 300050
  assert.equal(r.total_cents, '310050'); assert.equal(r.balance_cents, '300050');
});

test('voided invoices never add to the totals, even when filtered in', () => {
  const r = queryInvoices(sample(), { statuses: ['voided', 'paid'], today: TODAY });
  assert.equal(r.total, 2);
  assert.equal(r.total_cents, '100000', 'only the paid invoice counts');
  assert.equal(r.balance_cents, '0');
});

test('search plus status together', () => {
  const r = queryInvoices(sample(), { statuses: ['partial_payment', 'past_due'], search: 'elm', today: TODAY });
  assert.deepEqual(r.matched.map((x) => x.id), [3]);
});

test('sort: numbers, text, dates and empty values last either way', () => {
  const rows = queryInvoices(sample(), { today: TODAY }).matched;
  const ids = (key, dir) => sortRows(rows, { key, dir }, TODAY).map((x) => x.id);
  assert.deepEqual(ids('total', 'asc'), [4, 3, 5, 1, 2]);
  assert.deepEqual(ids('total', 'desc'), [2, 1, 5, 3, 4]);
  assert.deepEqual(ids('customer', 'asc'), [2, 3, 4, 5, 1]);
  assert.deepEqual(ids('number', 'desc'), [5, 4, 3, 2, 1]);
  assert.deepEqual(ids('due', 'asc'), [1, 2, 5, 3, 4], 'the draft with no due date sits last');
  assert.deepEqual(ids('due', 'desc'), [3, 5, 2, 1, 4], 'and still last when reversed');
  // balances: #2 250050, #3 50000, #4 5000, #1 0, #5 0 (a voided invoice owes nothing); ties fall back to the newest id first
  assert.deepEqual(ids('balance', 'desc'), [2, 3, 4, 5, 1]);
  assert.deepEqual(ids('address', 'asc'), [2, 3, 5, 1, 4], '1 Pine, 5 Elm, 7 Ash, 9 Oak; the invoice with no address last');
});

test('paging: 30 per page, clamped page numbers', () => {
  const many = Array.from({ length: 65 }, (_, i) => inv({ id: i + 1, number: `INV-${String(i + 1).padStart(4, '0')}` }));
  assert.equal(PER_PAGE, 30);
  const p1 = queryInvoices(many, { sort: 'number:asc', page: 1, today: TODAY });
  assert.equal(p1.rows.length, 30); assert.equal(p1.pages, 3); assert.equal(p1.total, 65);
  assert.equal(p1.rows[0].number, 'INV-0001');
  const p3 = queryInvoices(many, { sort: 'number:asc', page: 3, today: TODAY });
  assert.equal(p3.rows.length, 5); assert.equal(p3.rows[4].number, 'INV-0065');
  assert.equal(queryInvoices(many, { page: 99, today: TODAY }).page, 3, 'too high lands on the last page');
  assert.equal(queryInvoices(many, { page: -4, today: TODAY }).page, 1);
  assert.equal(paginate([], 1).pages, 1, 'an empty list is one empty page');
});

test('CSV: filtered or ticked, dollars from cents, formula guard', () => {
  const rows = sample(); rows[0].contact_name = '=HYPERLINK("x")';
  const all = invoiceCsv(rows, { today: TODAY });
  assert.equal(all.count, 5);
  const lines = all.csv.trim().split('\r\n');
  assert.equal(lines[0], 'Invoice,Status,Customer,Job address,Title,Issued,Due,Total,Paid,Credits,Balance due');
  assert.ok(lines[1].includes(`'=HYPERLINK`) && !lines[1].includes(',=HYPERLINK') && !lines[1].includes(',"=HYPERLINK'), 'a customer name that looks like a formula is written as text');
  assert.ok(lines.some((l) => l.startsWith('INV-0002,Past due,Amy,1 Pine,Roof,2026-10-01,2026-10-01,2500.50,0.00,0.00,2500.50')), 'cents become dollars exactly');
  const picked = invoiceCsv(rows, { ids: ['3', '2'], statuses: ['paid'], today: TODAY });
  assert.equal(picked.count, 2, 'ticked rows win over the status filter');
  const filtered = invoiceCsv(rows, { statuses: ['partial_payment'], today: TODAY });
  assert.equal(filtered.count, 1);
  assert.ok(filtered.csv.includes('600.00,100.00,0.00,500.00'));
  assert.equal(dollars(5), '0.05'); assert.equal(dollars('100000000000'), '1000000000.00'); assert.equal(dollars(-250), '-2.50');
});

test('every status key has a label and a place in the filter', () => {
  assert.equal(STATUS_KEYS.length, 7);
  assert.deepEqual(STATUS_KEYS, ['draft', 'ready_to_send', 'pending_payment', 'partial_payment', 'past_due', 'paid', 'voided']);
});

test('starting number: raise freely, never repeat one in use', () => {
  assert.equal(checkStartingNumber('1001', { current: 5, used: ['INV-0001', 'INV-0004'] }), 1001);
  assert.equal(checkStartingNumber('#000250', { current: 5, used: [] }), 250, 'a leading # and zeros are accepted');
  throws(() => checkStartingNumber('3', { current: 5, used: ['INV-0001', 'INV-0004'] }), /repeat INV-0004/);
  assert.equal(checkStartingNumber('5', { current: 5, used: ['INV-0001', 'INV-0004'] }), 5, 'the current number is allowed');
  assert.equal(checkStartingNumber('2', { current: 9, used: ['INV-0001'] }), 2, 'lower is fine when nothing at or above it is used');
  throws(() => checkStartingNumber('abc', {}), /whole digits/);
  throws(() => checkStartingNumber('0', {}), /between 1/);
  throws(() => checkStartingNumber('', {}), /whole digits/);
  assert.equal(highestUsed(['INV-0007', 'EST-0099', 'INV-12', 'INV-x', null], 'INV-'), 12);
});

test('customer copy choices default to showing everything', () => {
  assert.deepEqual(lineColumns({}), { quantity: true, prices: true, totals: true });
  assert.deepEqual(lineColumns({ view_quantity: 0, view_prices: 1, view_total: 0 }), { quantity: false, prices: true, totals: false });
  assert.deepEqual(lineColumns({ view_quantity: '0', view_prices: '1' }).quantity, false);
});

const baseView = (extra = {}) => ({
  kind: 'invoice', id: 7, number: 'INV-0007', status: 'issued', issue_date: '2026-10-01', due_date: '2026-11-01', title: 'Re-roof', notes: '', terms: 'Net 15', subtotal_cents: 150000, discount_cents: 0, tax_rate_bp: 600, tax_cents: 9000, total_cents: 159000, paid_cents: 0, credited_cents: 0,
  lines: [{ description: 'Shingles', quantity_milli: 2500, unit: 'sq', unit_price_cents: 60000, taxable: 1, line_total_cents: 150000 }], contact: { name: 'Pat Doe' }, snapshot: null, scope: [], specs: [], ...extra,
});
const text = (bytes) => Buffer.from(bytes).toString('latin1');
test('PDF follows the customer-copy choices and prints memo and footer', async () => {
  const plain = await documentPdf(baseView());
  const withMemo = await documentPdf(baseView({ memo: 'Thank you for your business' }));
  const withFooter = await documentPdf(baseView({ footer: 'Warranty on file' }));
  assert.ok(withMemo.length > plain.length, 'a memo adds a printed section');
  assert.ok(withFooter.length > plain.length, 'a footer adds printed text');
  const noPrices = await documentPdf(baseView({ view_prices: 0 }));
  const noTotals = await documentPdf(baseView({ view_total: 0 }));
  const noQty = await documentPdf(baseView({ view_quantity: 0 }));
  assert.ok(plain.length > 1000);
  const sizes = [plain.length, noPrices.length, noTotals.length, noQty.length];
  assert.ok(new Set(sizes).size === 4, `each choice changes the document (sizes ${sizes.join(',')})`);
});
