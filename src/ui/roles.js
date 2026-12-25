// ROS roles (role layer, 2026-12-03): who sees what in ROS, enforced on the
// server. Per role and per ROS app (src/ui/workspaces.js DESTINATIONS) one of
// Full / View / Hidden, plus approval rights (estimate approval, discount
// approval, payment actions) and data scope flags (cost data, job scope).
//
// Defaults live here, written from the owner's business books (EOS scorecard
// seats, controller/foreman/sales practice). A workspace can override any
// role's access + approvals from the admin screen (All Tools > Roles &
// access); overrides persist in ui_ros_roles (migration 583) and assignments
// of people to roles in ui_ros_assignments. The workspace owner always holds
// the Owner role - an assignment can never lock the owner out, and the Owner
// row itself is not editable. Preview requires an assigned seat. Global mode
// retains the existing workspace permissions until someone is assigned a seat.
//
// Enforcement (never UI-only): the library routes refuse Hidden destinations
// with a 404, and src/app.js applies toolGate() to every registry tool route
// while a person is in ROS - Hidden answers 404 by direct URL, View refuses
// non-GET methods with 403.
import { q, one } from '../db.js';
import { DESTINATIONS, destinationOf } from './workspaces.js';

const LEVELS = new Set(['full', 'view', 'hidden']);
const F = 'full'; const V = 'view'; const H = 'hidden';
const NO_DISCOUNT = { mode: 'none', capCents: null };
const appr = (estimateApproval, payments, discount = NO_DISCOUNT) => ({ estimateApproval, payments, discount });

// Access order: today, jobs, schedule, customers, calls, capture, money, grow, ask, all-tools.
const acc = (today, jobs, schedule, customers, calls, capture, money, grow, ask, allTools) => ({
  today, jobs, schedule, customers, calls, capture, money, grow, ask, 'all-tools': allTools,
});

export const ROLES = [
  { key: 'owner', name: 'Owner', todayVariant: 'owner', costData: true, jobScope: 'all',
    access: acc(F, F, F, F, F, F, F, F, F, F),
    approvals: appr(true, true, { mode: 'unlimited', capCents: null }) },
  { key: 'ceo', name: 'CEO', todayVariant: 'ceo', costData: true, jobScope: 'all',
    access: acc(F, F, F, F, F, V, V, V, F, H),
    approvals: appr(true, false) },
  { key: 'cfo', name: 'CFO', todayVariant: 'cfo', costData: true, jobScope: 'all',
    access: acc(F, V, V, V, H, H, F, H, F, H),
    approvals: appr(false, true) },
  { key: 'cmo', name: 'CMO', todayVariant: 'cmo', costData: false, jobScope: 'all',
    access: acc(F, H, H, V, V, H, H, F, F, H),
    approvals: appr(false, false) },
  { key: 'accountant', name: 'Accountant / Office Manager', todayVariant: 'accountant', costData: true, jobScope: 'all',
    access: acc(F, V, V, F, F, V, F, H, F, V),
    approvals: appr(false, true) },
  { key: 'foreman', name: 'Foreman', todayVariant: 'foreman', costData: false, jobScope: 'assigned',
    access: acc(F, F, V, H, V, F, H, H, F, H),
    approvals: appr(false, false) },
  { key: 'salesman', name: 'Salesman', todayVariant: 'salesman', costData: 'own', jobScope: 'own',
    access: acc(F, F, F, F, F, F, V, H, F, H),
    approvals: appr(false, false) },
  { key: 'sales-manager', name: 'Sales Manager', todayVariant: 'sales-manager', costData: true, jobScope: 'all',
    access: acc(F, F, V, F, F, V, V, V, F, H),
    approvals: appr(true, false) },
  { key: 'production-manager', name: 'Production Manager', todayVariant: 'production-manager', costData: true, jobScope: 'all',
    access: acc(F, F, F, V, F, F, V, H, F, H),
    approvals: appr(false, false) },
];
export const ROLE_KEYS = ROLES.map((r) => r.key);
export const roleByKey = (key) => ROLES.find((r) => r.key === key) || null;
export const DEFAULT_ACCESS = Object.fromEntries(DESTINATIONS.map((d) => [d.id, H]));

// The role a person holds: the workspace owner is always Owner; anyone else
// needs an assignment, and an unknown assignment is no role at all.
export function resolveRoleKey(user, assignedKey) {
  if (user?.role === 'owner') return 'owner';
  return user && assignedKey !== 'owner' && roleByKey(assignedKey) ? assignedKey : null;
}

export function accessFor(roleKey) {
  const role = roleByKey(roleKey);
  return role ? { ...role.access } : { ...DEFAULT_ACCESS };
}

// ---- Sanitising what the admin screen may save --------------------------------
export function cleanAccess(input) {
  const out = {};
  for (const d of DESTINATIONS) {
    const v = input?.[d.id];
    out[d.id] = LEVELS.has(v) ? v : H;
  }
  return out;
}
export function cleanApprovals(input) {
  const mode = ['none', 'cap', 'unlimited'].includes(input?.discount?.mode) ? input.discount.mode : 'none';
  const cap = input?.discount?.capCents;
  const validCap = Number.isSafeInteger(cap) && cap > 0;
  const discount = mode === 'cap' && !validCap ? 'none' : mode;
  return {
    estimateApproval: input?.estimateApproval === true,
    payments: input?.payments === true,
    discount: { mode: discount, capCents: discount === 'cap' ? cap : null },
  };
}

// ---- Store (ui_ros_roles + ui_ros_assignments, migration 583) ------------------
const parseJson = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return null; } };

// The workspace's matrix: defaults with any saved overrides applied.
export async function getRoleMatrix(workspaceId) {
  const rows = await q('SELECT role_key, access, approvals FROM ui_ros_roles WHERE workspace_id = ?', [workspaceId]);
  const saved = new Map(rows.map((r) => [r.role_key, r]));
  return ROLES.map((role) => {
    const row = saved.get(role.key);
    if (!row || role.key === 'owner') return role;
    return {
      ...role,
      access: cleanAccess(parseJson(row.access)),
      approvals: cleanApprovals(parseJson(row.approvals)),
    };
  });
}

export async function setRoleAccess(workspaceId, roleKey, { access, approvals }, run = q) {
  if (roleKey === 'owner') throw new Error('the Owner role is locked');
  if (!roleByKey(roleKey)) throw new Error(`unknown role ${roleKey}`);
  await run(
    `INSERT INTO ui_ros_roles (workspace_id, role_key, access, approvals) VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE access = VALUES(access), approvals = VALUES(approvals)`,
    [workspaceId, roleKey, JSON.stringify(cleanAccess(access)), JSON.stringify(cleanApprovals(approvals))],
  );
}

export async function getAssignment(workspaceId, userId) {
  const row = await one('SELECT role_key FROM ui_ros_assignments WHERE workspace_id = ? AND user_id = ?', [workspaceId, userId]);
  return row ? row.role_key : null;
}

export async function setAssignment(workspaceId, userId, roleKey, run = q) {
  if (!roleKey) {
    await run('DELETE FROM ui_ros_assignments WHERE workspace_id = ? AND user_id = ?', [workspaceId, userId]);
    return;
  }
  if (!roleByKey(roleKey) || roleKey === 'owner') throw new Error('assignments hold a non-owner role');
  await run(
    `INSERT INTO ui_ros_assignments (workspace_id, user_id, role_key)
     SELECT workspace_id, id, ? FROM users
      WHERE workspace_id = ? AND id = ? AND role <> 'owner' AND deactivated_at IS NULL
     ON DUPLICATE KEY UPDATE role_key = VALUES(role_key)`,
    [roleKey, workspaceId, userId],
  );
}

export async function listAssignments(workspaceId) {
  const rows = await q('SELECT user_id, role_key FROM ui_ros_assignments WHERE workspace_id = ?', [workspaceId]);
  return new Map(rows.map((r) => [r.user_id, r.role_key]));
}

// An optional assignment in global mode leaves an unassigned member with their
// existing workspace access. A stored but invalid seat always has hidden access.
export async function rosContext(auth, { optionalAssignment = false } = {}) {
  if (!auth?.user || !auth?.workspace?.id) return null;
  const assigned = auth.user.role === 'owner' ? null : await getAssignment(auth.workspace.id, auth.user.id);
  const roleKey = resolveRoleKey(auth.user, assigned);
  if (!roleKey) {
    if (optionalAssignment && assigned === null) return null;
    return { roleKey: null, role: null, access: { ...DEFAULT_ACCESS }, approvals: appr(false, false) };
  }
  // The owner is locked and never needs the editable staff matrix.
  const role = roleKey === 'owner' ? roleByKey('owner')
    : (await getRoleMatrix(auth.workspace.id)).find((r) => r.key === roleKey);
  return { roleKey, role, access: { ...role.access }, approvals: role.approvals };
}

// ---- The gate -------------------------------------------------------------------
// One decision for one destination at one access level: Hidden pretends the
// app does not exist (404 even by direct URL); View reads but never mutates.
export function gateDecision({ level, method }) {
  if (!LEVELS.has(level)) return 'not-found';
  if (level === 'hidden') return 'not-found';
  if (level === 'view' && !['GET', 'HEAD'].includes(String(method || 'GET').toUpperCase())) return 'view-only';
  return 'allow';
}

// The same decision for a tool route, resolved through the app's ROS home.
export function toolGate({ access, app, method }) {
  if (!app) return 'allow';
  const { destination } = destinationOf(app);
  return gateDecision({ level: access?.[destination], method });
}
