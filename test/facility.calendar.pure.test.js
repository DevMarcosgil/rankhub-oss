// Pure tests for the facility calendar entry builder (due-months model + project dates).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCalendarEntries } from '../src/field/maintenance.js';

test('cards plot on the 1st of each due month inside the window', () => {
  const entries = buildCalendarEntries({
    rules: [
      { title: 'SF3 - HVAC Filters', frequency: 'monthly', due_months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], assignee_name: 'Brother A' },
      { title: 'SF1 - Fall Cleanup', frequency: 'yearly', due_months: [10], assignee_name: '' },
      { title: 'SF2 - Quarterly Inspection', frequency: 'quarterly', due_months: '[1,4,7,10]', assignee_name: null },
    ],
  }, '2026-11-29', '2027-01-02');
  const cards = entries.filter(e => e.kind === 'card');
  // Window covers Dec 2026 + Jan 2027 (grid spill): monthly card lands Dec 1 + Jan 1;
  // fall cleanup (Oct) never; quarterly lands Jan 1 only.
  assert.deepEqual(cards.map(c => `${c.date}|${c.title}`), [
    '2026-12-01|SF3 - HVAC Filters',
    '2027-01-01|SF2 - Quarterly Inspection',
    '2027-01-01|SF3 - HVAC Filters',
  ]);
  assert.equal(cards[0].month_due, true);
  assert.equal(cards[0].assignee, 'Brother A');
});

test('a rule with no stored due_months falls back to its frequency months', () => {
  const entries = buildCalendarEntries({
    rules: [{ title: 'Semiannual check', frequency: 'semiannual', due_months: null }],
  }, '2026-12-01', '2026-12-31');
  assert.equal(entries.length, 0); // semiannual = Jan + Jul, not December
  const jan = buildCalendarEntries({
    rules: [{ title: 'Semiannual check', frequency: 'semiannual', due_months: null }],
  }, '2027-01-01', '2027-01-31');
  assert.equal(jan.length, 1);
  assert.equal(jan[0].date, '2027-01-01');
});

test('projects plot on their build start; completed or unscheduled projects never plot', () => {
  const entries = buildCalendarEntries({
    jobs: [
      { id: 7, job_code: '26-09', title: 'Auditorium lights', status: 'Scheduled', date_build_start: '2026-12-12', date_build_end: '2026-12-13', assignees: ['Brother B'] },
      { id: 8, job_code: '26-08', title: 'Finished job', status: 'Completed', date_build_start: '2026-12-03', date_build_end: null },
      { id: 9, job_code: '26-10', title: 'Unscheduled job', status: 'Needs Bid', date_build_start: null, date_build_end: null },
      { id: 10, job_code: '26-11', title: 'Date-object job', status: 'Scheduled', date_build_start: new Date('2026-12-18T00:00:00Z'), date_build_end: null },
    ],
  }, '2026-12-01', '2026-12-31');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].date, '2026-12-12');
  assert.equal(entries[0].end, '2026-12-13');
  assert.deepEqual(entries[0].assignees, ['Brother B']);
  assert.equal(entries[1].date, '2026-12-18');
});

test('cards and projects merge sorted by date', () => {
  const entries = buildCalendarEntries({
    rules: [{ title: 'Monthly card', frequency: 'monthly', due_months: [12] }],
    jobs: [{ id: 1, job_code: 'X', title: 'Proj', status: 'Scheduled', date_build_start: '2026-12-01', date_build_end: null }],
  }, '2026-12-01', '2026-12-31');
  assert.deepEqual(entries.map(e => e.kind), ['card', 'project']); // same date: card sorts before project
});
