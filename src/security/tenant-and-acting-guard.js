/**
 * RankHub Pre-Launch Security Hardening — Multi-Tenant IDOR Guard,
 * Acting-As Impersonation Hardening, and Two-Key Facility Portal Isolation.
 *
 * Pure Node ESM, zero external dependencies.
 */
import crypto from 'node:crypto';

export const ROLE_RANK = Object.freeze({
  viewer: 0,
  member: 1,
  admin: 2,
  owner: 3,
});

const IMPERSONATION_BLOCKED_PREFIXES = [
  '/billing',
  '/account/delete',
  '/account/password',
  '/account/mfa',
  '/projects/purge',
  '/settings/sso',
  '/api/keys',
  '/api/v1/keys',
];

export function assertTenantScope({ auth, requestedWorkspaceId, requestedProjectId, ownedProjectIds }) {
  if (!auth || !auth.workspace || !Number.isInteger(Number(auth.workspace.id))) {
    const err = new Error('Authentication context missing workspace scope.');
    err.code = 'TENANT_UNAUTHENTICATED';
    err.statusCode = 401;
    throw err;
  }

  const activeWsId = Number(auth.workspace.id);
  if (requestedWorkspaceId !== undefined && requestedWorkspaceId !== null && Number(requestedWorkspaceId) !== activeWsId) {
    const err = new Error('Cross-workspace access denied.');
    err.code = 'TENANT_WORKSPACE_MISMATCH';
    err.statusCode = 403;
    throw err;
  }

  if (requestedProjectId !== undefined && requestedProjectId !== null && requestedProjectId !== '') {
    const pid = Number(requestedProjectId);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      const err = new Error('Invalid project identifier.');
      err.code = 'TENANT_INVALID_PROJECT';
      err.statusCode = 400;
      throw err;
    }
    if (ownedProjectIds instanceof Set || Array.isArray(ownedProjectIds)) {
      const set = ownedProjectIds instanceof Set ? ownedProjectIds : new Set(ownedProjectIds.map(Number));
      if (!set.has(pid)) {
        const err = new Error('Cross-tenant project access denied.');
        err.code = 'TENANT_PROJECT_MISMATCH';
        err.statusCode = 403;
        throw err;
      }
    }
  }

  return { workspaceId: activeWsId, projectId: requestedProjectId ? Number(requestedProjectId) : null };
}

export function assertActingAsAllowed({ auth, routePath, nowMs = Date.now() }) {
  if (!auth?.acting) return { allowed: true, impersonating: false };

  const expiresAtMs = Number(auth.acting.expires_at_ms || Date.parse(auth.acting.expires_at || ''));
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    const err = new Error('Impersonation session has expired.');
    err.code = 'ACTING_AS_EXPIRED';
    err.statusCode = 401;
    throw err;
  }

  const actorRank = ROLE_RANK[auth.acting.actor_role] ?? -1;
  const targetRank = ROLE_RANK[auth.user?.role] ?? 99;
  if (actorRank < targetRank) {
    const err = new Error('Impersonation privilege escalation blocked.');
    err.code = 'ACTING_AS_ESCALATION';
    err.statusCode = 403;
    throw err;
  }

  const normalizedPath = String(routePath || '').split('?')[0].toLowerCase();
  for (const blocked of IMPERSONATION_BLOCKED_PREFIXES) {
    if (normalizedPath === blocked || normalizedPath.startsWith(`${blocked}/`)) {
      const err = new Error(`Endpoint ${blocked} cannot be accessed while acting as another user.`);
      err.code = 'ACTING_AS_RESTRICTED_ENDPOINT';
      err.statusCode = 403;
      throw err;
    }
  }

  return { allowed: true, impersonating: true };
}

export function timingSafeKeyHashEquals(presentedPlainKey, expectedSha256Hex) {
  if (typeof presentedPlainKey !== 'string' || !presentedPlainKey.trim()) return false;
  if (typeof expectedSha256Hex !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256Hex)) return false;
  const digestHex = crypto.createHash('sha256').update(presentedPlainKey.trim(), 'utf8').digest('hex');
  return crypto.timingSafeEqual(Buffer.from(digestHex, 'hex'), Buffer.from(expectedSha256Hex.toLowerCase(), 'hex'));
}

const VOLUNTEER_ALLOWED_ACTIONS = new Set([
  'view_assigned_cards',
  'submit_card_completion',
  'report_extra_finding_needs_bid',
  'upload_job_photo',
]);

const ELDER_ONLY_ACTIONS = new Set([
  'view_costs',
  'view_inventory',
  'view_full_history',
  'edit_cards',
  'approve_needs_bid',
  'manage_keys',
]);

export function authorizeFacilityPortalKey({
  presentedKey,
  volunteerKeyHash,
  elderKeyHash,
  action,
}) {
  const isElder = timingSafeKeyHashEquals(presentedKey, elderKeyHash);
  if (isElder) {
    return { ok: true, tier: 'elder' };
  }

  const isVolunteer = timingSafeKeyHashEquals(presentedKey, volunteerKeyHash);
  if (!isVolunteer) {
    return { ok: false, code: 'FACILITY_KEY_INVALID', tier: null };
  }

  if (ELDER_ONLY_ACTIONS.has(action) || !VOLUNTEER_ALLOWED_ACTIONS.has(action)) {
    return { ok: false, code: 'FACILITY_VOLUNTEER_FORBIDDEN', tier: 'volunteer' };
  }

  return { ok: true, tier: 'volunteer' };
}
