// src/memberships/groups-core.js - group membership, private channel access, points and levels, with the workflow events each change raises.
// Shared by the staff screens, the member portal and the workflow actions. Every function takes a transaction handle `db` so the change and
// its event commit together (src/crm/events.js). Nothing here sends a message; notices are rows in mem_notifications.
import { activity } from '../crm/store.js';
import { emitEvent } from '../crm/events.js';
import { LEVEL_POINTS, levelFor, bad } from './util.js';
import { config } from '../config.js';

// access.js registers grantOffer here, so level unlock rules can grant an offer without this file importing access.js (a cycle).
export const hooks = { grantOffer: null };

export async function contactOfMember(db, scope, memberId) {
  const m = await db.get('SELECT contact_id FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [memberId, scope.workspaceId, scope.projectId]);
  return m?.contact_id ?? null;
}
export async function groupOf(db, scope, groupId, label = 'Group') {
  const g = await db.get('SELECT * FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=?', [groupId, scope.workspaceId, scope.projectId]);
  if (!g) bad(`${label} not found`, 404);
  return g;
}
async function notifyMember(db, scope, memberId, title, body, href) {
  await db.run('INSERT INTO mem_notifications (workspace_id, project_id, member_id, title, body, href) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, memberId, title.slice(0, 160), body ? String(body).slice(0, 600) : null, href ? String(href).slice(0, 200) : null]);
}

// ---------- group membership ----------
export async function joinGroup(db, scope, memberId, groupId, { role = 'member', source = 'staff' } = {}) {
  const g = await groupOf(db, scope, groupId);
  if (g.status !== 'active') bad('That group is archived', 409);
  const have = await db.get('SELECT id, status FROM mem_group_members WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=?', [g.id, memberId, scope.workspaceId, scope.projectId]);
  if (have?.status === 'active') return { joined: false, group_id: Number(g.id) };
  if (have) await db.run("UPDATE mem_group_members SET status='active', role=?, joined_at=NOW(3) WHERE id=? AND workspace_id=?", [role, have.id, scope.workspaceId]);
  else {
    try { await db.run('INSERT INTO mem_group_members (workspace_id, project_id, group_id, member_id, role) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, g.id, memberId, role]); }
    catch (e) { if (e.errno === 1062) return { joined: false, group_id: Number(g.id) }; throw e; }
  }
  const contactId = await contactOfMember(db, scope, memberId);
  await activity(db, scope, 'membership.group_joined', g.id, `${g.title} (${source})`);
  await notifyMember(db, scope, memberId, `You joined ${g.title}`, '', `/group/${g.id}`);
  if (contactId != null) await emitEvent(db, scope, 'group_access_granted', contactId, { group_id: Number(g.id), member_id: Number(memberId), source });
  await applyUnlocks(db, scope, g.id, memberId, 1);
  return { joined: true, group_id: Number(g.id) };
}
export async function leaveGroup(db, scope, memberId, groupId, { source = 'staff' } = {}) {
  const g = await groupOf(db, scope, groupId);
  const r = await db.run("UPDATE mem_group_members SET status='revoked' WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active'", [g.id, memberId, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) return { left: false, group_id: Number(g.id) };
  const contactId = await contactOfMember(db, scope, memberId);
  await activity(db, scope, 'membership.group_revoked', g.id, `${g.title} (${source})`);
  if (contactId != null) await emitEvent(db, scope, 'group_access_revoked', contactId, { group_id: Number(g.id), member_id: Number(memberId), source });
  return { left: true, group_id: Number(g.id) };
}
export const isGroupMember = async (db, scope, memberId, groupId) => !!(await db.get("SELECT 1 AS x FROM mem_group_members WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active'", [groupId, memberId, scope.workspaceId, scope.projectId]));

// ---------- private channels ----------
export async function channelOf(db, scope, channelId) {
  const c = await db.get('SELECT * FROM mem_channels WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [channelId, scope.workspaceId, scope.projectId]);
  if (!c) bad('Channel not found', 404);
  return c;
}
export async function grantChannel(db, scope, memberId, channelId, { source = 'staff' } = {}) {
  const ch = await channelOf(db, scope, channelId);
  if (!ch.private) bad('That channel is open to the whole group', 409);
  if (!(await isGroupMember(db, scope, memberId, ch.group_id))) await joinGroup(db, scope, memberId, ch.group_id, { source });
  const have = await db.get('SELECT id, status FROM mem_channel_members WHERE channel_id=? AND member_id=? AND workspace_id=? AND project_id=?', [ch.id, memberId, scope.workspaceId, scope.projectId]);
  if (have?.status === 'active') return { granted: false, channel_id: Number(ch.id) };
  if (have) await db.run("UPDATE mem_channel_members SET status='active', granted_at=NOW(3) WHERE id=? AND workspace_id=?", [have.id, scope.workspaceId]);
  else {
    try { await db.run('INSERT INTO mem_channel_members (workspace_id, project_id, channel_id, group_id, member_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, ch.id, ch.group_id, memberId]); }
    catch (e) { if (e.errno === 1062) return { granted: false, channel_id: Number(ch.id) }; throw e; }
  }
  const contactId = await contactOfMember(db, scope, memberId);
  await activity(db, scope, 'membership.channel_granted', ch.id, ch.name);
  await notifyMember(db, scope, memberId, `You were added to #${ch.name}`, '', `/group/${ch.group_id}`);
  if (contactId != null) await emitEvent(db, scope, 'private_channel_access_granted', contactId, { group_id: Number(ch.group_id), channel_id: Number(ch.id), member_id: Number(memberId), source });
  return { granted: true, channel_id: Number(ch.id) };
}
export async function revokeChannel(db, scope, memberId, channelId, { source = 'staff' } = {}) {
  const ch = await channelOf(db, scope, channelId);
  const r = await db.run("UPDATE mem_channel_members SET status='revoked' WHERE channel_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active'", [ch.id, memberId, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) return { revoked: false, channel_id: Number(ch.id) };
  const contactId = await contactOfMember(db, scope, memberId);
  await activity(db, scope, 'membership.channel_revoked', ch.id, ch.name);
  if (contactId != null) await emitEvent(db, scope, 'private_channel_access_revoked', contactId, { group_id: Number(ch.group_id), channel_id: Number(ch.id), member_id: Number(memberId), source });
  return { revoked: true, channel_id: Number(ch.id) };
}

// ---------- points, levels, unlock rules ----------
// GHL-224 (Batch C): what one unlock rule asks before it grants. Pure. 'level' is the original rule; 'all' grants on
// joining; 'days' grants once the member has been in the group that many days; 'buy' never auto-grants (the group
// page shows that offer's Buy button instead, and the purchase grants it).
export function unlockDue(rule, { level = 1, joinedAt = null } = {}, now = new Date()) {
  const kind = rule?.kind || 'level';
  if (kind === 'all') return true;
  if (kind === 'buy') return false;
  if (kind === 'days') {
    if (!joinedAt) return false;
    return new Date(now).getTime() - new Date(joinedAt).getTime() >= Math.max(0, Number(rule.days || 0)) * 86400000;
  }
  return Number(rule?.min_level ?? 1) <= Number(level);
}
// "Members of this group get this offer" from a level on. Running it again is harmless: grantOffer does nothing for an offer already active.
export async function applyUnlocks(db, scope, groupId, memberId, level) {
  if (!hooks.grantOffer) return 0;
  if (!config.crm.membershipUnlockKinds) {
    const rules = await db.all('SELECT offer_id FROM mem_unlock_rules WHERE group_id=? AND workspace_id=? AND project_id=? AND min_level<=?', [groupId, scope.workspaceId, scope.projectId, level]);
    let n = 0;
    for (const r of rules) { const out = await hooks.grantOffer(db, scope, memberId, r.offer_id, { source: 'unlock' }); if (out?.granted) n++; }
    return n;
  }
  const rules = await db.all('SELECT * FROM mem_unlock_rules WHERE group_id=? AND workspace_id=? AND project_id=?', [groupId, scope.workspaceId, scope.projectId]);
  if (!rules.length) return 0;
  const gm = await db.get('SELECT joined_at FROM mem_group_members WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=?', [groupId, memberId, scope.workspaceId, scope.projectId]);
  let n = 0;
  for (const r of rules) {
    if (!unlockDue(r, { level, joinedAt: gm?.joined_at ?? null })) continue;
    const out = await hooks.grantOffer(db, scope, memberId, r.offer_id, { source: 'unlock' });
    if (out?.granted) n++;
  }
  return n;
}
// A ledger row keyed by (group, member, reason, ref): a second attempt for the same like or post adds nothing.
export async function awardPoints(db, scope, { groupId, memberId, points, reason, refKind = '', refId = 0 }) {
  if (!points) return { added: false };
  const ins = await db.run('INSERT IGNORE INTO mem_points (workspace_id, project_id, group_id, member_id, points, reason, ref_kind, ref_id) VALUES (?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, groupId, memberId, points, reason, refKind, refId]);
  if (!ins.affectedRows) return { added: false };
  const gm = await db.get("SELECT id, points, level FROM mem_group_members WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active' FOR UPDATE", [groupId, memberId, scope.workspaceId, scope.projectId]);
  if (!gm) return { added: true, level: null };
  const total = Math.max(0, Number(gm.points) + points);
  const level = levelFor(total);
  await db.run('UPDATE mem_group_members SET points=?, level=? WHERE id=? AND workspace_id=?', [total, level, gm.id, scope.workspaceId]);
  if (level !== Number(gm.level)) {
    const contactId = await contactOfMember(db, scope, memberId);
    if (level > Number(gm.level)) await notifyMember(db, scope, memberId, `You reached level ${level}`, `${total} points`, `/group/${groupId}`);
    if (contactId != null) await emitEvent(db, scope, 'leaderboard_level_changed', contactId, { group_id: Number(groupId), member_id: Number(memberId), level, from_level: Number(gm.level), points: total });
    if (level > Number(gm.level)) await applyUnlocks(db, scope, groupId, memberId, level);
  }
  return { added: true, level, points: total };
}
export const nextLevelAt = (level) => LEVEL_POINTS[level] ?? null;
