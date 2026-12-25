import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPropertyListViewModel,
  validateWorkOrderQuickPayload,
} from '../src/ros/ros-pm-properties-engine.js';

test('Property Maintenance engine scopes properties/units/work orders to active project and validates quick work orders', () => {
  const vm = buildPropertyListViewModel({
    projectId: 22,
    properties: [
      { id: 10, project_id: 22, name: 'Main St Duplex', address: '200 Main St, Beattyville, KY' },
      { id: 11, project_id: 1, name: 'Other Project Prop', address: '999 Other Rd' },
    ],
    units: [
      { id: 1, project_id: 22, property_id: 10 },
      { id: 2, project_id: 22, property_id: 10 },
    ],
    openWorkOrders: [
      { id: 100, project_id: 22, property_id: 10, title: 'Leaky faucet Unit B' },
    ],
  });

  assert.equal(vm.count, 1);
  assert.equal(vm.cards[0].unit_count, 2);
  assert.equal(vm.cards[0].open_work_orders_count, 1);
  assert.equal(vm.stays_in_ros, true);

  assert.equal(validateWorkOrderQuickPayload({ project: 22, property_id: 10, title: 'Fix porch light', priority: 'soon' }).valid, true);
  assert.equal(validateWorkOrderQuickPayload({ project: 22, property_id: 10, title: 'x' }).valid, false);
});
