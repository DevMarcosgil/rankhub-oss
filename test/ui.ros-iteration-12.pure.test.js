import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeTimecardSummary,
  validateClockEventPayload,
} from '../src/ros/ros-timecard-engine.js';
import { buildEndOfDaySummary } from '../src/ros/ros-eod-deposit-engine.js';

test('Timecard engine validates clock in/out and computes total hours + open shifts', () => {
  const self = validateClockEventPayload({ project: 22, job_id: 5, action: 'clock_in' });
  assert.equal(self.valid, true);
  assert.equal(self.payload.worker_name, '', 'an unnamed punch targets the current login, never a worker named Owner');
  assert.equal(validateClockEventPayload({ project: 22, job_id: 5, action: 'clock_in', worker_name: 'A'.repeat(121) }).valid, false);
  assert.equal(validateClockEventPayload({ project: 22, job_id: 5, action: 'invalid' }).valid, false);

  const summary = computeTimecardSummary({
    projectId: 22,
    entries: [
      { id: 1, project_id: 22, job_id: 5, clock_in: '2026-12-11T08:00:00Z', clock_out: '2026-12-11T12:30:00Z' },
      { id: 2, project_id: 22, job_id: 5, clock_in: '2026-12-11T13:00:00Z', clock_out: null, worker_name: 'Mike' },
    ],
  });
  assert.equal(summary.total_hours, 4.5);
  assert.equal(summary.open_shifts_count, 1);
  const withBreak = computeTimecardSummary({ entries: [
    { clock_in: '2026-12-11T08:00:00Z', clock_out: '2026-12-11T12:30:00Z', minutes: 240 },
  ] });
  assert.equal(withBreak.total_minutes, 240, 'keep the approved minutes after breaks');
});

test('End-of-Day Deposit summary separates bank deposit (cash+checks) from card payments', () => {
  const eod = buildEndOfDaySummary({
    projectId: 22,
    date: '2026-12-11',
    payments: [
      { project_id: 22, date: '2026-12-11', method: 'cash', amount_cents: 25000 },
      { project_id: 22, date: '2026-12-11', method: 'check', amount_cents: 100000 },
      { project_id: 22, date: '2026-12-11', method: 'card', amount_cents: 50000 },
      { project_id: 1, date: '2026-12-11', method: 'cash', amount_cents: 99900 },
    ],
  });
  assert.equal(eod.bank_deposit_display, '$1,250.00');
  assert.equal(eod.grand_total_display, '$1,750.00');
  assert.equal(eod.payment_count, 3);
});
