// src/security/incident-killswitch-guard.js
// Emergency multi-tenant incident response and blast-radius containment primitives.
// Allows surgical per-workspace suspension of specific subsystems (mail, sms, ai, webhooks, api, or all)
// without disrupting other tenants on ops.example.com / verticalagent.app.
// Node 22 ESM, zero external deps.

export const KILLSWITCH_SUBSYSTEMS = Object.freeze([
  'all',
  'api',
  'ai',
  'mail',
  'sms',
  'webhooks',
  'exports',
  'public_shares',
]);

export function evaluateWorkspaceKillSwitch({
  workspaceId,
  workspaceStatus = 'active',
  suspendedSubsystems = [],
  requestedSubsystem = 'all',
} = {}) {
  const wid = Number(workspaceId);
  if (!Number.isInteger(wid) || wid <= 0) {
    return { allowed: false, status: 403, reason: 'Invalid workspaceId' };
  }
  const st = String(workspaceStatus || 'active').toLowerCase();
  if (st === 'suspended' || st === 'frozen' || st === 'deleted') {
    return {
      allowed: false,
      status: 403,
      reason: `Workspace ${wid} is currently "${st}"`,
    };
  }
  const sub = String(requestedSubsystem || 'all').toLowerCase();
  const suspended = new Set((suspendedSubsystems || []).map((s) => String(s || '').toLowerCase()));
  if (suspended.has('all') || suspended.has(sub)) {
    return {
      allowed: false,
      status: 503,
      reason: `Subsystem "${sub}" is temporarily suspended for workspace ${wid}`,
    };
  }
  return { allowed: true };
}

export function buildSecurityIncidentSnapshot({
  incidentId,
  workspaceId,
  actorUserId = null,
  severity = 'high',
  category = 'suspicious_activity',
  reason = '',
  actionsTaken = [],
  occurredAt = new Date().toISOString(),
} = {}) {
  const cleanSeverity = ['low', 'medium', 'high', 'critical'].includes(String(severity).toLowerCase())
    ? String(severity).toLowerCase()
    : 'high';
  return {
    incidentId: String(incidentId || `inc_${Date.now()}`).slice(0, 64),
    workspaceId: Number(workspaceId || 0),
    actorUserId: actorUserId === null ? null : Number(actorUserId),
    severity: cleanSeverity,
    category: String(category || 'suspicious_activity').slice(0, 64),
    reason: String(reason || '').replace(/[\r\n\0]+/g, ' ').slice(0, 500),
    actionsTaken: Array.isArray(actionsTaken) ? actionsTaken.map((a) => String(a).slice(0, 120)).slice(0, 20) : [],
    occurredAt,
  };
}
