// test/field.work-order-list.pure.test.js - Roofr walk lane L4 (RX-w4-34, 35, 49), no database: search, sort, the Viewed mark and the activity filter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSort, searchRows, sortRows, viewedMark, activityLike } from '../src/field/work-order-list.js';

const rows = [
  { id: 3, title: 'Tear-off', job_code: '26-01-Elm', address: '12 Elm St', customer_name: 'Gil Smith', crew_name: 'Crew A', crew_lead: { name: 'Rae Lead' }, status: 'dispatched', status_label: 'Sent', created_at: '2026-10-03T10:00:00Z', scheduled_start: '2026-11-05T13:00:00Z' },
  { id: 12, title: 'Install', job_code: '26-02-Oak', address: '9 Oak Ave', customer_name: 'Hal Jones', crew_name: '', crew_lead: null, status: 'draft', status_label: 'Draft', created_at: '2026-10-12T10:00:00Z', scheduled_start: null },
  { id: 5, title: 'Repair', job_code: '26-03-Pine', address: '3 Pine Rd', customer_name: 'Ann Brown', crew_name: 'Crew B', crew_lead: { name: 'Zed Lead' }, status: 'done', status_label: 'Completed', created_at: '2026-10-05T10:00:00Z', scheduled_start: '2026-11-01T13:00:00Z' },
];
test('sort parsing: a known column and direction, otherwise newest first', () => {
  assert.deepEqual(parseSort('install:asc'), { key: 'install', dir: 'asc' });
  assert.deepEqual(parseSort('customer'), { key: 'customer', dir: 'desc' });
  assert.deepEqual(parseSort('drop table'), { key: 'created', dir: 'desc' });
  assert.deepEqual(parseSort(undefined), { key: 'created', dir: 'desc' });
});
test('search: every word must match order number, title, job, address, customer, crew or lead', () => {
  assert.deepEqual(searchRows(rows, 'elm').map(r => r.id), [3]);
  assert.deepEqual(searchRows(rows, '#12').map(r => r.id), [12]);
  assert.deepEqual(searchRows(rows, 'lead crew').map(r => r.id), [3, 5]);
  assert.deepEqual(searchRows(rows, 'lead zed').map(r => r.id), [5]);
  assert.deepEqual(searchRows(rows, 'brown pine').map(r => r.id), [5]);
  assert.equal(searchRows(rows, 'nothing here').length, 0);
  assert.equal(searchRows(rows, '   ').length, 3);
});
test('sort: by column, both ways; no install date always goes last; stable', () => {
  assert.deepEqual(sortRows(rows).map(r => r.id), [12, 5, 3]);
  assert.deepEqual(sortRows(rows, { key: 'order', dir: 'asc' }).map(r => r.id), [3, 5, 12]);
  assert.deepEqual(sortRows(rows, { key: 'install', dir: 'asc' }).map(r => r.id), [5, 3, 12]);
  assert.deepEqual(sortRows(rows, { key: 'install', dir: 'desc' }).map(r => r.id), [3, 5, 12]);
  assert.deepEqual(sortRows(rows, { key: 'customer', dir: 'asc' }).map(r => r.id), [5, 3, 12]);
  assert.deepEqual(sortRows(rows, { key: 'lead', dir: 'asc' }).map(r => r.id), [12, 3, 5], 'no lead and no crew sorts as blank, first ascending');
  assert.deepEqual(sortRows(rows, { key: 'status', dir: 'asc' }).map(r => r.status_label), ['Completed', 'Draft', 'Sent']);
});
test('viewed mark: only on a sent (dispatched) order that was opened', () => {
  assert.equal(viewedMark({ status: 'dispatched', viewed_at: '2026-11-01T00:00:00Z' }), 'Viewed');
  assert.equal(viewedMark({ status: 'dispatched', viewed_at: null }), '');
  assert.equal(viewedMark({ status: 'viewed', viewed_at: '2026-11-01T00:00:00Z' }), '', 'no duplicate Viewed chip');
  assert.equal(viewedMark({ status: 'accepted', viewed_at: '2026-11-01T00:00:00Z' }), '');
});
test('activity filter: the trailing space keeps #1 from matching #12', () => {
  assert.equal(activityLike(1), 'Work order #1 %');
  const like = (s, id) => new RegExp(`^${activityLike(id).replace('%', '.*')}$`).test(s);
  assert.equal(like('Work order #12 "x" created', 1), false);
  assert.equal(like('Work order #1 "x" created', 1), true);
});
