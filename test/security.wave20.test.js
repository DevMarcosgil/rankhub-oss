import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateWorkspaceKillSwitch,
  buildSecurityIncidentSnapshot,
} from '../src/security/incident-killswitch-guard.js';

test('Wave 20: enforces surgical per-workspace subsystem kill switches and full tenant suspension', () => {
  assert.equal(evaluateWorkspaceKillSwitch({ workspaceId: 22, workspaceStatus: 'active', suspendedSubsystems: ['sms'], requestedSubsystem: 'sms' }).allowed, false);
  assert.equal(evaluateWorkspaceKillSwitch({ workspaceId: 22, workspaceStatus: 'active', suspendedSubsystems: ['sms'], requestedSubsystem: 'mail' }).allowed, true);
  assert.equal(evaluateWorkspaceKillSwitch({ workspaceId: 22, workspaceStatus: 'suspended', suspendedSubsystems: [], requestedSubsystem: 'mail' }).status, 403);
  assert.equal(evaluateWorkspaceKillSwitch({ workspaceId: 22, workspaceStatus: 'active', suspendedSubsystems: ['all'], requestedSubsystem: 'ai' }).status, 503);
});

test('Wave 20: builds clean, newline-sanitized security incident snapshots', () => {
  const snap = buildSecurityIncidentSnapshot({
    incidentId: 'inc-2026-12-11-01',
    workspaceId: 22,
    actorUserId: 7,
    severity: 'critical',
    category: 'sms_toll_fraud',
    reason: 'Spike detected\r\nforged log line',
    actionsTaken: ['suspended_sms', 'revoked_api_keys'],
  });
  assert.equal(snap.severity, 'critical');
  assert.equal(/[\r\n]/.test(snap.reason), false);
  assert.equal(snap.actionsTaken.length, 2);
});
