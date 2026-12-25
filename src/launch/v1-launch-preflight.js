/**
 * Wave 5 (iOS TestFlight & Field Hardware Gate) &
 * Wave 6 (Vertical Agent Public Launch Preflight — verticalagent.app)
 * Read-only validators: NEVER mutates src/plans.js or src/ai/llm.js.
 */

export const IOS_BUNDLE_ID = 'pro.centraltree.rankhub';
export const IOS_MIN_BUILD_FLOOR = 5;
export const IOS_MIN_OS_VERSION = '16.0';

export const TESTFLIGHT_GATED_HARDWARE_FEATURES = Object.freeze([
  'lidar_capture',
  'capture_360',
  'dual_video',
]);

export const EXPECTED_FLAT_PLANS = Object.freeze([
  { id: 'free', monthlyCents: 0 },
  { id: 'pro', monthlyCents: 4900 },
  { id: 'agency', monthlyCents: 14900 },
]);

export const EXTERNAL_PARTNER_INTEGRATIONS = Object.freeze([
  'xactimate',
  'abc_supply',
  'qxo',
  'srs',
  'gmail_oauth',
  'calendar_oauth',
]);

export function evaluateWave5IosGate({
  gitTag,
  buildNumber,
  minIosVersion = IOS_MIN_OS_VERSION,
  aasaValid = false,
  pushVerified = false,
  cameraUploadVerified = false,
  testFlightSignedOff = false,
} = {}) {
  const blockers = [];

  if (!gitTag || !/^ios-v\d+\.\d+\.\d+/.test(String(gitTag))) {
    blockers.push('invalid_ios_release_tag');
  }
  if (!Number.isInteger(Number(buildNumber)) || Number(buildNumber) < IOS_MIN_BUILD_FLOOR) {
    blockers.push(`build_below_floor_${IOS_MIN_BUILD_FLOOR}`);
  }
  if (parseFloat(minIosVersion) < parseFloat(IOS_MIN_OS_VERSION)) {
    blockers.push('min_ios_below_16');
  }
  if (!aasaValid) blockers.push('aasa_not_verified');
  if (!pushVerified) blockers.push('capacitor_push_not_verified');
  if (!cameraUploadVerified) blockers.push('capacitor_camera_not_verified');

  const hardwareFeatureStates = Object.fromEntries(
    TESTFLIGHT_GATED_HARDWARE_FEATURES.map((f) => [
      f,
      blockers.length === 0 && testFlightSignedOff ? 'READY' : 'SKIPPED-BLOCKED',
    ])
  );

  return {
    bundleId: IOS_BUNDLE_ID,
    readyForTestFlight: blockers.length === 0,
    hardwareUnlocked: blockers.length === 0 && testFlightSignedOff,
    blockers,
    hardwareFeatureStates,
  };
}

export function evaluateWave6PublicLaunch({
  dnsPointsToProd = false,
  tlsValid = false,
  verticalAgentRouteOk = false,
  trustRouteOk = false,
  plans = [],
  hasCreditMeter = false,
  llmMonthlyCapEnforced = false,
  partnerCredentials = {},
} = {}) {
  const blockers = [];

  if (!dnsPointsToProd) blockers.push('verticalagent_dns_not_cutover');
  if (!tlsValid) blockers.push('verticalagent_tls_not_valid');
  if (!verticalAgentRouteOk) blockers.push('verticalagent_landing_unverified');
  if (!trustRouteOk) blockers.push('trust_page_unverified');
  if (hasCreditMeter) blockers.push('credit_meter_forbidden_on_flat_plans');
  if (!llmMonthlyCapEnforced) blockers.push('llm_monthly_cap_unverified');

  const planMap = new Map(plans.map((p) => [String(p.id).toLowerCase(), p.monthlyCents]));
  for (const expected of EXPECTED_FLAT_PLANS) {
    if (planMap.get(expected.id) !== expected.monthlyCents) {
      blockers.push(`plan_mismatch_${expected.id}`);
    }
  }

  const partnerStates = Object.fromEntries(
    EXTERNAL_PARTNER_INTEGRATIONS.map((key) => [
      key,
      partnerCredentials[key] === true ? 'READY_TO_WIRE' : 'DARK_AWAITING_VENDOR',
    ])
  );

  return {
    domain: 'verticalagent.app',
    readyForPublicLaunch: blockers.length === 0,
    blockers,
    partnerStates,
  };
}
