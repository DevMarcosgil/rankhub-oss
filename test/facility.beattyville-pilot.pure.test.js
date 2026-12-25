import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BEATTYVILLE_FACILITY,
  BEATTYVILLE_TASK_CARDS_33,
  SAFETY_LIBRARY_21,
  processVolunteerReport,
  buildTwoKeyPublicView,
  buildYearlyScheduleGrid,
} from '../src/facility/beattyville-pilot-pack.js';

test('Beattyville Pilot has exact 33 SF cards (4 unassigned), 21 safety docs, correct address, and zero JW marks', () => {
  assert.equal(BEATTYVILLE_FACILITY.address, '100 Facility Way, Sampletown, KY 40001');
  assert.equal(BEATTYVILLE_FACILITY.project_id, 21);
  assert.equal(BEATTYVILLE_FACILITY.public_domain, 'facility.example.com');
  assert.equal(BEATTYVILLE_TASK_CARDS_33.length, 33);
  assert.equal(BEATTYVILLE_TASK_CARDS_33.filter((c) => c.unassigned).length, 4);
  assert.equal(SAFETY_LIBRARY_21.length, 21);

  const blob = JSON.stringify({ BEATTYVILLE_FACILITY, BEATTYVILLE_TASK_CARDS_33, SAFETY_LIBRARY_21 });
  assert.doesNotMatch(blob, /3900\s+smyth/i, 'Never propagate wrong v1 address');
  assert.doesNotMatch(blob, /jw\.org|jw\s+logo/i, 'Zero JW logo or trademark');
});

test('Volunteer report enforces DC-82 safety gate and strict card-only Needs Bid auto-escalation', () => {
  assert.throws(
    () => processVolunteerReport({ cardCode: 'SF2-09', volunteerName: 'Evan Marsh', dc82Confirmed: false }),
    /DC-82/
  );

  const res = processVolunteerReport({
    cardCode: 'SF2-09',
    volunteerName: 'Evan Marsh',
    completedAsWritten: true,
    dc82Confirmed: true,
    dc85Confirmed: true,
    extraFindings: [{ description: 'Loose downspout bracket on north corner', location: 'North eave', photo_ids: [101] }],
  });

  assert.equal(res.maintenance_log_entry.status, 'reported-issue');
  assert.equal(res.maintenance_log_entry.view_only, true);
  assert.equal(res.needs_bid_jobs.length, 1);
  assert.equal(res.needs_bid_jobs[0].status, 'needs_bid');
  assert.equal(res.needs_bid_jobs[0].cost_cents, null);
  assert.equal(res.needs_bid_jobs[0].assigned_role, 'Maintenance Coordinator');
});

test('Two-key public view isolates Volunteer Key (own jobs only, zero costs/inventory/history) from Elder Key', () => {
  const jobs = [
    { id: 373, title: 'Concrete curb replacement', status: 'needs_bid', assigned_volunteer: 'Maintenance Coordinator', estimate_cents: 28736 },
    { id: 374, title: 'Parking lot line painting', status: 'needs_bid', assigned_volunteer: 'Jason Reed', estimate_cents: 37000 },
  ];

  const elder = buildTwoKeyPublicView({ keyRole: 'elder', jobs, inventory: [{ item: 'Filters' }], history: [{ date: '2026-12-01' }] });
  assert.equal(elder.show_costs, true);
  assert.equal(elder.jobs.length, 2);
  assert.equal(elder.jobs[0].estimate_cents, 28736);
  assert.equal(elder.inventory.length, 1);
  assert.equal(elder.history.length, 1);

  const vol = buildTwoKeyPublicView({ keyRole: 'volunteer', volunteerName: 'Maintenance Coordinator', jobs, inventory: [{ item: 'Filters' }], history: [{ date: '2026-12-01' }] });
  assert.equal(vol.show_costs, false);
  assert.equal(vol.show_inventory, false);
  assert.equal(vol.show_history, false);
  assert.equal(vol.jobs.length, 1);
  assert.equal(vol.jobs[0].id, 373);
  assert.equal(vol.jobs[0].estimate_cents, undefined);
  assert.equal(vol.cards.length, 1);
  assert.equal(vol.cards[0].card_code, 'SF4-04');
  assert.deepEqual(vol.inventory, []);
  assert.deepEqual(vol.history, []);

  const grid = buildYearlyScheduleGrid({ year: 2026, completions: [{ card_code: 'SF1-01', month: 10 }] });
  assert.equal(grid.total_cards, 33);
  assert.equal(grid.unassigned_count, 4);
  assert.equal(grid.rows[0].months[9].mark, 'X');
});
