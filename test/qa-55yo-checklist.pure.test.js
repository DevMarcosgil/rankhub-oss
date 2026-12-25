import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CHECKLIST_CRITERIA,
  EVERYDAY_JOBS,
  scoreModePass,
  compareRosVsClassic,
} from '../scripts/qa-55yo-checklist.mjs';

test('scoreModePass never invents missing scores and flags incomplete passes honestly', () => {
  const empty = scoreModePass('ros', {});
  assert.equal(empty.average_score, null);
  assert.equal(empty.scored_count, 0);
  assert.equal(empty.total_criteria, CHECKLIST_CRITERIA.length);
  assert.equal(empty.ready_for_field, false);
  assert.equal(empty.everyday_jobs.length, EVERYDAY_JOBS.length);
  assert.equal(empty.everyday_jobs[0].taps, null);
});

test('compareRosVsClassic scores both passes side-by-side and enforces blocker gate', () => {
  const cmp = compareRosVsClassic(
    {
      scores: {
        readability: 5,
        tap_targets: 5,
        plain_labels: 4,
        everyday_taps: 5,
        back_and_dead_ends: 4,
      },
      tap_counts: {
        find_job: 2,
        who_owes_money: 2,
        move_to_scheduled: 3,
        send_estimate: 3,
      },
      blockers: [],
    },
    {
      scores: {
        readability: 4,
        tap_targets: 3,
        plain_labels: 4,
        everyday_taps: 3,
        back_and_dead_ends: 2,
      },
      tap_counts: {
        find_job: 3,
        who_owes_money: 2,
        move_to_scheduled: 4,
        send_estimate: 4,
      },
      blockers: ['Classic /field/board hides ROS toggle'],
    }
  );

  assert.equal(cmp.winner, 'ros');
  assert.equal(cmp.ros.average_score, 4.6);
  assert.equal(cmp.ros.ready_for_field, true);
  assert.equal(cmp.classic.average_score, 3.2);
  assert.equal(cmp.classic.ready_for_field, false);
  assert.match(cmp.markdown, /\| Can he read it\? \| 5\/5 \| 4\/5 \|/);
});
