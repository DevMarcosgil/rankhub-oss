import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChangeOrderSummary,
  validateChangeOrderPayload,
} from '../src/ros/ros-change-order-engine.js';
import {
  buildJobChecklistViewModel,
  validateChecklistTogglePayload,
} from '../src/ros/ros-job-checklist-engine.js';
import { buildReviewRequestMessage } from '../src/ros/ros-review-request-engine.js';
import { validateMileageEntryPayload } from '../src/ros/ros-mileage-engine.js';

test('Change Order engine validates payload and computes revised total cleanly', () => {
  assert.equal(validateChangeOrderPayload({ job_id: 10, project: 22, description: 'Replace 2 sheets decking', amount_cents: 25000 }).valid, true);
  assert.equal(validateChangeOrderPayload({ job_id: 10, project: 22, description: 'x', amount_cents: 0 }).valid, false);

  const summary = buildChangeOrderSummary({
    originalTotalCents: 100000,
    changeOrders: [
      { id: 1, description: 'Decking', status: 'approved', amount_cents: 25000 },
      { id: 2, description: 'Pending item', status: 'pending_approval', amount_cents: 15000 },
    ],
  });
  assert.equal(summary.approved_added_display, '$250.00');
  assert.equal(summary.revised_total_display, '$1,250.00');
});

test('Job-Site Checklist tracks completion and validates item toggles', () => {
  const vm = buildJobChecklistViewModel({ jobId: 10, projectId: 22, completedIds: ['before_photos', 'magnet_cleanup'] });
  assert.equal(vm.completed_count, 2);
  assert.equal(vm.total_count, 5);
  assert.equal(vm.all_done, false);
  assert.equal(validateChecklistTogglePayload({ job_id: 10, project: 22, item_id: 'before_photos', done: true }).valid, true);
  assert.equal(validateChecklistTogglePayload({ job_id: 10, project: 22, item_id: 'fake_item', done: true }).valid, false);
});

test('Review Request engine requires configured review URL and writes plain-English SMS', () => {
  assert.equal(buildReviewRequestMessage({ companyName: 'Bluegrass Test Services LLC', customerName: 'Jane Doe', reviewUrl: '' }).ready, false);
  const ok = buildReviewRequestMessage({
    companyName: 'Bluegrass Test Services LLC',
    customerName: 'Jane Doe',
    reviewUrl: 'https://g.page/r/example/review',
  });
  assert.equal(ok.ready, true);
  assert.match(ok.sms_text, /Hi Jane/);
});

test('Mileage validator enforces project scope and realistic positive miles', () => {
  const ok = validateMileageEntryPayload({ project: 22, miles: 18.4, from_place: 'Beattyville Shop', to_place: '123 Main St' });
  assert.equal(ok.valid, true);
  assert.equal(ok.payload.miles, 18.4);
  assert.equal(validateMileageEntryPayload({ project: 22, miles: -5, from_place: 'A', to_place: 'B' }).valid, false);
});
