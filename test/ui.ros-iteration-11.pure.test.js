import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildSupplyOrderText,
  validateMaterialLinePayload,
} from '../src/ros/ros-materials-list-engine.js';
import {
  buildMaintenanceCheckinMessage,
  validateMaintenanceReminderPayload,
} from '../src/ros/ros-maintenance-reminder-engine.js';
import { registerRosAllRoutes } from '../src/ros/index.js';

function createMockFastify() {
  const handlers = new Map();
  return {
    handlers,
    get(path, fn) { handlers.set(`GET ${path}`, fn); },
    post(path, fn) { handlers.set(`POST ${path}`, fn); },
  };
}

test('Material Supply-House Order validates items and formats clean unordered supply list', () => {
  assert.equal(validateMaterialLinePayload({ project: 22, job_id: 10, item: 'Synthetic Underlayment', qty: 4, unit: 'rolls' }).valid, true);
  assert.equal(validateMaterialLinePayload({ project: 22, job_id: 10, item: 'x', qty: 0 }).valid, false);

  const order = buildSupplyOrderText({
    companyName: 'Bluegrass Test Services LLC',
    jobCode: 'JOB-2201',
    deliveryAddress: '123 Main St, Beattyville, KY',
    items: [
      { item: 'Synthetic Underlayment', qty: 4, unit: 'rolls', ordered: false },
      { item: 'Already Ordered Item', qty: 1, unit: 'box', ordered: true },
    ],
  });
  assert.equal(order.ready, true);
  assert.equal(order.item_count, 1);
  assert.match(order.order_text, /4 rolls — Synthetic Underlayment/);
  assert.doesNotMatch(order.order_text, /Already Ordered Item/);
});

test('Maintenance Reminder validates interval and builds friendly seasonal check-in SMS', () => {
  assert.equal(validateMaintenanceReminderPayload({ project: 22, customer_id: 5, interval_months: 12 }).valid, true);
  assert.equal(validateMaintenanceReminderPayload({ project: 22, customer_id: 5, interval_months: 99 }).valid, false);

  const msg = buildMaintenanceCheckinMessage({
    companyName: 'Bluegrass Test Services LLC',
    customerName: 'Jane Doe',
    topic: 'annual gutter & flashing check',
  });
  assert.match(msg.sms_text, /Hi Jane/);
  assert.match(msg.sms_text, /annual gutter & flashing check/);
});

test('Master registerRosAllRoutes mounts all Ship-Dark routes when enabled', () => {
  const on = registerRosAllRoutes(createMockFastify(), { enabled: true });
  assert.equal(on.mounted, true);
  assert.ok(on.routes.length >= 46);
});
