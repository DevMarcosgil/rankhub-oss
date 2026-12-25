import { withContext } from '../context.js';
// social_publish job: publishes due `social_posts` rows through Meta Graph when
// META_PAGE_TOKEN + META_PAGE_ID are set. Without them a post stays in its queue state
// and carries the exact 'needs' text in `error`; nothing is faked as published.
// payload: { postId? } (one post) or {} (every scheduled post whose time has come).
import { registerJob, enqueue } from '../jobs.js';
import { q, one } from '../db.js';
import * as meta from '../integrations/meta.js';
import { prePublishQA } from '../harvest/qa.js';
import { qaContextFor, projectFor } from '../harvest/qa-db.js';
import { publishGbpPost, pollSubmitted, RECONCILE_DAYS } from '../social/gbp.js';
import * as nets from '../social/networks.js';
import * as health from '../social/health.js';

// D-A5-006 (Batch S): after a Facebook/Instagram post publishes, its saved "first comment" goes up in the same job.
// A failure is written on the post (error column, status untouched) — the post itself never fails for its comment.
async function firstComment(post, pm, externalId, log) {
  const text = String(post.first_comment || pm.firstComment || '').trim();
  if (!text || !externalId) return;
  try {
    if (post.channel === 'facebook') await meta.postComment(externalId, text, { http: deps.http });
    else if (post.channel === 'instagram') await nets.postFirstComment('instagram', externalId, text, { http: deps.netHttp });
    else return;
  } catch (e) {
    await q('UPDATE social_posts SET error = ? WHERE id = ? AND project_id = ?', [`first comment failed: ${String(e.message).slice(0, 440)}`, post.id, post.project_id]);
    log('error', `social_publish first comment post ${post.id}: ${e.message}`);
  }
}

export const deps = { http: undefined, ghlHttp: undefined, sleep: undefined, netHttp: undefined };

registerJob('social_publish', async (job, { log = () => {} } = {}) => {
  const p = job.payload || {};
  const rows = p.postId
    ? await q('SELECT s.* FROM social_posts s JOIN projects p ON p.id = s.project_id WHERE s.id = ? AND s.status IN ("draft","scheduled","failed") AND s.external_id IS NULL AND (? IS NULL OR p.workspace_id = ?)', [p.postId, job.workspace_id ?? null, job.workspace_id ?? null])
    : await q('SELECT s.* FROM social_posts s JOIN projects p ON p.id = s.project_id WHERE s.status = "scheduled" AND s.external_id IS NULL AND s.scheduled_at IS NOT NULL AND s.scheduled_at <= NOW() AND (? IS NULL OR p.workspace_id = ?) ORDER BY s.scheduled_at LIMIT 20', [job.workspace_id ?? null, job.workspace_id ?? null]);
  const out = { attempted: rows.length, published: 0, held: 0, failed: 0 };
  for (const post of rows) {
    const tenant = await one('SELECT workspace_id FROM projects WHERE id=?', [post.project_id]);
    if (!tenant || (job.workspace_id && tenant.workspace_id !== job.workspace_id)) { out.held++; continue; }
    await withContext({ workspaceId: tenant.workspace_id, projectId: post.project_id, allowPaid: true }, async () => {
    // Publish gate (Phase H): every publish, scheduled or manual, passes prePublishQA. A block is never a pass.
    const owner = await one('SELECT workspace_id FROM projects WHERE id = ?', [post.project_id]);
    const pm = typeof post.meta === 'string' ? (() => { try { return JSON.parse(post.meta); } catch { return {}; } })() : post.meta || {};
    // ---- r12-seo ---- PR #120 residual: the gate gets the post's project (ctx.project), so a licence that project may
    // not state (900100 on the roofing site) blocks the scheduled publish too.
    const qctx = await qaContextFor({ projectId: post.project_id, workspaceId: owner?.workspace_id, excludeId: post.id });
    if (!qctx.project) qctx.project = await projectFor(post.project_id, owner?.workspace_id);
    const gate = prePublishQA({ channel: post.channel, text: post.body, mediaUrl: post.media_url || '', profile: `project:${post.project_id}`, postType: pm.gbpType ? String(pm.gbpType).toLowerCase() : undefined, offer: pm.offer }, qctx);
    if (!gate.ok) {
      await q('UPDATE social_posts SET status = "draft", error = ? WHERE id = ? AND status IN ("draft","scheduled","failed")', [`blocked by publish gate: ${gate.failing.join(', ')}`.slice(0, 500), post.id]);
      out.blocked = (out.blocked || 0) + 1;
      return;
    }
    // Wave 2 (lane 13): a post that still waits for approval, or was rejected, is never sent by any channel, scheduled or by hand.
    if (post.approval_status === 'pending' || post.approval_status === 'rejected') { out.held++; return; }
    // GHL-274 (Batch S): a community post never leaves the building — it becomes a mem_posts row in the chosen
    // group/channel. (Compose refused the channel unless CRM_SOCIAL_COMMUNITY is on.)
    if (post.channel === 'community') {
      const { publishCommunityPost } = await import('../social/community-posts.js');
      const claim = await q('UPDATE social_posts SET status = "submitting", error = NULL WHERE id = ? AND project_id = ? AND status IN ("draft","scheduled","failed") AND external_id IS NULL', [post.id, post.project_id]);
      if (!claim.affectedRows) { out.held++; return; }
      const r = await publishCommunityPost(post);
      if (r.published) {
        await q('UPDATE social_posts SET status = "published", external_id = ?, error = NULL, published_at = NOW() WHERE id = ? AND project_id = ? AND status = "submitting"', [r.externalId, post.id, post.project_id]);
        out.published++;
      } else {
        await q('UPDATE social_posts SET status = "draft", error = ? WHERE id = ? AND project_id = ? AND status = "submitting"', [String(r.error).slice(0, 500), post.id, post.project_id]);
        out.held++;
      }
      return;
    }
    if (post.channel === 'gbp') {
      const r = await publishGbpPost(post, { http: deps.ghlHttp, sleep: deps.sleep });
      if (r.published) out.published++; else if (r.held) out.held++; else if (r.failed) { out.failed++; log('error', `social_publish gbp post ${post.id}: ${r.error}`); } else out.submitted = (out.submitted || 0) + 1;
      return;
    }
    // Wave 2 (lane 13): the other networks publish through src/social/networks.js once their credential exists. Without
    // one the post stays queued and says exactly which names are missing; a post still waiting for approval never gets here
    // (approval keeps it a draft and the check above holds it).
    if (nets.NETWORKS[post.channel] && !nets.NETWORKS[post.channel].wired) {
      if (!nets.isConnected(post.channel)) {
        await q('UPDATE social_posts SET error = ? WHERE id = ? AND project_id = ?', [`needs ${nets.NETWORKS[post.channel].env.join(', ')}`, post.id, post.project_id]);
        out.held++;
        return;
      }
      const took = await q('UPDATE social_posts SET status = "submitting", claimed_at = NOW(), error = NULL WHERE id = ? AND project_id = ? AND status IN ("draft","scheduled","failed") AND external_id IS NULL', [post.id, post.project_id]);
      if (!took.affectedRows) { out.held++; return; }
      try {
        const r = await nets.publish(post.channel, { text: post.body, mediaUrl: post.media_url, title: pm.title, link: pm.link, story: !!post.story, privacy: pm.privacy, publishAt: pm.publishAt, shorts: !!pm.shorts, thumbnailUrl: pm.thumbnailUrl, collaborators: pm.collaborators, locationId: pm.locationId, boardId: pm.boardId, poll: pm.poll }, { http: deps.netHttp });
        await q('UPDATE social_posts SET status = "published", external_id = ?, post_url = ?, error = NULL, published_at = NOW() WHERE id = ? AND project_id = ? AND status = "submitting"', [String(r.externalId).slice(0, 191), r.url ? String(r.url).slice(0, 500) : null, post.id, post.project_id]);
        await health.recordSuccess(tenant.workspace_id, post.project_id, post.channel);
        await firstComment(post, pm, String(r.externalId), log);
        out.published++;
      } catch (e) {
        await health.recordAuthFailure(tenant.workspace_id, post.project_id, post.channel, health.authFromMessage(post.channel, e.message));
        { const { notifyEvent } = await import('../social/notices.js'); await notifyEvent({ workspaceId: tenant.workspace_id, projectId: post.project_id, userId: null }, 'failed', `${post.channel} post ${post.id}: ${String(e.message).slice(0, 200)}`); }
        // These three are raised before anything is sent, so the post is safe to put back; any other error may have
        // reached the network and is left "submitting" for a person to check there before retrying.
        if (['needs_credentials', 'invalid', 'unsupported'].includes(e.code)) {
          await q('UPDATE social_posts SET status = ?, error = ? WHERE id = ? AND project_id = ? AND status = "submitting"', [e.code === 'needs_credentials' ? 'scheduled' : 'draft', String(e.message).slice(0, 500), post.id, post.project_id]);
          out.held++;
        } else {
          await q('UPDATE social_posts SET error = ? WHERE id = ? AND project_id = ? AND status = "submitting"', [`Submission outcome unknown; check ${nets.NETWORKS[post.channel].label} before retrying. ${e.message}`.slice(0, 500), post.id, post.project_id]);
          out.held++;
          log('error', `social_publish ${post.channel} post ${post.id}: ${e.message}`);
        }
      }
      return;
    }
    if (post.channel !== 'facebook') {
      await q('UPDATE social_posts SET error = ? WHERE id = ?', [`channel ${post.channel} is not wired yet (Facebook Page only in this version)`, post.id]);
      out.held++;
      return;
    }
    if (!meta.isConfigured()) {
      await q('UPDATE social_posts SET error = ? WHERE id = ?', ['needs META_PAGE_TOKEN, META_PAGE_ID', post.id]);
      out.held++;
      return;
    }
    const claim = await q('UPDATE social_posts SET status = "submitting", error = NULL WHERE id = ? AND status IN ("draft","scheduled","failed") AND external_id IS NULL', [post.id]);
    if (!claim.affectedRows) { out.held++; return; }
    try {
      // GHL-276: a Story goes to photo_stories/video_stories. D-A5-015: a video post the composer marked as a Reel
      // goes through video_reels. Everything else is the feed/photo path (with an optional Place tag, D-A5-002).
      const mediaType = /\.(mp4|mov|m4v|webm)(\?|$)/i.test(post.media_url || '') ? 'video' : 'image';
      const r = post.story
        ? await meta.publishStory({ mediaUrl: post.media_url, mediaType }, { http: deps.http })
        : pm.postType === 'reel' && mediaType === 'video'
          ? await meta.publishReel({ mediaUrl: post.media_url, description: post.body }, { http: deps.http })
          : await meta.publishPost({ message: post.body, mediaUrl: post.media_url, link: pm.link, placeId: pm.locationId }, { http: deps.http });
      const externalId = String(r.id || r.post_id || '').slice(0, 191);
      if (!externalId) throw new Error('Facebook response did not identify the created post');
      await q('UPDATE social_posts SET status = "published", external_id = ?, error = NULL, published_at = NOW() WHERE id = ? AND status = "submitting"', [externalId, post.id]);
      await health.recordSuccess(tenant.workspace_id, post.project_id, 'facebook');
      await firstComment(post, pm, externalId, log);
      out.published++;
    } catch (e) {
      await health.recordAuthFailure(tenant.workspace_id, post.project_id, 'facebook', health.authFromMessage('facebook', e.message));
      { const { notifyEvent } = await import('../social/notices.js'); await notifyEvent({ workspaceId: tenant.workspace_id, projectId: post.project_id, userId: null }, 'failed', `facebook post ${post.id}: ${String(e.message).slice(0, 200)}`); }
      await q('UPDATE social_posts SET error = ? WHERE id = ? AND status = "submitting"', [`Submission outcome unknown; reconcile in Facebook before retrying. ${e.message}`.slice(0, 500), post.id]);
      out.held++;
      log('error', `social_publish post ${post.id}: ${e.message}`);
    }
      });
  }
  out.gbpPolled = await pollSubmitted({ http: deps.ghlHttp, workspaceId: job.workspace_id || null });
  return { done: true, result: out };
});

// D-A5-011 (Batch S): the story reminder. Instagram stories are posted by hand, so at the scheduled time the named
// teammate gets an in-app push linking to the planner, which shows the media and the caption to copy; their
// "mark posted" confirm (planner.markPostedManually) closes the row. A story already published needs no reminder.
registerJob('social_story_reminder', async (job) => {
  const p = job.payload || {};
  const rows = await q('SELECT s.*, pr.workspace_id FROM social_posts s JOIN projects pr ON pr.id = s.project_id WHERE s.id = ? AND (? IS NULL OR pr.workspace_id = ?)', [p.postId, job.workspace_id ?? null, job.workspace_id ?? null]);
  const post = rows[0];
  if (!post || post.status === 'published') return { done: true };
  let meta = {}; try { meta = JSON.parse(post.meta || '{}'); } catch { meta = {}; }
  const userId = Number(meta.remindUserId || 0);
  if (!userId) return { done: true };
  const { notify } = await import('../crm/notifications.js');
  await notify({ workspaceId: post.workspace_id, projectId: post.project_id, userId: null }, [userId], { kind: 'workflow_notification', title: 'Time to post the story', body: `Open the planner to copy the caption and download the media for story ${post.id}, then confirm it as posted.`, url: `/social/planner?project=${post.project_id}` }).catch(() => {});
  return { done: true };
});

// 2026-10-07: nothing enqueued the sweep form of this job ({} payload), so a scheduled post only ever
// published when someone pressed Publish by hand (the Oct 4 CRR post sat "scheduled" for 3 days).
// Called from scheduleJobs every tick: one deduped sweep per 15-minute slot, and only when there is work: a post is
// due, a GBP post is waiting on GoHighLevel ("submitted"), or a GBP post's outcome is unknown ("submitting").
// 2026-10-12: polling used to run only when another post came due, so post 12 (due 10-09) was marked published on
// 10-11 and post 15 sat "submitted" for days.
export async function ensureSocialPublishSweep() {
  const due = await q(`SELECT COUNT(*) AS n FROM social_posts WHERE (status = "scheduled" AND external_id IS NULL AND scheduled_at IS NOT NULL AND scheduled_at <= NOW())
    OR (channel = "gbp" AND status = "submitted" AND external_id IS NOT NULL AND created_at >= NOW() - INTERVAL ${RECONCILE_DAYS} DAY)
    OR (channel = "gbp" AND status = "submitting" AND external_id IS NULL AND account_id IS NOT NULL AND error IS NOT NULL AND COALESCE(claimed_at, scheduled_at) >= NOW() - INTERVAL ${RECONCILE_DAYS} DAY)`).catch(() => [{ n: 0 }]);
  if (!Number(due[0]?.n || 0)) return 0;
  const slot = new Date(Math.floor(Date.now() / 900000) * 900000).toISOString().slice(0, 16);
  await enqueue('social_publish', { key: `social:sweep:${slot}` }, { dedupe: true });
  return Number(due[0].n);
}
