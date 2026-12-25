// src/memberships/community-analytics.js - community analytics (GHL parity wave 8, D-A4-122): totals, the members who have not been
// active in the window, engagement per post, and the busiest hours of the day. Read-only, and off unless CRM_COMMUNITY_ANALYTICS=1.
// Every query names workspace_id and project_id. Hours are read in the workspace time zone; stored times are UTC.
// Not built: traffic sources. Nothing counts visits to a community yet, so the result says so instead of guessing.
import { q } from '../db.js';
import { resolveTz } from '../field/settings.js';
import { localParts } from '../crm/comm-rules.js';
import { idOf, bad } from './util.js';

export const ANALYTICS_WINDOWS = [7, 30, 90];   // days; the page offers these
export const ANALYTICS_DEFAULT_DAYS = 30;
export const ANALYTICS_ROW_CAP = 20000;          // per query: a busy community reads a window, not its whole history
const own = (scope) => [scope.workspaceId, scope.projectId];

export function windowDays(value) {
  const n = Number(value);
  return ANALYTICS_WINDOWS.includes(n) ? n : ANALYTICS_DEFAULT_DAYS;
}

export async function communityAnalytics(scope, { groupId = null, days = ANALYTICS_DEFAULT_DAYS } = {}) {
  const win = windowDays(days);
  let gid = null;
  if (groupId !== null && groupId !== undefined && groupId !== '') {
    gid = idOf(groupId, 'Group');
    if (!(await q('SELECT id FROM mem_groups WHERE id=? AND workspace_id=? AND project_id=?', [gid, ...own(scope)]))[0]) bad('Group not found', 404);
  }
  const gSql = gid ? ' AND group_id=?' : '';
  const gArgs = gid ? [gid] : [];
  const ws = (await q('SELECT timezone FROM workspaces WHERE id=?', [scope.workspaceId]))[0];
  const zone = resolveTz(null, ws?.timezone);
  const since = `NOW(3) - INTERVAL ${win} DAY`;   // win is one of ANALYTICS_WINDOWS, never user text

  const roster = await q(`SELECT gm.member_id, m.display_name, MIN(gm.joined_at) AS joined_at FROM mem_group_members gm
    JOIN mem_members m ON m.id=gm.member_id AND m.workspace_id=gm.workspace_id AND m.project_id=gm.project_id
    WHERE gm.workspace_id=? AND gm.project_id=? AND gm.status='active'${gid ? ' AND gm.group_id=?' : ''} GROUP BY gm.member_id, m.display_name ORDER BY m.display_name LIMIT ?`,
  [...own(scope), ...gArgs, ANALYTICS_ROW_CAP]);

  const posts = await q(`SELECT id, member_id, created_at, like_count, comment_count FROM mem_posts WHERE workspace_id=? AND project_id=? AND status='visible'${gSql}
    AND created_at >= ${since} ORDER BY id LIMIT ?`, [...own(scope), ...gArgs, ANALYTICS_ROW_CAP]);
  const comments = await q(`SELECT member_id, created_at FROM mem_comments WHERE workspace_id=? AND project_id=? AND status='visible'${gSql}
    AND created_at >= ${since} ORDER BY id LIMIT ?`, [...own(scope), ...gArgs, ANALYTICS_ROW_CAP]);
  // Likes on posts and on comments, counted only when the liked item is in the scope (joined to its group).
  const likeCount = async (kind, table) => Number((await q(`SELECT COUNT(*) AS n FROM mem_reactions r JOIN ${table} t ON t.id=r.target_id AND t.workspace_id=r.workspace_id AND t.project_id=r.project_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.target_kind=? AND r.created_at >= ${since}${gid ? ' AND t.group_id=?' : ''}`, [...own(scope), kind, ...gArgs]))[0].n);
  const likes = (await likeCount('post', 'mem_posts')) + (await likeCount('comment', 'mem_comments'));
  const likerRows = async (kind, table) => q(`SELECT DISTINCT r.member_id FROM mem_reactions r JOIN ${table} t ON t.id=r.target_id AND t.workspace_id=r.workspace_id AND t.project_id=r.project_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.target_kind=? AND r.created_at >= ${since}${gid ? ' AND t.group_id=?' : ''}`, [...own(scope), kind, ...gArgs]);
  const likers = [...(await likerRows('post', 'mem_posts')), ...(await likerRows('comment', 'mem_comments'))];

  const activeIds = new Set([...posts.map((p) => Number(p.member_id)), ...comments.map((c) => Number(c.member_id)), ...likers.map((l) => Number(l.member_id))].filter((id) => id));
  const rosterIds = roster.map((r) => Number(r.member_id));
  const inactiveIds = rosterIds.filter((id) => !activeIds.has(id));
  const last = new Map();
  if (inactiveIds.length) {
    const sets = [
      q(`SELECT member_id, MAX(created_at) AS last_at FROM mem_posts WHERE workspace_id=? AND project_id=? AND status='visible'${gSql} AND member_id IS NOT NULL GROUP BY member_id`, [...own(scope), ...gArgs]),
      q(`SELECT member_id, MAX(created_at) AS last_at FROM mem_comments WHERE workspace_id=? AND project_id=? AND status='visible'${gSql} AND member_id IS NOT NULL GROUP BY member_id`, [...own(scope), ...gArgs]),
    ];
    for (const rows of await Promise.all(sets)) for (const r of rows) {
      const id = Number(r.member_id); const at = r.last_at ? new Date(r.last_at) : null;
      if (at && (!last.get(id) || at > last.get(id))) last.set(id, at);
    }
  }
  const byId = new Map(roster.map((r) => [Number(r.member_id), r]));
  const inactive = inactiveIds.map((id) => ({ member_id: id, name: byId.get(id).display_name, joined_at: byId.get(id).joined_at, last_active_at: last.get(id) || null }));

  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }));
  for (const row of [...posts, ...comments]) hours[localParts(new Date(row.created_at), zone).h].count += 1;
  const engagementTotal = posts.reduce((n, p) => n + Number(p.like_count) + Number(p.comment_count), 0);

  return {
    window_days: win,
    time_zone: zone,
    group_id: gid,
    totals: { members: roster.length, active_in_window: activeIds.size, posts: posts.length, comments: comments.length, likes },
    inactive,
    engagement: { posts: posts.length, per_post: posts.length ? Math.round((engagementTotal / posts.length) * 100) / 100 : 0 },
    peak_hours: hours,
    traffic: { built: false, note: 'Visits to a community are not counted yet, so there are no traffic sources.' },
  };
}

// The CSV tables for the communities page: inactive members, and posts and comments by hour (toCsv reads { key, label } columns).
export function analyticsTables(a) {
  return [
    {
      title: 'Inactive members',
      columns: [{ key: 'member', label: 'Member' }, { key: 'joined', label: 'Joined' }, { key: 'last', label: 'Last active' }],
      rows: a.inactive.map((r) => ({ member: r.name, joined: r.joined_at ? new Date(r.joined_at).toISOString() : '', last: r.last_active_at ? new Date(r.last_active_at).toISOString() : 'never' })),
    },
    {
      title: 'Hours',
      columns: [{ key: 'hour', label: 'Hour (' + a.time_zone + ')' }, { key: 'count', label: 'Posts and comments' }],
      rows: a.peak_hours.map((h) => ({ hour: String(h.hour).padStart(2, '0') + ':00', count: h.count })),
    },
  ];
}
