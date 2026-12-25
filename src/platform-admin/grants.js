// Delegated platform roles (two-console admin layer Phase 5, inventory P20):
// Platform User Admin, Platform Help Desk, Platform Auditor. Leaf module
// (config only) so both session resolution and the delegated service can ask
// "what may this person do?" without an import cycle — same reason session.js
// is a leaf.
//
// Assignment is env/CLI by Marcos only (PLATFORM_*_GRANTS, parsed in
// config.js): there is deliberately no in-app grant screen, and delegation
// stops at one level — a delegated role cannot grant roles, cannot reset
// admins/owners at either tier, cannot widen its own workspace set, and
// cannot open L3 (RBAC doc §1/§3). A grant also presumes staff standing:
// the holder must be an owner/admin of the internal (platform) workspace,
// exactly like the operator — every console route carries the workspace
// `admin` permission, and a grant never substitutes for that standing.
import { config } from '../config.js';

export const DELEGATED_ROLES = ['user-admin', 'help-desk', 'auditor'];

// The capability vocabulary the routes and services check. Anything not
// listed for a role is refused: the matrix's 🚫 cells are the default.
//   user-admin: directory/record/tenants reads in-set; reset, force-change,
//     suspend, restore, revoke-sessions on non-admin tenant users in-set;
//     audit of own actions + assigned set; L1 read-only sessions.
//   help-desk: directory/record/tenants reads in-set; reset + force-change
//     on non-admin tenant users in-set; audit of own actions only.
//   auditor: tenants health + audit of the assigned set; no user directory,
//     no actions, no sessions.
export const DELEGATED_CAPS = {
  'user-admin': ['directory', 'record', 'tenants', 'reset', 'force_change', 'suspend', 'restore', 'revoke_sessions', 'audit_set', 'session_l1'],
  'help-desk': ['directory', 'record', 'tenants', 'reset', 'force_change', 'audit_own'],
  'auditor': ['tenants', 'audit_set'],
};

export function grantCan(grant, cap) {
  return !!grant && (DELEGATED_CAPS[grant.role] || []).includes(cap);
}

// The raw grant for a user id, or null. One person holds at most one
// delegated role in this design's lifetime; if the env names them under two
// roles, the first in DELEGATED_ROLES order wins. An expired grant resolves
// to nothing — the person simply stops being a delegate at expiry.
export function grantForUser(userId) {
  const grants = config.platformDelegatedGrants || {};
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  for (const role of DELEGATED_ROLES) {
    const g = grants[role]?.get?.(id);
    if (!g) continue;
    if (g.expiresAt && new Date(g.expiresAt).getTime() <= Date.now()) continue;
    return { role, workspaces: g.workspaces, expiresAt: g.expiresAt || null };
  }
  return null;
}

// The grant behind a request's auth, or null. Negative guarantee 3 lives
// here: only a person's own verified, MFA browser session can hold a
// delegated role — API keys, seat keys, support visitors, Login-As
// impersonators and internal callers resolve nothing, whatever user id they
// carry. Mirrors the identity half of isPlatformOperator() on purpose.
export function delegatedGrantFor(auth) {
  if (config.platformAdmin !== true) return null;
  if (!auth || auth.kind !== 'session' || auth.internal || auth.impersonator || auth.support) return null;
  if (auth.mfa !== true || !auth.user?.email_verified_at) return null;
  if (!['owner', 'admin'].includes(auth.user?.role)) return null; // staff standing in the internal workspace, same as the operator
  return grantForUser(auth.user.id);
}

export const isDelegatedActor = (auth) => !!delegatedGrantFor(auth);
