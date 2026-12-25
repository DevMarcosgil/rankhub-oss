// Pure rules for custom objects and custom dashboard widgets (GHL parity wave 2, lane 18). No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  objectKey, keyFromName, fieldObjectType, typeIdOfObjectType, normalizeMetric, computeMetric, normalizeTable, widgetKey, widgetIdOfKey, copyTitle, widgetTitle,
} from '../src/crm/object-rules.js';

const throwsStatus = (fn, status, re) => assert.throws(fn, (e) => e.crm === true && e.statusCode === status && (!re || re.test(e.message)));

test('object keys: lowercase words only, built-in names refused, derived from the plural when blank', () => {
  assert.equal(objectKey('properties'), 'properties');
  assert.equal(objectKey('', 'Rental Units'), 'rental_units');
  assert.equal(keyFromName('2nd Floor Rooms'), 'o_2nd_floor_rooms');
  throwsStatus(() => objectKey('contacts'), 400, /built-in/);
  throwsStatus(() => objectKey('Bad Key'), 400);
  throwsStatus(() => objectKey('ab'), 400);
  throwsStatus(() => objectKey('', ''), 400);
});

test('a record type stores its fields under object_type o<id> and only that shape reads back', () => {
  assert.equal(fieldObjectType(42), 'o42');
  assert.equal(typeIdOfObjectType('o42'), 42);
  for (const bad of ['contact', 'o0', 'o', 'o-1', 'o01', 'o12345678901', 'O5', 'o5; DROP', '', null, undefined]) assert.equal(typeIdOfObjectType(bad), null, String(bad));
  assert.ok(fieldObjectType(2147483647).length <= 12, 'fits crm_custom_fields.object_type VARCHAR(12)');
});

const fields = [
  { field_key: 'sqft', field_type: 'number', label: 'Square feet' },
  { field_key: 'budget', field_type: 'currency', label: 'Budget' },
  { field_key: 'kind', field_type: 'select', label: 'Kind' },
  { field_key: 'note', field_type: 'text', label: 'Note' },
];

test('metric: count needs no field; sum/avg need a number or currency field; unknown fields are refused', () => {
  assert.deepEqual(normalizeMetric({ source: 'o3' }, { fields }), { source: 'o3', agg: 'count', field: '', group_by: '', status: '' });
  assert.equal(normalizeMetric({ source: 'o3', agg: 'sum', field: 'sqft', group_by: 'kind' }, { fields }).group_by, 'kind');
  throwsStatus(() => normalizeMetric({ source: 'o3', agg: 'sum' }, { fields }), 400, /needs a number field/);
  throwsStatus(() => normalizeMetric({ source: 'o3', agg: 'avg', field: 'note' }, { fields }), 400, /number or currency/);
  throwsStatus(() => normalizeMetric({ source: 'o3', agg: 'avg', field: 'nope' }, { fields }), 400);
  throwsStatus(() => normalizeMetric({ source: 'o3', agg: 'median' }, { fields }), 400);
  throwsStatus(() => normalizeMetric({ source: 'o3', group_by: 'note' }, { fields }), 400, /dropdown/);
  throwsStatus(() => normalizeMetric({ source: 'accounts' }, { fields }), 400);
  throwsStatus(() => normalizeMetric({ source: 'contacts', agg: 'sum', field: 'amount' }, { fields }), 400, /opportunities have an amount/);
  throwsStatus(() => normalizeMetric({ source: 'contacts', group_by: 'status' }, { fields }), 400);
  throwsStatus(() => normalizeMetric({ source: 'o9' }, { fields, isSource: () => false }), 404);
  assert.equal(normalizeMetric({ source: 'opportunities', agg: 'sum', field: 'amount', group_by: 'status', status: 'won' }, { fields: [] }).status, 'won');
  throwsStatus(() => normalizeMetric({ source: 'opportunities', status: 'maybe' }, { fields: [] }), 400);
});

test('computeMetric: empty sets never invent a number; rows without a value are skipped, not zeroed', () => {
  assert.deepEqual(computeMetric([], { agg: 'count' }), { value: 0, rows: 0, groups: [] });
  assert.equal(computeMetric([], { agg: 'avg' }).value, null);
  assert.equal(computeMetric([], { agg: 'max' }).value, null);
  assert.equal(computeMetric([{ value: null }], { agg: 'sum' }).value, 0);
  const rows = [{ value: 100, group: 'A' }, { value: 50, group: 'A' }, { value: null, group: 'B' }, { value: 30, group: null }, { value: '12.5', group: 'B' }];
  assert.equal(computeMetric(rows, { agg: 'count' }).value, 5, 'count counts rows even with no value');
  assert.equal(computeMetric(rows, { agg: 'sum' }).value, 192.5);
  assert.equal(computeMetric(rows, { agg: 'avg' }).value, 48.13);
  assert.equal(computeMetric(rows, { agg: 'min' }).value, 12.5);
  assert.equal(computeMetric(rows, { agg: 'max' }).value, 100);
  const g = computeMetric(rows, { agg: 'sum', group_by: 'kind' }).groups;
  assert.deepEqual(g.map((x) => [x.group, x.rows, x.value]), [['A', 2, 150], ['(none)', 1, 30], ['B', 2, 12.5]]);
});

test('table widgets: built-in or cf: columns, a cap on columns and rows, removed fields refused', () => {
  const t = normalizeTable({ source: 'contacts', columns: 'name,email,cf:sqft' }, { fields });
  assert.deepEqual(t, { source: 'contacts', columns: ['name', 'email', 'cf:sqft'], limit: 25, sort: 'newest' });
  assert.deepEqual(normalizeTable({ source: 'opportunities' }, { fields: [] }).columns, ['title', 'status', 'amount']);
  assert.deepEqual(normalizeTable({ source: 'o4', columns: ['name'] }, { fields }).columns, ['name']);
  throwsStatus(() => normalizeTable({ source: 'contacts', columns: ['cf:gone'] }, { fields }), 400);
  throwsStatus(() => normalizeTable({ source: 'contacts', columns: ['password_hash'] }, { fields }), 400);
  throwsStatus(() => normalizeTable({ source: 'contacts', columns: Array.from({ length: 9 }, (_, i) => `cf:f${i}`) }, { fields }), 400);
  throwsStatus(() => normalizeTable({ source: 'contacts', limit: 101 }, { fields }), 400);
  throwsStatus(() => normalizeTable({ source: 'contacts', limit: 0 }, { fields }), 400);
  assert.equal(normalizeTable({ source: 'contacts', sort: 'weird' }, { fields }).sort, 'newest');
});

test('widget keys: cw_<id> only, and copies get a free "(copy)" title within 80 characters', () => {
  assert.equal(widgetKey(7), 'cw_7');
  assert.equal(widgetIdOfKey('cw_7'), 7);
  for (const bad of ['cw_0', 'cw_', 'cw_x', 'cw_07', 'key_numbers', 'cw_1;', '', null]) assert.equal(widgetIdOfKey(bad), null, String(bad));
  assert.equal(copyTitle('Sales', ['Sales']), 'Sales (copy)');
  assert.equal(copyTitle('Sales', ['Sales', 'Sales (copy)']), 'Sales (copy 2)');
  assert.equal(copyTitle('Sales (copy)', ['Sales', 'sales (copy)']), 'Sales (copy 2)');
  const long = 'x'.repeat(80);
  assert.ok(copyTitle(long, [long]).length <= 80);
  throwsStatus(() => widgetTitle('  '), 400);
  throwsStatus(() => widgetTitle('y'.repeat(81)), 400);
  assert.equal(widgetTitle('  Open   deals '), 'Open deals');
});
