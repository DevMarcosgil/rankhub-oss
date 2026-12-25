// test/field.cc-photo-checklists.pure.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createChecklistFromTemplate,
  attachPhotoToChecklistItem,
  markChecklistItemNotApplicable,
  evaluateChecklistGate,
} from '../src/field/cc-photo-checklists.js';

test('checklist required-shot gate tracks missing shots and passes once satisfied', () => {
  const chk = createChecklistFromTemplate('final_closeout', { jobId: 'job_55', assignedUserId: 'u_crew' });
  const initial = evaluateChecklistGate(chk);
  assert.equal(initial.gatePassed, false);
  assert.equal(initial.missingRequired.length, 4);

  attachPhotoToChecklistItem(chk, 'completed_overview', 'p1');
  attachPhotoToChecklistItem(chk, 'completed_overview', 'p2');
  attachPhotoToChecklistItem(chk, 'detail_finish', 'p3');
  attachPhotoToChecklistItem(chk, 'detail_finish', 'p4');
  attachPhotoToChecklistItem(chk, 'magnet_sweep_cleanup', 'p5');

  assert.throws(() => markChecklistItemNotApplicable(chk, 'dumpster_haul_clear', ''), /reason is required/);
  const finalState = markChecklistItemNotApplicable(chk, 'dumpster_haul_clear', 'No dumpster used on small repair');
  assert.equal(finalState.gatePassed, true);
  assert.equal(finalState.completionPct, 100);
});

test('facility DC-82/DC-85 checklist instantiates cleanly', () => {
  const chk = createChecklistFromTemplate('facility_maintenance_dc82_dc85', { jobId: 'fac_1' });
  assert.equal(chk.trade, 'facility');
  assert.equal(chk.items.length, 6);
});
