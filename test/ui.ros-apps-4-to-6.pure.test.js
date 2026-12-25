import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCustomerDetailViewModel,
  buildCustomerListViewModel,
  validateNewCustomerPayload,
} from '../src/ros/ros-customers-engine.js';
import {
  buildCallsHubViewModel,
  validateConvertCallToJobPayload,
} from '../src/ros/ros-calls-engine.js';
import {
  buildCaptureHubViewModel,
  validateAttachDraftPayload,
} from '../src/ros/ros-capture-engine.js';

test('Customers engine reconciles paid/owed totals per customer and filters strictly by project', () => {
  const vm = buildCustomerListViewModel({
    projectId: 22,
    filter: 'owes_money',
    contacts: [
      { id: 1, project_id: 22, name: 'Alice Jones', phone: '859-555-0101' },
      { id: 2, project_id: 22, name: 'Paid Customer', phone: '859-555-0102' },
      { id: 3, project_id: 1, name: 'Other Business', phone: '859-555-0103' },
    ],
    invoices: [
      { id: 10, project_id: 22, customer_id: 1, status: 'sent', paid_cents: 50000, balance_cents: 75000, total_cents: 125000 },
      { id: 11, project_id: 22, customer_id: 2, status: 'paid', paid_cents: 90000, balance_cents: 0, total_cents: 90000 },
    ],
  });

  assert.equal(vm.count, 1);
  assert.equal(vm.cards[0].name, 'Alice Jones');
  assert.equal(vm.cards[0].summary.total_paid_display, '$500.00');
  assert.equal(vm.cards[0].summary.balance_owed_display, '$750.00');

  const detail = buildCustomerDetailViewModel({
    projectId: 22,
    customer: { id: 1, name: 'Alice Jones' },
    invoices: [{ status: 'paid', paid_cents: 50000, balance_cents: 0, total_cents: 50000 }],
  });
  assert.equal(detail.danger_zone.allowed, false);
  assert.equal(detail.danger_zone.http_status, 409);

  assert.equal(validateNewCustomerPayload({ project: 22, name: 'Bob', phone: '859-555-0199' }).valid, true);
  assert.equal(validateNewCustomerPayload({ project: 22, name: 'Bob' }).valid, false);
});

test('Calls Hub separates callback queue, stays in ROS, and validates Convert-to-Job', () => {
  const vm = buildCallsHubViewModel({
    projectId: 22,
    calls: [
      { id: 5, project_id: 22, caller_name: 'Tom', phone: '859-555-0122', outcome: 'missed', returned: false },
      { id: 6, project_id: 22, caller_name: 'Sue', phone: '859-555-0123', outcome: 'answered', returned: true },
    ],
  });
  assert.equal(vm.stays_in_ros, true);
  assert.equal(vm.callback_calls.length, 1);
  assert.equal(vm.all_calls.length, 2);
  assert.equal(validateConvertCallToJobPayload({ call_id: 5, project: 22, title: 'Ridge Cap Repair' }).valid, true);
  assert.equal(validateConvertCallToJobPayload({ call_id: 5, project: 0, title: 'Ridge Cap Repair' }).valid, false);
});

test('Capture Hub exposes 3 field doors, unattached tray, and validates Attach-to-Job', () => {
  const vm = buildCaptureHubViewModel({
    projectId: 22,
    drafts: [{ id: 88, project_id: 22, job_id: null, label: 'Chimney flashing photo' }],
    jobs: [{ id: 12, project_id: 22, job_code: 'JOB-12', title: 'Main St Roof', stage: 'in_progress' }],
  });
  assert.equal(vm.doors.length, 3);
  assert.equal(vm.unattached_tray.count, 1);
  assert.equal(vm.job_options.length, 1);
  assert.equal(validateAttachDraftPayload({ draft_id: 88, job_id: 12, project: 22 }).valid, true);
  assert.equal(validateAttachDraftPayload({ draft_id: 88, job_id: 0, project: 22 }).valid, false);
});
