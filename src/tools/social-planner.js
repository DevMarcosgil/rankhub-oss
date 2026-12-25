// Social > Planner and Social > Ad Manager (GHL parity wave 2, lane 13), laid out with our own words.
// Planner tabs: Calendar | Compose | Bulk CSV | Recurring | Queues | RSS | Approvals | Comments | Statistics | Accounts.
// Ad Manager tabs: Campaigns | Lead forms | Conversions. Nothing on either page publishes or spends on its own: posts follow
// the publish gate and caps in src/social/scheduler.js, ads are drafts until an owner or admin presses Send and are created
// PAUSED, and every network without a credential says exactly which names are missing.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { can } from '../security.js';
import { config } from '../config.js';
import * as meta from '../integrations/meta.js';
import { saveProjectConnection } from '../connections.js';
import * as planner from '../social/planner.js';
import * as accountGroups from '../social/groups.js';
import * as approvalLinks from '../social/approval-links.js';
import * as notices from '../social/notices.js';
import * as health from '../social/health.js';
import * as mediaPipeline from '../social/media-pipeline.js';
import * as library from '../social/library.js';
import * as feeds from '../social/feeds.js';
import * as inbox from '../social/inbox.js';
import * as hooks from '../social/hooks.js';
import * as nets from '../social/networks.js';
import { CHANNELS, capsFromRules } from '../social/scheduler.js';
import * as ads from '../ads/manager.js';
import * as adMeta from '../ads/meta.js';
import * as adGoogle from '../ads/google.js';
import * as adConv from '../ads/conversions.js';
import * as adCreds from '../ads/creds.js';
import * as adTemplates from '../ads/templates.js'; // Batch T GHL-327
import * as adAudiences from '../ads/audiences.js'; // Batch T D-A5-033
import * as adPreview from '../ads/preview.js'; // Batch T D-A5-043
import * as adPixel from '../ads/pixel.js'; // Batch T D-A5-048
import * as adLeadSync from '../ads/lead-sync.js'; // Batch T D-A5-050
import * as adCustomValues from '../ads/custom-values.js'; // Batch T D-A5-034
import { listSmartLists } from '../crm/depth.js';

// Tests replace these so no test reaches a network.
export const deps = { http: undefined, fetchImpl: undefined, complete: undefined, adsHttp: undefined };

const OWNER_ONLY = new Set(['approve', 'reject', 'comment-send', 'save-connection', 'disconnect', 'hook-create', 'hook-toggle', 'ad-send', 'lead-form-send', 'conv-flush', 'approval-link-create', 'approval-link-revoke', 'notice-settings', 'media-settings', 'ad-edit-live', 'lead-sync-now', 'pixel-create']);
const TABS = [['calendar', 'Calendar'], ['compose', 'Compose'], ['bulk', 'Bulk CSV'], ['recurring', 'Recurring'], ['queues', 'Queues'], ['feeds', 'RSS'], ['approvals', 'Approvals'], ['comments', 'Comments'], ['stats', 'Statistics'], ['library', 'Library'], ['accounts', 'Accounts']];
const AD_TABS = [['campaigns', 'Campaigns'], ['forms', 'Lead forms'], ['conversions', 'Conversions']];
const link = (ctx, base, extra = {}) => `${base}?${new URLSearchParams({ project: String(ctx.project.id), ...extra })}`;
const list = (v) => [].concat(v ?? []).map(String).filter(Boolean);
// The page's second step posts confirm=yes; the API's confirm tick arrives as 1 (src/api/tools.js toQuery overwrites a params.confirm with it).
const yes = (v) => (v === '1' || v === 1 || v === true ? 'yes' : v);
const flag = (v) => v === true || v === '1' || v === 'on' || v === 'true' || v === 1;

const DONE = {
  compose: 'Saved. Nothing is published until its time, and only when it passes the publish gate.', 'bulk-import': 'Bulk upload finished.', approve: 'Approved.', reject: 'Rejected.',
  'recur-create': 'Recurring post saved.', 'recur-update': 'Recurring post updated.', 'recur-stop': 'Recurring post stopped.', 'queue-create': 'Queue saved.', 'queue-close': 'Queue closed.',
  'feed-add': 'Feed added. The first check only records what is already in it.', 'feed-remove': 'Feed removed.', 'comment-draft': 'Reply draft saved.', 'comment-handled': 'Marked as handled.',
  'comment-send': 'Reply posted.', 'save-connection': 'Saved.', disconnect: 'Disconnected.', 'hook-create': 'Webhook created.', 'hook-toggle': 'Saved.',
  'ad-save': 'Draft saved. Nothing was sent.', 'ad-delete': 'Draft deleted.', 'ad-send': 'Created in the ad platform. Every object is paused; turn it on there when you are ready.',
  'ad-clone': 'Cloned as a new draft. Nothing was sent.', 'ad-template-save': 'Template saved.', 'ad-template-use': 'Draft started from the template.', 'ad-template-delete': 'Template deleted.',
  'ad-edit-live': 'Changes sent to Meta. The campaign stays as it was switched there; nothing was turned on.', 'ad-preview-link': 'Preview link created. It is shown in the preview below — copy it now.', 'ad-preview-revoke': 'Preview link revoked.',
  'aud-save': 'Audience built from the smart list (hashed locally).', 'aud-lookalike': 'Lookalike audience recorded.', 'aud-uploaded': 'Audience marked with its Meta id.', 'aud-delete': 'Audience deleted.',
  'lead-map-save': 'Lead form mapping saved.', 'lead-sync-now': 'Sync finished.', 'pixel-save': 'Pixel recorded.', 'pixel-create': 'Pixel step done.', 'post-run-ad': 'Ad draft made from the post. Finish its budget and targeting in the Ad Manager.',
  'lead-form-save': 'Form draft saved.', 'lead-form-send': 'Form created on the Facebook Page.', 'conv-queue': 'Event queued. Nothing was sent.', 'conv-flush': 'Queued events sent.', 'review-to-post': 'Draft made and waiting for approval.',
  'bulk-import-partial': 'Bulk upload finished: good rows imported, bad rows listed with their errors.', 'retry-failed': 'The post is scheduled again for now; the publish job will try it.', 'queue-update': 'Queue saved.', 'queue-pause': 'Queue paused. Nothing new is assigned to it.', 'queue-resume': 'Queue resumed.', 'queue-reschedule': 'The waiting posts were put back into the queue slots.',
  'group-save': 'Account group saved.', 'group-delete': 'Account group deleted.', 'approval-link-create': 'Approval link created. The address is shown once — copy it now.', 'approval-link-revoke': 'Approval link revoked.', 'notice-settings': 'Notice settings saved.', 'media-settings': 'Watermark settings saved.', 'drive-import': 'File copied into the media library.', 'mark-manual': 'Marked as posted by hand.',
  'hashtag-save': 'Hashtag group saved.', 'hashtag-delete': 'Hashtag group deleted.', 'template-save': 'Template saved. Nothing was scheduled.', 'template-delete': 'Template deleted.',
  'view-save': 'Saved search added.', 'view-delete': 'Saved search deleted.', 'failed-copy': 'Copied to a new draft. Nothing was scheduled.',
};

async function monthCells(ctx, monthKey) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.test(monthKey || '') ? monthKey : new Date().toISOString().slice(0, 7);
  const start = new Date(`${m}-01T00:00:00Z`);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const rows = await q('SELECT id, channel, status, approval_status, body, COALESCE(scheduled_at, planned_at, published_at) AS at FROM social_posts WHERE project_id=? AND COALESCE(scheduled_at, planned_at, published_at) >= ? AND COALESCE(scheduled_at, planned_at, published_at) < ? ORDER BY at LIMIT 600', [ctx.project.id, start, end]);
  const days = [];
  for (let d = new Date(start); d < end; d = new Date(d.getTime() + 86400000)) days.push({ key: d.toISOString().slice(0, 10), dow: d.getUTCDay(), posts: [] });
  for (const r of rows) { const day = days.find((x) => x.key === new Date(r.at).toISOString().slice(0, 10)); if (day) day.posts.push({ id: r.id, channel: r.channel, status: r.approval_status === 'pending' ? 'pending approval' : r.status, body: String(r.body).slice(0, 80) }); }
  const prev = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  const next = end.toISOString().slice(0, 7);
  return { month: m, days, lead: start.getUTCDay(), prev, next, total: rows.length };
}

function variantsFrom(b, channels) {
  const out = {};
  for (const ch of channels) {
    const text = String(b[`text_${ch}`] || '').trim(); const media = String(b[`media_${ch}`] || '').trim();
    if (text || media) out[ch] = { text, mediaUrl: media };
  }
  return out;
}

registerTool('social/planner', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. The Social Planner belongs to a project (one per brand or business).' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  const tabs = TABS.filter(([k]) => k !== 'library' || library.enabled()); // the Library tab exists only when SOCIAL_LIBRARY_ENABLED=1
  const tab = tabs.some(([k]) => k === b.tab) ? b.tab : 'calendar';
  const vm = { state: 'ok', view: 'social-planner', source: { name: 'RankHub database (social_posts)', fetchedAt: new Date(), cost: 0 } };
  const extra = { tab, tabs, library: library.enabled(), base: '/social/planner', canManage: can(req.auth, 'admin'), channels: CHANNELS, caps: capsFromRules(), result: null, preview: null, aiDraft: null, saved: String(b.saved || '') };
  vm.extra = extra;
  vm.head = { title: 'Social Planner', tabs: tabs.map(([key, label]) => ({ label, href: link(ctx, '/social/planner', { tab: key }), active: key === tab })), actions: [] };
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const channels = planner.channelList(b.channels);
    const run = {
      'compose': async () => planner.compose(s, { text: b.text, mediaUrl: b.media_url, title: b.title, link: b.link, story: flag(b.story), channels, scheduledAt: b.scheduled_at, requireApproval: flag(b.require_approval), queueId: b.queue_id || undefined, verified: flag(b.verified), allowOverCap: flag(b.allow_over_cap), variants: variantsFrom(b, channels),
        // Batch S compose extras: category + first comment (columns), YouTube/IG/Pinterest/LinkedIn meta, FB background, story reminder.
        category: b.category || undefined, firstComment: b.first_comment || undefined, privacy: b.privacy || undefined, publishAt: b.publish_at || undefined, shorts: flag(b.shorts), thumbnailUrl: b.thumbnail_url || undefined, collaborators: String(b.collaborators || '').split(',').map((x) => x.trim()).filter(Boolean), locationId: b.location_id || undefined, boardId: b.board_id || undefined, postType: b.post_type || undefined, background: b.background || undefined, remindUserId: b.remind_user_id ? Number(b.remind_user_id) : undefined }),
      'preview': async () => planner.planCompose({ text: b.text, mediaUrl: b.media_url, title: b.title, story: flag(b.story), variants: variantsFrom(b, channels) }, channels).map((p) => p.preview),
      'bulk-preview': async () => planner.parseBulk(String(b.csv || '')),
      'bulk-import': async () => planner.importBulk(s, String(b.csv || ''), { requireApproval: flag(b.require_approval), verified: flag(b.verified) }),
      'approve': async () => planner.approve(s, b.post_id, { allowOverCap: flag(b.allow_over_cap) }),
      'reject': async () => planner.reject(s, b.post_id, b.reason),
      'recur-create': async () => planner.createRecurrence(s, { text: b.text, mediaUrl: b.media_url, channels, freq: b.freq, everyN: b.every_n, startAt: b.start_at, untilAt: b.until_at }),
      'recur-update': async () => planner.updateRecurrence(s, b.recurrence_id, { text: b.text, mediaUrl: b.media_url, channels, freq: b.freq, everyN: b.every_n, startAt: b.start_at, untilAt: b.until_at }),
      'recur-stop': async () => planner.stopRecurrence(s, b.recurrence_id),
      'queue-create': async () => planner.createQueue(s, { name: b.name, slots: b.slots, channels }),
      'queue-close': async () => planner.closeQueue(s, b.queue_id),
      'feed-add': async () => feeds.addFeed(s, { url: b.url, channels, needsApproval: b.needs_approval === undefined ? undefined : flag(b.needs_approval) }),
      'feed-remove': async () => feeds.removeFeed(s, b.feed_id),
      'feed-poll': async () => { const f = await one('SELECT * FROM social_rss_feeds WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(b.feed_id), s.workspaceId, s.projectId]); if (!f) throw Object.assign(new Error('Feed not found'), { crm: true, statusCode: 404 }); return feeds.pollFeed(f, deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}); },
      'comments-pull': async () => (b.network === 'instagram' ? inbox.pullInstagramComments(s, { http: deps.http }) : inbox.pullFacebookComments(s, { http: deps.http })),
      'comment-draft': async () => inbox.saveReplyDraft(s, b.comment_id, b.reply),
      'comment-handled': async () => inbox.markHandled(s, b.comment_id),
      'comment-send': async () => inbox.sendReply(s, b.comment_id, { http: deps.http }),
      'sync-posts': async () => inbox.syncPosts(s, { http: deps.http }),
      'refresh-stats': async () => inbox.refreshStats(s, { http: deps.http }),
      'review-to-post': async () => inbox.postFromReview(s, b.review_id, { channels: channels.length ? channels : ['facebook'] }),
      'ai-draft': async () => inbox.draftWithAi(s, { topic: b.topic, network: b.network || 'facebook', tone: b.tone || undefined }, deps.complete ? { complete: deps.complete } : {}),
      'save-connection': async () => saveConnection(ctx, s, b),
      'disconnect': async () => { const kind = nets.connectKinds().includes(b.kind) ? b.kind : null; if (!kind) throw Object.assign(new Error('Unknown network'), { crm: true, statusCode: 400 }); await q('DELETE FROM project_connections WHERE workspace_id=? AND project_id=? AND kind=?', [s.workspaceId, s.projectId, kind]); return { kind }; },
      'hook-create': async () => hooks.createHook(s, { kind: b.kind, name: b.name, appSecret: b.app_secret }),
      'hook-toggle': async () => hooks.setHook(s, b.hook_id, flag(b.active)),
      'hashtag-save': async () => library.saveHashtagGroup(s, { id: b.group_id, name: b.name, tags: b.tags }),
      'hashtag-delete': async () => library.deleteHashtagGroup(s, b.group_id, { confirm: yes(b.confirm) }),
      'template-save': async () => library.saveTemplate(s, { id: b.template_id, name: b.template_name, text: b.text, title: b.title, link: b.link, channels }),
      'template-delete': async () => library.deleteTemplate(s, b.template_id, { confirm: yes(b.confirm) }),
      'view-save': async () => library.saveView(s, { name: b.view_name, query: b.view_query }),
      'view-delete': async () => library.deleteView(s, b.view_id, { confirm: yes(b.confirm) }),
      'failed-copy': async () => planner.copyFailedToDraft(s, b.post_id),
      // Batch S actions.
      'bulk-import-partial': async () => planner.importBulkPartial(s, String(b.csv || ''), { requireApproval: flag(b.require_approval), verified: flag(b.verified) }),
      'retry-failed': async () => planner.retryFailed(s, b.post_id),
      'queue-update': async () => planner.updateQueue(s, b.queue_id, { name: b.name, slots: b.slots, channels, category: b.category }),
      'queue-pause': async () => planner.setQueuePaused(s, b.queue_id, true),
      'queue-resume': async () => planner.setQueuePaused(s, b.queue_id, false),
      'queue-reschedule': async () => planner.rescheduleQueue(s, b.queue_id),
      'group-save': async () => accountGroups.saveGroup(s, { id: b.group_id, name: b.name, channels }),
      'group-delete': async () => accountGroups.deleteGroup(s, b.group_id),
      'approval-link-create': async () => approvalLinks.createApprovalLink(s, { post_ids: String(b.post_ids || '').split(',').map(Number), password: b.link_password || '', days: b.link_days }),
      'approval-link-revoke': async () => approvalLinks.revokeApprovalLink(s, b.link_id),
      'notice-settings': async () => notices.saveNoticeSettings(s, { failed: b.n_failed === undefined ? undefined : flag(b.n_failed), approval: b.n_approval === undefined ? undefined : flag(b.n_approval), expiring: b.n_expiring === undefined ? undefined : flag(b.n_expiring), expired: b.n_expired === undefined ? undefined : flag(b.n_expired), recipients: b.n_recipients }),
      'media-settings': async () => mediaPipeline.saveMediaSettings(s, { media_id: b.wm_media_id, corner: b.wm_corner, pct: b.wm_pct, channels: String(b.wm_channels || '').split(',').map((x) => x.trim()).filter(Boolean) }),
      'drive-import': async () => mediaPipeline.importDriveMedia(s, String(b.drive_id || '')),
      'mark-manual': async () => planner.markPostedManually(s, b.post_id),
      'post-edit': async () => planner.editPost(s, b.post_id, { body: b.text, mediaUrl: b.media_url, category: b.category, firstComment: b.first_comment, scheduledAt: b.scheduled_at }), // GHL-289: the API/MCP edit path
      'post-run-ad': async () => { const p = await planner.getPost(s, b.post_id); return ads.draftFromPost(s, { text: p.body, image_url: p.media_url, link: p.link_url || '', name: `Post ad: ${String(p.body || '').slice(0, 60)}` }); }, // Batch T D-A5-040
      'queue-add': async () => planner.addToQueue(s, b.post_id, b.queue_id), // GHL-289
    };
    if (!run[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER_ONLY.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else {
      try {
        extra.result = await run[action]();
        vm.flash = DONE[action] || '';
        if (action === 'preview') { extra.preview = extra.result; vm.flash = ''; }
        else if (action === 'failed-copy') vm.flash = extra.result.ok ? DONE['failed-copy'] : `Not copied: ${extra.result.status}.`;
        else if (action === 'bulk-preview') { vm.flash = ''; }
        else if (action === 'ai-draft') { extra.aiDraft = extra.result; vm.flash = 'Draft written. Edit it, then compose. Nothing was saved.'; }
        else if (action === 'comments-pull') vm.flash = `Read ${extra.result.read} comments, ${extra.result.stored} new.`;
        else if (action === 'sync-posts') vm.flash = `Imported ${extra.result.imported} of ${extra.result.seen} posts.${extra.result.notes.length ? ` ${extra.result.notes.join('. ')}.` : ''}`;
        else if (action === 'refresh-stats') vm.flash = `Stored ${extra.result.stored} numbers.${extra.result.notes.length ? ` ${extra.result.notes.join('. ')}.` : ''}`;
        else if (action === 'feed-poll') vm.flash = extra.result.error ? `The feed could not be read: ${extra.result.error}` : `${extra.result.drafted} new post(s) drafted${extra.result.baseline ? ' (first check: existing items recorded only)' : ''}.`;
        else if (action === 'compose') {
          const bad = extra.result.results.filter((r) => !r.ok);
          vm.flash = bad.length ? `${extra.result.results.length - bad.length} saved, ${bad.length} not: ${bad.map((r) => `${r.channel} (${r.errors ? r.errors.join(' ') : r.reason === 'cap' ? `daily cap reached for ${r.cap.channel} on ${r.cap.day}` : r.reason === 'gate' ? `publish gate: ${(r.failing || []).join(', ')}; kept as a draft` : r.reason})`).join('; ')}` : DONE.compose;
        } else if (action === 'bulk-import') vm.flash = extra.result.errors.length ? `Nothing was created. ${extra.result.errors.length} row(s) need fixing.` : `${extra.result.created} post(s) created.`;
        if (!['preview', 'bulk-preview', 'ai-draft', 'comments-pull', 'sync-posts', 'refresh-stats', 'feed-poll', 'compose', 'bulk-import', 'hook-create', 'failed-copy'].includes(action)) vm.redirect = link(ctx, '/social/planner', { tab, saved: action });
      } catch (e) {
        if (e.code === 'needs_credentials') { vm.statusCode = 409; vm.flash = vm.error = `Not connected: ${e.message}`; extra.needs = e.needs || null; }
        else if (e.crm) { vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
        else throw e;
      }
    }
  }
  if (tab === 'calendar') {
    extra.cal = await monthCells(ctx, b.month);
    // Search (D-A5-018): a text filter on the post words, within this project only. social_posts has no workspace_id column;
    // the project was loaded for the signed-in workspace above.
    // Off unless the library is on: with SOCIAL_LIBRARY_ENABLED unset the calendar query is exactly the one it was before.
    const like = library.enabled() ? library.searchPattern(b.q) : null;
    extra.q = like ? String(b.q).trim().slice(0, 80) : '';
    extra.viewsOn = library.enabled() && config.crm?.socialSavedViews === true; // D-A5-018
    extra.views = await library.listViews(s); // D-A5-018: saved searches (empty unless CRM_SOCIAL_SAVED_VIEWS=1)
    const av = /^view:(\d+)$/.exec(String(b.ask || ''));
    if (av && extra.viewsOn) extra.askView = await library.readView(s, av[1]); // two-step delete, as for groups and templates
    extra.failedCopy = config.crm?.socialFailedCopy === true; // D-A5-026: a failed row offers Copy to draft
    extra.runAsAd = config.crm?.adsRunAsAd === true; // Batch T D-A5-040: a post row offers Run as ad
    const cols = 'id, channel, status, approval_status, body, COALESCE(scheduled_at, planned_at) AS at, error, post_url';
    const order = 'ORDER BY COALESCE(scheduled_at, planned_at, created_at) DESC LIMIT 100';
    extra.rows = like
      ? await q(`SELECT ${cols} FROM social_posts WHERE project_id=? AND body LIKE ? AND EXISTS (SELECT 1 FROM projects p WHERE p.id=social_posts.project_id AND p.workspace_id=?) ${order}`, [ctx.project.id, like, s.workspaceId])
      : await q(`SELECT ${cols} FROM social_posts WHERE project_id=? ${order}`, [ctx.project.id]);
  }
  if (tab === 'compose') {
    extra.templates = await library.listTemplates(s); // D-A5-029: start from a saved post (empty when the library is off)
    extra.groups = await library.listHashtagGroups(s); // D-A5-009: insert a hashtag group (empty when the library is off)
    extra.accountGroups = await accountGroups.listGroups(s); // Batch S D-A5-007: pick a named account group
    extra.bestTimes = await planner.bestTimes(s); // Batch S D-A5-003: suggested times from this project's own posts
    extra.disconnected = await health.disconnectedAccounts(s); // Batch S GHL-288: the reconnect banner rows
    if (b.template && library.enabled()) extra.prefill = await library.readTemplate(s, b.template);
    extra.queues = await planner.listQueues(s);
    extra.networks = Object.keys(nets.NETWORKS).map((k) => ({ key: k, label: nets.NETWORKS[k].label, max: nets.NETWORKS[k].max, connected: nets.NETWORKS[k].wired ? (k === 'facebook' ? meta.isConfigured() : true) : nets.isConnected(k), needs: nets.needs(k) }));
    extra.claude = (await import('../integrations/claude.js')).isConfigured();
    extra.reviews = await q('SELECT id, author, rating, source FROM crm_reviews WHERE workspace_id=? AND project_id=? AND rating>=4 ORDER BY reviewed_at DESC, id DESC LIMIT 20', [s.workspaceId, s.projectId]);
  }
  if (tab === 'library') {
    extra.groups = await library.listHashtagGroups(s);
    extra.templates = await library.listTemplates(s);
    // Edit forms (D-A5-009 rename or retag, D-A5-029 edit a template): each only when its own flag is on.
    extra.hashtagEdit = config.crm?.socialHashtagEdit === true;
    extra.templateEdit = config.crm?.socialTemplateEdit === true;
    const e = /^(hashtag|template):(\d+)$/.exec(String(b.edit || ''));
    if (e && e[1] === 'hashtag' && extra.hashtagEdit) extra.editGroup = await library.readHashtagGroup(s, e[2]);
    if (e && e[1] === 'template' && extra.templateEdit) extra.editTemplate = await library.readTemplate(s, e[2]);
    // Two-step delete: a GET names the item and shows a confirm form; only the POST with confirm=yes deletes it.
    const m = /^(hashtag|template):(\d+)$/.exec(String(b.ask || ''));
    if (m) {
      const item = m[1] === 'hashtag' ? await library.readHashtagGroup(s, m[2]) : await library.readTemplate(s, m[2]);
      extra.ask = item ? { kind: m[1], id: item.id, name: item.name } : null;
    }
  }
  if (tab === 'recurring') extra.recurrences = await planner.listRecurrences(s);
  if (tab === 'queues') { extra.queues = await planner.listQueues(s); extra.queueCalendars = {}; for (const qq of extra.queues) extra.queueCalendars[qq.id] = await planner.queueCalendar(s, qq.id); } // Batch S GHL-280
  if (tab === 'feeds') extra.feeds = await feeds.listFeeds(s);
  if (tab === 'approvals') { extra.pending = await planner.pendingApprovals(s); extra.approvalLinks = await approvalLinks.listApprovalLinks(s); extra.createdLink = extra.result && extra.result.url ? extra.result : null; } // Batch S D-A5-005
  if (tab === 'comments') { extra.comments = await inbox.listComments(s, { status: b.status }); extra.status = ['new', 'handled'].includes(b.status) ? b.status : ''; extra.facebook = meta.isConfigured(); extra.instagram = nets.isConnected('instagram'); }
  if (tab === 'stats') {
    const rows = await inbox.latestStats(s);
    extra.stats = rows.filter((r) => r.scope === 'page');
    extra.postStats = rows.filter((r) => r.scope === 'post');
  }
  if (tab === 'accounts') {
    extra.accounts = Object.keys(nets.NETWORKS).map((k) => ({ key: k, label: nets.NETWORKS[k].label, wired: !!nets.NETWORKS[k].wired, connected: nets.NETWORKS[k].wired ? (k === 'facebook' ? meta.isConfigured() : true) : nets.isConnected(k), needs: nets.needs(k), kind: nets.NETWORKS[k].kind || null }));
    extra.hooks = await hooks.listHooks(s);
    extra.appUrl = config.appUrl;
    extra.created = extra.result && extra.result.token ? extra.result : null;
    // Batch S: disconnect banner (GHL-288), notice settings (D-A5-010), watermark settings (D-A5-021), Drive files (D-A5-090).
    // GHL-264/265/267: the OAuth login entries (the flow itself lives in src/social/login.js + routes/social-login.js).
    extra.loginLinks = config.crm?.socialLogin ? ['facebook', 'instagram', 'linkedin'].map((p) => ({ provider: p, url: `/social/login/${p}?project=${ctx.project.id}` })) : [];
    extra.disconnected = await health.disconnectedAccounts(s);
    extra.noticeSettings = await notices.noticeSettings(s);
    extra.mediaSettings = await mediaPipeline.mediaSettings(s);
    extra.driveFiles = config.crm?.socialDriveMedia ? await mediaPipeline.listDriveMedia(s).catch(() => []) : [];
  }
  const pending = Number((await one('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=? AND approval_status="pending"', [ctx.project.id])).n);
  const fresh = Number((await one('SELECT COUNT(*) AS n FROM social_comments WHERE workspace_id=? AND project_id=? AND status="new"', [s.workspaceId, s.projectId])).n);
  vm.kpis = [{ label: 'Waiting for approval', value: pending }, { label: 'New comments', value: fresh }, { label: 'Networks connected', value: Object.keys(nets.NETWORKS).filter((k) => (nets.NETWORKS[k].wired ? (k === 'facebook' ? meta.isConfigured() : false) : nets.isConnected(k))).length, sub: 'of ' + Object.keys(nets.NETWORKS).length }];
  return vm;
});

// Saves one network's credential as an encrypted project connection. Values are validated by shape, never echoed back.
async function saveConnection(ctx, s, b) {
  const kind = String(b.kind || '');
  if (!nets.connectKinds().includes(kind)) throw Object.assign(new Error('Unknown network'), { crm: true, statusCode: 400 });
  const token = String(b.token || '').trim().replace(/^Bearer\s+/i, '');
  const tokenOk = /^[\x21-\x7e]{8,4096}$/.test(token);
  let values;
  if (kind === 'instagram') { if (!/^\d{5,25}$/.test(String(b.ig_user_id || ''))) throw bad('Enter the Instagram account id (digits)'); values = { igUserId: String(b.ig_user_id) }; }
  else if (kind === 'bluesky') { if (!/^[\w.-]+\.[\w.-]+$/.test(String(b.identifier || '')) || !/^[\x21-\x7e]{8,200}$/.test(String(b.password || ''))) throw bad('Enter the handle (name.bsky.social) and an app password'); values = { identifier: String(b.identifier), password: String(b.password) }; }
  else {
    if (!tokenOk) throw bad('Paste the access token');
    values = { token };
    if (kind === 'linkedin') { if (!/^urn:li:(organization|person):[\w-]+$/.test(String(b.author || ''))) throw bad('Enter the author, for example urn:li:organization:123456'); values.author = String(b.author); }
    if (kind === 'pinterest') { if (!/^\d{6,25}$/.test(String(b.board_id || ''))) throw bad('Enter the board id (digits)'); values.boardId = String(b.board_id); }
    if (kind === 'threads') { if (!/^\d{5,25}$/.test(String(b.user_id || ''))) throw bad('Enter the Threads user id (digits)'); values.userId = String(b.user_id); }
  }
  await saveProjectConnection(s.workspaceId, s.projectId, kind, values);
  return { kind };
}
const bad = (m) => Object.assign(new Error(m), { crm: true, statusCode: 400 });

// ---------- Ad Manager ----------

registerTool('social/ad-manager', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Ads belong to a project.' };
  const req = ctx.req; const b = req.query;
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  // Batch T tabs appear only while their flag is on; with every Batch T flag off this page is exactly what it was.
  const tabs = [...AD_TABS];
  if (adAudiences.audiencesOn()) tabs.push(['audiences', 'Audiences']);
  if (adLeadSync.leadSyncOn()) tabs.push(['leads', 'Lead ads']);
  if (adPixel.pixelOn()) tabs.push(['pixels', 'Pixels']);
  const tab = tabs.some(([k]) => k === b.tab) ? b.tab : 'campaigns';
  const extra = { tab, tabs, base: '/social/ad-manager', canManage: can(req.auth, 'admin'), result: null, creds: adCreds.status(), needs: adCreds.NEEDS, pageConnected: meta.isConfigured(), objectives: adMeta.OBJECTIVES, specials: adMeta.SPECIAL_CATEGORIES, ctas: adMeta.CTAS, leadFields: adMeta.LEAD_FIELDS, matchTypes: adGoogle.MATCH_TYPES, limits: { adsets: adMeta.MAX_ADSETS, ads: adMeta.MAX_ADS_PER_SET, groupAds: adGoogle.MAX_ADS_PER_GROUP }, saved: String(b.saved || ''), webhook: config.appUrl,
    t: { clone: !!config.crm?.adsClone, templates: adTemplates.templatesOn(), editLive: !!config.crm?.adsEditLive, previewLinks: adPreview.previewLinksOn(), customValues: adCustomValues.customValuesOn() } };
  const vm = { state: 'ok', view: 'social-ads', source: { name: 'RankHub database (ad_campaigns)', fetchedAt: new Date(), cost: 0 }, extra };
  vm.head = { title: 'Ad Manager', tabs: tabs.map(([key, label]) => ({ label, href: link(ctx, '/social/ad-manager', { tab: key }), active: key === tab })), actions: [] };
  if (req.method === 'POST') {
    const action = String(b.action || '');
    const run = {
      'ad-save': async () => {
        const platform = b.platform === 'google' ? 'google' : 'meta';
        const spec = platform === 'meta' ? metaSpecFrom(b) : googleSpecFrom(b);
        return ads.saveDraft(s, platform, spec, { id: b.campaign_id || null });
      },
      'ad-delete': async () => ads.remove(s, b.campaign_id),
      'ad-send': async () => ads.submitCampaign(s, b.campaign_id, { http: deps.adsHttp, verified: flag(b.verified) }),
      'lead-form-save': async () => ads.saveLeadForm(s, { name: b.name, questions: list(b.questions), privacy_url: b.privacy_url, privacy_text: b.privacy_text, follow_up_url: b.follow_up_url }),
      'lead-form-send': async () => ads.sendLeadForm(s, b.form_id, { http: deps.adsHttp }),
      'conv-queue': async () => adConv.queueConversion(s, { platform: b.platform, eventName: b.event_name, contactId: b.contact_id, valueCents: b.value_cents === '' ? null : b.value_cents, clickId: b.click_id, eventId: b.event_id }),
      'conv-flush': async () => adConv.flush(s, b.platform, { http: deps.adsHttp }),
      // Batch T actions (each module refuses with 404 while its flag is off).
      'ad-clone': async () => ads.cloneCampaign(s, b.campaign_id),
      'ad-template-save': async () => adTemplates.saveTemplate(s, { name: b.template_name, campaign_id: b.campaign_id || null, platform: b.platform, spec: b.spec_json ? JSON.parse(String(b.spec_json)) : null }),
      'ad-template-use': async () => adTemplates.draftFromTemplate(s, b.template_id, { name: b.template_use_name }),
      'ad-template-delete': async () => adTemplates.removeTemplate(s, b.template_id),
      'ad-edit-live': async () => ads.editSubmitted(s, b.campaign_id, { spec: b.spec_json ? JSON.parse(String(b.spec_json)) : undefined, status: b.live_status || undefined }, { http: deps.adsHttp, confirm: flag(b.confirm) }),
      'ad-preview-link': async () => adPreview.createPreviewLink(s, b.campaign_id, { days: b.link_days }),
      'ad-preview-revoke': async () => adPreview.revokePreviewLink(s, b.link_id),
      'aud-save': async () => adAudiences.buildFromSmartList(s, { name: b.aud_name, smart_list_id: b.smart_list_id }),
      'aud-lookalike': async () => adAudiences.buildLookalike(s, { name: b.aud_name, audience_id: b.audience_id, ratio_pct: b.ratio_pct }),
      'aud-uploaded': async () => adAudiences.markUploaded(s, b.audience_id, { external_id: b.external_id, matched_count: b.matched_count }),
      'aud-delete': async () => adAudiences.removeAudience(s, b.audience_id),
      'lead-map-save': async () => { const mapping = {}; for (const [k, v] of Object.entries(b)) { const m = /^map_(.+)$/.exec(k); if (m && String(v).trim()) mapping[m[1]] = String(v).trim(); } return adLeadSync.saveFormMap(s, { form_id: b.form_id, page_id: b.page_id, mapping, booking_calendar_id: b.booking_calendar_id }); },
      'lead-sync-now': async () => adLeadSync.syncNow(s, { form_id: b.form_id }, { http: deps.adsHttp }),
      'pixel-save': async () => adPixel.savePixel(s, { name: b.pixel_name, pixel_id: b.pixel_id }),
      'pixel-create': async () => adPixel.createPixel(s, { name: b.pixel_name }, { http: deps.adsHttp }),
    };
    if (!run[action]) { vm.statusCode = 400; vm.flash = vm.error = 'Unknown action'; }
    else if (OWNER_ONLY.has(action) && !can(req.auth, 'admin')) { vm.statusCode = 403; vm.flash = vm.error = 'Only an owner or admin can do this.'; }
    else {
      try {
        extra.result = await run[action]();
        vm.flash = DONE[action];
        if (action === 'ad-save' && extra.result.errors.length) vm.flash = `Draft saved with ${extra.result.errors.length} thing(s) to fix before it can be sent: ${extra.result.errors.slice(0, 3).join(' ')}`;
        else if (action === 'conv-flush') vm.flash = `${extra.result.sent} sent, ${extra.result.failed} failed.${extra.result.error ? ` ${extra.result.error}` : ''}`;
        else if (action === 'conv-queue' && !extra.result.queued) vm.flash = 'That event was already queued.';
        else if (action === 'ad-edit-live') vm.flash = extra.result.note ? extra.result.note : `Sent to Meta: ${extra.result.updated.join(', ')} (${extra.result.calls} call(s)).`;
        else if (action === 'ad-preview-link') { extra.createdLink = extra.result; vm.flash = `Preview link created: ${extra.result.url} (expires in ${extra.result.expires_in_days} days). Copy it now.`; }
        else if (action === 'lead-sync-now') vm.flash = `Sync finished: ${extra.result.imported} imported, ${extra.result.seen} already logged, ${extra.result.skipped} skipped of ${extra.result.fetched} fetched.`;
        else if (action === 'pixel-create' && extra.result.note) vm.flash = extra.result.note;
        if (['ad-delete', 'lead-form-save', 'ad-clone', 'ad-template-delete', 'aud-delete', 'ad-preview-revoke'].includes(action)) vm.redirect = link(ctx, '/social/ad-manager', { tab, saved: action });
      } catch (e) {
        if (e.code === 'needs_credentials') { vm.statusCode = 409; vm.flash = vm.error = `Not connected: ${e.message}`; extra.needs = { ...extra.needs, last: e.needs || null }; }
        else if (e.crm) { vm.statusCode = e.statusCode; vm.flash = vm.error = e.message; }
        else if (e.code === 'meta_error' || e.code === 'google_error') { vm.statusCode = 502; vm.flash = vm.error = `The ad platform refused it: ${e.message}`; }
        else throw e;
      }
    }
  }
  if (tab === 'campaigns') {
    extra.campaigns = await ads.list(s);
    extra.edit = b.edit ? await ads.read(s, b.edit).catch(() => null) : null;
    if (extra.t.templates) extra.templates = await adTemplates.listTemplates(s);
    if (b.preview) { // D-A5-043: the local preview of one campaign, rendered from its stored spec
      const c = await ads.read(s, b.preview).catch(() => null);
      if (c) { extra.previewFor = c; extra.previewHtml = adPreview.previewHtml(c.spec, { brand: ctx.project.name || 'Your business' }); extra.previewCss = adPreview.PREVIEW_CSS; if (extra.t.previewLinks) extra.previewLinks = await adPreview.listPreviewLinks(s, c.id); }
    }
    if (extra.t.customValues) { // D-A5-034: show what a draft's tokens resolve to, before anyone sends it
      if (extra.edit) { const r = await adCustomValues.resolveForProject(s, extra.edit.spec, { block: false }); extra.edit.resolvedSpec = r.spec; extra.edit.missingValues = r.missing; }
    }
  }
  if (tab === 'forms') extra.forms = await ads.listLeadForms(s);
  if (tab === 'audiences') { extra.audiences = await adAudiences.listAudiences(s); extra.smartLists = await listSmartLists(s); }
  if (tab === 'leads') { extra.formMaps = await adLeadSync.listFormMaps(s); extra.leadLog = await adLeadSync.listLeadLog(s); extra.leadForms = await ads.listLeadForms(s); extra.bookingCalendars = await q('SELECT id, name FROM crm_calendars WHERE workspace_id=? AND project_id=? AND active=1 AND deleted_at IS NULL ORDER BY name LIMIT 100', [s.workspaceId, s.projectId]); }
  if (tab === 'pixels') extra.pixels = await adPixel.listPixels(s);
  if (tab === 'conversions') {
    extra.conversions = await adConv.listConversions(s, { status: b.status });
    extra.contacts = (await q('SELECT id, name FROM crm_contacts WHERE workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL ORDER BY id DESC LIMIT 100', [s.workspaceId, s.projectId]));
  }
  vm.kpis = [{ label: 'Drafts', value: Number((await one('SELECT COUNT(*) AS n FROM ad_campaigns WHERE workspace_id=? AND project_id=? AND status="draft"', [s.workspaceId, s.projectId])).n) }, { label: 'Sent (paused)', value: Number((await one('SELECT COUNT(*) AS n FROM ad_campaigns WHERE workspace_id=? AND project_id=? AND status="submitted"', [s.workspaceId, s.projectId])).n) }, { label: 'Meta ads access', value: extra.creds.meta ? 'connected' : 'not connected', sub: extra.creds.meta ? '' : adCreds.NEEDS.meta.envVar }, { label: 'Google Ads access', value: extra.creds.google ? 'connected' : 'not connected', sub: extra.creds.google ? '' : adCreds.NEEDS.google.envVar }];
  return vm;
});

// Form fields -> specs. One ad set with up to three ads and one ad group with up to three ads are entered on the form; more
// are added by the JSON field (advanced), which is validated the same way.
function metaSpecFrom(b) {
  if (String(b.spec_json || '').trim()) { try { return JSON.parse(String(b.spec_json).slice(0, 200000)); } catch { throw bad('The JSON could not be read'); } }
  const ads = [1, 2, 3].map((i) => ({ name: b[`ad${i}_name`], message: b[`ad${i}_message`], headline: b[`ad${i}_headline`], link: b[`ad${i}_link`], image_url: b[`ad${i}_image`], cta: b[`ad${i}_cta`] || 'LEARN_MORE' })).filter((a) => a.message || a.link);
  const place = b.lat !== '' && b.lat != null && b.lng !== '' && b.lng != null ? { lat: b.lat, lng: b.lng, radius_miles: b.radius_miles || 15 } : {};
  return { name: b.name, objective: b.objective, special_ad_categories: list(b.special_ad_categories).length ? list(b.special_ad_categories) : ['NONE'], adsets: [{ name: b.adset_name, daily_budget_cents: Math.round(Number(b.daily_budget_dollars) * 100), targeting: { countries: b.countries ? String(b.countries).split(/[,\s]+/).filter(Boolean) : ['US'], age_min: b.age_min || 18, age_max: b.age_max || 65, ...place }, ads }] };
}
function googleSpecFrom(b) {
  if (String(b.spec_json || '').trim()) { try { return JSON.parse(String(b.spec_json).slice(0, 200000)); } catch { throw bad('The JSON could not be read'); } }
  const lines = (v) => String(v || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const ads = [1, 2, 3].map((i) => ({ headlines: lines(b[`ad${i}_headlines`]), descriptions: lines(b[`ad${i}_descriptions`]), final_url: b[`ad${i}_url`] })).filter((a) => a.headlines.length || a.final_url);
  return { name: b.name, daily_budget_cents: Math.round(Number(b.daily_budget_dollars) * 100), ad_groups: [{ name: b.group_name, cpc_bid_cents: Math.round(Number(b.cpc_dollars || 1) * 100), keywords: lines(b.keywords).map((text) => ({ text, match: b.match_type || 'PHRASE' })), ads }] };
}
