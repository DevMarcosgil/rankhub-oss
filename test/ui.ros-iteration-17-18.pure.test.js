import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDueRecurringVisits,
  validateRecurringPlanPayload,
} from '../src/ros/ros-recurring-service-engine.js';
import {
  buildEquipmentHubViewModel,
  validateEquipmentLogPayload,
} from '../src/ros/ros-equipment-engine.js';

test('Recurring Service engine validates plans and filters due visits strictly by project', () => {
  assert.equal(validateRecurringPlanPayload({ project: 22, customer_id: 5, title: 'Fall Gutter Clean', cadence: 'annual', next_due_date: '2026-12-11' }).valid, true);
  assert.equal(validateRecurringPlanPayload({ project: 22, customer_id: 5, title: 'x', cadence: 'bad', next_due_date: '2026-12-11' }).valid, false);

  const due = buildDueRecurringVisits({
    projectId: 22,
    throughDate: '2026-12-11',
    plans: [
      { id: 1, project_id: 22, title: 'Gutter Clean', next_due_date: '2026-12-10', price_cents: 17500 },
      { id: 2, project_id: 22, title: 'Spring Check', next_due_date: '2027-04-01' },
      { id: 3, project_id: 1, title: 'Other Project', next_due_date: '2026-12-01' },
    ],
  });
  assert.equal(due.due_count, 1);
  assert.equal(due.items[0].price_display, '$175.00');
});

test('Equipment & Vehicles engine flags overdue maintenance and validates new assets', () => {
  assert.equal(validateEquipmentLogPayload({ project: 22, name: 'F-250 Work Truck', kind: 'truck', next_service_date: '2026-12-01' }).valid, true);
  assert.equal(validateEquipmentLogPayload({ project: 22, name: '' }).valid, false);

  const vm = buildEquipmentHubViewModel({
    projectId: 22,
    todayIso: '2026-12-11',
    items: [
      { id: 1, project_id: 22, name: 'F-250 Truck', kind: 'truck', next_service_date: '2026-12-01' },
      { id: 2, project_id: 22, name: '28ft Ladder', kind: 'ladder', next_service_date: null },
    ],
  });
  assert.equal(vm.total_count, 2);
  assert.equal(vm.service_due_count, 1);
  assert.equal(vm.cards[0].status_label, 'Service Due');
});
