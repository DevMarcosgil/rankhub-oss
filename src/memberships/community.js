// src/memberships/community.js - community groups, channels, posts, comments, likes, reports, moderation and the leaderboard
// (GHL parity wave 2, lane 10, migration 286). Staff manage groups from the CRM screen; members use them from the portal.
//
// Who may do what:
//   staff            everything in their own project (the route layer already requires a signed-in user with write access)
//   moderator        a member whose group role is 'moderator': approve held posts, hide or restore posts and comments, handle reports in that group
//   member           read the channels they can see, post, comment, like and report. A private channel is visible only to members granted it.
// Every query names workspace_id and project_id from the scope. Post and comment text is plain text: the pages print it with <%= %>, so no
// markup, script or link survives. Points: posts, comments and likes received earn points once each (groups-core awardPoints).
import { q, one } from '../db.js';
import { tx, activity } from '../crm/store.js';
import { emitEvent } from '../crm/events.js';
import { joinGroup, leaveGroup, grantChannel, revokeChannel, awardPoints, groupOf, channelOf } from './groups-core.js';
import { readMember, notify } from './members.js';
import { ensureCheckoutToken } from './access.js';
import { config } from '../config.js';
import { bad, clip, idOf, optId, flag, enumOf, colorOf, httpsUrl, optInt, POINTS, LEVEL_POINTS, LIVE_GRANT } from './util.js';
import { findTagTokens, firstUrl, videoEmbed, hashName, nameKey, splitByTags, parseTabLabels, sanitizeCss, scopeCss, previewFromHtml } from './post-text.js';
import { safeFetch } from '../util/safe-fetch.js';
import { makeZoom, zoomConfigured } from '../integrations/zoom.js';

const own = (scope) => [scope.workspaceId, scope.projectId];
export const ACCESS = ['open', 'invite', 'paid'];
// D-A4-124 (Batch C): the group themes the member page knows how to paint.
export const GROUP_THEMES = ['classic', 'dark', 'minimal'];
// W8.2 D-A4-103: a 'request' group takes a request with answers to its questions; staff approve or reject each one. Off unless CRM_COMMUNITY_JOIN_REQUESTS=1.
export const joinRequestsOn = () => config.crm?.communityJoinRequests === true;
export const QUESTIONS_MAX = 5, QUESTION_MAX = 200, ANSWER_MAX = 500;
export function questionsOf(v) {
  const list = (Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\r?\n/) : []).map((x) => String(x ?? '').trim()).filter(Boolean);
  if (list.length > QUESTIONS_MAX) bad(`Use at most ${QUESTIONS_MAX} questions`, 400);
  if (list.some((x) => x.length > QUESTION_MAX)) bad(`Each question is at most ${QUESTION_MAX} characters`, 400);
  return list;
}
// Rows keep their columns as before: the join_questions column is not shown when the flag is off.
const withoutQuestions = ({ join_questions: _ignored, ...rest }) => rest;
export const POSTS_PER_DAY = 20;     // per member, across a project: a cap so posting for points cannot be farmed
export const COMMENTS_PER_DAY = 60;
// W8.2 (D-A4-128, D-A4-132, D-A4-133): channel emoji, announcement channels and moving a post. Off unless CRM_COMMUNITY_CHANNEL_TOOLS=1.
export const channelTools = () => config.crm?.communityChannelTools === true;
const TOOLS_OFF = 'Channel tools are off (CRM_COMMUNITY_CHANNEL_TOOLS is not set to 1)';
// One emoji, read per grapheme: joiners, skin tones and variation selectors are part of it; text, markup and two emoji are refused.
const ICON_SHAPE = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Emoji_Component})+$/u;
export function iconOf(v) {
  const s = v == null ? '' : String(v).trim();
  if (!s) return null;
  const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)].length;
  if (Buffer.byteLength(s, 'utf8') > 32 || graphemes !== 1 || !ICON_SHAPE.test(s)) bad('Icon must be one emoji', 400);
  return s;
}

// ---------- staff: groups and channels ----------
export async function saveGroup(scope, input = {}) {
  return tx(async (db) => {
    // A group already set to 'request' keeps that restriction when the flag is later turned off (saving it again cannot open it).
    const had = input.id ? await groupOf(db, scope, idOf(input.id, 'Group')) : null;
    const keepsRequest = had?.access === 'request';
    const access = enumOf(input.access, joinRequestsOn() || keepsRequest ? [...ACCESS, 'request'] : ACCESS, 'Access', keepsRequest ? 'request' : 'open');
    const offerId = optId(input.offer_id, 'Offer');
    if (offerId && !(await db.get('SELECT 1 AS x FROM mem_offers WHERE id=? AND workspace_id=? AND project_id=?', [offerId, ...own(scope)]))) bad('Offer not found', 404);
    if (access === 'paid' && !offerId) bad('A paid group needs the offer that opens it', 400);
    const row = {
      title: clip(input.title, 160, 'Title', { min: 1 }), description: clip(input.description, 2000, 'Description') || null, accent: colorOf(input.accent),
      banner_url: httpsUrl(input.banner_url, 'Banner link'), hold_posts: flag(input.hold_posts),
    };
    const jq = joinRequestsOn() && input.join_questions !== undefined ? JSON.stringify(questionsOf(input.join_questions)) : null;
    // D-A4-124 (Batch C, flag on only): the group's theme, pinned flag, renamed tab labels and sanitised custom CSS.
    // The CSS is stored already sanitised (post-text.js); anything outside the allow-list never reaches the page.
    const style = config.crm.communityGroupStyle ? {
      theme: input.theme === undefined ? undefined : (String(input.theme || '').trim() ? enumOf(input.theme, GROUP_THEMES, 'Theme') : null),
      pinned: input.pinned === undefined ? undefined : flag(input.pinned),
      tab_labels: input.tab_labels === undefined ? undefined : JSON.stringify(parseTabLabels(input.tab_labels) || {}),
      custom_css: input.custom_css === undefined ? undefined : (sanitizeCss(input.custom_css) || null),
    } : null;
    // D-A4-136 (Batch C, flag on only): the group's owner member (a member of this project) and the profile switch.
    const ownerBits = config.crm.communityGroupOwner ? {
      owner_member_id: input.owner_member_id === undefined ? undefined : optId(input.owner_member_id, 'Group owner'),
      profile_required: input.profile_required === undefined ? undefined : flag(input.profile_required),
    } : null;
    if (ownerBits?.owner_member_id) {
      const m = await db.get('SELECT id FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [ownerBits.owner_member_id, ...own(scope)]);
      if (!m) bad('Group owner not found', 404);
    }
    const extraSets = (bits) => Object.entries(bits || {}).filter(([, v]) => v !== undefined);
    if (input.id) {
      const g = await groupOf(db, scope, idOf(input.id, 'Group'));
      await db.run('UPDATE mem_groups SET title=?, description=?, access=?, offer_id=?, accent=?, banner_url=?, hold_posts=?, join_questions=COALESCE(?, join_questions) WHERE id=? AND workspace_id=? AND project_id=?',
        [row.title, row.description, access, offerId, row.accent, row.banner_url, row.hold_posts, jq, g.id, ...own(scope)]);
      for (const bits of [style, ownerBits]) {
        const sets = extraSets(bits);
        if (sets.length) await db.run(`UPDATE mem_groups SET ${sets.map(([k]) => `${k}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...sets.map(([, v]) => v), g.id, ...own(scope)]);
      }
      return { id: Number(g.id) };
    }
    const r = await db.run('INSERT INTO mem_groups (workspace_id, project_id, title, description, access, offer_id, accent, banner_url, hold_posts, created_by, join_questions) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [...own(scope), row.title, row.description, access, offerId, row.accent, row.banner_url, row.hold_posts, scope.userId ?? null, jq]);
    for (const bits of [style, ownerBits]) {
      const sets = extraSets(bits);
      if (sets.length) await db.run(`UPDATE mem_groups SET ${sets.map(([k]) => `${k}=?`).join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...sets.map(([, v]) => v), r.insertId, ...own(scope)]);
    }
    await db.run('INSERT INTO mem_channels (workspace_id, project_id, group_id, name, position) VALUES (?,?,?,?,1)', [...own(scope), r.insertId, 'General']);
    if (access === 'paid' && offerId) await db.run('INSERT IGNORE INTO mem_offer_groups (workspace_id, project_id, offer_id, group_id) VALUES (?,?,?,?)', [...own(scope), offerId, r.insertId]);
    return { id: Number(r.insertId) };
  });
}
export async function setGroupStatus(scope, input = {}) {
  const status = enumOf(input.status, ['active', 'archived'], 'Status');
  const r = await q('UPDATE mem_groups SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.group_id, 'Group'), ...own(scope)]);
  if (!r.affectedRows) bad('Group not found', 404);
  return { status };
}
export async function saveChannel(scope, input = {}) {
  return tx(async (db) => {
    const g = await groupOf(db, scope, idOf(input.group_id, 'Group'));
    const name = clip(input.name, 80, 'Name', { min: 1 });
    const priv = flag(input.private);
    const tools = input.icon !== undefined || input.announcement !== undefined;
    if (tools && !channelTools()) bad(TOOLS_OFF, 409);
    const icon = input.icon === undefined ? undefined : iconOf(input.icon);
    const announcement = input.announcement === undefined ? undefined : flag(input.announcement);
    if (input.id) {
      const c = await channelOf(db, scope, idOf(input.id, 'Channel'));
      if (Number(c.group_id) !== Number(g.id)) bad('Channel not found', 404);
      const sets = ['name=?', 'private=?']; const vals = [name, priv];
      if (icon !== undefined) { sets.push('icon=?'); vals.push(icon); }
      if (announcement !== undefined) { sets.push('announcement=?'); vals.push(announcement); }
      await db.run(`UPDATE mem_channels SET ${sets.join(', ')} WHERE id=? AND workspace_id=? AND project_id=?`, [...vals, c.id, ...own(scope)]);
      // D-A4-128 (Batch C, rides the channel-tools flag): converting a channel. Open -> private keeps access for
      // every current group member (private_members=none opts out: nobody new is granted). Private -> public
      // clears every per-member grant.
      if (channelTools() && Number(c.private) !== priv) {
        if (priv === 1 && String(input.private_members || 'all') !== 'none') {
          const ms = await db.all("SELECT member_id FROM mem_group_members WHERE group_id=? AND workspace_id=? AND project_id=? AND status='active'", [g.id, ...own(scope)]);
          for (const m of ms) await grantChannel(db, scope, m.member_id, c.id, { source: 'conversion' });
        }
        if (priv === 0) await db.run("UPDATE mem_channel_members SET status='revoked' WHERE channel_id=? AND workspace_id=? AND project_id=? AND status='active'", [c.id, ...own(scope)]);
      }
      return { id: Number(c.id) };
    }
    const pos = await db.get('SELECT COALESCE(MAX(position),0)+1 AS p FROM mem_channels WHERE group_id=? AND workspace_id=? AND project_id=?', [g.id, ...own(scope)]);
    const r = await db.run('INSERT INTO mem_channels (workspace_id, project_id, group_id, name, private, position, icon, announcement) VALUES (?,?,?,?,?,?,?,?)', [...own(scope), g.id, name, priv, pos.p, icon ?? null, announcement ?? 0]);
    return { id: Number(r.insertId) };
  });
}
export async function archiveChannel(scope, input = {}) {
  const r = await q('UPDATE mem_channels SET archived_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.channel_id, 'Channel'), ...own(scope)]);
  if (!r.affectedRows) bad('Channel not found', 404);
  return { archived: true };
}
export async function listGroups(scope) {
  const rows = await q(`SELECT g.*, (SELECT COUNT(*) FROM mem_group_members m WHERE m.group_id=g.id AND m.workspace_id=g.workspace_id AND m.status='active') AS members,
      (SELECT COUNT(*) FROM mem_posts p WHERE p.group_id=g.id AND p.workspace_id=g.workspace_id AND p.status='visible') AS posts,
      (SELECT COUNT(*) FROM mem_reports r WHERE r.group_id=g.id AND r.workspace_id=g.workspace_id AND r.status='open') AS open_reports,
      (SELECT COUNT(*) FROM mem_posts p WHERE p.group_id=g.id AND p.workspace_id=g.workspace_id AND p.status='pending') AS pending
    FROM mem_groups g WHERE g.workspace_id=? AND g.project_id=? ORDER BY ${config.crm.communityGroupStyle ? 'g.pinned DESC, ' : ''}g.id DESC`, own(scope));
  return rows.map((g) => withoutQuestions({ ...g, id: Number(g.id), members: Number(g.members), posts: Number(g.posts), open_reports: Number(g.open_reports), pending: Number(g.pending) }));
}
export async function readGroupAdmin(scope, id) {
  const g = await one('SELECT * FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Group'), ...own(scope)]);
  if (!g) bad('Group not found', 404);
  const channels = await q(`SELECT c.*, (SELECT COUNT(*) FROM mem_channel_members x WHERE x.channel_id=c.id AND x.workspace_id=c.workspace_id AND x.status='active') AS granted
    FROM mem_channels c WHERE c.group_id=? AND c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL ORDER BY c.position, c.id`, [g.id, ...own(scope)]);
  const members = await q(`SELECT gm.member_id, gm.role, gm.status, gm.points, gm.level, gm.joined_at, m.display_name, m.email FROM mem_group_members gm JOIN mem_members m ON m.id=gm.member_id AND m.workspace_id=gm.workspace_id
    WHERE gm.group_id=? AND gm.workspace_id=? AND gm.project_id=? ORDER BY gm.points DESC, gm.id LIMIT 300`, [g.id, ...own(scope)]);
  const unlocks = await q('SELECT u.id, u.offer_id, u.min_level, u.kind, u.days, o.title FROM mem_unlock_rules u JOIN mem_offers o ON o.id=u.offer_id AND o.workspace_id=u.workspace_id WHERE u.group_id=? AND u.workspace_id=? AND u.project_id=?', [g.id, ...own(scope)]);
  const joinRequests = joinRequestsOn() ? await q(`SELECT r.id, r.answers, r.created_at, m.display_name, m.email FROM mem_join_requests r JOIN mem_members m ON m.id=r.member_id AND m.workspace_id=r.workspace_id
    WHERE r.group_id=? AND r.workspace_id=? AND r.project_id=? AND r.status='pending' ORDER BY r.id LIMIT 100`, [g.id, ...own(scope)]) : null;
  const recent = await q(`SELECT p.id, p.title, LEFT(p.body, 90) AS excerpt, p.channel_id, c.name AS channel FROM mem_posts p JOIN mem_channels c ON c.id=p.channel_id AND c.workspace_id=p.workspace_id
    WHERE p.group_id=? AND p.workspace_id=? AND p.project_id=? AND p.status='visible' ORDER BY p.id DESC LIMIT 20`, [g.id, ...own(scope)]);
  const reports = await q(`SELECT r.id, r.target_kind, r.target_id, r.reason, r.created_at, m.display_name AS reporter FROM mem_reports r JOIN mem_members m ON m.id=r.reporter_member_id AND m.workspace_id=r.workspace_id
    WHERE r.group_id=? AND r.workspace_id=? AND r.project_id=? AND r.status='open' ORDER BY r.id DESC LIMIT 100`, [g.id, ...own(scope)]);
  const pending = await q(`SELECT p.id, p.title, p.body, p.created_at, m.display_name AS author FROM mem_posts p LEFT JOIN mem_members m ON m.id=p.member_id AND m.workspace_id=p.workspace_id
    WHERE p.group_id=? AND p.workspace_id=? AND p.project_id=? AND p.status='pending' ORDER BY p.id LIMIT 100`, [g.id, ...own(scope)]);
  return { group: withoutQuestions({ ...g, id: Number(g.id) }), channels, members, unlocks, reports, pending, recent: recent.map((p) => ({ ...p, id: Number(p.id), channel_id: Number(p.channel_id) })), channelTools: channelTools(),
    ...(joinRequests ? { joinRequests: joinRequests.map((r) => ({ id: Number(r.id), display_name: r.display_name, email: r.email, created_at: r.created_at, answers: answersOf(r.answers) })), joinQuestions: parseList(g.join_questions) } : {}) };
}
export async function addMemberToGroup(scope, input = {}) {
  return tx(async (db) => {
    const m = await readMember(scope, input.member_id, db);
    const role = enumOf(input.role, ['member', 'moderator'], 'Role', 'member');
    const out = await joinGroup(db, scope, m.id, idOf(input.group_id, 'Group'), { role, source: 'staff' });
    if (!out.joined && role) await db.run('UPDATE mem_group_members SET role=? WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=?', [role, input.group_id, m.id, ...own(scope)]);
    return out;
  });
}
export const removeMemberFromGroup = (scope, input = {}) => tx(async (db) => leaveGroup(db, scope, (await readMember(scope, input.member_id, db)).id, idOf(input.group_id, 'Group')));
export const grantChannelByStaff = (scope, input = {}) => tx(async (db) => grantChannel(db, scope, (await readMember(scope, input.member_id, db)).id, idOf(input.channel_id, 'Channel')));
export const revokeChannelByStaff = (scope, input = {}) => tx(async (db) => revokeChannel(db, scope, (await readMember(scope, input.member_id, db)).id, idOf(input.channel_id, 'Channel')));
export async function saveUnlockRule(scope, input = {}) {
  return tx(async (db) => {
    const g = await groupOf(db, scope, idOf(input.group_id, 'Group'));
    if (!(await db.get('SELECT 1 AS x FROM mem_offers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.offer_id, 'Offer'), ...own(scope)]))) bad('Offer not found', 404);
    const level = optInt(input.min_level ?? 1, 'Level', { min: 1, max: LEVEL_POINTS.length }) ?? 1;
    // GHL-224 (Batch C, flag on only): the rule's kind. With the flag off a save writes the level kind, as before.
    const kind = config.crm.membershipUnlockKinds ? enumOf(input.kind, ['level', 'all', 'days', 'buy'], 'Unlock kind', 'level') : 'level';
    const days = kind === 'days' ? (optInt(input.days, 'Days after joining', { min: 0, max: 3650 }) ?? 0) : null;
    await db.run('INSERT INTO mem_unlock_rules (workspace_id, project_id, group_id, offer_id, min_level, kind, days) VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE min_level=VALUES(min_level), kind=VALUES(kind), days=VALUES(days)', [...own(scope), g.id, input.offer_id, level, kind, days]);
    return { group_id: Number(g.id), offer_id: Number(input.offer_id), min_level: level, kind, days };
  });
}
export async function deleteUnlockRule(scope, input = {}) {
  const r = await q('DELETE FROM mem_unlock_rules WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.rule_id, 'Rule'), ...own(scope)]);
  if (!r.affectedRows) bad('Rule not found', 404);
  return { deleted: true };
}

// ---------- what an actor can see ----------
// actor: { kind: 'member', member } or { kind: 'staff', userId }. Returns the group membership row for a member, or 'staff'.
async function standing(db, scope, actor, groupId) {
  const g = await db.get('SELECT * FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=?', [groupId, ...own(scope)]);
  if (!g) bad('Group not found', 404);
  if (actor.kind === 'staff') return { g, staff: true, moderator: true };
  if (g.status !== 'active') bad('Group not found', 404);
  const gm = await db.get("SELECT * FROM mem_group_members WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active'", [g.id, actor.member.id, ...own(scope)]);
  if (!gm) bad('Group not found', 404);
  // D-A4-136 (Batch C, flag on only): the group's owner member moderates, whatever their role row says.
  const isOwner = config.crm.communityGroupOwner && g.owner_member_id != null && Number(g.owner_member_id) === Number(actor.member.id);
  return { g, gm, staff: false, moderator: gm.role === 'moderator' || isOwner, owner: isOwner };
}
async function channelFor(db, scope, actor, st, channelId) {
  const c = await db.get('SELECT * FROM mem_channels WHERE id=? AND group_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [channelId, st.g.id, ...own(scope)]);
  if (!c) bad('Channel not found', 404);
  if (Number(c.private) && !st.moderator) {
    const ok = await db.get("SELECT 1 AS x FROM mem_channel_members WHERE channel_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active'", [c.id, actor.member.id, ...own(scope)]);
    if (!ok) bad('Channel not found', 404);
  }
  return c;
}
export async function groupsFor(scope, member) {
  const mine = await q(`SELECT g.id, g.title, g.description, g.access, g.accent, gm.role, gm.points, gm.level FROM mem_group_members gm JOIN mem_groups g ON g.id=gm.group_id AND g.workspace_id=gm.workspace_id
    WHERE gm.member_id=? AND gm.workspace_id=? AND gm.project_id=? AND gm.status='active' AND g.status='active' ORDER BY ${config.crm.communityGroupStyle ? 'g.pinned DESC, ' : ''}g.id`, [member.id, ...own(scope)]);
  const open = await q(`SELECT g.id, g.title, g.description, g.access, g.accent FROM mem_groups g WHERE g.workspace_id=? AND g.project_id=? AND g.status='active' AND g.access IN ('open','paid')
    AND g.id NOT IN (SELECT group_id FROM mem_group_members WHERE member_id=? AND workspace_id=? AND status='active') ORDER BY g.id`, [...own(scope), member.id, scope.workspaceId]);
  // A paid group is shown as joinable only to a member who holds its offer.
  const out = [];
  for (const g of open) {
    if (g.access === 'paid' && !(await holdsGroupOffer({ get: one }, scope, member.id, g.id))) continue;
    out.push({ ...g, id: Number(g.id) });
  }
  if (joinRequestsOn()) {
    const asks = await q(`SELECT g.id, g.title, g.description, g.accent, g.join_questions, r.status AS request_status FROM mem_groups g
      LEFT JOIN mem_join_requests r ON r.group_id=g.id AND r.member_id=? AND r.workspace_id=g.workspace_id AND r.project_id=g.project_id
      WHERE g.workspace_id=? AND g.project_id=? AND g.status='active' AND g.access='request' AND g.id NOT IN (SELECT group_id FROM mem_group_members WHERE member_id=? AND workspace_id=? AND status='active') ORDER BY g.id`,
      [member.id, ...own(scope), member.id, scope.workspaceId]);
    for (const g of asks) out.push({ id: Number(g.id), title: g.title, description: g.description, access: 'request', accent: g.accent, questions: parseList(g.join_questions), request_status: g.request_status || null });
  }
  return { mine: mine.map((g) => ({ ...g, id: Number(g.id), points: Number(g.points), level: Number(g.level) })), joinable: out };
}
async function holdsGroupOffer(db, scope, memberId, groupId) {
  return !!(await db.get("SELECT 1 AS x FROM mem_access a JOIN mem_offer_groups og ON og.offer_id=a.offer_id AND og.workspace_id=a.workspace_id WHERE a.member_id=? AND a.workspace_id=? AND a.project_id=? AND a.status='active' AND " + LIVE_GRANT + " AND og.group_id=?", [memberId, ...own(scope), groupId]));
}
export async function memberJoin(scope, member, groupId) {
  return tx(async (db) => {
    const g = await db.get("SELECT * FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [idOf(groupId, 'Group'), ...own(scope)]);
    if (!g || g.access === 'invite') bad('Group not found', 404);
    if (g.access === 'request') bad('This group takes requests. Send one with its questions.', 409);
    if (g.access === 'paid' && !(await holdsGroupOffer(db, scope, member.id, g.id))) bad('This group is for members who hold its offer', 403);
    return joinGroup(db, scope, member.id, g.id, { source: 'self' });
  });
}
export async function memberLeave(scope, member, groupId) { return tx(async (db) => leaveGroup(db, scope, member.id, idOf(groupId, 'Group'), { source: 'self' })); }

// ---------- reading ----------
export async function groupView(scope, actor, groupId, { channelId = null, before = null } = {}) {
  return tx(async (db) => {
    const st = await standing(db, scope, actor, idOf(groupId, 'Group'));
    const chans = await db.all('SELECT * FROM mem_channels WHERE group_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY position, id', [st.g.id, ...own(scope)]);
    const visible = [];
    for (const c of chans) {
      if (!Number(c.private) || st.moderator) { visible.push(c); continue; }
      if (await db.get("SELECT 1 AS x FROM mem_channel_members WHERE channel_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active'", [c.id, actor.member.id, ...own(scope)])) visible.push(c);
    }
    const chosen = visible.find((c) => Number(c.id) === Number(channelId)) || visible[0] || null;
    let posts = [];
    if (chosen) {
      const cursor = before ? idOf(before, 'Page') : null;
      const rows = await db.all(`SELECT p.*, m.display_name AS author FROM mem_posts p LEFT JOIN mem_members m ON m.id=p.member_id AND m.workspace_id=p.workspace_id
        WHERE p.group_id=? AND p.channel_id=? AND p.workspace_id=? AND p.project_id=? AND p.status='visible'${cursor ? ' AND p.id < ?' : ''} ORDER BY p.pinned DESC, p.id DESC LIMIT 31`, [st.g.id, chosen.id, ...own(scope), ...(cursor ? [cursor] : [])]);
      const more = rows.length > 30;
      posts = rows.slice(0, 30);
      const ids = posts.map((p) => Number(p.id));
      const liked = actor.kind === 'member' && ids.length ? new Set((await db.all(`SELECT target_id FROM mem_reactions WHERE target_kind='post' AND member_id=? AND workspace_id=? AND project_id=? AND target_id IN (${ids.map(() => '?').join(',')})`, [actor.member.id, ...own(scope), ...ids])).map((r) => Number(r.target_id))) : new Set();
      const comments = ids.length ? await db.all(`SELECT c.*, m.display_name AS author FROM mem_comments c LEFT JOIN mem_members m ON m.id=c.member_id AND m.workspace_id=c.workspace_id
        WHERE c.workspace_id=? AND c.project_id=? AND c.status='visible' AND c.post_id IN (${ids.map(() => '?').join(',')}) ORDER BY c.id`, [...own(scope), ...ids]) : [];
      const cLiked = actor.kind === 'member' && comments.length ? new Set((await db.all(`SELECT target_id FROM mem_reactions WHERE target_kind='comment' AND member_id=? AND workspace_id=? AND project_id=? AND target_id IN (${comments.map(() => '?').join(',')})`, [actor.member.id, ...own(scope), ...comments.map((c) => Number(c.id))])).map((r) => Number(r.target_id))) : new Set();
      posts = posts.map((p) => ({ ...p, id: Number(p.id), author: p.member_id ? p.author || 'Member' : 'Team', liked: liked.has(Number(p.id)), mine: actor.kind === 'member' && Number(p.member_id) === Number(actor.member.id),
        comments: comments.filter((c) => Number(c.post_id) === Number(p.id)).map((c) => ({ ...c, id: Number(c.id), author: c.member_id ? c.author || 'Member' : 'Team', liked: cLiked.has(Number(c.id)), mine: actor.kind === 'member' && Number(c.member_id) === Number(actor.member.id) })) }));
      posts.more = more;
    }
    // Batch C (flags on only): tag links and link previews on the posts and comments shown, the group's style and
    // owner facts, and the Buy buttons of its 'buy' unlock rules (GHL-224: the offer is unlocked by buying it).
    if (config.crm.communityTags || config.crm.communityLinkPreviews) {
      for (const p of posts) {
        if (config.crm.communityTags) { p.body_parts = await partsFor(db, scope, 'post', p); for (const c of p.comments) c.body_parts = await partsFor(db, scope, 'comment', c); }
        if (config.crm.communityLinkPreviews) { p.preview = await previewFor(db, scope, 'post', p.id); for (const c of p.comments) c.preview = await previewFor(db, scope, 'comment', c.id); }
      }
    }
    let buyOffers = [];
    if (config.crm.membershipUnlockKinds && actor.kind === 'member') {
      const rules = await db.all(`SELECT r.offer_id, o.title, o.checkout_token, o.status, p.amount_cents FROM mem_unlock_rules r JOIN mem_offers o ON o.id=r.offer_id AND o.workspace_id=r.workspace_id
        LEFT JOIN crm_prices p ON p.id=o.price_id AND p.workspace_id=o.workspace_id
        WHERE r.group_id=? AND r.workspace_id=? AND r.project_id=? AND r.kind='buy' AND o.status='active' AND o.price_id IS NOT NULL`, [st.g.id, ...own(scope)]);
      const held = new Set((await db.all("SELECT offer_id FROM mem_access WHERE member_id=? AND workspace_id=? AND project_id=? AND status='active'", [actor.member.id, ...own(scope)])).map((x) => Number(x.offer_id)));
      for (const r of rules) {
        if (held.has(Number(r.offer_id))) continue;
        const token = config.crm.membershipOfferCheckout ? await ensureCheckoutToken(db, scope, { id: r.offer_id, checkout_token: r.checkout_token }) : null;
        buyOffers.push({ offer_id: Number(r.offer_id), title: r.title, price_cents: r.amount_cents == null ? null : Number(r.amount_cents), buy_url: token ? `/share/offer/${token}` : null });
      }
    }
    const ownerName = config.crm.communityGroupOwner && st.g.owner_member_id ? (await db.get('SELECT display_name FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [st.g.owner_member_id, ...own(scope)]))?.display_name || null : null;
    const board = await db.all(`SELECT gm.member_id, gm.points, gm.level, m.display_name FROM mem_group_members gm JOIN mem_members m ON m.id=gm.member_id AND m.workspace_id=gm.workspace_id
      WHERE gm.group_id=? AND gm.workspace_id=? AND gm.project_id=? AND gm.status='active' ORDER BY gm.points DESC, gm.id LIMIT 10`, [st.g.id, ...own(scope)]);
    return { group: { id: Number(st.g.id), title: st.g.title, description: st.g.description, accent: st.g.accent, banner_url: st.g.banner_url, hold_posts: Number(st.g.hold_posts),
        ...(config.crm.communityGroupStyle ? { theme: st.g.theme || null, tabs: parseTabLabels(st.g.tab_labels), css: st.g.custom_css ? scopeCss(st.g.custom_css, 'grp') : null } : {}),
        ...(config.crm.communityGroupOwner ? { owner_name: ownerName, profile_required: !!Number(st.g.profile_required), needs_profile: actor.kind === 'member' && !!Number(st.g.profile_required) && !String(actor.member.bio || '').trim() } : {}) },
      ...(config.crm.membershipUnlockKinds ? { buy_offers: buyOffers } : {}),
      live: await liveForGroup(scope, st.g.id, db), // GHL-225 (Batch P): the running live session, or null (always null with the flag off)
      channels: visible.map((c) => ({ id: Number(c.id), name: c.name, private: Number(c.private), icon: c.icon || null, announcement: channelTools() && Number(c.announcement) === 1 })), tools: channelTools(), channel: chosen ? { id: Number(chosen.id), name: chosen.name, icon: chosen.icon || null, announcement: channelTools() && Number(chosen.announcement) === 1 } : null,
      posts, more: !!posts.more, moderator: st.moderator,
      me: st.gm ? { points: Number(st.gm.points), level: Number(st.gm.level), next_at: LEVEL_POINTS[Number(st.gm.level)] ?? null } : null,
      leaderboard: board.map((b, i) => ({ rank: i + 1, name: b.display_name, points: Number(b.points), level: Number(b.level), you: actor.kind === 'member' && Number(b.member_id) === Number(actor.member.id) })) };
  });
}
// ---------- live video sessions (W8.4 GHL-225, Batch P; flag CRM_MEMBERS_GROUP_LIVE) ----------
// A group goes live: staff start a session with a pasted meeting link, or - when the install's Zoom account is
// connected (the same one calendar bookings use) - with a meeting Zoom makes on the spot. Members of the group see a
// "Live now" banner with the join link; starting a session ends the previous one and notices the group's members.
export const liveOn = () => config.crm.membersGroupLive === true;
export async function startLive(scope, input = {}, { zoom = null } = {}) {
  if (!liveOn()) bad('Live sessions are not turned on for this install.', 403);
  const g = await one("SELECT * FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [idOf(input.group_id, 'Group'), ...own(scope)]);
  if (!g) bad('Group not found', 404);
  const title = clip(input.title || `${g.title} — live`, 160, 'Title', { min: 1 });
  let url = input.meeting_url ? httpsUrl(input.meeting_url, 'Meeting link') : null;
  if (!url) {
    if (!zoomConfigured()) bad('Paste a meeting link, or connect Zoom first (Settings > Integrations)', 400);
    const m = await (zoom || makeZoom()).createMeeting({ topic: title, startIso: new Date().toISOString(), minutes: 60, timezone: 'America/New_York' });
    url = m.join_url;
  }
  return tx(async (db) => {
    await db.run('UPDATE mem_group_live SET ended_at=NOW(3) WHERE group_id=? AND workspace_id=? AND project_id=? AND ended_at IS NULL', [g.id, ...own(scope)]);
    const r = await db.run('INSERT INTO mem_group_live (workspace_id, project_id, group_id, title, meeting_url, created_by) VALUES (?,?,?,?,?,?)', [...own(scope), g.id, title, url, scope.userId ?? null]);
    const members = await db.all("SELECT member_id FROM mem_group_members WHERE group_id=? AND workspace_id=? AND project_id=? AND status='active'", [g.id, ...own(scope)]);
    for (const m of members.slice(0, 2000)) await notify(db, scope, m.member_id, { title: `Live now in ${g.title}: ${title}`, href: `/group/${g.id}`, kind: 'group' });
    await activity(db, scope, 'membership.group_live', r.insertId, `${g.title}: ${title}`);
    return { id: Number(r.insertId), meeting_url: url, noticed: Math.min(members.length, 2000) };
  });
}
export async function endLive(scope, input = {}) {
  if (!liveOn()) bad('Live sessions are not turned on for this install.', 403);
  const r = await q('UPDATE mem_group_live SET ended_at=NOW(3) WHERE group_id=? AND workspace_id=? AND project_id=? AND ended_at IS NULL', [idOf(input.group_id, 'Group'), ...own(scope)]);
  if (!r.affectedRows) bad('No live session is running in that group', 404);
  return { ended: true };
}
export async function liveForGroup(scope, groupId, db = null) {
  if (!liveOn()) return null;
  const sql = 'SELECT id, title, meeting_url, started_at FROM mem_group_live WHERE group_id=? AND workspace_id=? AND project_id=? AND ended_at IS NULL ORDER BY id DESC LIMIT 1';
  const a = [groupId, ...own(scope)];
  const r = db ? await db.get(sql, a) : await one(sql, a);
  return r ? { id: Number(r.id), title: r.title, meeting_url: r.meeting_url, started_at: r.started_at } : null;
}

export async function leaderboard(scope, groupId, limit = 50) {
  return q(`SELECT gm.member_id, gm.points, gm.level, gm.role, m.display_name FROM mem_group_members gm JOIN mem_members m ON m.id=gm.member_id AND m.workspace_id=gm.workspace_id
    WHERE gm.group_id=? AND gm.workspace_id=? AND gm.project_id=? AND gm.status='active' ORDER BY gm.points DESC, gm.id LIMIT ?`, [idOf(groupId, 'Group'), ...own(scope), Math.min(Number(limit) || 50, 200)]);
}

// ---------- join requests (W8.2, D-A4-103) ----------
const parseList = (text) => { try { const v = JSON.parse(text || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };
const answersOf = (text) => { try { const v = JSON.parse(text || '[]'); return Array.isArray(v) ? v.map((x) => ({ q: String(x?.q ?? ''), a: String(x?.a ?? '') })) : []; } catch { return []; } };
// A member asks to join a 'request' group. Each question needs an answer, and the answers are stored with their questions. A pending request is not sent twice.
// A rejected or former member may ask again. Nothing is sent outside the portal.
export async function requestJoin(scope, member, groupId, answers = []) {
  if (!joinRequestsOn()) bad('Group not found', 404);
  return tx(async (db) => {
    const g = await db.get("SELECT * FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=? AND status='active'", [idOf(groupId, 'Group'), ...own(scope)]);
    if (!g || g.access !== 'request') bad('Group not found', 404);
    const have = await db.get("SELECT status FROM mem_group_members WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=? AND status='active'", [g.id, member.id, ...own(scope)]);
    if (have) return { requested: false, joined: true, group_id: Number(g.id) };
    const list = Array.isArray(answers) ? answers : [];
    const pairs = parseList(g.join_questions).map((question, i) => ({ q: question, a: clip(list[i], ANSWER_MAX, `Answer ${i + 1}`, { min: 1 }) }));
    const prior = await db.get('SELECT id, status FROM mem_join_requests WHERE group_id=? AND member_id=? AND workspace_id=? AND project_id=?', [g.id, member.id, ...own(scope)]);
    if (prior?.status === 'pending') bad('Your request is already with the team', 409);
    if (prior) await db.run("UPDATE mem_join_requests SET status='pending', answers=?, decided_by=NULL, decided_at=NULL, created_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?", [JSON.stringify(pairs), prior.id, ...own(scope)]);
    else await db.run("INSERT INTO mem_join_requests (workspace_id, project_id, group_id, member_id, answers, status) VALUES (?,?,?,?,?,'pending')", [...own(scope), g.id, member.id, JSON.stringify(pairs)]);
    // D-A4-103 (Batch C): the Group Join Requested workflow trigger, with the D-A4-137 payload shape.
    if (member.contact_id != null) await emitEvent(db, scope, 'group_join_requested', member.contact_id, { group_id: Number(g.id), channel_id: null, member_id: Number(member.id) });
    return { requested: true, group_id: Number(g.id) };
  });
}
// Staff approve (the member joins, with the usual group notice) or reject (an in-portal notice only). Only a pending request can be decided.
export async function decideJoin(scope, input = {}) {
  if (!joinRequestsOn()) bad('Join requests are off (CRM_COMMUNITY_JOIN_REQUESTS is not set to 1)', 409);
  const decision = enumOf(input.decision, ['approve', 'reject'], 'Decision');
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM mem_join_requests WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.request_id, 'Request'), ...own(scope)]);
    if (!r) bad('Request not found', 404);
    if (r.status !== 'pending') bad('That request was already decided', 409);
    const status = decision === 'approve' ? 'approved' : 'rejected';
    await db.run("UPDATE mem_join_requests SET status=?, decided_by=?, decided_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=? AND status='pending'", [status, scope.userId ?? null, r.id, ...own(scope)]);
    if (status === 'approved') await joinGroup(db, scope, Number(r.member_id), Number(r.group_id), { source: 'approval' });
    else {
      const g = await db.get('SELECT title FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=?', [r.group_id, ...own(scope)]);
      await db.run('INSERT INTO mem_notifications (workspace_id, project_id, member_id, title, body, href) VALUES (?,?,?,?,?,?)',
        [...own(scope), r.member_id, `Your request to join ${String(g?.title || 'the group').slice(0, 120)} was not approved`, null, null]);
      // D-A4-137 (Batch C): the Group Join Rejected workflow trigger, same payload shape as the request.
      const m = await db.get('SELECT contact_id FROM mem_members WHERE id=? AND workspace_id=? AND project_id=?', [r.member_id, ...own(scope)]);
      if (m?.contact_id != null) await emitEvent(db, scope, 'group_join_rejected', m.contact_id, { group_id: Number(r.group_id), channel_id: null, member_id: Number(r.member_id) });
    }
    return { id: Number(r.id), status, group_id: Number(r.group_id), member_id: Number(r.member_id) };
  });
}

// ---------- search (W8.2, D-A4-135) ----------
// A member searches only what they could already open: posts and comments in active groups they belong to, in channels they can see,
// and only visible posts and comments. A private group, its posts and its comments never show to a non-member. Member names are not searched.
// Off unless CRM_COMMUNITY_SEARCH=1; with it off the search answers as a missing page.
export const searchOn = () => config.crm?.communitySearch === true;
export const SEARCH_MIN = 2, SEARCH_MAX = 80, SEARCH_LIMIT = 20;
const ph = (xs) => xs.map(() => '?').join(',');
// Channel visibility for the aliases p (post) and c (channel): open channels, granted private channels, and every channel of a group the member moderates.
function visibleClause(grant, modIds) {
  let sql = '(c.private=0';
  const args = [];
  if (grant.length) { sql += ` OR c.id IN (${ph(grant)})`; args.push(...grant); }
  if (modIds.length) { sql += ` OR p.group_id IN (${ph(modIds)})`; args.push(...modIds); }
  return { sql: `${sql})`, args };
}
export async function searchForMember(scope, member, input = '') {
  if (!searchOn()) bad('Search is not available', 404);
  const needle = String(input ?? '').trim().slice(0, SEARCH_MAX);
  const out = { q: needle, min: SEARCH_MIN, searched: false, posts: [], comments: [], members: [] };
  if (needle.length < SEARCH_MIN) return out;
  out.searched = true;
  const mine = await q(`SELECT gm.group_id, gm.role FROM mem_group_members gm JOIN mem_groups g ON g.id=gm.group_id AND g.workspace_id=gm.workspace_id AND g.project_id=gm.project_id
    WHERE gm.member_id=? AND gm.workspace_id=? AND gm.project_id=? AND gm.status='active' AND g.status='active'`, [member.id, ...own(scope)]);
  const gIds = mine.map((r) => Number(r.group_id));
  if (!gIds.length) return out;
  const modIds = mine.filter((r) => r.role === 'moderator').map((r) => Number(r.group_id));
  const grant = (await q("SELECT channel_id FROM mem_channel_members WHERE member_id=? AND workspace_id=? AND project_id=? AND status='active'", [member.id, ...own(scope)])).map((r) => Number(r.channel_id));
  const vis = visibleClause(grant, modIds);
  const like = `%${String(needle).replace(/[\\%_]/g, '\\$&')}%`;
  const from = `FROM mem_posts p JOIN mem_groups g ON g.id=p.group_id AND g.workspace_id=p.workspace_id AND g.project_id=p.project_id
    JOIN mem_channels c ON c.id=p.channel_id AND c.workspace_id=p.workspace_id AND c.project_id=p.project_id AND c.archived_at IS NULL
    LEFT JOIN mem_members m ON m.id=p.member_id AND m.workspace_id=p.workspace_id`;
  const posts = await q(`SELECT p.id, p.title, LEFT(p.body, 160) AS excerpt, p.created_at, p.group_id, p.channel_id, g.title AS group_title, c.name AS channel_name, m.display_name AS author
    ${from} WHERE p.workspace_id=? AND p.project_id=? AND p.status='visible' AND p.group_id IN (${ph(gIds)}) AND ${vis.sql} AND (p.title LIKE ? OR p.body LIKE ?)
    ORDER BY p.id DESC LIMIT ${SEARCH_LIMIT}`, [...own(scope), ...gIds, ...vis.args, like, like]);
  const comments = await q(`SELECT cm.id, LEFT(cm.body, 160) AS excerpt, cm.created_at, cm.post_id, p.title AS post_title, p.group_id, p.channel_id, g.title AS group_title, c.name AS channel_name, m.display_name AS author
    FROM mem_comments cm JOIN mem_posts p ON p.id=cm.post_id AND p.workspace_id=cm.workspace_id AND p.project_id=cm.project_id AND p.status='visible'
    JOIN mem_groups g ON g.id=p.group_id AND g.workspace_id=p.workspace_id AND g.project_id=p.project_id
    JOIN mem_channels c ON c.id=p.channel_id AND c.workspace_id=p.workspace_id AND c.project_id=p.project_id AND c.archived_at IS NULL
    LEFT JOIN mem_members m ON m.id=cm.member_id AND m.workspace_id=cm.workspace_id
    WHERE cm.workspace_id=? AND cm.project_id=? AND cm.status='visible' AND p.group_id IN (${ph(gIds)}) AND ${vis.sql} AND cm.body LIKE ?
    ORDER BY cm.id DESC LIMIT ${SEARCH_LIMIT}`, [...own(scope), ...gIds, ...vis.args, like]);
  out.posts = posts.map((r) => ({ ...r, id: Number(r.id), group_id: Number(r.group_id), channel_id: Number(r.channel_id), author: r.author || 'Member' }));
  out.comments = comments.map((r) => ({ ...r, id: Number(r.id), post_id: Number(r.post_id), group_id: Number(r.group_id), channel_id: Number(r.channel_id), author: r.author || 'Member' }));
  // D-A4-135 (Batch C): the members section - members of the searcher's own groups whose name matches. Only names
  // and the shared groups are shown; a member of no shared group never appears.
  const memberRows = await q(`SELECT m.id, m.display_name, GROUP_CONCAT(DISTINCT g.title ORDER BY g.title SEPARATOR ', ') AS groups FROM mem_members m
    JOIN mem_group_members gm ON gm.member_id=m.id AND gm.workspace_id=m.workspace_id AND gm.project_id=m.project_id AND gm.status='active'
    JOIN mem_groups g ON g.id=gm.group_id AND g.workspace_id=gm.workspace_id AND g.project_id=gm.project_id AND g.status='active'
    WHERE m.workspace_id=? AND m.project_id=? AND m.status='active' AND gm.group_id IN (${ph(gIds)}) AND m.display_name LIKE ? GROUP BY m.id, m.display_name ORDER BY m.display_name LIMIT ${SEARCH_LIMIT}`, [...own(scope), ...gIds, like]);
  out.members = memberRows.map((r) => ({ id: Number(r.id), display_name: r.display_name, groups: r.groups || '' }));
  return out;
}
// D-A4-135 (Batch C): the staff search on the Communities tab - posts, comments and members across the whole
// project (staff standing needs no channel check). Same switch as the member search (CRM_COMMUNITY_SEARCH).
export async function searchForStaff(scope, input = '') {
  if (!searchOn()) bad('Search is not available', 404);
  const needle = String(input ?? '').trim().slice(0, SEARCH_MAX);
  const out = { q: needle, min: SEARCH_MIN, searched: false, posts: [], comments: [], members: [] };
  if (needle.length < SEARCH_MIN) return out;
  out.searched = true;
  const like = `%${String(needle).replace(/[\\%_]/g, '\\$&')}%`;
  const posts = await q(`SELECT p.id, p.title, LEFT(p.body, 160) AS excerpt, p.created_at, p.group_id, p.channel_id, g.title AS group_title, c.name AS channel_name, m.display_name AS author
    FROM mem_posts p JOIN mem_groups g ON g.id=p.group_id AND g.workspace_id=p.workspace_id AND g.project_id=p.project_id
    JOIN mem_channels c ON c.id=p.channel_id AND c.workspace_id=p.workspace_id AND c.project_id=p.project_id
    LEFT JOIN mem_members m ON m.id=p.member_id AND m.workspace_id=p.workspace_id
    WHERE p.workspace_id=? AND p.project_id=? AND p.status='visible' AND (p.title LIKE ? OR p.body LIKE ?) ORDER BY p.id DESC LIMIT ${SEARCH_LIMIT}`, [...own(scope), like, like]);
  const comments = await q(`SELECT cm.id, LEFT(cm.body, 160) AS excerpt, cm.created_at, cm.post_id, p.title AS post_title, p.group_id, p.channel_id, g.title AS group_title, c.name AS channel_name, m.display_name AS author
    FROM mem_comments cm JOIN mem_posts p ON p.id=cm.post_id AND p.workspace_id=cm.workspace_id AND p.project_id=cm.project_id
    JOIN mem_groups g ON g.id=p.group_id AND g.workspace_id=p.workspace_id AND g.project_id=p.project_id
    JOIN mem_channels c ON c.id=p.channel_id AND c.workspace_id=p.workspace_id AND c.project_id=p.project_id
    LEFT JOIN mem_members m ON m.id=cm.member_id AND m.workspace_id=cm.workspace_id
    WHERE cm.workspace_id=? AND cm.project_id=? AND cm.status='visible' AND cm.body LIKE ? ORDER BY cm.id DESC LIMIT ${SEARCH_LIMIT}`, [...own(scope), like]);
  const memberRows = await q(`SELECT m.id, m.display_name, (SELECT GROUP_CONCAT(DISTINCT g2.title ORDER BY g2.title SEPARATOR ', ') FROM mem_group_members gm2 JOIN mem_groups g2 ON g2.id=gm2.group_id AND g2.workspace_id=gm2.workspace_id WHERE gm2.member_id=m.id AND gm2.workspace_id=m.workspace_id AND gm2.project_id=m.project_id AND gm2.status='active') AS groups
    FROM mem_members m WHERE m.workspace_id=? AND m.project_id=? AND m.status='active' AND m.display_name LIKE ? ORDER BY m.display_name LIMIT ${SEARCH_LIMIT}`, [...own(scope), like]);
  out.posts = posts.map((r) => ({ ...r, id: Number(r.id), group_id: Number(r.group_id), channel_id: Number(r.channel_id), author: r.author || 'Team' }));
  out.comments = comments.map((r) => ({ ...r, id: Number(r.id), post_id: Number(r.post_id), group_id: Number(r.group_id), channel_id: Number(r.channel_id), author: r.author || 'Team' }));
  out.members = memberRows.map((r) => ({ id: Number(r.id), display_name: r.display_name, groups: r.groups || '' }));
  return out;
}

// ---------- tags and link previews (Batch C D-A4-129 / D-A4-130) ----------
// The tokens in a post or comment are resolved against the project's own rows: a member by display name (an exact
// match, or the one member whose name starts with what was typed), a channel of the same group first, then a course
// of the project. A resolved member tag is stored once (mem_post_tags) and the member gets a portal notice; the page
// renders the stored tags as links. A token that matches nothing stays plain text.
async function recordTags(db, scope, kind, targetId, group, actor, body) {
  const tokens = findTagTokens(body);
  if (!tokens.length) return [];
  const members = await db.all("SELECT id, display_name FROM mem_members WHERE workspace_id=? AND project_id=? AND status='active'", own(scope));
  const channels = await db.all('SELECT id, name FROM mem_channels WHERE group_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [group.id, ...own(scope)]);
  const courses = await db.all("SELECT id, title FROM mem_courses WHERE workspace_id=? AND project_id=? AND status<>'archived'", own(scope));
  const byKey = (rows, get) => { const m = new Map(); for (const r of rows) m.set(nameKey(get(r)), r); return m; };
  const memberByKey = byKey(members, (r) => r.display_name);
  const channelByKey = byKey(channels, (r) => r.name);
  const courseByKey = byKey(courses, (r) => r.title);
  const resolved = [];
  for (const t of tokens) {
    let hit = null;
    if (t.kind === 'member') {
      const key = nameKey(t.name);
      let m = memberByKey.get(key) || null;
      if (!m) { const cands = members.filter((x) => nameKey(x.display_name).startsWith(key)); if (cands.length === 1) m = cands[0]; }
      if (m) hit = { kind: 'member', ref_id: Number(m.id) };
    } else {
      const key = hashName(t.name);
      const ch = channelByKey.get(key); const co = courseByKey.get(key);
      if (ch) hit = { kind: 'channel', ref_id: Number(ch.id) };
      else if (co) hit = { kind: 'course', ref_id: Number(co.id) };
    }
    if (!hit) continue;
    const ins = await db.run('INSERT IGNORE INTO mem_post_tags (workspace_id, project_id, target_kind, target_id, tag_kind, ref_id, member_id) VALUES (?,?,?,?,?,?,?)',
      [...own(scope), kind, targetId, hit.kind, hit.ref_id, hit.kind === 'member' ? hit.ref_id : null]);
    resolved.push({ ...t, kind: hit.kind, ref_id: hit.ref_id });
    if (ins.affectedRows && hit.kind === 'member' && hit.ref_id !== Number(actor.member.id)) {
      await notify(db, scope, hit.ref_id, { title: `You were mentioned in ${group.title}`, body: String(body).slice(0, 200), href: `/group/${group.id}`, kind: 'group' });
    }
  }
  return resolved;
}
// The first link in a post or comment gets a preview row. A YouTube or Vimeo address makes its card from the address
// alone (ready at once, no fetch); any other address is fetched after the write commits, through the guarded fetch.
async function recordPreview(db, scope, kind, targetId, body) {
  const url = firstUrl(body);
  if (!url) return null;
  const video = videoEmbed(url);
  if (video) {
    await db.run("INSERT IGNORE INTO mem_post_previews (workspace_id, project_id, target_kind, target_id, url, kind, provider, external_id, title, image_url, status) VALUES (?,?,?,?,?,'video',?,?,?,?,'ready')",
      [...own(scope), kind, targetId, url, video.provider, video.id, video.provider === 'youtube' ? 'YouTube video' : 'Vimeo video', video.thumb]);
    return { kind: 'video' };
  }
  const ins = await db.run("INSERT IGNORE INTO mem_post_previews (workspace_id, project_id, target_kind, target_id, url, kind, status) VALUES (?,?,?,?,?,'page','pending')", [...own(scope), kind, targetId, url]);
  if (ins.affectedRows && typeof db.after === 'function') db.after(() => { void fetchPreview(scope, Number(ins.insertId), url); });
  return { kind: 'page' };
}
export async function fetchPreview(scope, previewId, url, fetchImpl = safeFetch) {
  try {
    const res = await fetchImpl(url, { timeoutMs: 6000, maxBytes: 512 * 1024, headers: { Accept: 'text/html' } });
    if (!res || res.status >= 400) throw new Error('no page');
    const card = previewFromHtml(await res.text(), url);
    await q("UPDATE mem_post_previews SET title=?, description=?, image_url=?, status='ready' WHERE id=? AND workspace_id=? AND project_id=?", [card.title, card.description, card.image_url, previewId, ...own(scope)]);
  } catch { await q("UPDATE mem_post_previews SET status='failed' WHERE id=? AND workspace_id=? AND project_id=?", [previewId, ...own(scope)]).catch(() => {}); }
}
// Rebuild the link parts of a stored post or comment from its tag rows, for the group page.
async function partsFor(db, scope, kind, row) {
  const stored = await db.all('SELECT * FROM mem_post_tags WHERE target_kind=? AND target_id=? AND workspace_id=? AND project_id=?', [kind, row.id, ...own(scope)]);
  if (!stored.length) return null;
  const tokens = findTagTokens(row.body);
  if (!tokens.length) return null;
  const resolved = [];
  for (const t of tokens) {
    let hit = null;
    if (t.kind === 'member') {
      for (const s of stored.filter((x) => x.tag_kind === 'member')) {
        const m = await db.get('SELECT display_name FROM mem_members WHERE id=? AND workspace_id=?', [s.ref_id, scope.workspaceId]);
        if (m && (nameKey(m.display_name) === nameKey(t.name) || nameKey(m.display_name).startsWith(nameKey(t.name)))) { hit = { kind: 'member', ref_id: Number(s.ref_id) }; break; }
      }
    } else {
      const key = hashName(t.name);
      for (const s of stored) {
        if (s.tag_kind === 'channel') { const c = await db.get('SELECT name FROM mem_channels WHERE id=? AND workspace_id=?', [s.ref_id, scope.workspaceId]); if (c && nameKey(c.name) === key) { hit = { kind: 'channel', ref_id: Number(s.ref_id) }; break; } }
        if (s.tag_kind === 'course') { const c = await db.get('SELECT title FROM mem_courses WHERE id=? AND workspace_id=?', [s.ref_id, scope.workspaceId]); if (c && nameKey(c.title) === key) { hit = { kind: 'course', ref_id: Number(s.ref_id) }; break; } }
      }
    }
    if (hit) resolved.push({ ...t, ...hit });
  }
  return resolved.length ? splitByTags(row.body, resolved) : null;
}
async function previewFor(db, scope, kind, id) {
  const p = await db.get("SELECT * FROM mem_post_previews WHERE target_kind=? AND target_id=? AND workspace_id=? AND project_id=? AND status='ready'", [kind, id, ...own(scope)]);
  return p ? { url: p.url, kind: p.kind, provider: p.provider, external_id: p.external_id, title: p.title, description: p.description, image_url: p.image_url } : null;
}

// ---------- writing ----------
async function dayCount(db, scope, table, memberId) {
  const r = await db.get(`SELECT COUNT(*) AS n FROM ${table} WHERE member_id=? AND workspace_id=? AND project_id=? AND created_at > (NOW(3) - INTERVAL 1 DAY)`, [memberId, ...own(scope)]);
  return Number(r.n);
}
export async function createPost(scope, actor, input = {}) {
  return tx(async (db) => {
    const st = await standing(db, scope, actor, idOf(input.group_id, 'Group'));
    const ch = await channelFor(db, scope, actor, st, idOf(input.channel_id, 'Channel'));
    const body = clip(input.body, 5000, 'Post', { min: 1 });
    const title = clip(input.title, 160, 'Title') || null;
    if (actor.kind === 'member' && !st.moderator && channelTools() && Number(ch.announcement) === 1) bad('Only moderators and staff can post in this announcement channel', 403);
    const held = actor.kind === 'member' && !st.moderator && Number(st.g.hold_posts) === 1;
    if (actor.kind === 'member' && (await dayCount(db, scope, 'mem_posts', actor.member.id)) >= POSTS_PER_DAY) bad('That is a lot of posts today. Try again tomorrow.', 429);
    const r = await db.run('INSERT INTO mem_posts (workspace_id, project_id, group_id, channel_id, member_id, staff_user_id, title, body, status) VALUES (?,?,?,?,?,?,?,?,?)',
      [...own(scope), st.g.id, ch.id, actor.kind === 'member' ? actor.member.id : null, actor.kind === 'staff' ? scope.userId ?? null : null, title, body, held ? 'pending' : 'visible']);
    if (actor.kind === 'member' && !held) await awardPoints(db, scope, { groupId: st.g.id, memberId: actor.member.id, points: POINTS.post, reason: 'post', refKind: 'post', refId: r.insertId });
    // Batch C, each behind its own flag: the post-created trigger (D-A4-137), tags with their notices (D-A4-129) and
    // the first link's preview (D-A4-130). A held post raises none of them until a moderator approves it.
    if (actor.kind === 'member' && !held) {
      if (config.crm.communityEvents && actor.member.contact_id != null) await emitEvent(db, scope, 'community_post_created', actor.member.contact_id, { group_id: Number(st.g.id), channel_id: Number(ch.id), member_id: Number(actor.member.id) });
      if (config.crm.communityTags) await recordTags(db, scope, 'post', r.insertId, st.g, actor, body);
      if (config.crm.communityLinkPreviews) await recordPreview(db, scope, 'post', r.insertId, body);
    }
    return { id: Number(r.insertId), status: held ? 'pending' : 'visible' };
  });
}
export async function createComment(scope, actor, input = {}) {
  return tx(async (db) => {
    const p = await db.get("SELECT * FROM mem_posts WHERE id=? AND workspace_id=? AND project_id=? AND status='visible'", [idOf(input.post_id, 'Post'), ...own(scope)]);
    if (!p) bad('Post not found', 404);
    const st = await standing(db, scope, actor, p.group_id);
    await channelFor(db, scope, actor, st, p.channel_id);
    const body = clip(input.body, 3000, 'Comment', { min: 1 });
    if (actor.kind === 'member' && (await dayCount(db, scope, 'mem_comments', actor.member.id)) >= COMMENTS_PER_DAY) bad('That is a lot of comments today. Try again tomorrow.', 429);
    const parent = optId(input.parent_id, 'Reply');
    if (parent && !(await db.get("SELECT 1 AS x FROM mem_comments WHERE id=? AND post_id=? AND workspace_id=? AND project_id=? AND status='visible'", [parent, p.id, ...own(scope)]))) bad('Comment not found', 404);
    const r = await db.run('INSERT INTO mem_comments (workspace_id, project_id, group_id, post_id, parent_id, member_id, staff_user_id, body) VALUES (?,?,?,?,?,?,?,?)',
      [...own(scope), st.g.id, p.id, parent, actor.kind === 'member' ? actor.member.id : null, actor.kind === 'staff' ? scope.userId ?? null : null, body]);
    await db.run('UPDATE mem_posts SET comment_count=comment_count+1 WHERE id=? AND workspace_id=? AND project_id=?', [p.id, ...own(scope)]);
    if (actor.kind === 'member') await awardPoints(db, scope, { groupId: st.g.id, memberId: actor.member.id, points: POINTS.comment, reason: 'comment', refKind: 'comment', refId: r.insertId });
    // Batch C, same flags as posts: the comment-created trigger, tags and the link preview.
    if (actor.kind === 'member') {
      if (config.crm.communityEvents && actor.member.contact_id != null) await emitEvent(db, scope, 'community_comment_created', actor.member.contact_id, { group_id: Number(st.g.id), channel_id: Number(p.channel_id), member_id: Number(actor.member.id) });
      if (config.crm.communityTags) await recordTags(db, scope, 'comment', r.insertId, st.g, actor, body);
      if (config.crm.communityLinkPreviews) await recordPreview(db, scope, 'comment', r.insertId, body);
    }
    return { id: Number(r.insertId) };
  });
}
async function target(db, scope, kind, id) {
  const t = kind === 'post' ? 'mem_posts' : 'mem_comments';
  const row = await db.get(`SELECT * FROM ${t} WHERE id=? AND workspace_id=? AND project_id=?`, [id, ...own(scope)]);
  if (!row) bad('Not found', 404);
  return row;
}
export async function toggleLike(scope, member, input = {}) {
  return tx(async (db) => {
    const kind = enumOf(input.kind, ['post', 'comment'], 'Item');
    const row = await target(db, scope, kind, idOf(input.id, 'Item'));
    if (row.status !== 'visible') bad('Not found', 404);
    const actor = { kind: 'member', member };
    const st = await standing(db, scope, actor, row.group_id);
    if (kind === 'post') await channelFor(db, scope, actor, st, row.channel_id);
    else { const p = await target(db, scope, 'post', row.post_id); await channelFor(db, scope, actor, st, p.channel_id); }
    const t = kind === 'post' ? 'mem_posts' : 'mem_comments';
    const del = await db.run('DELETE FROM mem_reactions WHERE target_kind=? AND target_id=? AND member_id=? AND workspace_id=? AND project_id=?', [kind, row.id, member.id, ...own(scope)]);
    if (del.affectedRows) {
      await db.run(`UPDATE ${t} SET like_count=GREATEST(like_count-1,0) WHERE id=? AND workspace_id=? AND project_id=?`, [row.id, ...own(scope)]);
      return { liked: false };
    }
    try { await db.run('INSERT INTO mem_reactions (workspace_id, project_id, target_kind, target_id, member_id) VALUES (?,?,?,?,?)', [...own(scope), kind, row.id, member.id]); }
    catch (e) { if (e.errno === 1062) return { liked: true }; throw e; } // a double tap
    await db.run(`UPDATE ${t} SET like_count=like_count+1 WHERE id=? AND workspace_id=? AND project_id=?`, [row.id, ...own(scope)]);
    // The author earns a point once per liker per item, never for liking their own words.
    if (row.member_id != null && Number(row.member_id) !== Number(member.id)) {
      await awardPoints(db, scope, { groupId: row.group_id, memberId: row.member_id, points: POINTS.like_received, reason: 'like', refKind: kind === 'post' ? 'postlike' : 'cmtlike', refId: String(BigInt(row.id) * 1000000000n + BigInt(member.id)) });
    }
    return { liked: true };
  });
}
export async function report(scope, member, input = {}) {
  return tx(async (db) => {
    const kind = enumOf(input.kind, ['post', 'comment'], 'Item');
    const row = await target(db, scope, kind, idOf(input.id, 'Item'));
    const actor = { kind: 'member', member };
    const st = await standing(db, scope, actor, row.group_id);
    if (kind === 'post') await channelFor(db, scope, actor, st, row.channel_id);
    if (row.member_id != null && Number(row.member_id) === Number(member.id)) bad('You cannot report your own post', 409);
    const reason = clip(input.reason, 300, 'Reason') || null;
    const r = await db.run('INSERT IGNORE INTO mem_reports (workspace_id, project_id, group_id, target_kind, target_id, reporter_member_id, reason) VALUES (?,?,?,?,?,?,?)', [...own(scope), row.group_id, kind, row.id, member.id, reason]);
    return { reported: !!r.affectedRows };
  });
}

// ---------- moderation (staff or a group moderator) ----------
export const MOD_ACTIONS = ['hide', 'restore', 'remove', 'approve', 'pin', 'unpin', 'move'];
export async function moderate(scope, actor, input = {}) {
  return tx(async (db) => {
    const kind = enumOf(input.kind, ['post', 'comment'], 'Item');
    const action = enumOf(input.action, MOD_ACTIONS, 'Action');
    const row = await target(db, scope, kind, idOf(input.id, 'Item'));
    const st = await standing(db, scope, actor, row.group_id);
    if (!st.moderator) bad('Not found', 404);
    if (action === 'move') { if (!channelTools()) bad(TOOLS_OFF, 409); if (kind !== 'post') bad('Only posts can be moved', 409); }
    const t = kind === 'post' ? 'mem_posts' : 'mem_comments';
    if ((action === 'pin' || action === 'unpin') && kind !== 'post') bad('Only posts can be pinned', 409);
    if (action === 'approve' && row.status !== 'pending') bad('That post is not waiting for review', 409);
    if (action === 'approve') {
      await db.run("UPDATE mem_posts SET status='visible' WHERE id=? AND workspace_id=? AND project_id=?", [row.id, ...own(scope)]);
      if (row.member_id != null) await awardPoints(db, scope, { groupId: row.group_id, memberId: row.member_id, points: POINTS.post, reason: 'post', refKind: 'post', refId: row.id });
    } else if (action === 'pin' || action === 'unpin') {
      await db.run('UPDATE mem_posts SET pinned=? WHERE id=? AND workspace_id=? AND project_id=?', [action === 'pin' ? 1 : 0, row.id, ...own(scope)]);
    } else if (action === 'move') {
      const dest = await db.get('SELECT * FROM mem_channels WHERE id=? AND group_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.to_channel_id, 'Channel'), row.group_id, ...own(scope)]);
      if (!dest) bad('Channel not found', 404);
      if (Number(dest.id) === Number(row.channel_id)) bad('The post is already in that channel', 409);
      await db.run('UPDATE mem_posts SET channel_id=? WHERE id=? AND workspace_id=? AND project_id=?', [dest.id, row.id, ...own(scope)]);
    } else {
      const status = action === 'restore' ? 'visible' : action === 'hide' ? 'hidden' : 'removed';
      await db.run(`UPDATE ${t} SET status=? WHERE id=? AND workspace_id=? AND project_id=?`, [status, row.id, ...own(scope)]);
      if (kind === 'comment') {
        const delta = status === 'visible' && row.status !== 'visible' ? 1 : status !== 'visible' && row.status === 'visible' ? -1 : 0;
        if (delta) await db.run('UPDATE mem_posts SET comment_count=GREATEST(comment_count+?,0) WHERE id=? AND workspace_id=? AND project_id=?', [delta, row.post_id, ...own(scope)]);
      }
    }
    if (action === 'hide' || action === 'remove') await db.run("UPDATE mem_reports SET status='actioned', handled_by=?, handled_at=NOW(3) WHERE target_kind=? AND target_id=? AND workspace_id=? AND project_id=? AND status='open'", [actor.kind === 'staff' ? `user:${scope.userId ?? ''}` : `member:${actor.member.id}`, kind, row.id, ...own(scope)]);
    return { id: Number(row.id), action };
  });
}
export async function dismissReport(scope, actor, input = {}) {
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM mem_reports WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.report_id, 'Report'), ...own(scope)]);
    if (!r) bad('Report not found', 404);
    const st = await standing(db, scope, actor, r.group_id);
    if (!st.moderator) bad('Report not found', 404);
    await db.run("UPDATE mem_reports SET status='dismissed', handled_by=?, handled_at=NOW(3) WHERE id=? AND workspace_id=? AND project_id=?", [actor.kind === 'staff' ? `user:${scope.userId ?? ''}` : `member:${actor.member.id}`, r.id, ...own(scope)]);
    return { dismissed: true };
  });
}
