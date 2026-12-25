// src/field/team.js
// Users, roles, groups, job assignment and collaborators for the Jobs lane (migration 096). The CompanyCam rows
// "Permission roles", "User Groups", "Assigning users to projects", "Invite / deactivate / reactivate users" and
// "Collaborators". Same rules as src/field/store.js: every function takes a scope { workspaceId, projectId, userId }
// resolved from the session, every change lands in field_log (kinds role / assign / collaborator), and nothing is
// ever sent: an invitation is a link the owner copies (outbound email is off by design; there is no sender here).
//
// How field roles sit on the existing member model. `users` is the only user table; users.role is the workspace
// role (owner | admin | member | viewer) that src/security.js enforces on every request (read / run / write /
// publish / admin). A field role (field_roles.permissions, keys in PERMISSIONS) narrows what a login sees and
// changes inside the Jobs lane:
//   owner, admin  -> every permission, always (the owner stays all-powerful; a field role on them changes nothing)
//   member/viewer with a field role -> exactly that role's keys
//   member/viewer without one      -> WORKSPACE_FALLBACK[users.role]: what that workspace role could do before
//                                     this lane existed, so nothing changes until the owner hands out a role.
// The workspace role still gates the request first: a viewer cannot POST anything whatever their field role says.
import { clearMemberships } from './membership-cache.js'; // 109
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog } from './store.js';
import { tokenHash, validEmail } from '../accounts.js';
import { config } from '../config.js';
import { currentContext } from '../context.js'; // live check 10/12: an API key never holds admin
import { requireJobAccess, visibleJobIds as visibleJobIdsFor } from './job-access.js'; // BUG-002: assigned-only roles
import { getProfile, seatsUsed } from './workspace-profile.js'; // lane I: managers-only costing, seat cap
import { seatCheck } from './settings-core.js';
import { alertJobAssigned } from '../crm/staff-alerts.js'; // 262: the assigned person hears about it (off until switched on)
const ASSIGNED_ONLY_KEY = 'jobs.assigned_only'; // = job-access.js ASSIGNED_ONLY (a literal here: no import-cycle TDZ)
const PROPERTIES_ASSIGNED_ONLY_KEY = 'properties.assigned_only'; // = src/pm/access.js PROPERTIES_ASSIGNED_ONLY (realty field RF1)
const CRM_ASSIGNED_ONLY_KEY = 'crm.assigned_only'; // = job-access.js CRM_ASSIGNED_ONLY (W1.7 D-A1-129)
export { ASSIGNED_ONLY, visibleJobIds, canSeeJob, requireJobAccess, jobFilterSql, filterByJob, jobParamGate, requirePhotoAccess, photoFilterSql, isAssignedOnly } from './job-access.js';

import { PAY_PERMISSIONS, PAY_LABELS } from '../crm/pay-perm-w61.js';
import { GIFT_PERMISSIONS, GIFT_LABELS } from '../crm/pay-perm-w62.js'; // W6.2 D-A6-038: gift card keys, deny by default
export { PAY_PERMISSIONS, PAY_LABELS, GIFT_PERMISSIONS, GIFT_LABELS };
export const PERMISSIONS = ['jobs.view', 'jobs.edit', 'forms.fill', 'money.view', 'money.edit', 'time.edit', 'documents.view', 'documents.edit', 'admin', 'books.view', 'books.edit', 'books.close', 'properties.view', 'properties.edit', 'leases.view', 'leases.edit'];
export const PERMISSION_LABELS = {
  'jobs.view': 'See jobs (board, job pages, customers)',
  'jobs.edit': 'Edit jobs (status, fields, notes, checklists, team)',
  'forms.fill': 'Fill out forms on accessible jobs',
  'money.view': 'See money (prices, bids, costs, A/P, A/R, Job Profit, Company Expenses)',
  'money.edit': 'Edit money lines',
  'time.edit': 'Start and stop timers, type time',
  'documents.view': 'See documents and photos',
  'documents.edit': 'Add and remove documents and photos',
  admin: 'Manage the team: roles, groups, invitations, deactivation',
  // Books (spec 2026-10-07-books-app-design.md "Permissions"). books.close = closing date, posting into a closed period,
  // chart setup and the back-fill: owner and admin hold it; the member fallback does not.
  'books.view': 'See Books (ledger, chart of accounts, reports)',
  'books.edit': 'Post manual journal entries, add accounts, change Books defaults',
  'books.close': 'Set the closing date, post into a closed period, set up the chart, run the back-fill',
  // Realty field RF1 (spec 2026-10-07-realty-field-property-management-design.md "Permissions"). leases.* and
  // approvals.request arrive with RF5 and RF3.
  'properties.view': 'See properties, units, owners and the people on them (Property management)',
  'properties.edit': 'Add and change properties, units, owners, people and the jobs linked to them',
  // Realty field RF5 (spec "Permissions": "leases.view and leases.edit for leases, parties, charges and renewals").
  'leases.view': 'See leases, their parties and charges, and the rent roll with money.view (Property management)',
  'leases.edit': 'Add and change leases, parties, rent steps, charges, renewals and tenant portal links',
};
// BUG-002 (2026-10-05): restriction keys narrow a role instead of granting. They live in the same permissions JSON
// but are not in PERMISSIONS, so the owner/admin grant set (ALL) and the workspace fallback never carry them.
// 'jobs.assigned_only': the role sees and acts only on jobs assigned to the login or a group it is in
// (src/field/job-access.js).
// 'properties.assigned_only' (realty field RF1): the role sees and acts only on the properties listed for it
// (pm_role_properties, src/pm/access.js); nothing listed = no property.
export const RESTRICTIONS = [ASSIGNED_ONLY_KEY, PROPERTIES_ASSIGNED_ONLY_KEY, CRM_ASSIGNED_ONLY_KEY];
export const RESTRICTION_LABELS = {
  [CRM_ASSIGNED_ONLY_KEY]: 'My contacts and deals only: in the CRM sees only the contacts they own or have a deal on, and the deals assigned to them (lists, search, record pages, exports, dashboard, API)',
  [PROPERTIES_ASSIGNED_ONLY_KEY]: 'Listed properties only: sees and works only the properties listed for this role on Properties (property, unit and list pages, API)',
  [ASSIGNED_ONLY_KEY]: 'Assigned jobs only: sees and works only the jobs assigned to them or their group (board, job pages, Camera, photos, time, chat, search, map, calendar, API)',
};
const KNOWN_KEYS = [...PERMISSIONS, ...PAY_PERMISSIONS /* W6.1 D-A6-001: grants that are not in the member fallback, so no existing role gains them */, ...GIFT_PERMISSIONS /* W6.2 D-A6-038 */, ...RESTRICTIONS];
// Books: the Accountant preset (spec "Permissions"): reads the books, money and documents; exports are GETs, so a
// viewer workspace role is enough. Invited with inviteAccountant below.
export const ACCOUNTANT_PERMISSIONS = ['books.view', 'money.view', 'documents.view'];
export const DEFAULT_ROLES = [
  { name: 'Owner', permissions: [...PERMISSIONS] },
  { name: 'Crew lead', permissions: ['jobs.view', 'jobs.edit', 'money.view', 'time.edit', 'documents.view', 'documents.edit'] },
  { name: 'Crew', permissions: ['jobs.view', 'forms.fill', 'time.edit', 'documents.view', ASSIGNED_ONLY_KEY] }, // BUG-002: crews see their assigned jobs
  { name: 'Accountant', permissions: [...ACCOUNTANT_PERMISSIONS] },
  // Realty field RF1 presets (spec "Permissions"). RF3 adds approvals.request and RF5 leases.* to these two; a role
  // already seeded keeps its stored keys (seedDefaultRoles skips a name that exists), so those PRs update it by name.
  { name: 'Property manager', permissions: ['jobs.view', 'jobs.edit', 'documents.view', 'documents.edit', 'properties.view', 'properties.edit', 'leases.view', 'leases.edit'] },
  { name: 'Leasing agent', permissions: ['properties.view', 'leases.view'] },
];
export const ROLE_LABELS = ['lead', 'crew', 'sales'];
export const COLLABORATOR_KINDS = ['sub', 'supplier', 'adjuster', 'inspector', 'other'];
export const WORKSPACE_ROLES = ['admin', 'member', 'viewer'];
const ALL = new Set(PERMISSIONS);
const WORKSPACE_FALLBACK = {
  owner: ALL,
  admin: ALL,
  member: new Set(PERMISSIONS.filter(p => p !== 'admin' && p !== 'books.close' && p !== 'forms.fill')),
  viewer: new Set(['jobs.view', 'money.view', 'documents.view', 'books.view', 'properties.view', 'leases.view']),
};

export function parsePermissions(value) {
  let list = value;
  if (typeof value === 'string') { try { list = JSON.parse(value); } catch { list = value.split(/[\s,]+/); } }
  if (!Array.isArray(list)) list = [];
  return KNOWN_KEYS.filter(p => list.map(String).includes(p)); // grants then restrictions (BUG-002)
}
function permissionsOf(input) {
  let list = input.permissions;
  if (list === undefined) list = KNOWN_KEYS.filter(p => input[`perm_${p.replace('.', '_')}`] === '1' || input[`perm_${p.replace('.', '_')}`] === 'on' || input[`perm_${p.replace('.', '_')}`] === true);
  const out = parsePermissions(Array.isArray(list) ? list : String(list || '').split(/[\s,]+/).filter(Boolean));
  return out;
}

// ---------- permission resolution ----------
// Live check 10/12: over an API key, field/team said can_admin true while settings, payments and calendar said false,
// and team/workflow admin writes went through. security.js can() never gives an API key 'admin'; the field roles now
// follow it: a request authenticated by an API key (the request context's auth) drops 'admin' from any role.
const viaApiKey = () => currentContext().priceAuth?.kind === 'api-key';
// db: a transaction handle. Pass it from inside a transaction so the reads use that connection, not a second pooled one.
export async function permissionsFor(scope, db = null) {
  const set = await rolePermissions(scope, db);
  if (!set.has('admin') || !viaApiKey()) return set;
  const out = new Set(set); out.delete('admin');
  return out;
}
async function rolePermissions(scope, db = null) {
  const get = db ? (sql, args) => db.get(sql, args) : one;
  const user = await get('SELECT id, role, deactivated_at FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!user || user.deactivated_at) return new Set();
  if (user.role === 'owner' || user.role === 'admin') return ALL;
  const held = await get('SELECT r.permissions FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id WHERE ur.workspace_id=? AND ur.user_id=?', [scope.workspaceId, user.id]);
  const set = held ? new Set(parsePermissions(held.permissions)) : new Set(WORKSPACE_FALLBACK[user.role] || []);
  // Lane I (RX-w6-51): with the workspace switch on, only managers (the admin permission) see or change job costing.
  if (!set.has('admin') && (set.has('money.view') || set.has('money.edit')) && (await getProfile(scope.workspaceId, { db }).catch(() => null))?.limit_costing_to_managers) { set.delete('money.view'); set.delete('money.edit'); }
  return set;
}
export async function can(scope, permission, db = null) { // db: the caller's transaction handle, if any
  if (!KNOWN_KEYS.includes(permission)) fail(400, `Unknown permission ${permission}`);
  return (await permissionsFor(scope, db)).has(permission);
}
// A view model for a page a role may not see. statusCode 403 so scripts see the refusal; the page shows the note.
export function denied(permission, what) {
  return { state: 'empty', statusCode: 403, denied: permission, message: `${what} is hidden for your role: it needs the "${permission}" permission (${PERMISSION_LABELS[permission] || permission}). Ask the workspace owner to change your role on Team.` };
}
async function requireAdmin(scope) {
  if (!(await can(scope, 'admin'))) fail(403, 'Only the owner or a role with the admin permission manages the team.');
}
async function requireJobsEdit(scope) {
  if (!(await can(scope, 'jobs.edit'))) fail(403, 'Your role cannot edit jobs (jobs.edit).');
}
async function ownerOnly(scope, what) {
  const me = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (me?.role !== 'owner') fail(403, `Only the workspace owner ${what}.`);
}
const log = (db, scope, jobId, kind, said) => writeLog(db, scope, jobId, kind, said, { source: 'app' });

// ---------- roles ----------
function shapeRole(r) {
  return { id: r.id, name: r.name, permissions: parsePermissions(r.permissions), members: Number(r.members || 0), created_at: r.created_at };
}
export async function listRoles(scope) {
  const rows = await q('SELECT r.*, (SELECT COUNT(*) FROM field_user_roles ur WHERE ur.role_id=r.id) AS members FROM field_roles r WHERE r.workspace_id=? ORDER BY r.name, r.id LIMIT 200', [scope.workspaceId]);
  return rows.map(shapeRole);
}
async function lockRole(db, scope, id) {
  const row = await db.get('SELECT * FROM field_roles WHERE id=? AND workspace_id=? FOR UPDATE', [idOf(id, 'Role'), scope.workspaceId]);
  if (!row) fail(404, 'Role not found');
  return row;
}
export async function createRole(scope, input) {
  await requireAdmin(scope);
  const name = str(input.name, { max: 60, min: 1, label: 'Role name' });
  const permissions = permissionsOf(input);
  return tx(async db => {
    if (await db.get('SELECT id FROM field_roles WHERE workspace_id=? AND name=?', [scope.workspaceId, name])) fail(409, `A role named ${name} already exists`);
    const r = await db.run('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [scope.workspaceId, name, JSON.stringify(permissions)]);
    await log(db, scope, null, 'role', `Role "${name}" created: ${permissions.join(', ') || 'no permissions'}`);
    await activity(db, scope, 'field.role.created', r.insertId, name);
    return { id: r.insertId, name, permissions };
  });
}
export async function updateRole(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const row = await lockRole(db, scope, input.role_id);
    const name = input.name === undefined ? row.name : str(input.name, { max: 60, min: 1, label: 'Role name' });
    const permissions = input.permissions === undefined && !Object.keys(input).some(k => k.startsWith('perm_')) ? parsePermissions(row.permissions) : permissionsOf(input);
    if (name !== row.name && await db.get('SELECT id FROM field_roles WHERE workspace_id=? AND name=? AND id<>?', [scope.workspaceId, name, row.id])) fail(409, `A role named ${name} already exists`);
    await db.run('UPDATE field_roles SET name=?, permissions=? WHERE id=?', [name, JSON.stringify(permissions), row.id]);
    await log(db, scope, null, 'role', `Role "${row.name}"${name !== row.name ? ` renamed to "${name}"` : ''}: ${permissions.join(', ') || 'no permissions'}`);
    await activity(db, scope, 'field.role.updated', row.id, name);
    return { id: row.id, name, permissions };
  });
}
// Deleting a role drops it from every member; they fall back to their workspace role (see WORKSPACE_FALLBACK).
export async function deleteRole(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const row = await lockRole(db, scope, input.role_id);
    const r = await db.run('DELETE FROM field_user_roles WHERE role_id=? AND workspace_id=?', [row.id, scope.workspaceId]);
    await db.run('DELETE FROM field_roles WHERE id=?', [row.id]);
    await log(db, scope, null, 'role', `Role "${row.name}" deleted (${r.affectedRows} member${r.affectedRows === 1 ? '' : 's'} back to the workspace default)`);
    await activity(db, scope, 'field.role.deleted', row.id, row.name);
    return { id: row.id, unassigned: r.affectedRows };
  });
}
// The default roles (Owner, Crew lead, Crew, Accountant), once: a role whose name already exists is left exactly as it is.
export async function seedDefaultRoles(scope) {
  await requireAdmin(scope);
  return tx(async db => {
    const added = [];
    for (const d of DEFAULT_ROLES) {
      if (await db.get('SELECT id FROM field_roles WHERE workspace_id=? AND name=?', [scope.workspaceId, d.name])) continue;
      await db.run('INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?,?,?)', [scope.workspaceId, d.name, JSON.stringify(d.permissions)]);
      added.push(d.name);
    }
    if (added.length) await log(db, scope, null, 'role', `Default roles added: ${added.join(', ')}`);
    return { added };
  });
}
// A member of THIS workspace: the login is active here (users.workspace_id) or holds a membership row here (109,
// workspace_members). role is the role held here: users.role while active here, else the membership's role.
// home_workspace_id (113) is where the login was created; NULL reads as the active workspace.
const MEMBER_SELECT = `SELECT u.id, u.email, u.name, u.workspace_id, u.deactivated_at, COALESCE(u.home_workspace_id, u.workspace_id) AS home_workspace_id,
    CASE WHEN u.workspace_id=? THEN u.role ELSE m.role END AS role
  FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=?`;
async function memberRow(db, scope, id) {
  const u = await db.get(`${MEMBER_SELECT} WHERE u.id=? AND (u.workspace_id=? OR m.user_id IS NOT NULL)`, [scope.workspaceId, scope.workspaceId, idOf(id, 'Member'), scope.workspaceId]);
  if (!u) fail(404, 'That login is not in this workspace');
  return u;
}
const isHome = (u, scope) => Number(u.home_workspace_id) === Number(scope.workspaceId);
// One field role per member; role_id '' clears it (the member falls back to the workspace role).
export async function setUserRole(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const u = await memberRow(db, scope, input.user_id);
    if (u.role === 'owner') fail(409, 'The owner holds every permission; a field role would change nothing.');
    await db.run('DELETE FROM field_user_roles WHERE workspace_id=? AND user_id=?', [scope.workspaceId, u.id]);
    let role = null;
    if (input.role_id !== undefined && input.role_id !== null && String(input.role_id) !== '') {
      role = await lockRole(db, scope, input.role_id);
      await db.run('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [scope.workspaceId, u.id, role.id]);
    }
    await log(db, scope, null, 'role', `${u.name || u.email}: field role ${role ? `"${role.name}"` : 'cleared (workspace default)'}`);
    await activity(db, scope, 'field.role.assigned', u.id, role?.name || '');
    return { user_id: u.id, role_id: role?.id || null, role_name: role?.name || null };
  });
}

// W1.6 D-A1-128: copy one person's field role to another. The person doing it can never hand out more than they hold themselves: every
// permission the target would end up with must be one the doer holds (the owner and admins hold them all), and a restriction the target is
// under (jobs.assigned_only ...) is only lifted by someone who is not under that restriction. A person cannot copy onto themselves.
// What is copied is the field role (the permission list and its restrictions). The workspace role (owner / admin / member / viewer) is not copied:
// it is changed only by the owner on Settings > Members.
export async function copyPermissions(scope, input) {
  await requireAdmin(scope);
  const mine = await permissionsFor(scope);
  return tx(async db => {
    const from = await memberRow(db, scope, input.from_user_id);
    const to = await memberRow(db, scope, input.user_id);
    if (Number(from.id) === Number(to.id)) fail(400, 'Choose two different people.');
    if (Number(to.id) === Number(scope.userId)) fail(403, 'You cannot change your own permissions. Ask the owner.');
    if (to.role === 'owner') fail(409, 'The owner holds every permission; there is nothing to copy onto them.');
    if (to.deactivated_at) fail(409, 'That login is deactivated.');
    const doer = await db.get('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
    if (to.role === 'admin' && doer?.role !== 'owner') fail(403, 'Only the owner changes an admin.');
    const held = async (uid) => db.get('SELECT r.id, r.name, r.permissions FROM field_user_roles ur JOIN field_roles r ON r.id=ur.role_id AND r.workspace_id=ur.workspace_id WHERE ur.workspace_id=? AND ur.user_id=?', [scope.workspaceId, uid]);
    const src = await held(from.id);
    const cur = await held(to.id);
    const after = src ? new Set(parsePermissions(src.permissions)) : new Set(WORKSPACE_FALLBACK[to.role] || []);
    const had = cur ? new Set(parsePermissions(cur.permissions)) : new Set(WORKSPACE_FALLBACK[to.role] || []);
    const tooMuch = [...after].filter(p => PERMISSIONS.includes(p) && !mine.has(p));
    if (tooMuch.length) fail(403, `You cannot give someone permissions you do not have yourself (${tooMuch.join(', ')}).`);
    const lifted = RESTRICTIONS.filter(r => had.has(r) && !after.has(r) && mine.has(r));
    if (lifted.length) fail(403, `You are under the same restriction yourself (${lifted.join(', ')}), so you cannot lift it for someone else.`);
    await db.run('DELETE FROM field_user_roles WHERE workspace_id=? AND user_id=?', [scope.workspaceId, to.id]);
    if (src) await db.run('INSERT INTO field_user_roles (workspace_id, user_id, role_id) VALUES (?,?,?)', [scope.workspaceId, to.id, src.id]);
    await log(db, scope, null, 'role', `${to.name || to.email}: field role ${src ? `"${src.name}"` : 'cleared (workspace default)'}, copied from ${from.name || from.email}`);
    await activity(db, scope, 'field.role.copied', to.id, `${src?.name || 'workspace default'} from user ${from.id}`);
    return { user_id: to.id, from_user_id: from.id, role_id: src?.id || null, role_name: src?.name || null };
  });
}

// ---------- members, invitations, deactivation ----------
export async function listMembers(scope) {
  // 109: everyone who belongs here, whether this is the workspace they are in right now (users.workspace_id) or one
  // they switched away from (workspace_members). The role shown is the one held HERE.
  const W = scope.workspaceId;
  const rows = await q(`SELECT u.id, u.email, u.name, CASE WHEN u.workspace_id=? THEN u.role ELSE m.role END AS role, u.email_verified_at, u.last_login_at, u.deactivated_at, u.created_at,
      (COALESCE(u.home_workspace_id, u.workspace_id)=?) AS home_here,
      r.id AS field_role_id, r.name AS field_role_name,
      (SELECT COUNT(*) FROM field_job_assignments a WHERE a.user_id=u.id AND a.workspace_id=?) AS assignments
    FROM users u LEFT JOIN workspace_members m ON m.user_id=u.id AND m.workspace_id=?
    LEFT JOIN field_user_roles ur ON ur.user_id=u.id AND ur.workspace_id=? LEFT JOIN field_roles r ON r.id=ur.role_id
    WHERE (u.workspace_id=? OR m.user_id IS NOT NULL) ORDER BY u.deactivated_at IS NOT NULL, (CASE WHEN u.workspace_id=? THEN u.role ELSE m.role END)='owner' DESC, u.id LIMIT 500`, [W, W, W, W, W, W, W]);
  return rows.map(u => ({
    id: u.id, email: u.email, name: u.name || '', workspace_role: u.role, field_role_id: u.field_role_id, field_role_name: u.field_role_name, home: !!Number(u.home_here),
    status: u.deactivated_at ? 'deactivated' : 'active', deactivated_at: u.deactivated_at, last_login_at: u.last_login_at, created_at: u.created_at,
    verified: !!u.email_verified_at, assignments: Number(u.assignments),
    effective: u.role === 'owner' || u.role === 'admin' ? 'all' : u.field_role_name ? 'role' : 'workspace default',
  }));
}
export async function listInvitations(scope) {
  const rows = await q(`SELECT i.id, i.email, i.role, i.field_role_id, r.name AS field_role_name, i.expires_at, i.created_at, u.email AS invited_by_email
    FROM workspace_invitations i LEFT JOIN field_roles r ON r.id=i.field_role_id LEFT JOIN users u ON u.id=i.invited_by
    WHERE i.workspace_id=? AND i.accepted_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > NOW() ORDER BY i.id DESC LIMIT 200`, [scope.workspaceId]);
  return rows.map(i => ({ ...i, status: 'pending' }));
}
export const inviteLink = raw => `${config.appUrl}/accept-invite?token=${encodeURIComponent(raw)}`;
// A pending member: one row in workspace_invitations (the same table and /accept-invite flow as Settings > Members)
// and a one-time link the owner copies. Nothing is sent: `mailer` is accepted only so a test can prove it is never
// called. The raw token is returned once; only its hash is stored, so a lost link means "New link" (revoke + reissue).
export async function inviteMember(scope, input, { mailer } = {}) {
  await requireAdmin(scope);
  const email = String(input.email || '').trim().toLowerCase();
  if (!validEmail(email)) fail(400, 'Use a valid email address');
  const workspaceRole = String(input.workspace_role || input.role || 'member');
  if (!WORKSPACE_ROLES.includes(workspaceRole)) fail(400, `Workspace role must be one of: ${WORKSPACE_ROLES.join(', ')}`);
  if (workspaceRole === 'admin') await ownerOnly(scope, 'invites an administrator');
  const name = str(input.name, { max: 120, label: 'Name' });
  void mailer; // never used: invitations are links, not emails
  if (!input.__skipSeatCheck) { // lane I (RX-w6-11): the workspace's seat cap counts active members plus pending invitations
    const seats = seatCheck((await getProfile(scope.workspaceId)).team_seat_cap, await seatsUsed(scope.workspaceId));
    if (!seats.ok) fail(409, `The team is full: ${seats.used} of ${seats.cap} seats are in use (members and pending invitations). Raise the seat cap on Settings > Company or deactivate a member.`);
  }
  return tx(async db => {
    if (await db.get('SELECT id FROM users WHERE email=?', [email])) fail(409, 'This email already belongs to an account. Existing accounts cannot be moved between workspaces by invitation.');
    let role = null;
    if (input.field_role_id !== undefined && input.field_role_id !== null && String(input.field_role_id) !== '') role = await lockRole(db, scope, input.field_role_id);
    const raw = crypto.randomBytes(32).toString('base64url');
    await db.run('UPDATE workspace_invitations SET revoked_at = NOW() WHERE workspace_id=? AND email=? AND accepted_at IS NULL AND revoked_at IS NULL', [scope.workspaceId, email]);
    const r = await db.run('INSERT INTO workspace_invitations (workspace_id, email, role, field_role_id, token_hash, invited_by, expires_at) VALUES (?,?,?,?,?,?, DATE_ADD(NOW(), INTERVAL 7 DAY))',
      [scope.workspaceId, email, workspaceRole, role?.id || null, tokenHash(raw), scope.userId]);
    await log(db, scope, null, 'role', `Invited ${name ? `${name} <${email}>` : email} as ${workspaceRole}${role ? ` / ${role.name}` : ''} (link issued, not sent)`);
    await activity(db, scope, 'field.member.invited', r.insertId, email);
    const row = await db.get('SELECT id, email, role, expires_at FROM workspace_invitations WHERE id=?', [r.insertId]);
    return { id: row.id, email, name, workspace_role: workspaceRole, field_role_id: role?.id || null, field_role_name: role?.name || null, expires_at: row.expires_at, link: inviteLink(raw), sent: false };
  });
}
// Books (spec "Permissions"): an accountant is a viewer with the Accountant field role. The role is created on first
// use with the preset permissions; an Accountant role the owner already edited is used as it is. The link is copied,
// never sent (same rule as inviteMember). acceptInvitation sets users.is_accountant (src/accounts.js).
export async function inviteAccountant(scope, input, opts = {}) {
  await requireAdmin(scope);
  const roleId = await tx(async db => {
    const found = await db.get("SELECT id FROM field_roles WHERE workspace_id=? AND name='Accountant'", [scope.workspaceId]);
    if (found) return found.id;
    const r = await db.run("INSERT INTO field_roles (workspace_id, name, permissions) VALUES (?, 'Accountant', ?)", [scope.workspaceId, JSON.stringify(ACCOUNTANT_PERMISSIONS)]);
    await log(db, scope, null, 'role', 'Role "Accountant" added (Books preset: books.view, money.view, documents.view)');
    return r.insertId;
  });
  return inviteMember(scope, { ...input, workspace_role: 'viewer', field_role_id: roleId }, opts);
}
export async function revokeInvitation(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const row = await db.get('SELECT * FROM workspace_invitations WHERE id=? AND workspace_id=? AND accepted_at IS NULL FOR UPDATE', [idOf(input.invitation_id, 'Invitation'), scope.workspaceId]);
    if (!row) fail(404, 'Invitation not found');
    if (!row.revoked_at) await db.run('UPDATE workspace_invitations SET revoked_at=NOW() WHERE id=?', [row.id]);
    await log(db, scope, null, 'role', `Invitation for ${row.email} revoked`);
    return { id: row.id };
  });
}
// Deactivation refuses the next login and ends every open session (session_version bump = src/auth.js rejects the
// cookie on the next request). Row, assignments, time and log lines all stay. Never the owner, never yourself.
// 109/113: a login can belong to several workspaces, so this is per workspace. In the login's HOME workspace
// (home_workspace_id, where it was created) the owner/admin deactivates the login itself (users.deactivated_at).
// Anywhere else an admin only removes the membership here (removeMembership): the login keeps working in its
// other workspaces and nobody outside its home can lock it out of them.
export async function deactivateUser(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const u = await memberRow(db, scope, input.user_id);
    if (u.role === 'owner') fail(409, 'The owner cannot be deactivated.');
    if (u.id === Number(scope.userId)) fail(409, 'You cannot deactivate yourself.');
    if (!isHome(u, scope)) return removeMembership(db, scope, u);
    if (u.deactivated_at) return { user_id: u.id, status: 'deactivated' };
    await db.run('UPDATE users SET deactivated_at=NOW(), session_version=session_version+1 WHERE id=?', [u.id]);
    await endAccessIn(db, scope, u, true);
    await log(db, scope, null, 'role', `${u.name || u.email} deactivated (sessions and API keys ended)`);
    await activity(db, scope, 'field.member.deactivated', u.id, u.email);
    return { user_id: u.id, status: 'deactivated' };
  });
}
// What a login stops doing inside one workspace when it leaves it: API keys, calendar feed links (jn105) and report
// schedules (jn108 #90: they mail money out under the creator's authority).
async function endAccessIn(db, scope, u, everywhere = false, why = 'deactivated') {
  // everywhere: the login itself was deactivated, so what it created in its other workspaces ends too.
  const ws = everywhere ? '' : ' AND workspace_id=?'; const wp = everywhere ? [] : [scope.workspaceId];
  await db.run(`UPDATE api_keys SET revoked_at=NOW() WHERE created_by=?${ws} AND revoked_at IS NULL`, [u.id, ...wp]);
  await db.run(`UPDATE crm_ics_tokens SET revoked_at=NOW() WHERE user_id=?${ws} AND revoked_at IS NULL`, [u.id, ...wp]);
  const paused = await db.run(`UPDATE field_report_schedules SET enabled=0, last_result=? WHERE created_by=?${ws} AND enabled=1`, [JSON.stringify({ sent: false, paused: true, reason: `paused: its creator was ${why}` }), u.id, ...wp]);
  if (paused.affectedRows) await log(db, scope, null, 'role', `${paused.affectedRows} report schedule${paused.affectedRows === 1 ? '' : 's'} by ${u.name || u.email} paused`);
}
// The revoke path for a membership (109): the workspace_members row goes, with the field role held here and the
// access created here. If the login is in this workspace right now it is moved back to its home workspace (with the
// role it holds there) and its sessions end, so the next request cannot reach this workspace.
async function removeMembership(db, scope, u) {
  await db.run('DELETE FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.id, scope.workspaceId]);
  await db.run('DELETE FROM field_user_roles WHERE user_id=? AND workspace_id=?', [u.id, scope.workspaceId]);
  if (Number(u.workspace_id) === Number(scope.workspaceId)) {
    const home = await db.get('SELECT role FROM workspace_members WHERE user_id=? AND workspace_id=?', [u.id, u.home_workspace_id]);
    await db.run('UPDATE users SET workspace_id=?, role=?, session_version=session_version+1 WHERE id=?', [u.home_workspace_id, home?.role || 'member', u.id]);
  }
  await endAccessIn(db, scope, u, false, 'removed from this workspace');
  db.after?.(() => clearMemberships(u.id));
  await log(db, scope, null, 'role', `${u.name || u.email} removed from this workspace (the login stays active in its own workspace)`);
  await activity(db, scope, 'field.member.removed', u.id, u.email);
  return { user_id: u.id, status: 'removed' };
}
export async function removeFromWorkspace(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const u = await memberRow(db, scope, input.user_id);
    if (u.role === 'owner') fail(409, 'The owner cannot be removed.');
    if (u.id === Number(scope.userId)) fail(409, 'You cannot remove yourself.');
    if (isHome(u, scope)) fail(409, "This is the login's own workspace: deactivate it instead.");
    return removeMembership(db, scope, u);
  });
}
// Only the home workspace can lift a deactivation (it is the only one that can set it).
export async function reactivateUser(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const u = await memberRow(db, scope, input.user_id);
    if (!u.deactivated_at) return { user_id: u.id, status: 'active' };
    if (!isHome(u, scope)) fail(403, 'This login was deactivated by its own workspace; only that workspace can reactivate it.');
    await db.run('UPDATE users SET deactivated_at=NULL WHERE id=?', [u.id]);
    await log(db, scope, null, 'role', `${u.name || u.email} reactivated`);
    await activity(db, scope, 'field.member.reactivated', u.id, u.email);
    return { user_id: u.id, status: 'active' };
  });
}

// ---------- groups ----------
export async function listGroups(scope) {
  const groups = await q('SELECT * FROM field_user_groups WHERE workspace_id=? ORDER BY name, id LIMIT 200', [scope.workspaceId]);
  if (!groups.length) return [];
  const members = await q(`SELECT m.group_id, u.id, u.email, u.name, u.deactivated_at FROM field_user_group_members m JOIN field_user_groups g ON g.id=m.group_id JOIN users u ON u.id=m.user_id AND u.workspace_id=g.workspace_id
    WHERE g.workspace_id=? ORDER BY u.name, u.email`, [scope.workspaceId]);
  return groups.map(g => ({ id: g.id, name: g.name, created_at: g.created_at, members: members.filter(m => m.group_id === g.id).map(m => ({ id: m.id, email: m.email, name: m.name || '', status: m.deactivated_at ? 'deactivated' : 'active' })) }));
}
async function lockGroup(db, scope, id) {
  const row = await db.get('SELECT * FROM field_user_groups WHERE id=? AND workspace_id=? FOR UPDATE', [idOf(id, 'Group'), scope.workspaceId]);
  if (!row) fail(404, 'Group not found');
  return row;
}
export async function createGroup(scope, input) {
  await requireAdmin(scope);
  const name = str(input.name, { max: 80, min: 1, label: 'Group name' });
  return tx(async db => {
    if (await db.get('SELECT id FROM field_user_groups WHERE workspace_id=? AND name=?', [scope.workspaceId, name])) fail(409, `A group named ${name} already exists`);
    const r = await db.run('INSERT INTO field_user_groups (workspace_id, name) VALUES (?,?)', [scope.workspaceId, name]);
    await log(db, scope, null, 'role', `Group "${name}" created`);
    await activity(db, scope, 'field.group.created', r.insertId, name);
    return { id: r.insertId, name };
  });
}
export async function deleteGroup(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const g = await lockGroup(db, scope, input.group_id);
    await db.run('DELETE FROM field_user_group_members WHERE group_id=?', [g.id]);
    await db.run('DELETE FROM field_workflow_groups WHERE group_id=? AND workspace_id=?', [g.id, scope.workspaceId]); // r13-field: board visibility rows go with the group
    const a = await db.run('DELETE FROM field_job_assignments WHERE group_id=? AND workspace_id=?', [g.id, scope.workspaceId]);
    await db.run('DELETE FROM field_user_groups WHERE id=?', [g.id]);
    await log(db, scope, null, 'role', `Group "${g.name}" deleted${a.affectedRows ? ` (${a.affectedRows} job assignment${a.affectedRows === 1 ? '' : 's'} removed)` : ''}`);
    await activity(db, scope, 'field.group.deleted', g.id, g.name);
    return { id: g.id, unassigned: a.affectedRows };
  });
}
export async function addGroupMember(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const g = await lockGroup(db, scope, input.group_id);
    const u = await memberRow(db, scope, input.user_id);
    if (await db.get('SELECT id FROM field_user_group_members WHERE group_id=? AND user_id=?', [g.id, u.id])) return { group_id: g.id, user_id: u.id };
    await db.run('INSERT INTO field_user_group_members (group_id, user_id) VALUES (?,?)', [g.id, u.id]);
    await log(db, scope, null, 'role', `${u.name || u.email} added to group "${g.name}"`);
    return { group_id: g.id, user_id: u.id };
  });
}
export async function removeGroupMember(scope, input) {
  await requireAdmin(scope);
  return tx(async db => {
    const g = await lockGroup(db, scope, input.group_id);
    const u = await memberRow(db, scope, input.user_id);
    const r = await db.run('DELETE FROM field_user_group_members WHERE group_id=? AND user_id=?', [g.id, u.id]);
    if (r.affectedRows) await log(db, scope, null, 'role', `${u.name || u.email} removed from group "${g.name}"`);
    return { group_id: g.id, user_id: u.id, removed: r.affectedRows };
  });
}

// ---------- job assignments ----------
async function lockOpenJob(db, scope, jobId) {
  const row = await db.get('SELECT id, job_code, archived_at FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await requireJobAccess(scope, row.id, 'Job not found', db); // BUG-002: assigned-only roles; read inside this transaction (6-connection pool)
  if (row.archived_at) fail(409, 'This job is archived.');
  return row;
}
const ASSIGN_SELECT = `SELECT a.*, u.name AS user_name, u.email AS user_email, u.deactivated_at AS user_deactivated_at, g.name AS group_name, b.name AS assigned_by_name, b.email AS assigned_by_email
  FROM field_job_assignments a LEFT JOIN users u ON u.id=a.user_id LEFT JOIN field_user_groups g ON g.id=a.group_id LEFT JOIN users b ON b.id=a.assigned_by`;
function shapeAssignment(a) {
  return {
    id: a.id, job_id: a.job_id, role_label: a.role_label, user_id: a.user_id, group_id: a.group_id,
    kind: a.group_id ? 'group' : 'user', name: a.group_id ? a.group_name : (a.user_name || a.user_email || ''), email: a.user_email || null,
    deactivated: !!a.user_deactivated_at, assigned_by: a.assigned_by_name || a.assigned_by_email || '', created_at: a.created_at,
  };
}
export async function listAssignments(scope, jobId) {
  await requireJobAccess(scope, idOf(jobId, 'Job')); // r11: assigned-only roles
  const rows = await q(`${ASSIGN_SELECT} WHERE a.job_id=? AND a.workspace_id=? AND a.project_id=? ORDER BY a.id LIMIT 200`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  return rows.map(shapeAssignment);
}
// { [job_id]: [{ name, role_label, kind }] } for the board cards.
export async function assigneesByJob(scope) {
  const rows = await q(`${ASSIGN_SELECT} WHERE a.workspace_id=? AND a.project_id=? ORDER BY a.id LIMIT 5000`, [scope.workspaceId, scope.projectId]);
  const out = {};
  const vis = await visibleJobIdsFor(scope); // r11-jobs: an assigned-only login gets only its jobs' assignees
  for (const r of rows) if (!vis || vis.has(Number(r.job_id))) (out[r.job_id] ||= []).push(shapeAssignment(r));
  return out;
}
export async function assign(scope, input) {
  await requireJobsEdit(scope);
  const label = String(input.role_label || 'crew').trim().toLowerCase();
  if (!ROLE_LABELS.includes(label)) fail(400, `Role must be one of: ${ROLE_LABELS.join(', ')}`);
  const hasUser = input.user_id !== undefined && input.user_id !== null && String(input.user_id) !== '';
  const hasGroup = input.group_id !== undefined && input.group_id !== null && String(input.group_id) !== '';
  if (hasUser === hasGroup) fail(400, 'Pick one person or one group');
  return tx(async db => {
    const job = await lockOpenJob(db, scope, input.job_id);
    let user = null; let group = null;
    if (hasUser) { user = await memberRow(db, scope, input.user_id); if (user.deactivated_at) fail(409, `${user.name || user.email} is deactivated. Reactivate them first.`); }
    else group = await lockGroup(db, scope, input.group_id);
    const dup = await db.get(`SELECT id FROM field_job_assignments WHERE job_id=? AND role_label=? AND ${hasUser ? 'user_id=?' : 'group_id=?'}`, [job.id, label, hasUser ? user.id : group.id]);
    if (dup) return { id: dup.id, job_id: job.id, already: true };
    const r = await db.run('INSERT INTO field_job_assignments (workspace_id, project_id, job_id, user_id, group_id, role_label, assigned_by) VALUES (?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, user?.id || null, group?.id || null, label, scope.userId]);
    await log(db, scope, job.id, 'assign', `${user ? (user.name || user.email) : `Group "${group.name}"`} assigned as ${label}`);
    await activity(db, scope, 'field.job.assigned', job.id, job.job_code);
    await alertJobAssigned(db, scope, { jobId: job.id, jobCode: job.job_code, userId: user?.id || null, groupId: group?.id || null });
    return { id: r.insertId, job_id: job.id };
  });
}
export async function unassign(scope, input) {
  await requireJobsEdit(scope);
  return tx(async db => {
    const a = await db.get(`${ASSIGN_SELECT} WHERE a.id=? AND a.workspace_id=? AND a.project_id=? FOR UPDATE`, [idOf(input.assignment_id, 'Assignment'), scope.workspaceId, scope.projectId]);
    if (!a) fail(404, 'Assignment not found');
    await lockOpenJob(db, scope, a.job_id);
    await db.run('DELETE FROM field_job_assignments WHERE id=?', [a.id]);
    const s = shapeAssignment(a);
    await log(db, scope, a.job_id, 'assign', `${s.kind === 'group' ? `Group "${s.name}"` : s.name} removed (${s.role_label})`);
    return { id: a.id, job_id: a.job_id };
  });
}
// Jobs assigned to me directly or through a group I am in: the board's "My jobs" filter.
export async function myJobIds(scope) {
  const rows = await q(`SELECT DISTINCT a.job_id FROM field_job_assignments a WHERE a.workspace_id=? AND a.project_id=? AND (a.user_id=? OR a.group_id IN (SELECT m.group_id FROM field_user_group_members m WHERE m.user_id=?))`,
    [scope.workspaceId, scope.projectId, scope.userId, scope.userId]);
  const people = await q('SELECT DISTINCT job_id FROM field_job_people WHERE workspace_id=? AND project_id=? AND user_id=?', [scope.workspaceId, scope.projectId, scope.userId]); // R5a #95
  return new Set([...rows, ...people].map(r => Number(r.job_id)));
}

// ---------- collaborators (external people on a job: no login, a contact card) ----------
export async function listCollaborators(scope, jobId) {
  await requireJobAccess(scope, idOf(jobId, 'Job')); // r11: assigned-only roles
  return q('SELECT * FROM field_collaborators WHERE job_id=? AND workspace_id=? AND project_id=? ORDER BY id LIMIT 200', [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
}
export async function addCollaborator(scope, input) {
  await requireJobsEdit(scope);
  const name = str(input.name, { max: 120, min: 1, label: 'Name' });
  const email = str(input.email, { max: 254, label: 'Email' }).toLowerCase();
  if (email && !validEmail(email)) fail(400, 'Use a valid email address');
  const phone = str(input.phone, { max: 40, label: 'Phone' });
  const company = str(input.company, { max: 120, label: 'Company' });
  const kind = String(input.kind || 'other').trim().toLowerCase();
  if (!COLLABORATOR_KINDS.includes(kind)) fail(400, `Kind must be one of: ${COLLABORATOR_KINDS.join(', ')}`);
  const notes = str(input.notes, { max: 2000, label: 'Notes' });
  return tx(async db => {
    const job = await lockOpenJob(db, scope, input.job_id);
    const r = await db.run('INSERT INTO field_collaborators (workspace_id, project_id, job_id, name, email, phone, company, kind, notes) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, job.id, name, email || null, phone || null, company, kind, notes]);
    await log(db, scope, job.id, 'collaborator', `Collaborator added: ${name}${company ? ` (${company})` : ''}, ${kind}`);
    await activity(db, scope, 'field.collaborator.added', r.insertId, name);
    return { id: r.insertId, job_id: job.id };
  });
}
export async function removeCollaborator(scope, input) {
  await requireJobsEdit(scope);
  return tx(async db => {
    const c = await db.get('SELECT * FROM field_collaborators WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.collaborator_id, 'Collaborator'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Collaborator not found');
    await lockOpenJob(db, scope, c.job_id);
    await db.run('DELETE FROM field_collaborators WHERE id=?', [c.id]);
    await log(db, scope, c.job_id, 'collaborator', `Collaborator removed: ${c.name}`);
    return { id: c.id, job_id: c.job_id };
  });
}

// Everything the Job page's Team tab shows.
export async function teamForJob(scope, jobId) {
  const [assignments, collaborators, members, groups] = await Promise.all([listAssignments(scope, jobId), listCollaborators(scope, jobId), listMembers(scope), listGroups(scope)]);
  return { assignments, collaborators, members: members.filter(m => m.status === 'active'), groups, role_labels: ROLE_LABELS, kinds: COLLABORATOR_KINDS };
}

// ---------- money gate for view models ----------
export const MONEY_KPIS = new Set(['Repair Price', 'Revenue in', 'Spent', 'Gross profit', 'Balance due', 'Open value', 'Total price', 'Total cost', 'Outstanding A/R', 'Left to collect (contract)', 'Total', 'Labor cost', 'Price', 'Received', 'Outstanding', 'Contract value', 'GP after labor', 'Contract after COs']); // r11-jobs: BUG-017 / BUG-019 // Price/Received/Outstanding: Job page (BUG-010)
// A record for a role without money.view: no amounts, no money lines, an honest note. The same shape over JSON.
export function hideMoney(vm, note = 'Money is hidden for your role (money.view). Ask the workspace owner to change your role on Team.') {
  vm.extra = vm.extra || {};
  vm.extra.money_hidden = true;
  vm.extra.money_note = note;
  const strip = j => { if (j && typeof j === 'object') j.price_cents = null; return j; };
  if (Array.isArray(vm.extra.jobs)) vm.extra.jobs.forEach(strip);
  if (Array.isArray(vm.extra.recent)) vm.extra.recent.forEach(strip);
  const r = vm.extra.record;
  if (r) {
    strip(r.job);
    for (const k of ['bids', 'costs', 'ap', 'ar']) if (Array.isArray(r[k])) r[k] = [];
    r.totals = null;
    if (r.time) { for (const e of r.time.entries || []) { e.cost_cents = null; e.hourly_rate_cents = null; } if (r.time.totals) { r.time.totals.cost_cents = null; r.time.totals.unrated_minutes = null; } }
    for (const l of r.log || []) l.said = maskMoneyText(l.said); // field-permissions-enforce: amounts in Job Log text
    // jn104: the job's estimates/invoices (boards.documentsForJob) keep kind/number/status/dates; amounts and the
    // public share link go (the link opens the priced document signed out).
    for (const d of Array.isArray(r.estimates) ? r.estimates : []) { d.total_cents = null; d.paid_cents = null; d.credited_cents = null; d.balance_cents = null; d.public_path = null; d.title = maskMoneyText(d.title); }
  }
  // field-permissions-enforce: the Timeline (built from the log) and the Time tab's worker rates.
  for (const day of Array.isArray(vm.extra.timeline) ? vm.extra.timeline : []) for (const e of day.entries || []) e.said = maskMoneyText(e.said);
  for (const w of Array.isArray(vm.extra.workers) ? vm.extra.workers : []) w.hourly_rate_cents = null;
  // Money KPIs go; counts stay ("Needs a price" is a count, not an amount).
  if (Array.isArray(vm.kpis)) vm.kpis = vm.kpis.filter(k => !MONEY_KPIS.has(String(k.label)) && !(typeof k.value === 'string' && /^\$/.test(k.value)));
  return vm;
}

// ---- field-permissions-enforce (2026-10-04): one guard for every Jobs write, flags for the views, money scrub ----
// requirePerm is called at the top of each action handler (src/tools/field.js, src/field/documents.js); a refusal is
// a 403 crm error, so perform() turns it into { statusCode: 403, flash } with this message. The mapping above is
// unchanged: owner/admin pass everything, a member/viewer without a field role keeps WORKSPACE_FALLBACK.
export async function requirePerm(scope, permission, what = 'This action') {
  if (!(await can(scope, permission))) fail(403, `${what} needs the "${permission}" permission (${PERMISSION_LABELS[permission] || permission}). Your role does not have it; ask the workspace owner to change your role on Team.`);
}
// guard('money.edit', fn) -> an action handler (body, scope) that checks first.
export const guard = (permission, fn, what) => async (b, s) => { await requirePerm(s, permission, what); return fn(b, s); };
// Prices ride on job create/update: without money.edit a price may not be set or changed. A blank price on a new
// job is the same as none, so the board's create form still works for a role without money.edit.
export async function requirePriceEdit(scope, input, { create = false } = {}) {
  const keys = ['price', 'price_cents'].filter(k => input[k] !== undefined);
  if (!keys.length) return;
  if (create && keys.every(k => input[k] === null || String(input[k]).trim() === '')) { for (const k of keys) delete input[k]; return; }
  await requirePerm(scope, 'money.edit', 'Setting a job price');
}
// Timers: time.edit, or the worker row is this login's own (field_workers.user_id = me), so a crew member can
// clock themself in and out without time.edit. `entry_id` (stop) resolves the worker through the time entry.
export async function requireTimer(scope, input) {
  if (await can(scope, 'time.edit')) return;
  if (!(await can(scope, 'jobs.view'))) fail(403, 'Your role cannot see jobs (jobs.view).');
  const row = input.entry_id !== undefined && input.entry_id !== ''
    ? await one('SELECT w.user_id FROM field_time_entries e JOIN field_workers w ON w.id=e.worker_id WHERE e.id=? AND e.workspace_id=? AND e.project_id=?', [idOf(input.entry_id, 'Timer'), scope.workspaceId, scope.projectId])
    : await one('SELECT user_id FROM field_workers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.worker_id, 'Worker'), scope.workspaceId, scope.projectId]);
  if (!row || row.user_id == null || Number(row.user_id) !== Number(scope.userId)) {
    fail(403, `Starting or stopping someone else's timer needs the "time.edit" permission (${PERMISSION_LABELS['time.edit']}). You can run your own timer once the owner links your login to your worker on Timesheets.`);
  }
}
// { jobs_view, jobs_edit, money_view, money_edit, time_edit, documents_view, documents_edit, admin, me } for the views.
export async function permFlags(scope) {
  const set = await permissionsFor(scope);
  return { ...Object.fromEntries(PERMISSIONS.map(p => [p.replace('.', '_'), set.has(p)])), me: Number(scope.userId) };
}
// Customers, Timesheets, Time report (HTML, JSON, REST/MCP and CSV share the view model): every *_cents value goes
// to null, rate/cost columns leave the tables, money KPIs go. Hours, minutes and counts stay.
export const MONEY_COLUMN = c => /_cents$/.test(c.key) || ['rate', 'cost'].includes(c.key) || /\$/.test(String(c.label || ''));
function nullCents(v, seen = new Set()) {
  if (!v || typeof v !== 'object' || v instanceof Date || seen.has(v)) return;
  seen.add(v);
  if (Array.isArray(v)) { v.forEach(x => nullCents(x, seen)); return; }
  for (const k of Object.keys(v)) { if (/_cents$/.test(k)) v[k] = null; else nullCents(v[k], seen); }
}
export function hideLaborMoney(vm, note = 'Money is hidden for your role (money.view): hours show, rates and labor cost do not. Ask the workspace owner to change your role on Team.') {
  if (!vm || vm.state !== 'ok') return vm;
  nullCents(vm.extra);
  for (const t of vm.tables || []) {
    const drop = (t.columns || []).filter(MONEY_COLUMN).map(c => c.key);
    t.columns = (t.columns || []).filter(c => !drop.includes(c.key));
    for (const r of t.rows || []) for (const k of drop) delete r[k];
  }
  if (Array.isArray(vm.kpis)) vm.kpis = vm.kpis.filter(k => !MONEY_KPIS.has(String(k.label)) && !(typeof k.value === 'string' && /^\$/.test(k.value)));
  for (const n of Array.isArray(vm.extra?.notices) ? vm.extra.notices : []) n.text = maskMoneyText(n.text); // jn105: "Task due: <title>" notices
  vm.extra = { ...(vm.extra || {}), money_hidden: true, money_note: note };
  return vm;
}
// Job Log / Timeline lines carry amounts in their text ("Bid option ...: $1,500.00"); a role without money.view
// sees the line with the amount masked.
export const maskMoneyText = s => String(s ?? '').replace(/\$\s?[\d,]+(?:\.\d+)?/g, '$***');
// ---- end field-permissions-enforce ----

// ---- r13-field (round 13, track 4, migration 137): board visibility by user group (JN #5) ----
// A board (workflow) with rows in field_workflow_groups shows on the Job Board only to members of those groups; owner
// and admin always see every board. No rows = every login with jobs.view sees it. The default workflow cannot be
// restricted (it is the board everyone lands on). This hides the board, its column list and its cards on /field/board;
// it is not a job permission (job access stays assigned-only + jobs.view).
export async function workflowGroups(scope) {
  const rows = await q('SELECT workflow_id, group_id FROM field_workflow_groups WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const out = new Map();
  for (const r of rows) { const k = Number(r.workflow_id); if (!out.has(k)) out.set(k, []); out.get(k).push(Number(r.group_id)); }
  return out;
}
// The workflow ids (of `workflowIds`) this login may see as a board.
export async function visibleBoardIds(scope, workflowIds) {
  const ids = (workflowIds || []).map(Number);
  const user = scope.userId ? await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]) : null;
  if (!scope.userId || user?.role === 'owner' || user?.role === 'admin') return new Set(ids);
  const groups = await workflowGroups(scope);
  if (!groups.size) return new Set(ids);
  const mine = new Set((await q('SELECT m.group_id FROM field_user_group_members m JOIN field_user_groups g ON g.id=m.group_id WHERE g.workspace_id=? AND m.user_id=?', [scope.workspaceId, scope.userId])).map(r => Number(r.group_id)));
  return new Set(ids.filter(id => !groups.has(id) || groups.get(id).some(g => mine.has(g))));
}
// admin. group_ids: the groups that may see the board (empty = everyone).
export async function setWorkflowGroups(scope, input) {
  await requireAdmin(scope);
  const wid = idOf(input.workflow_id, 'Workflow');
  const ids = [...new Set([].concat(input.group_ids ?? []).flatMap(v => String(v).split(',')).map(v => v.trim()).filter(Boolean).map(v => idOf(v, 'Group')))];
  return tx(async db => {
    const w = await db.get('SELECT id, name, is_default FROM field_workflows WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [wid, scope.workspaceId, scope.projectId]);
    if (!w) fail(404, 'Workflow not found');
    if (Number(w.is_default) && ids.length) fail(409, 'The default board is the one everyone lands on; it cannot be limited to groups');
    const groups = ids.length ? await db.all(`SELECT id, name FROM field_user_groups WHERE workspace_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, ...ids]) : [];
    if (groups.length !== ids.length) fail(404, 'Group not found');
    await db.run('DELETE FROM field_workflow_groups WHERE workflow_id=? AND workspace_id=?', [w.id, scope.workspaceId]);
    for (const g of groups) await db.run('INSERT INTO field_workflow_groups (workspace_id, project_id, workflow_id, group_id) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, w.id, g.id]);
    await log(db, scope, null, 'role', groups.length ? `Board "${w.name}" limited to ${groups.map(g => `"${g.name}"`).join(', ')}` : `Board "${w.name}" open to everyone with jobs.view`);
    return { workflow_id: Number(w.id), group_ids: groups.map(g => Number(g.id)) };
  });
}
// ---- end r13-field ----
