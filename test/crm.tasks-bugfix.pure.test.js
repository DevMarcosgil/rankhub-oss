// Tasks bugfix (2026-12-19, Claude) — pure half, no DB.
// Bug 1: an MCP/API bulk task delete queued Tier-3 approval #189 with ids [null, null]:
// the ids were never validated before the approval was stored. The MCP mapper must
// refuse a bulk call whose ids are not positive numbers, and must pass real ids through
// as numbers. Bug 2: the ROS link keeper rewrote Classic /crm/tasks links (including
// ?tab=deleted) to /ros/follow-ups (Bid Follow-Ups) via a stale route map from before
// the ROS Tasks app existed; the keeper must land on the ROS Tasks screens instead.
process.env.ROS_FULL_SUITE = '1';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { rosNativeHref } = await import('../src/ros/ros-native-links.js');
const { nativeCardRoute, NATIVE_CARD_BY_ROUTE } = await import('../src/routes/library.js');
const { toRestCall } = await import('../src/api/mcp-tools.js');
const { inspectBulkIds } = await import('../src/crm/bulk-ids.js');

test('bug2: Classic tasks links stay on Tasks in ROS — list, detail, and Deleted', () => {
  assert.equal(rosNativeHref('/crm/tasks?project=22'), '/ros/tasks?project=22');
  assert.equal(rosNativeHref('/crm/tasks?project=22&task=432'), '/ros/tasks/432?project=22');
  assert.equal(rosNativeHref('/crm/tasks?project=22&tab=deleted'), '/ros/tasks-deleted?project=22');
});

test('bug2: library native-card map sends Tasks cards to the ROS Tasks app, not Bid Follow-Ups', () => {
  assert.equal(NATIVE_CARD_BY_ROUTE['/crm/tasks'], '/ros/tasks');
  assert.equal(nativeCardRoute({ id: 'tasks' }), '/ros/tasks');
  assert.equal(nativeCardRoute({ route: '/crm/tasks' }), '/ros/tasks');
});

test('bug1: inspectBulkIds accepts real ids (numbers or numeric strings) and rejects null/garbage', () => {
  assert.deepEqual(inspectBulkIds([432, 433]), { ids: [432, 433] });
  assert.deepEqual(inspectBulkIds(['432', '433']), { ids: [432, 433] });
  assert.deepEqual(inspectBulkIds('432,433'), { ids: [432, 433] });
  assert.equal(inspectBulkIds([null, null]).error, 'invalid');
  assert.equal(inspectBulkIds([432, null]).error, 'invalid');
  assert.equal(inspectBulkIds(['abc']).error, 'invalid');
  assert.equal(inspectBulkIds([0]).error, 'invalid');
  assert.equal(inspectBulkIds([-3]).error, 'invalid');
  assert.equal(inspectBulkIds([]).error, 'empty');
  assert.equal(inspectBulkIds(undefined).error, 'empty');
});

test('bug1: crm_task_bulk mapper refuses null ids locally and sends real ids as numbers', () => {
  const bad = toRestCall('crm_task_bulk', { project: 22, confirm: true, ids: [null, null], op: 'delete' });
  assert.ok(bad.local, 'a null-id bulk call must be refused by the mapper, not sent');
  assert.match(JSON.stringify(bad.local), /invalid_ids/);
  const bad2 = toRestCall('crm_task_bulk', { project: 22, confirm: true, ids: [432, 'x'], op: 'complete' });
  assert.ok(bad2.local, 'a garbage id must be refused by the mapper, not sent');
  const good = toRestCall('crm_task_bulk', { project: 22, confirm: true, ids: ['432', 433], op: 'delete' });
  assert.equal(good.method, 'POST');
  assert.equal(good.path, '/api/v1/tools/crm/tasks');
  assert.deepEqual(good.body.params.ids, [432, 433]);
  assert.equal(good.body.params.op, 'delete');
  assert.equal(good.body.params.confirm, '1');
});
