// src/field/settings-i.js — lane I (2026-10-30, migration 331): company profile, preferences, member profiles, share defaults,
// roles (standard set, reset, members from the role card, colour), multi-invite, catalog view / bulk / reorder / export /
// archive-all, lead source reassign. Rules live in settings-core.js (pure); this file is the database side.
// Every write checks a team permission first.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { writeLog } from './store.js';
import * as team from './team.js';
import * as catalog from './catalog.js';
import { getProfile, clearProfileCache, seatsUsed } from './workspace-profile.js';
import * as core from './settings-core.js';

const guard = async (scope, perm, what) => team.requirePerm(scope, perm, what);
const pass = (fn) => { try { return fn(); } catch (e) { if (e.crm) fail(e.statusCode || 400, e.message); throw e; } };
const upsertProfile = async (scope, f) => {
  const cols = Object.keys(f);
  await q(`INSERT INTO workspace_profile (workspace_id, ${cols.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')}) ON DUPLICATE KEY UPDATE ${cols.map(c => `${c}=VALUES(${c})`).join(', ')}`, [scope.workspaceId, ...cols.map(c => f[c])]);
  clearProfileCache(scope.workspaceId);
};

// ---------- company profile and preferences ----------
export async function readProfile(scope) {
  const p = await getProfile(scope.workspaceId, { fresh: true });
  const used = await seatsUsed(scope.workspaceId);
  return { ...p, seats: core.seatCheck(p.team_seat_cap, used, 0) };
}
export async function saveCompany(scope, input) {
  await guard(scope, 'admin', 'Changing the company profile');
  const base = await getProfile(scope.workspaceId, { fresh: true });
  const f = pass(() => core.profileFields(input, base));
  await upsertProfile(scope, f);
  return f;
}
export async function savePreferences(scope, input) {
  await guard(scope, 'admin', 'Changing workspace preferences');
  const base = await getProfile(scope.workspaceId, { fresh: true });
  const f = pass(() => core.preferenceFields(input, base));
  if (input.preferences_checkboxes === '1' && f.proposal_rep_signature === 0 && base.proposal_rep_signature == null) f.proposal_rep_signature = null;
  await upsertProfile(scope, f);
  return f;
}

// ---------- own profile (phone, title, bio, photo link) ----------
export async function readUserProfile(scope, userId = scope.userId) {
  return (await one('SELECT phone, job_title, bio, photo_url, signature_name FROM user_profiles WHERE workspace_id=? AND user_id=?', [scope.workspaceId, Number(userId)])) || { phone: null, job_title: null, bio: null, photo_url: null, signature_name: null };
}
export async function saveUserProfile(scope, input) {
  const base = await readUserProfile(scope);
  const f = pass(() => core.userProfileFields(input, base));
  await q('INSERT INTO user_profiles (workspace_id, user_id, phone, job_title, bio, photo_url, signature_name) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE phone=VALUES(phone), job_title=VALUES(job_title), bio=VALUES(bio), photo_url=VALUES(photo_url), signature_name=VALUES(signature_name)',
    [scope.workspaceId, scope.userId, f.phone, f.job_title, f.bio, f.photo_url, f.signature_name]);
  return f;
}

// ---------- share defaults ----------
const emailsOf = (v) => { const x = typeof v === 'string' ? JSON.parse(v || '[]') : v; return Array.isArray(x) ? x : []; };
export async function listShareDefaults(scope) {
  const rows = await q('SELECT trigger_key, emails FROM share_defaults WHERE workspace_id=?', [scope.workspaceId]);
  const by = new Map(rows.map(r => [r.trigger_key, emailsOf(r.emails)]));
  return Object.entries(core.SHARE_TRIGGERS).map(([key, label]) => ({ key, label, emails: by.get(key) || [] }));
}
export async function saveShareDefault(scope, input) {
  await guard(scope, 'admin', 'Changing share defaults');
  const f = pass(() => core.shareDefaultsFields(String(input.trigger || ''), input.emails));
  await q('INSERT INTO share_defaults (workspace_id, trigger_key, emails) VALUES (?,?,?) ON DUPLICATE KEY UPDATE emails=VALUES(emails)', [scope.workspaceId, f.trigger_key, JSON.stringify(f.emails)]);
  return f;
}
// For a sender that wants the default recipients of a trigger (nothing is sent from here).
export async function defaultRecipients(workspaceId, trigger) {
  const r = await one('SELECT emails FROM share_defaults WHERE workspace_id=? AND trigger_key=?', [workspaceId, trigger]);
  return r ? emailsOf(r.emails) : [];
}

// ---------- team: members with profile, invite many, roles ----------
export async function membersWithProfile(scope, filter = {}) {
  const [members, profiles] = await Promise.all([team.listMembers(scope), q('SELECT user_id, phone, job_title FROM user_profiles WHERE workspace_id=?', [scope.workspaceId])]);
  const by = new Map(profiles.map(p => [Number(p.user_id), p]));
  return core.filterMembers(members.map(m => ({ ...m, phone: by.get(m.id)?.phone || '', job_title: by.get(m.id)?.job_title || '' })), filter);
}
// Several emails, one workspace role and one field role. Each gets its own one-time link; nothing is sent.
export async function inviteMany(scope, input) {
  await guard(scope, 'admin', 'Inviting people');
  const { good, bad } = pass(() => core.parseEmails(input.emails));
  if (!good.length) fail(400, bad.length ? `Not an email address: ${bad.join(', ')}` : 'Enter at least one email address');
  const p = await getProfile(scope.workspaceId, { fresh: true });
  const seats = core.seatCheck(p.team_seat_cap, await seatsUsed(scope.workspaceId), good.length);
  if (!seats.ok) fail(409, `That would be ${seats.used + good.length} seats; the cap is ${seats.cap}. Raise the seat cap on Settings > Company first.`);
  const made = []; const refused = bad.map(e => ({ email: e, error: 'Not an email address' }));
  for (const email of good) {
    try { made.push(await team.inviteMember(scope, { ...input, email, name: '', __skipSeatCheck: true })); } catch (e) { if (!e.crm) throw e; refused.push({ email, error: e.message }); }
  }
  return { invited: made, refused };
}
export async function seedStandardRoles(scope) {
  await guard(scope, 'admin', 'Adding standard roles');
  return tx(async db => {
    const added = [];
    const existing = await db.all('SELECT name FROM field_roles WHERE workspace_id=?', [scope.workspaceId]);
    const have = new Set(existing.map((row) => core.canonicalRoleName(row.name)));
    for (const r of core.STANDARD_ROLES) {
      if (have.has(core.canonicalRoleName(r.name))) continue;
      await db.run('INSERT INTO field_roles (workspace_id, name, permissions, color, description) VALUES (?,?,?,?,?)', [scope.workspaceId, r.name, JSON.stringify(r.permissions), r.color, r.description]);
      added.push(r.name);
    }
    if (added.length) await writeLog(db, scope, null, 'role', `Standard roles added: ${added.join(', ')}`, { source: 'app' });
    return { added };
  });
}
export async function roleDetails(scope) {
  const rows = await q('SELECT id, color, description FROM field_roles WHERE workspace_id=?', [scope.workspaceId]);
  const members = await q('SELECT ur.role_id, u.id, u.name, u.email FROM field_user_roles ur JOIN users u ON u.id=ur.user_id WHERE ur.workspace_id=? ORDER BY u.name, u.id', [scope.workspaceId]);
  return new Map(rows.map(r => [Number(r.id), { color: r.color, description: r.description, people: members.filter(m => Number(m.role_id) === Number(r.id)).map(m => ({ id: m.id, name: m.name || m.email })) }]));
}
export async function saveRoleLook(scope, input) {
  await guard(scope, 'admin', 'Changing a role');
  const look = pass(() => core.roleLook(input));
  const r = await q('UPDATE field_roles SET color=?, description=? WHERE id=? AND workspace_id=?', [look.color, look.description, idOf(input.role_id, 'Role'), scope.workspaceId]);
  if (!r.affectedRows) fail(404, 'Role not found');
  return look;
}
// One toggle for a whole group, applied to a role's stored permissions.
export async function setRoleGroup(scope, input) {
  await guard(scope, 'admin', 'Changing a role');
  const role = (await team.listRoles(scope)).find(r => r.id === Number(input.role_id));
  if (!role) fail(404, 'Role not found');
  const next = pass(() => core.toggleGroup(role.permissions, String(input.group || ''), ['1', 'on', 'true', true].includes(input.on)));
  return team.updateRole(scope, { role_id: role.id, permissions: next });
}
export async function resetRole(scope, input) {
  await guard(scope, 'admin', 'Resetting a role');
  const role = (await team.listRoles(scope)).find(r => r.id === Number(input.role_id));
  if (!role) fail(404, 'Role not found');
  const preset = core.presetFor(role.name, team.DEFAULT_ROLES);
  if (!preset) fail(409, `"${role.name}" is a role you made; there is no default to go back to. Standard and built-in roles can be reset.`);
  return team.updateRole(scope, { role_id: role.id, permissions: preset });
}
// The role card's member list: exactly these people hold the role afterwards. Others keep whatever role they have.
export async function setRoleMembers(scope, input) {
  await guard(scope, 'admin', 'Assigning a role');
  const role = (await team.listRoles(scope)).find(r => r.id === Number(input.role_id));
  if (!role) fail(404, 'Role not found');
  const want = new Set([].concat(input.user_ids ?? []).flatMap(v => String(v).split(',')).map(Number).filter(n => Number.isSafeInteger(n) && n > 0));
  const had = new Set((await q('SELECT user_id FROM field_user_roles WHERE workspace_id=? AND role_id=?', [scope.workspaceId, role.id])).map(r => Number(r.user_id)));
  let added = 0; let removed = 0;
  for (const id of want) if (!had.has(id)) { await team.setUserRole(scope, { user_id: id, role_id: role.id }); added++; }
  for (const id of had) if (!want.has(id)) { await team.setUserRole(scope, { user_id: id, role_id: '' }); removed++; }
  return { role_id: role.id, added, removed };
}

// ---------- catalog ----------
export async function readColumns(scope) {
  const r = await one('SELECT columns FROM catalog_view_prefs WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
  return core.normalizeColumns(r?.columns ?? null);
}
export async function saveColumns(scope, input) {
  const cols = input.reset ? [...core.DEFAULT_CATALOG_COLUMNS] : core.normalizeColumns([].concat(input.columns ?? []));
  await q('INSERT INTO catalog_view_prefs (workspace_id, user_id, columns) VALUES (?,?,?) ON DUPLICATE KEY UPDATE columns=VALUES(columns)', [scope.workspaceId, scope.userId, JSON.stringify(cols)]);
  return { columns: cols };
}
export async function catalogView(scope, query = {}) {
  const sort = core.CATALOG_SORTS[query.sort] ? query.sort : 'name_asc';
  const [all, columns] = await Promise.all([catalog.listCatalog(scope, { active: 'all' }), readColumns(scope)]);
  const items = await catalog.listCatalog(scope, { type: query.show || '', active: query.archived === '1' ? '0' : '1', search: query.q || '', sort, supplier: query.supplier || '' });
  return { sort, sorts: core.CATALOG_SORTS, columns, all_columns: core.CATALOG_COLUMNS, stats: core.catalogStats(all), items, supplier: query.supplier || '' };
}
export async function bulkCatalog(scope, input) {
  const ids = [...new Set([].concat(input.ids ?? input.item_id ?? []).flatMap(v => String(v).split(',')).map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
  if (!ids.length) fail(400, 'Tick at least one item');
  if (ids.length > 500) fail(400, 'Change at most 500 items at a time');
  const what = String(input.bulk || '');
  if (!core.BULK_ACTIONS.includes(what)) fail(400, `Bulk action must be one of: ${core.BULK_ACTIONS.join(', ')}`);
  let n = 0;
  for (const id of ids) {
    if (what === 'archive' || what === 'restore') { await catalog.archiveCatalogItem(scope, { id, restore: what === 'restore' }); n++; continue; }
    const row = await catalog.readCatalogItem(scope, id);
    await catalog.upsertCatalogItem(scope, { id, revision: row.revision, [what]: input.value ?? '' });
    n++;
  }
  return { changed: n, bulk: what };
}
export async function reorderCatalog(scope, input) {
  const pos = core.orderPositions([].concat(input.order ?? input.ids ?? []).flatMap(v => String(v).split(',')));
  if (!pos.length) fail(400, 'Nothing to reorder');
  await tx(async db => { for (const p of pos) await db.run('UPDATE field_catalog SET sort_order=? WHERE id=? AND workspace_id=? AND project_id=?', [p.sort_order, p.id, scope.workspaceId, scope.projectId]); });
  return { ordered: pos.length };
}
// Nothing is deleted: every live item is archived and can be restored one at a time or in bulk.
export async function archiveAll(scope, input) {
  if (String(input.confirm || '').trim() !== 'Archive all') fail(400, 'Type Archive all to confirm');
  const live = await catalog.listCatalog(scope, { active: '1' });
  for (const i of live) await catalog.archiveCatalogItem(scope, { id: i.id });
  return { archived: live.length };
}
export async function exportCsv(scope) {
  return core.catalogCsv(await catalog.listCatalog(scope, { active: 'all' }));
}

// ---------- lead sources: retire one and move what used it ----------
export async function reassignLeadSource(scope, input) {
  await guard(scope, 'jobs.edit', 'Changing lead sources');
  const from = await one('SELECT * FROM crm_lead_sources WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.source_id, 'Lead source'), scope.workspaceId, scope.projectId]);
  if (!from) fail(404, 'Lead source not found');
  const to = await one('SELECT * FROM crm_lead_sources WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.to_source_id, 'New lead source'), scope.workspaceId, scope.projectId]);
  if (!to) fail(404, 'Pick the lead source that takes over');
  if (to.id === from.id) fail(400, 'Pick a different lead source');
  return tx(async db => {
    const c = await db.run('UPDATE crm_contacts SET source=? WHERE workspace_id=? AND project_id=? AND source=?', [to.name, scope.workspaceId, scope.projectId, from.name]);
    const j = await db.run('UPDATE field_jobs SET lead_source=? WHERE workspace_id=? AND project_id=? AND lead_source=?', [to.name, scope.workspaceId, scope.projectId, from.name]);
    await db.run('UPDATE crm_lead_sources SET archived_at=NOW() WHERE id=? AND workspace_id=?', [from.id, scope.workspaceId]);
    await activity(db, scope, 'lead_source.reassigned', from.id, `${from.name} -> ${to.name}`);
    return { from: from.name, to: to.name, contacts: c.affectedRows, jobs: j.affectedRows };
  });
}
