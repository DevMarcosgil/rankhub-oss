import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateWave5IosGate,
  evaluateWave6PublicLaunch,
} from '../src/launch/v1-launch-preflight.js';

test('W5-01: iOS TestFlight gate keeps LiDAR/360/Dual Video SKIPPED-BLOCKED until Build 5+ & AASA/push/camera sign-off', () => {
  const blocked = evaluateWave5IosGate({
    gitTag: 'v0.2.0',
    buildNumber: 4,
    aasaValid: false,
    pushVerified: false,
    cameraUploadVerified: false,
    testFlightSignedOff: false,
  });
  assert.equal(blocked.readyForTestFlight, false);
  assert.equal(blocked.hardwareUnlocked, false);
  assert.equal(blocked.hardwareFeatureStates.lidar_capture, 'SKIPPED-BLOCKED');
  assert.equal(blocked.hardwareFeatureStates.capture_360, 'SKIPPED-BLOCKED');
  assert.equal(blocked.hardwareFeatureStates.dual_video, 'SKIPPED-BLOCKED');

  const unlocked = evaluateWave5IosGate({
    gitTag: 'ios-v0.2.5',
    buildNumber: 5,
    aasaValid: true,
    pushVerified: true,
    cameraUploadVerified: true,
    testFlightSignedOff: true,
  });
  assert.equal(unlocked.readyForTestFlight, true);
  assert.equal(unlocked.hardwareUnlocked, true);
  assert.equal(unlocked.hardwareFeatureStates.lidar_capture, 'READY');
});

test('W6-01: Vertical Agent public launch preflight verifies flat plans ($0/$49/$149, zero credit meter) & keeps uncredentialed vendors DARK', () => {
  const blocked = evaluateWave6PublicLaunch({
    dnsPointsToProd: true,
    tlsValid: true,
    verticalAgentRouteOk: true,
    trustRouteOk: true,
    plans: [
      { id: 'free', monthlyCents: 0 },
      { id: 'pro', monthlyCents: 4900 },
      { id: 'agency', monthlyCents: 14900 },
    ],
    hasCreditMeter: true,
    llmMonthlyCapEnforced: true,
  });
  assert.equal(blocked.readyForPublicLaunch, false);
  assert.ok(blocked.blockers.includes('credit_meter_forbidden_on_flat_plans'));

  const ready = evaluateWave6PublicLaunch({
    dnsPointsToProd: true,
    tlsValid: true,
    verticalAgentRouteOk: true,
    trustRouteOk: true,
    plans: [
      { id: 'free', monthlyCents: 0 },
      { id: 'pro', monthlyCents: 4900 },
      { id: 'agency', monthlyCents: 14900 },
    ],
    hasCreditMeter: false,
    llmMonthlyCapEnforced: true,
    partnerCredentials: { gmail_oauth: true },
  });
  assert.equal(ready.readyForPublicLaunch, true);
  assert.equal(ready.partnerStates.gmail_oauth, 'READY_TO_WIRE');
  assert.equal(ready.partnerStates.xactimate, 'DARK_AWAITING_VENDOR');
  assert.equal(ready.partnerStates.abc_supply, 'DARK_AWAITING_VENDOR');
});
