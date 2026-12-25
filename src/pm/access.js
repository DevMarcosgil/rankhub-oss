// src/pm/access.js — "listed properties only" (realty field RF1, spec "Permissions": properties.assigned_only "limits a
// role to the properties listed on it, checked the way requireJobAccess is"). The shape of src/field/job-access.js:
// a field role (field_roles.permissions) may carry the restriction key 'properties.assigned_only'; a login holding such a
// role sees and acts only on the properties listed for that role in pm_role_properties (migration 212). Every other
// property answers exactly like a missing one (404 "Property not found"), so ids are not probed. Owner and admin are
// never restricted; a member without a field role keeps the workspace fallback (no restriction); a scope without a
// userId (workers, public token pages, system jobs) is never restricted. Nothing is memoised: a role or list change
// applies on the next call. A role with the key and nothing listed sees no property at all.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';

export const PROPERTIES_ASSIGNED_ONLY = 'properties.assigned_only';

function parseList(value) {
  let list = value;
  if (typeof value === 'string') { try { list = JSON.parse(value); } catch { list = value.split(/[\s,]+/); } }
  return Array.isArray(list) ? list.map(String) : [];
}
export const hasPropertyRestriction = (permissions) => parseList(permissions).includes(PROPERTIES_ASSIGNED_ONLY);

// The field role this login holds when it carries the restriction, else null.
async function restrictedRole(scope) {
  if (!scope || typeof scope !== 'object' || !scope.userId || !scope.workspaceId) return null;
  const user = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!user || user.role === 'owner' || user.role === 'admin') return null;
  const held = await one('SELECT r.id, r.permissions FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.workspace_id=? AND ur.user_id=?', [scope.workspaceId, scope.userId]);
  return held && hasPropertyRestriction(held.permissions) ? held : null;
}

// null = every property; else the Set of property ids listed on the login's role (possibly empty).
export async function visiblePropertyIds(scope) {
  const role = await restrictedRole(scope);
  if (!role) return null;
  const rows = await q('SELECT property_id FROM pm_role_properties WHERE workspace_id=? AND role_id=?', [scope.workspaceId, role.id]);
  return new Set(rows.map((r) => Number(r.property_id)));
}

export async function canSeeProperty(scope, propertyId) {
  const ids = await visiblePropertyIds(scope);
  return !ids || ids.has(Number(propertyId));
}

// The gate for one property id. Same 404 as a missing property (a unit page passes 'Unit not found').
export async function requirePropertyAccess(scope, propertyId, message = 'Property not found') {
  if (!(await canSeeProperty(scope, propertyId))) fail(404, message);
}

// ' AND <col> IN (...)', ' AND 1=0' with nothing listed, '' when unrestricted.
export async function propertyFilterSql(scope, col = 'p.id') {
  const ids = await visiblePropertyIds(scope);
  if (!ids) return { sql: '', args: [] };
  const list = [...ids];
  return list.length ? { sql: ` AND ${col} IN (${list.map(() => '?').join(',')})`, args: list } : { sql: ' AND 1=0', args: [] };
}
