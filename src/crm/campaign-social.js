// src/crm/campaign-social.js - KW Wave 3 F10: social post scheduling inside Campaigns.
// KW's Marketing surface puts social posts beside email and direct mail; RankHub kept
// social in its own toolkit. This is the bridge, in one direction only: a campaign can
// hand its words to the Social planner as a SCHEDULED DRAFT — a social_posts row held
// as a draft with approval_status 'pending' and the intended time in planned_at, made
// by the planner's own compose path with requireApproval. Campaigns never publishes:
// the post reaches an audience only when someone approves and schedules it inside the
// social toolkit, through that toolkit's own gates (the publish QA, the per-day caps,
// the approval flow). The campaign link rides in the post's meta as campaignId, so the
// campaign page can list exactly the drafts it made.
import { q, one } from '../db.js';
import { fail, idOf } from './store.js';
import { compose } from '../social/planner.js';
import { CHANNELS } from '../social/scheduler.js';

// Channels a campaign may target: the social store's own list, minus the two that are
// not plain posts (a Facebook group plan and the internal community surface).
export const SOCIAL_CHANNELS = CHANNELS.map((c) => c.key).filter((k) => !['fb_group', 'community'].includes(k));

const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

export async function scheduleFromCampaign(scope, input) {
  const k = await one('SELECT * FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.campaign_id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  const channels = (Array.isArray(input.channels) ? input.channels : String(input.channels || '').split(','))
    .map((c) => String(c).trim()).filter(Boolean);
  if (!channels.length) fail(400, 'Choose at least one social channel');
  for (const c of channels) if (!SOCIAL_CHANNELS.includes(c)) fail(400, `Unknown social channel ${c}`);
  const text = stripHtml(input.text || k.body);
  if (!text) fail(400, 'Write the post first');
  const out = await compose(scope, {
    channels, text,
    scheduledAt: input.scheduled_at || null,
    requireApproval: '1', // the whole point: a held draft in Social, never a Campaigns-side publish
  });
  const posts = [];
  for (const r of out.results) {
    if (!r.id) { posts.push({ channel: r.channel, ok: false, reason: r.reason || 'preview', errors: r.errors || [] }); continue; }
    await q("UPDATE social_posts SET meta=JSON_MERGE_PATCH(COALESCE(meta, '{}'), ?) WHERE id=? AND project_id=?",
      [JSON.stringify({ campaignId: Number(k.id) }), r.id, scope.projectId]);
    posts.push({ channel: r.channel, ok: true, id: Number(r.id), status: r.status });
  }
  return { campaign_id: Number(k.id), posts };
}

// The drafts (and later, scheduled/published posts) one campaign made, newest first.
export async function campaignSocialDrafts(scope, campaignId) {
  const id = idOf(campaignId, 'Campaign');
  const rows = await q(`SELECT id, channel, status, approval_status, planned_at, scheduled_at, published_at, body, created_at
    FROM social_posts WHERE project_id=? AND JSON_EXTRACT(meta, '$.campaignId') = ? ORDER BY id DESC LIMIT 50`,
    [scope.projectId, id]);
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}
