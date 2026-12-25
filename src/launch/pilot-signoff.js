/**
 * Wave 4 — Live Pilot Sign-Off Engine
 * 1. Beattyville Facility Maintenance Pilot (Project 21, 100 Facility Way, Sampletown, KY 40001)
 * 2. Solo Contractor Daily-Driver Stress Test (Project 22, Bluegrass Test Services LLC)
 */

export const BEATTYVILLE_CORRECT_ADDRESS = '100 Facility Way, Sampletown, KY 40001';
export const BEATTYVILLE_FORBIDDEN_ADDRESS_REGEX = /3900\s+Sample\s+Drive/i;
export const BEATTYVILLE_FORBIDDEN_BRANDING_REGEX = /\bJW\.org\b|\bJehovah'?s Witnesses\s+logo\b|\bWSG\b|\bWhite Services Group\b/i;

export const BEATTYVILLE_PILOT_GATES = Object.freeze([
  'address_verified',
  'two_key_isolation_verified',
  'card_only_needs_bid_verified',
  'dc82_dc85_safety_gates_verified',
  'calendar_components_pdf_verified',
  'zero_trademark_and_readonly_drive_verified',
]);

export const SOLO_CONTRACTOR_CHAIN_STEPS = Object.freeze([
  'sketch_capture',
  'quantities_takeoff',
  'estimate_draft',
  'proposal_esign',
  'invoice_issued',
  'payment_recorded',
]);

export function verifyBeattyvilleFacilityConfig({
  addressLine,
  volunteerPayload = {},
  elderPayload = {},
  extraFindingStatus,
  safetyFormsSigned = [],
  pageHtml = '',
} = {}) {
  const failures = [];

  if (!addressLine || BEATTYVILLE_FORBIDDEN_ADDRESS_REGEX.test(addressLine) || addressLine.trim() !== BEATTYVILLE_CORRECT_ADDRESS) {
    failures.push('address_mismatch');
  }

  if (
    volunteerPayload.showsCosts === true ||
    volunteerPayload.showsInventory === true ||
    volunteerPayload.showsHistory === true ||
    volunteerPayload.showsOtherVolunteerJobs === true
  ) {
    failures.push('volunteer_key_data_leak');
  }

  if (elderPayload.hasFullFacilityView !== true) {
    failures.push('elder_key_missing_facility_view');
  }

  if (extraFindingStatus !== 'needs_bid') {
    failures.push('card_only_rule_violation');
  }

  const signedSet = new Set((safetyFormsSigned || []).map((s) => String(s).toUpperCase()));
  if (!signedSet.has('DC-82') || !signedSet.has('DC-85')) {
    failures.push('missing_dc82_or_dc85_gate');
  }

  if (BEATTYVILLE_FORBIDDEN_BRANDING_REGEX.test(String(pageHtml || ''))) {
    failures.push('forbidden_branding_detected');
  }

  return {
    ok: failures.length === 0,
    failures,
  };
}

export function evaluateSoloContractorCloseout({
  projectId,
  completedSteps = [],
  mobileBodyPx,
  minTapTargetPx,
  horizontalOverflowPx = 0,
} = {}) {
  const failures = [];

  if (Number(projectId) !== 22) {
    failures.push('must_run_on_dummy_project_22');
  }

  const done = new Set(completedSteps);
  const missingSteps = SOLO_CONTRACTOR_CHAIN_STEPS.filter((s) => !done.has(s));
  if (missingSteps.length > 0) {
    failures.push(`missing_steps:${missingSteps.join(',')}`);
  }

  if (!Number.isFinite(mobileBodyPx) || mobileBodyPx < 16) {
    failures.push('mobile_body_below_16px');
  }

  if (!Number.isFinite(minTapTargetPx) || minTapTargetPx < 44) {
    failures.push('tap_target_below_44px');
  }

  if (Number(horizontalOverflowPx) > 0) {
    failures.push('horizontal_overflow_detected');
  }

  return {
    ok: failures.length === 0,
    completedCount: SOLO_CONTRACTOR_CHAIN_STEPS.length - missingSteps.length,
    totalSteps: SOLO_CONTRACTOR_CHAIN_STEPS.length,
    missingSteps,
    failures,
  };
}

export function summarizePilotSignoffs(records = [], requiredGates = []) {
  const map = new Map(records.map((r) => [r.gate_key, r.status]));
  const pending = [];
  const failed = [];
  let passedCount = 0;

  for (const gate of requiredGates) {
    const status = map.get(gate) || 'pending';
    if (status === 'passed') passedCount += 1;
    else if (status === 'failed') failed.push(gate);
    else pending.push(gate);
  }

  return {
    ready: pending.length === 0 && failed.length === 0 && requiredGates.length > 0,
    passedCount,
    totalGates: requiredGates.length,
    pending,
    failed,
  };
}
