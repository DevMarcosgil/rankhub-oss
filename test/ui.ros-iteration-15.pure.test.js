import test from 'node:test';
import assert from 'node:assert/strict';

import { validateQuickLeadPayload } from '../src/ros/ros-quick-lead-engine.js';
import { buildBidFollowUpQueue } from '../src/ros/ros-followup-engine.js';

test('Quick Lead validator requires name or phone plus short need and forces needs_bid stage', () => {
  const ok = validateQuickLeadPayload({ project: 22, phone: '859-555-0188', need: 'Chimney leak' });
  assert.equal(ok.valid, true);
  assert.equal(ok.payload.stage, 'needs_bid');
  assert.equal(validateQuickLeadPayload({ project: 22, need: 'Leak' }).valid, false);
});

test('Bid Follow-Up Queue surfaces bids older than 3 days with polite check-in SMS', () => {
  const q = buildBidFollowUpQueue({
    projectId: 22,
    companyName: 'Bluegrass Test Services LLC',
    staleDays: 3,
    now: '2026-12-11T12:00:00Z',
    jobs: [
      { id: 1, project_id: 22, stage: 'bid_submitted', customer_name: 'Carl Davis', title: 'Metal Roof', bid_sent_at: '2026-12-06T12:00:00Z', amount_cents: 420000 },
      { id: 2, project_id: 22, stage: 'bid_submitted', customer_name: 'Fresh Quote', title: 'Gutter', bid_sent_at: '2026-12-10T12:00:00Z' },
    ],
  });
  assert.equal(q.count, 1);
  assert.equal(q.items[0].days_waiting, 5);
  assert.match(q.items[0].sms_text, /Hi Carl/);
});
