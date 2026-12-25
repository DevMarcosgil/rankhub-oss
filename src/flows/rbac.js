// RBAC Role-Based Permission Guard for RankHub Flows
// Roles: owner, admin, operator (technician), viewer.
// Backwards-compatible: if scope.role is unset, defaults to 'owner'.

const ROLE_PERMISSIONS = Object.freeze({
  owner: new Set([
    'flows.read',
    'flows.write',
    'flows.publish',
    'flows.approve',
    'flows.credentials.write',
    'flows.dlq.replay',
    'flows.audit.read',
    'flows.prune',
    'flows.custom_nodes.write',
  ]),
  admin: new Set([
    'flows.read',
    'flows.write',
    'flows.publish',
    'flows.approve',
    'flows.credentials.write',
    'flows.dlq.replay',
    'flows.audit.read',
    'flows.prune',
    'flows.custom_nodes.write',
  ]),
  operator: new Set([
    'flows.read',
    'flows.write',
    'flows.dlq.replay',
  ]),
  viewer: new Set([
    'flows.read',
  ]),
});

export function normalizeRole(role) {
  const r = String(role || 'owner').trim().toLowerCase();
  if (r === 'technician' || r === 'tech') return 'operator';
  return ROLE_PERMISSIONS[r] ? r : 'viewer';
}

export function hasFlowPermission(scope, permission) {
  const role = normalizeRole(scope?.role);
  return ROLE_PERMISSIONS[role].has(permission);
}

export function requireFlowPermission(scope, permission, reply) {
  if (hasFlowPermission(scope, permission)) return true;
  reply.code(403).send({
    ok: false,
    error: 'forbidden_insufficient_role',
    required_permission: permission,
    role: normalizeRole(scope?.role),
  });
  return false;
}
