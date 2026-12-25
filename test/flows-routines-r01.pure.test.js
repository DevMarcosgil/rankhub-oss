// R-01 Owner Morning Brief (finish) — pure tests: routine findings reach the
// brief, and a returned missed call no longer counts as owed.
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTodayBriefViewModel } from '../src/ros/ros-today-engine.js';
import { buildNeedsAttentionItems } from '../src/ros/d4.js';

test('Today brief: routine findings surface as a section and queue items', () => {
  const vm = buildTodayBriefViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    now: '2026-12-15T12:00:00Z',
    routineFindings: [
      { project_id: 22, routine_key: 'bid-followup-cadence', check_key: 'bid_followup_due', severity: 'info', title: 'Bid 26-12-Day9 is at day 9 with no answer — day-7 follow-up is drafted' },
      { project_id: 22, routine_key: 'board-vs-bank-truth', check_key: 'paid_no_evidence', severity: 'warn', title: 'Invoice INV-3 is marked Paid with no payment on record' },
      { project_id: 99, routine_key: 'board-cleanup-sweep', check_key: 'x', severity: 'warn', title: 'Other project finding must not leak' },
    ],
  });
  assert.equal(vm.routines.open_count, 2);
  assert.equal(vm.routines.items.length, 2);
  const queueFindings = vm.action_queue.filter((i) => i.kind === 'routine_finding');
  assert.equal(queueFindings.length, 2);
  assert.equal(queueFindings[0].cta_href, '/ros/flows');
  assert.equal(vm.empty_state, null);
});

test('Today brief: a returned missed call is not a callback owed', () => {
  const vm = buildTodayBriefViewModel({
    project: { id: 22, name: 'Bluegrass' },
    now: '2026-12-15T12:00:00Z',
    calls: [
      { id: 1, project_id: 22, outcome: 'missed', returned: true, caller_name: 'Called Back Carl', phone: '859-555-0101' },
      { id: 2, project_id: 22, outcome: 'missed', returned: false, caller_name: 'Still Waiting Wanda', phone: '859-555-0102' },
    ],
  });
  assert.equal(vm.kpis.find((k) => k.id === 'missed_calls').value, '1');
  const callItems = vm.action_queue.filter((i) => i.kind === 'missed_call');
  assert.equal(callItems.length, 1);
  assert.equal(callItems[0].title, 'Still Waiting Wanda');
});

test('Classic Today: findings join Needs Attention beside approvals and drafts', () => {
  const items = buildNeedsAttentionItems(
    [{ id: 1, title: 'Owner approval pending: Roof WO' }],
    [{ id: 2, title: 'Proposal draft P-7' }],
    [{ id: 3, title: 'Estimate EST-9 has sat unsent for 9 days', action_url: '/flows?project=22' }]
  );
  assert.equal(items.length, 3);
  const finding = items.find((i) => i.title.includes('EST-9'));
  assert.ok(finding, 'finding item is in the combined list');
  assert.equal(finding.action_url, '/flows?project=22');
  // Approvals still outrank everything else.
  assert.equal(items[0].title, 'Owner approval pending: Roof WO');
});
