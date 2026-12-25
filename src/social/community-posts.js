// Community planner channel (GHL parity W7.4 GHL-274, Batch S): a 'community' planner post publishes by writing a
// mem_posts row into the chosen group + channel of the SAME workspace and project — no outside network is called.
// The author is the staff user who composed it (mem_posts.staff_user_id; member_id stays null). Behind
// CRM_SOCIAL_COMMUNITY (default off), enforced at compose time in planner.js.
import { q, one } from '../db.js';

export async function publishCommunityPost(post) {
  const pm = typeof post.meta === 'string' ? (() => { try { return JSON.parse(post.meta); } catch { return {}; } })() : post.meta || {};
  const groupId = Number(pm.communityGroupId); const channelId = Number(pm.communityChannelId);
  if (!groupId || !channelId) return { held: true, error: 'This community post has no group/channel target. Pick one on Compose.' };
  const ch = await one('SELECT c.id FROM mem_channels c JOIN mem_groups g ON g.id = c.group_id AND g.workspace_id = c.workspace_id AND g.project_id = c.project_id WHERE c.id = ? AND c.group_id = ? AND c.project_id = ? AND c.status = "active" AND g.status = "active"', [channelId, groupId, post.project_id]);
  if (!ch) return { held: true, error: 'The chosen community group or channel no longer exists (or is archived).' };
  const r = await q('INSERT INTO mem_posts (workspace_id, project_id, group_id, channel_id, member_id, staff_user_id, title, body, status) VALUES ((SELECT workspace_id FROM projects WHERE id = ?), ?, ?, ?, NULL, ?, ?, ?, "visible")',
    [post.project_id, post.project_id, groupId, channelId, post.created_by ?? null, pm.title ? String(pm.title).slice(0, 160) : null, post.body]);
  return { published: true, externalId: String(r.insertId) };
}
