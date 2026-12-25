import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BEATTYVILLE_CORRECT_ADDRESS,
  BEATTYVILLE_PILOT_GATES,
  SOLO_CONTRACTOR_CHAIN_STEPS,
  verifyBeattyvilleFacilityConfig,
  evaluateSoloContractorCloseout,
  summarizePilotSignoffs,
} from '../src/launch/pilot-signoff.js';

test('W4-01: Beattyville facility verifier blocks wrong address, volunteer cost leaks, missing DC-82/DC-85, and bad card-only routing', () => {
  const bad = verifyBeattyvilleFacilityConfig({
    addressLine: '3900 Sample Drive, Beattyville, KY',
    volunteerPayload: { showsCosts: true, showsInventory: false, showsHistory: false, showsOtherVolunteerJobs: false },
    elderPayload: { hasFullFacilityView: true },
    extraFindingStatus: 'fixed_on_site',
    safetyFormsSigned: ['DC-82'],
    pageHtml: '<div>Clean page</div>',
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.failures.includes('address_mismatch'));
  assert.ok(bad.failures.includes('volunteer_key_data_leak'));
  assert.ok(bad.failures.includes('card_only_rule_violation'));
  assert.ok(bad.failures.includes('missing_dc82_or_dc85_gate'));
});

test('W4-02: Beattyville facility verifier passes clean two-key + card-only + DC-82/DC-85 config', () => {
  const good = verifyBeattyvilleFacilityConfig({
    addressLine: BEATTYVILLE_CORRECT_ADDRESS,
    volunteerPayload: { showsCosts: false, showsInventory: false, showsHistory: false, showsOtherVolunteerJobs: false },
    elderPayload: { hasFullFacilityView: true },
    extraFindingStatus: 'needs_bid',
    safetyFormsSigned: ['DC-82', 'DC-85'],
    pageHtml: '<main>Sample Community Facility Maintenance</main>',
  });
  assert.equal(good.ok, true);
  assert.equal(good.failures.length, 0);
});

test('W4-03: Solo contractor stress test requires Project 22, all 6 chain steps, 16px body, 44px targets, 0 overflow', () => {
  const badProj = evaluateSoloContractorCloseout({
    projectId: 1,
    completedSteps: SOLO_CONTRACTOR_CHAIN_STEPS,
    mobileBodyPx: 16,
    minTapTargetPx: 44,
  });
  assert.equal(badProj.ok, false);
  assert.ok(badProj.failures.includes('must_run_on_dummy_project_22'));

  const good = evaluateSoloContractorCloseout({
    projectId: 22,
    completedSteps: SOLO_CONTRACTOR_CHAIN_STEPS,
    mobileBodyPx: 16,
    minTapTargetPx: 48,
    horizontalOverflowPx: 0,
  });
  assert.equal(good.ok, true);
  assert.equal(good.completedCount, 6);
});

test('W4-04: Pilot sign-off summarizer reports ready only when every gate passes', () => {
  const partial = summarizePilotSignoffs([{ gate_key: 'address_verified', status: 'passed' }], BEATTYVILLE_PILOT_GATES);
  assert.equal(partial.ready, false);
  assert.equal(partial.passedCount, 1);

  const allPassed = summarizePilotSignoffs(
    BEATTYVILLE_PILOT_GATES.map((g) => ({ gate_key: g, status: 'passed' })),
    BEATTYVILLE_PILOT_GATES
  );
  assert.equal(allPassed.ready, true);
  assert.equal(allPassed.passedCount, 6);
});
