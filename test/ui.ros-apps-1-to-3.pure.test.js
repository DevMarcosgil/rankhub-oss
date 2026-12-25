import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTodayBriefViewModel } from '../src/ros/ros-today-engine.js';
import {
  buildJobDetailViewModel,
  buildSketchProPriceHandoff,
  validateJobNotePayload,
  validateJobStarToggle,
} from '../src/ros/ros-jobs-suite.js';
import {
  buildScheduleViewModel,
  validateScheduleJobPayload,
} from '../src/ros/ros-schedule-engine.js';

test('Today Brief computes project-scoped KPIs and prioritized action queue', () => {
  const vm = buildTodayBriefViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    now: '2026-12-11T12:00:00Z',
    invoices: [
      { id: 1, project_id: 22, status: 'sent', balance_cents: 125000, customer_name: 'Jane Doe' },
      { id: 2, project_id: 22, status: 'draft', balance_cents: 999900, customer_name: 'Draft Ignore' },
      { id: 3, project_id: 1, status: 'sent', balance_cents: 500000, customer_name: 'Other Project' },
    ],
    calls: [
      { id: 10, project_id: 22, outcome: 'missed', caller_name: 'Bob Smith', phone: '859-555-0100' },
    ],
    jobs: [
      { id: 101, project_id: 22, stage: 'needs_bid', title: 'Gutter Replacement' },
      { id: 102, project_id: 22, stage: 'approved', title: 'Metal Roof Repair' },
    ],
    appointments: [
      { id: 5, project_id: 22, date: '2026-12-11', title: 'Site Walkthrough' },
    ],
    unattachedDrafts: [
      { id: 9, project_id: 22, job_id: null, kind: 'photo' },
    ],
  });

  assert.equal(vm.project_id, 22);
  assert.equal(vm.kpis.find((k) => k.id === 'money_waiting').value, '$1,250.00');
  assert.equal(vm.kpis.find((k) => k.id === 'jobs_today').value, '1');
  assert.equal(vm.kpis.find((k) => k.id === 'missed_calls').value, '1');
  assert.equal(vm.kpis.find((k) => k.id === 'unattached_drafts').value, '1');
  assert.equal(vm.action_queue[0].kind, 'missed_call');
  assert.equal(vm.empty_state, null);
});

test('Job Detail enforces $0 proposal guardrail, stay-in-ROS Sketch Pro handoff, and paid-job 409 lock', () => {
  const handoff = buildSketchProPriceHandoff({ jobId: 44, measurementId: 7, projectId: 22 });
  assert.equal(handoff.stays_in_ros, true);
  assert.equal(handoff.classic_ejection, false);
  assert.match(handoff.href, /shell=ros/);

  const detail = buildJobDetailViewModel({
    projectId: 22,
    job: { id: 44, project_id: 22, title: 'Shingle Patch', stage: 'invoiced', starred: true },
    proposals: [
      { id: 1, title: 'Zero Draft', amount_cents: 0 },
      { id: 2, title: 'Priced Bid', amount_cents: 85000 },
    ],
    invoices: [{ id: 9, status: 'paid', paid_cents: 85000, balance_cents: 0 }],
  });

  assert.equal(detail.proposals[0].can_approve, false);
  assert.equal(detail.proposals[0].action_label, 'Finish Pricing');
  assert.equal(detail.proposals[1].can_approve, true);
  assert.equal(detail.danger_zone.allowed, false);
  assert.equal(detail.danger_zone.http_status, 409);
  assert.equal(detail.next_step.button_label, 'Record Payment');
});

test('Star toggle and Job Note validators reject missing project or empty note', () => {
  assert.equal(validateJobStarToggle({ job_id: 12, project: 22, starred: false }).valid, true);
  assert.equal(validateJobStarToggle({ job_id: 12, project: 0, starred: true }).valid, false);
  assert.equal(validateJobNotePayload({ job_id: 12, project: 22, body: 'Gate code 1234' }).valid, true);
  assert.equal(validateJobNotePayload({ job_id: 12, project: 22, body: '   ' }).valid, false);
});

test('Schedule engine separates day events and unscheduled approved jobs and validates time range', () => {
  const vm = buildScheduleViewModel({
    projectId: 22,
    selectedDate: '2026-12-11',
    events: [
      { id: 1, project_id: 22, date: '2026-12-11', title: 'Roof Check', start_time: '09:00', end_time: '11:00' },
      { id: 2, project_id: 22, date: '2026-12-12', title: 'Siding Quote', start_time: '10:00', end_time: '12:00' },
    ],
    jobs: [
      { id: 77, project_id: 22, stage: 'approved', title: 'Barn Roof' },
    ],
  });

  assert.equal(vm.day_events.length, 1);
  assert.equal(vm.week_events.length, 2);
  assert.equal(vm.unscheduled_jobs.length, 1);
  assert.equal(validateScheduleJobPayload({ job_id: 77, project: 22, date: '2026-12-12', start_time: '08:00', end_time: '12:00' }).valid, true);
  assert.equal(validateScheduleJobPayload({ job_id: 77, project: 22, date: '2026-12-12', start_time: '14:00', end_time: '12:00' }).valid, false);
});

test('Schedule keeps the current Eastern business day until local midnight', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-12T04:59:59Z') });
  const events = [
    { id: 1, date: '2026-12-11', title: 'Friday' },
    { id: 2, date: '2026-12-12', title: 'Saturday' },
  ];
  const day = () => buildScheduleViewModel({ events }).day_events.map(e => e.id);
  assert.deepEqual(day(), [1]);
  t.mock.timers.tick(1000);
  assert.deepEqual(day(), [2]);
});
