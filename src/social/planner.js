// Social Planner (GHL parity wave 2, lane 13): compose for several networks at once with per-network text and media,
// approval before anything is scheduled, CSV bulk scheduling, recurring posts and category queues. Every post is a
// social_posts row and still goes through schedulePost (src/social/scheduler.js): the publish gate, the per-platform
// daily cap and the draft fallback are unchanged. Nothing here publishes; the social_publish job does, and only a row
// in status 'scheduled' (never 'draft', 'queued' or an unapproved one) is picked up.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { parseCsv } from '../util/csv.js';
import { schedulePost, CHANNELS, capBlock, capsFromRules } from './scheduler.js';
import { preview, NETWORKS, extractMentions } from './networks.js';
import { config } from '../config.js';

export const CHANNEL_KEYS = CHANNELS.map((c) => c.key);
export const MAX_BULK_ROWS = 90; // the most posts one CSV schedules (GHL documents "about 90")
export const RECUR_FREQS = ['daily', 'weekly', 'monthly', 'yearly'];
const HORIZON_DAYS = 21;

const normText = (s) => String(s || '').toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim(); // the same normalisation as the gate (src/harvest/qa.js)
const flag = (v) => v === true || v === 1 || v === '1' || v === 'on' || v === 'true' || v === 'yes';
const clean = (v, max) => String(v ?? '').trim().slice(0, max);

/** "2026-11-02T09:00" (treated as UTC, like the poster form) or a full ISO string -> Date, else null. */
export function parseWhen(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const d = new Date(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}:00Z` : /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T09:00:00Z` : s);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function channelList(v) {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[|;,\s]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  return [...new Set(list)];
}

/**
 * The per-network view of one compose. `input` = { text, mediaUrl, title, story, variants: { network: { text, mediaUrl, title } } }.
 * Returns [{ channel, post, preview }] in channel order; unknown channels are an error the caller sees.
 */
export function planCompose(input, channels) {
  const out = [];
  for (const ch of channels) {
    if (!CHANNEL_KEYS.includes(ch)) fail(400, `Unknown channel ${clean(ch, 20)}`);
    const v = input.variants?.[ch] || {};
    const post = { text: clean(v.text || input.text, 5000), mediaUrl: clean(v.mediaUrl || input.mediaUrl, 1000), title: clean(v.title || input.title, 120), story: flag(input.story) && !!NETWORKS[ch]?.stories, link: clean(input.link, 1000),
      // Batch S fields the preview validates (collaborators vs Stories, poll shape) and the publisher consumes.
      collaborators: Array.isArray(v.collaborators || input.collaborators) ? (v.collaborators || input.collaborators) : undefined,
      locationId: clean(v.locationId || input.locationId, 64) || undefined, poll: v.poll || input.poll || undefined };
    // facebook / gbp / fb_group have no entry in NETWORKS; their limits are enforced by the publish gate.
    out.push({ channel: ch, post, preview: NETWORKS[ch] ? preview(ch, post) : { network: ch, label: CHANNELS.find((c) => c.key === ch)?.label || ch, text: post.text.slice(0, 700), length: post.text.length, errors: post.text ? [] : ['Write some text.'], warnings: [], ok: !!post.text } });
  }
  // The publish gate blocks identical text queued on two profiles (SPL-G2, "one profile, one voice"). Say so here, before
  // anything is written, so the author writes each network its own words instead of getting drafts the gate stopped.
  const seen = new Map();
  for (const p of out) {
    const n = normText(p.post.text);
    if (n.length < 20) continue;
    if (seen.has(n)) { p.preview.errors.push(`Same words as ${seen.get(n)}. Identical text on several profiles is blocked (SPL-G2); write this network its own text.`); p.preview.ok = false; } else seen.set(n, p.channel);
  }
  return out;
}

const stamp =() => crypto.randomBytes(8).toString('hex');

/**
 * compose(scope, input) -> { groupId, results: [{ channel, ok, id?, status?, reason?, errors? }] }
 *   requireApproval: nothing is scheduled; the post waits as a draft with approval_status 'pending' and planned_at.
 *   queueId: the post waits in that queue (status 'queued') until fillQueues gives it a slot.
 *   story: Facebook / Instagram Story (needs media).
 * A network whose preview has errors is refused with the errors; no row is written for it.
 */
export async function compose(scope, input, { extra = {} } = {}) {
  const channels = channelList(input.channels);
  if (!channels.length) fail(400, 'Choose at least one channel');
  if (channels.length > CHANNELS.length) fail(400, 'Too many channels');
  // GHL-274: the community channel exists only with its flag; without it the channel is not offered at all.
  if (channels.includes('community') && config.crm?.socialCommunity !== true) fail(404, 'Posting to community groups is not turned on for this install.');
  if (channels.includes('community') && !(input.communityGroupId && input.communityChannelId)) fail(400, 'Choose the community group and channel to post into');
  const when = parseWhen(input.scheduledAt);
  if (input.scheduledAt && !when) fail(400, 'Use a valid date and time');
  const approval = flag(input.requireApproval);
  let queue = null;
  if (input.queueId) {
    queue = await one('SELECT id, channels FROM social_queues WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(input.queueId), scope.workspaceId, scope.projectId]);
    if (!queue) fail(404, 'Queue not found');
    const allowed = channelList(queue.channels);
    const outside = channels.filter((c) => !allowed.includes(c));
    if (outside.length) fail(400, `This queue posts to ${allowed.join(', ')}; ${outside.join(', ')} is not one of them`);
  }
  const groupId = stamp();
  const results = [];
  // D-A5-008 (Batch S): a Facebook background text post renders its text on the chosen colour first; the rendered
  // image becomes the Facebook post's photo (the Graph API has no background parameter for Page posts).
  let bgUrl = null;
  if (config.crm?.socialFbBackground && input.background && channels.includes('facebook')) {
    try {
      const { renderTextBackground } = await import('./media-pipeline.js');
      const { uploadToLibrary } = await import('../crm/media-library.js');
      const savedBg = await uploadToLibrary(scope, { buffer: renderTextBackground(String(input.body || ''), String(input.background)), filename: `fb-background-${Date.now()}.png` });
      bgUrl = savedBg?.url || null;
    } catch { bgUrl = null; }
  }
  for (const p of planCompose(input, channels)) {
    if (!p.preview.ok) { results.push({ channel: p.channel, ok: false, reason: 'preview', errors: p.preview.errors }); continue; }
    const holdOut = approval || queue; // written as a draft first; scheduling happens on approval / when a slot is assigned
    const r = await schedulePost({ workspaceId: scope.workspaceId, projectId: scope.projectId, channel: p.channel, body: p.post.text, mediaUrl: (p.channel === 'facebook' && bgUrl) || p.post.mediaUrl || null, scheduledAt: holdOut ? null : when, verified: flag(input.verified), allowOverCap: flag(input.allowOverCap) });
    if (r.id) {
      const sets = ['group_id=?', 'created_by=?', 'story=?'];
      const args = [groupId, scope.userId ?? null, p.post.story ? 1 : 0];
      if (extra.recurrenceId) { sets.push('recurrence_id=?', 'planned_at=?'); args.push(extra.recurrenceId, extra.plannedAt); }
      if (extra.rssFeedId) { sets.push('rss_feed_id=?'); args.push(extra.rssFeedId); }
      if (r.ok && approval) { sets.push('approval_status="pending"', 'planned_at=?'); args.push(when); }
      if (r.ok && queue) { sets.push('status="queued"', 'queue_id=?'); args.push(queue.id); }
      // Batch S: the category label (GHL-280) and the first comment (D-A5-006) are columns, not meta.
      if (input.category !== undefined) { sets.push('category=?'); args.push(clean(input.category, 80)); }
      if (input.firstComment) { sets.push('first_comment=?'); args.push(clean(input.firstComment, 2200)); }
      await q(`UPDATE social_posts SET ${sets.join(', ')} WHERE id=? AND project_id=?`, [...args, r.id, scope.projectId]);
      // Batch S compose extras ride in meta, read by the publish job: YouTube privacy/publishAt/Shorts/thumbnail
      // (GHL-270), Instagram collaborators + Place id (D-A5-004/002), Pinterest board (GHL-271), LinkedIn poll
      // (D-A5-017), post type (reel/story), @mentions (D-A5-001), the community target (GHL-274).
      const meta = { title: p.post.title || undefined, link: p.post.link || undefined,
        privacy: ['private', 'unlisted', 'public'].includes(input.privacy) ? input.privacy : undefined,
        publishAt: input.publishAt || undefined, shorts: flag(input.shorts) || undefined, thumbnailUrl: clean(input.thumbnailUrl, 1000) || undefined,
        collaborators: Array.isArray(input.collaborators) && input.collaborators.length ? input.collaborators.slice(0, 3).map((u) => String(u).replace(/^@/, '').slice(0, 30)) : undefined,
        locationId: clean(input.locationId, 64) || undefined, boardId: clean(input.boardId, 64) || undefined,
        poll: input.poll && typeof input.poll === 'object' ? input.poll : undefined,
        postType: ['reel', 'story', 'post'].includes(input.postType) ? input.postType : (p.post.story ? 'story' : undefined),
        mentions: extractMentions(p.post.text).length ? extractMentions(p.post.text) : undefined,
        communityGroupId: p.channel === 'community' ? Number(input.communityGroupId) || undefined : undefined,
        communityChannelId: p.channel === 'community' ? Number(input.communityChannelId) || undefined : undefined,
        remindUserId: Number(input.remindUserId) > 0 ? Number(input.remindUserId) : undefined };
      if (Object.values(meta).some((v) => v !== undefined)) await q("UPDATE social_posts SET meta=JSON_MERGE_PATCH(COALESCE(meta, '{}'), ?) WHERE id=? AND project_id=?", [JSON.stringify(meta), r.id, scope.projectId]);
    }
    results.push({ channel: p.channel, ...r, status: r.ok && approval ? 'pending approval' : r.ok && queue ? 'queued' : r.status });
  }
  // D-A5-010 (Batch S): a post waiting for approval raises the planner notice (settings decide who hears about it).
  if (results.some((r) => r.status === 'pending approval')) { const { notifyEvent } = await import('./notices.js'); await notifyEvent(scope, 'approval', `${results.filter((r) => r.status === 'pending approval').length} post(s) from one compose are waiting for approval.`); }
  // D-A5-011 (Batch S): a story with a named teammate gets a reminder job at its scheduled time — Instagram stories
  // are posted by hand, so the job pushes the teammate the media + caption page; their confirm marks it posted.
  if (Number(input.remindUserId) > 0 && when) {
    const { enqueue } = await import('../jobs.js');
    for (const r of results) if (r.id && r.status !== 'pending approval') await enqueue('social_story_reminder', { postId: r.id }, { workspaceId: scope.workspaceId, runAfter: when }).catch(() => {});
  }
  // D-A5-012/021 (Batch S): per-network resized (and watermarked) copies are made now, at schedule time. Each post
  // here is single-channel, so the copy simply becomes that post's media. Best effort: any failure keeps the original.
  if (config.crm?.socialResize) {
    try {
      const { prepareMedia } = await import('./media-pipeline.js');
      for (const r of results) {
        if (!r.id) continue;
        const post = await one('SELECT media_url FROM social_posts WHERE id=? AND project_id=?', [r.id, scope.projectId]);
        if (!post?.media_url) continue;
        const copies = await prepareMedia(scope, { media: [post.media_url], channels: [r.channel] });
        const copy = copies[post.media_url]?.[r.channel];
        if (copy) await q('UPDATE social_posts SET media_url=? WHERE id=? AND project_id=?', [copy, r.id, scope.projectId]);
      }
    } catch { /* copies are an enhancement, never a blocker */ }
  }
  return { groupId, results };
}

// GHL-289 (Batch S): the planner API surface — read one post, list posts, edit a draft, put a draft into a queue.
// The REST routes and MCP tools call these; the page keeps its own paths. Edits touch drafts only: a scheduled or
// published post is never rewritten through the API.
export async function getPost(scope, id) {
  // social_posts carries no workspace_id; the project id is the scope (callers verify the project is theirs).
  const post = await one('SELECT * FROM social_posts WHERE id=? AND project_id=?', [Number(id), scope.projectId]);
  if (!post) fail(404, 'Post not found');
  return post;
}
export async function listPosts(scope, { status = '', channel = '', limit = 100 } = {}) {
  const w = ['project_id=?']; const args = [scope.projectId];
  if (status) { w.push('status=?'); args.push(String(status).slice(0, 20)); }
  if (channel) { w.push('channel=?'); args.push(String(channel).slice(0, 30)); }
  return q(`SELECT id, channel, status, approval_status, body, media_url, scheduled_at, planned_at, category, queue_id, created_at FROM social_posts WHERE ${w.join(' AND ')} ORDER BY id DESC LIMIT ?`, [...args, Math.min(500, Math.max(1, Number(limit) || 100))]);
}
export async function editPost(scope, id, input) {
  const post = await getPost(scope, id);
  if (!['draft', 'queued'].includes(post.status)) fail(409, `A ${post.status} post cannot be edited through the API`);
  const sets = []; const args = [];
  if (input.body !== undefined) { sets.push('body=?'); args.push(clean(input.body, 10000)); }
  if (input.mediaUrl !== undefined) { sets.push('media_url=?'); args.push(input.mediaUrl ? clean(input.mediaUrl, 1000) : null); }
  if (input.category !== undefined) { sets.push('category=?'); args.push(clean(input.category, 80) || null); }
  if (input.firstComment !== undefined) { sets.push('first_comment=?'); args.push(clean(input.firstComment, 2200) || null); }
  if (input.scheduledAt !== undefined) { const when = parseWhen(input.scheduledAt); if (input.scheduledAt && !when) fail(400, 'Use a valid date and time'); sets.push('planned_at=?'); args.push(when); }
  if (!sets.length) fail(400, 'Nothing to change');
  await q(`UPDATE social_posts SET ${sets.join(', ')} WHERE id=? AND project_id=?`, [...args, post.id, scope.projectId]);
  return getPost(scope, post.id);
}
export async function addToQueue(scope, postId, queueId) {
  const post = await getPost(scope, postId);
  if (post.status !== 'draft') fail(409, 'Only a draft can be put into a queue');
  const queue = await one('SELECT id, channels FROM social_queues WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(queueId), scope.workspaceId, scope.projectId]);
  if (!queue) fail(404, 'Queue not found');
  if (!channelList(queue.channels).includes(post.channel)) fail(400, `This queue does not post to ${post.channel}`);
  await q("UPDATE social_posts SET status='queued', queue_id=? WHERE id=? AND project_id=?", [queue.id, post.id, scope.projectId]);
  return { id: post.id, queue_id: queue.id, status: 'queued' };
}

// D-A5-011 (Batch S): the teammate posted the story by hand (from the reminder) — the row closes as published with
// no external id, and the note says how it got there. Only a scheduled/draft story can be confirmed this way.
export async function markPostedManually(scope, id) {
  const post = await one('SELECT id, story, status FROM social_posts WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!post) fail(404, 'Post not found');
  if (!post.story) fail(400, 'Only a story is confirmed by hand');
  if (!['scheduled', 'draft'].includes(post.status)) fail(409, `This post is ${post.status}`);
  await q("UPDATE social_posts SET status='published', published_at=NOW(), error='Posted by hand (story reminder)' WHERE id=? AND project_id=?", [post.id, scope.projectId]);
  return { id: post.id, status: 'published', manual: true };
}

// ---------- approval ----------

export async function pendingApprovals(scope) {
  return q('SELECT id, channel, body, media_url, planned_at, created_by, created_at, group_id FROM social_posts WHERE project_id=? AND approval_status="pending" ORDER BY planned_at IS NULL, planned_at, id LIMIT 200', [scope.projectId]);
}

/** Approve: the post takes its planned time and becomes 'scheduled' (or stays a draft with no time). The daily cap is checked now. */
export async function approve(scope, id, { allowOverCap = false } = {}) {
  const post = await one('SELECT id, channel, planned_at, status FROM social_posts WHERE id=? AND project_id=? AND approval_status="pending"', [Number(id), scope.projectId]);
  if (!post) fail(404, 'No post is waiting for approval with that id');
  if (post.planned_at && !allowOverCap) {
    const block = await capBlock(scope.projectId, post.channel, new Date(post.planned_at));
    if (block) fail(409, `${block.channel} already has ${block.have} of ${block.perDay} posts on ${block.day} (${block.rule}). Pick another day or approve with the cadence override.`);
  }
  const r = await q('UPDATE social_posts SET approval_status="approved", status=?, scheduled_at=?, error=NULL WHERE id=? AND project_id=? AND approval_status="pending"', [post.planned_at ? 'scheduled' : 'draft', post.planned_at, post.id, scope.projectId]);
  if (!r.affectedRows) fail(409, 'This post was already decided');
  return { id: post.id, status: post.planned_at ? 'scheduled' : 'draft' };
}

export async function reject(scope, id, reason = '') {
  const r = await q('UPDATE social_posts SET approval_status="rejected", status="draft", scheduled_at=NULL, error=? WHERE id=? AND project_id=? AND approval_status="pending"', [`rejected: ${clean(reason, 300) || 'no reason given'}`, Number(id), scope.projectId]);
  if (!r.affectedRows) fail(404, 'No post is waiting for approval with that id');
  return { id: Number(id) };
}

// ---------- bulk CSV ----------

const COLUMN_ALIASES = { text: ['text', 'post', 'caption', 'summary', 'message'], channels: ['channels', 'networks', 'accounts', 'channel'], date: ['date', 'schedule', 'scheduled_at', 'datetime', 'publish_at', 'time'], media_url: ['media_url', 'media', 'image', 'image_url', 'video_url'], title: ['title'], link: ['link', 'url'], story: ['story'], approval: ['approval', 'needs_approval', 'requires_approval'],
  // GHL-277 (Batch S): per-row post type (story | reel | post), the queue to file the row under, and its category.
  type: ['type', 'post_type'], queue: ['queue', 'queue_name'], category: ['category'] };

/**
 * Pure. parseBulk(csvText) -> { rows: [{ line, text, channels[], scheduledAt (ISO) | null, mediaUrl, title, link, story, requireApproval }], errors: [{ line, error }] }.
 * The first row is the header. At most MAX_BULK_ROWS data rows. Nothing is created here.
 */
export function parseBulk(text) {
  const table = parseCsv(text, { maxBytes: 600000 });
  if (!table.length) fail(400, 'The CSV is empty');
  const header = table[0].map((h) => String(h).trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const col = {};
  for (const [k, names] of Object.entries(COLUMN_ALIASES)) { const i = header.findIndex((h) => names.includes(h)); if (i >= 0) col[k] = i; }
  const variantCols = {};
  header.forEach((h, i) => { const m = /^text_([a-z_]+)$/.exec(h); if (m && CHANNEL_KEYS.includes(m[1])) variantCols[m[1]] = i; });
  if (col.text == null) fail(400, 'The CSV needs a "text" column');
  if (col.channels == null) fail(400, 'The CSV needs a "channels" column (for example facebook;instagram)');
  const data = table.slice(1);
  if (!data.length) fail(400, 'The CSV has a header and no posts');
  if (data.length > MAX_BULK_ROWS) fail(400, `A CSV schedules at most ${MAX_BULK_ROWS} posts; this has ${data.length}. Split it.`);
  const rows = []; const errors = []; const rowsVariants = new Map();
  data.forEach((cells, i) => {
    const line = i + 2;
    const get = (k) => (col[k] == null ? '' : String(cells[col[k]] ?? '').trim());
    const channels = channelList(get('channels'));
    const bad = [];
    if (!get('text')) bad.push('text is empty');
    if (!channels.length) bad.push('no channels');
    for (const ch of channels) if (!CHANNEL_KEYS.includes(ch)) bad.push(`unknown channel ${clean(ch, 20)}`);
    const dateRaw = get('date');
    const when = parseWhen(dateRaw);
    if (dateRaw && !when) bad.push(`date "${clean(dateRaw, 30)}" is not a valid date`);
    if (when && when.getTime() < Date.now() - 60000) bad.push('date is in the past');
    if (!bad.length) {
      const variants = {};
      for (const [ch, i] of Object.entries(variantCols)) { const t = String(cells[i] ?? '').trim(); if (t && channels.includes(ch)) variants[ch] = { text: t }; }
      const view = planCompose({ text: get('text'), mediaUrl: get('media_url'), title: get('title'), story: get('story'), variants }, channels);
      for (const v of view) if (!v.preview.ok) bad.push(`${v.channel}: ${v.preview.errors.join(' ')}`);
      if (!bad.length) rowsVariants.set(line, variants);
    }
    if (bad.length) errors.push({ line, error: bad.join('; ') });
    else rows.push({ line, text: get('text'), channels, variants: rowsVariants.get(line) || {}, scheduledAt: when ? when.toISOString() : null, mediaUrl: get('media_url'), title: get('title'), link: get('link'), story: flag(get('story')) || get('type').toLowerCase() === 'story', postType: ['reel', 'story', 'post'].includes(get('type').toLowerCase()) ? get('type').toLowerCase() : undefined, queueName: get('queue') || undefined, category: get('category') || undefined, requireApproval: flag(get('approval')) });
  });
  return { rows, errors };
}

/**
 * GHL-277 (Batch S): fix-and-continue bulk import, behind CRM_SOCIAL_BULK_PARTIAL. The good rows are imported and
 * the bad ones come back with their per-row errors for the review screen; importBulk above keeps the old
 * all-or-nothing behaviour when the flag is off. A row naming a queue files under that queue (by name).
 */
export async function importBulkPartial(scope, csvText, { requireApproval = false, verified = false } = {}) {
  if (config.crm?.socialBulkPartial !== true) fail(404, 'Fix-and-continue bulk import is not turned on for this install.');
  const { rows, errors } = parseBulk(csvText);
  const queues = await listQueues(scope);
  const results = [];
  let created = 0;
  for (const r of rows) {
    let queueId;
    if (r.queueName) {
      const qu = queues.find((x) => x.name.toLowerCase() === r.queueName.toLowerCase());
      if (!qu) { errors.push({ line: r.line, error: `queue "${r.queueName.slice(0, 40)}" does not exist` }); continue; }
      queueId = qu.id;
    }
    const c = await compose(scope, { ...r, queueId, requireApproval: requireApproval || r.requireApproval, verified });
    created += c.results.filter((x) => x.ok).length;
    results.push({ line: r.line, groupId: c.groupId, channels: c.results });
  }
  return { created, errors, results };
}

/** Creates every row, or none when any row is invalid (the author fixes the sheet and uploads again). */
export async function importBulk(scope, csvText, { requireApproval = false, verified = false } = {}) {
  const { rows, errors } = parseBulk(csvText);
  if (errors.length) return { created: 0, errors, results: [] };
  const results = [];
  for (const r of rows) {
    const c = await compose(scope, { ...r, requireApproval: requireApproval || r.requireApproval, verified });
    results.push({ line: r.line, groupId: c.groupId, channels: c.results });
  }
  const created = results.reduce((n, r) => n + r.channels.filter((c) => c.ok).length, 0);
  return { created, errors: [], results };
}

// ---------- recurring posts ----------

const daysIn = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** Pure. Occurrence times of a recurrence in (from, to], earliest first. Monthly / yearly clamp to the month's last day. */
export function occurrences(rec, from, to, limit = 60) {
  const start = new Date(rec.start_at || rec.startAt);
  const until = rec.until_at || rec.untilAt ? new Date(rec.until_at || rec.untilAt) : null;
  const step = Math.max(1, Math.min(52, Number(rec.every_n ?? rec.everyN) || 1));
  const out = [];
  for (let i = 0; i < 4000 && out.length < limit; i++) {
    let t;
    if (rec.freq === 'daily') t = new Date(start.getTime() + i * step * 86400000);
    else if (rec.freq === 'weekly') t = new Date(start.getTime() + i * step * 7 * 86400000);
    else {
      const months = rec.freq === 'yearly' ? i * step * 12 : i * step;
      const y = start.getUTCFullYear() + Math.floor((start.getUTCMonth() + months) / 12);
      const m = (start.getUTCMonth() + months) % 12;
      t = new Date(Date.UTC(y, m, Math.min(start.getUTCDate(), daysIn(y, m)), start.getUTCHours(), start.getUTCMinutes()));
    }
    if (until && t > until) break;
    if (t > to) break;
    if (t > from) out.push(t);
  }
  return out;
}

function recInput(input) {
  const channels = channelList(input.channels);
  if (channels.length !== 1) fail(400, 'A recurring post goes to one network. Make another for the next network with its own words (the publish gate blocks identical text on two profiles).');
  if (!CHANNEL_KEYS.includes(channels[0])) fail(400, `Unknown channel ${clean(channels[0], 20)}`);
  const freq = String(input.freq || '');
  if (!RECUR_FREQS.includes(freq)) fail(400, `Repeat must be one of ${RECUR_FREQS.join(', ')}`);
  const body = clean(input.text ?? input.body, 5000);
  if (!body) fail(400, 'Write the post text');
  const start = parseWhen(input.startAt);
  if (!start) fail(400, 'Choose when the first post goes out');
  const until = parseWhen(input.untilAt);
  if (input.untilAt && !until) fail(400, 'Use a valid end date');
  const every = Math.max(1, Math.min(52, Number(input.everyN) || 1));
  for (const v of planCompose({ text: body, mediaUrl: input.mediaUrl }, channels)) if (!v.preview.ok) fail(400, `${v.channel}: ${v.preview.errors.join(' ')}`);
  return { channels: channels.join(','), freq, body, start, until, every, mediaUrl: clean(input.mediaUrl, 1000) || null };
}

export async function createRecurrence(scope, input) {
  const r = recInput(input);
  const n = Number((await one('SELECT COUNT(*) AS n FROM social_recurrences WHERE workspace_id=? AND project_id=? AND active=1', [scope.workspaceId, scope.projectId])).n);
  if (n >= 30) fail(400, 'Use up to 30 active recurring posts per project');
  const ins = await q('INSERT INTO social_recurrences (workspace_id, project_id, body, media_url, channels, freq, every_n, start_at, until_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, r.body, r.mediaUrl, r.channels, r.freq, r.every, r.start, r.until, scope.userId ?? null]);
  const made = await materializeOne(scope, { id: ins.insertId, workspace_id: scope.workspaceId, project_id: scope.projectId, body: r.body, media_url: r.mediaUrl, channels: r.channels, freq: r.freq, every_n: r.every, start_at: r.start, until_at: r.until });
  return { id: ins.insertId, ...made };
}

/** Edits the parent. Children not yet sent are rewritten (text) or replaced (schedule); sent children are left alone. */
export async function updateRecurrence(scope, id, input) {
  const rec = await one('SELECT * FROM social_recurrences WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(id), scope.workspaceId, scope.projectId]);
  if (!rec) fail(404, 'Recurring post not found');
  // A form posts only what it shows: a field left out keeps the saved value (an empty end date clears it).
  const given = Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
  if (!channelList(given.channels).length) delete given.channels;
  const r = recInput({ text: rec.body, mediaUrl: rec.media_url, channels: rec.channels, freq: rec.freq, everyN: rec.every_n, startAt: new Date(rec.start_at).toISOString(), untilAt: rec.until_at ? new Date(rec.until_at).toISOString() : '', ...given });
  const scheduleChanged = r.freq !== rec.freq || r.every !== rec.every_n || r.channels !== rec.channels || +r.start !== +new Date(rec.start_at) || +(r.until || 0) !== +(rec.until_at ? new Date(rec.until_at) : 0);
  await q('UPDATE social_recurrences SET body=?, media_url=?, channels=?, freq=?, every_n=?, start_at=?, until_at=? WHERE id=? AND workspace_id=? AND project_id=?', [r.body, r.mediaUrl, r.channels, r.freq, r.every, r.start, r.until, rec.id, scope.workspaceId, scope.projectId]);
  const open = 'recurrence_id=? AND project_id=? AND status IN ("scheduled","draft") AND external_id IS NULL AND published_at IS NULL';
  let removed = 0;
  if (scheduleChanged) removed = (await q(`DELETE FROM social_posts WHERE ${open} AND COALESCE(scheduled_at, planned_at) > NOW()`, [rec.id, scope.projectId])).affectedRows;
  else await q(`UPDATE social_posts SET body=?, media_url=? WHERE ${open}`, [r.body, r.mediaUrl, rec.id, scope.projectId]);
  const made = await materializeOne(scope, { ...rec, body: r.body, media_url: r.mediaUrl, channels: r.channels, freq: r.freq, every_n: r.every, start_at: r.start, until_at: r.until });
  return { id: rec.id, removed, ...made };
}

export async function stopRecurrence(scope, id) {
  const r = await q('UPDATE social_recurrences SET active=0 WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Recurring post not found');
  const gone = await q('DELETE FROM social_posts WHERE recurrence_id=? AND project_id=? AND status IN ("scheduled","draft") AND external_id IS NULL AND published_at IS NULL AND COALESCE(scheduled_at, planned_at) > NOW()', [Number(id), scope.projectId]);
  return { id: Number(id), removed: gone.affectedRows };
}

export async function listRecurrences(scope) {
  return q('SELECT * FROM social_recurrences WHERE workspace_id=? AND project_id=? ORDER BY active DESC, id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
}

/** Writes the children of one recurrence for the next HORIZON_DAYS. Idempotent: a child exists once per (channel, planned_at). */
export async function materializeOne(scope, rec, now = new Date()) {
  const to = new Date(now.getTime() + HORIZON_DAYS * 86400000);
  let created = 0; let skipped = 0; let blocked = 0;
  const channels = channelList(rec.channels);
  for (const t of occurrences(rec, new Date(now.getTime() - 60000), to)) {
    for (const ch of channels) {
      const have = await one('SELECT id FROM social_posts WHERE recurrence_id=? AND project_id=? AND channel=? AND planned_at=?', [rec.id, rec.project_id, ch, t]);
      if (have) { skipped++; continue; }
      const r = await schedulePost({ workspaceId: rec.workspace_id, projectId: rec.project_id, channel: ch, body: rec.body, mediaUrl: rec.media_url, scheduledAt: t.toISOString(), verified: false });
      if (r.id) {
        await q('UPDATE social_posts SET recurrence_id=?, planned_at=?, created_by=? WHERE id=? AND project_id=?', [rec.id, t, rec.created_by ?? null, r.id, rec.project_id]);
        if (r.ok) created++; else blocked++;
      } else blocked++;
    }
  }
  return { created, skipped, blocked };
}

/** Sweep: every active recurrence of every workspace. Called by the worker tick; safe to run any number of times. */
export async function materializeRecurrences(now = new Date()) {
  const recs = await q('SELECT r.* FROM social_recurrences r JOIN projects p ON p.id = r.project_id AND p.workspace_id = r.workspace_id WHERE r.active=1 AND (r.until_at IS NULL OR r.until_at > NOW()) ORDER BY r.id LIMIT 500');
  let created = 0;
  for (const rec of recs) created += (await materializeOne({ workspaceId: rec.workspace_id, projectId: rec.project_id }, rec, now)).created;
  return { recurrences: recs.length, created };
}

// ---------- category queues ----------

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseSlots(text) {
  const slots = [];
  for (const part of String(text || '').split(/[\n;]+/)) {
    const m = /^\s*(sun|mon|tue|wed|thu|fri|sat)[a-z]*\s+(\d{1,2}:\d{2})\s*$/i.exec(part);
    if (!m) { if (part.trim()) fail(400, `Slot "${clean(part, 30)}" should look like "Mon 09:00"`); continue; }
    const time = m[2].padStart(5, '0');
    if (!TIME.test(time)) fail(400, `Slot time ${m[2]} is not a valid time`);
    slots.push({ dow: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(m[1].toLowerCase()), time });
  }
  if (!slots.length) fail(400, 'Add at least one time slot, for example "Mon 09:00"');
  if (slots.length > 28) fail(400, 'Use up to 28 slots per queue');
  return slots;
}

export async function createQueue(scope, input) {
  const name = clean(input.name, 80); if (!name) fail(400, 'Name the queue');
  const slots = Array.isArray(input.slots) ? input.slots : parseSlots(input.slots);
  const channels = channelList(input.channels);
  if (!channels.length) fail(400, 'Choose at least one channel');
  for (const ch of channels) if (!CHANNEL_KEYS.includes(ch)) fail(400, `Unknown channel ${clean(ch, 20)}`);
  const n = Number((await one('SELECT COUNT(*) AS n FROM social_queues WHERE workspace_id=? AND project_id=? AND active=1', [scope.workspaceId, scope.projectId])).n);
  if (n >= 20) fail(400, 'Use up to 20 queues per project');
  const r = await q('INSERT INTO social_queues (workspace_id, project_id, name, slots, channels, category) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, JSON.stringify(slots), channels.join(','), clean(input.category, 80)]);
  return { id: r.insertId };
}

// GHL-280 (Batch S): edit a queue's slots/name/channels/category, pause and resume it, reschedule the whole queue,
// and read its upcoming slots as a calendar list.
export async function updateQueue(scope, id, input) {
  const qu = await one('SELECT * FROM social_queues WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(id), scope.workspaceId, scope.projectId]);
  if (!qu) fail(404, 'Queue not found');
  const name = input.name !== undefined ? clean(input.name, 80) : qu.name;
  if (!name) fail(400, 'Name the queue');
  const slots = input.slots !== undefined ? (Array.isArray(input.slots) ? input.slots : parseSlots(input.slots)) : JSON.parse(qu.slots || '[]');
  const channels = input.channels !== undefined ? channelList(input.channels) : channelList(qu.channels);
  if (!channels.length) fail(400, 'Choose at least one channel');
  for (const ch of channels) if (!CHANNEL_KEYS.includes(ch)) fail(400, `Unknown channel ${clean(ch, 20)}`);
  const category = input.category !== undefined ? clean(input.category, 80) : qu.category || '';
  await q('UPDATE social_queues SET name=?, slots=?, channels=?, category=? WHERE id=? AND workspace_id=? AND project_id=?', [name, JSON.stringify(slots), channels.join(','), category, qu.id, scope.workspaceId, scope.projectId]);
  return one('SELECT * FROM social_queues WHERE id=? AND project_id=?', [qu.id, scope.projectId]);
}

export async function setQueuePaused(scope, id, paused) {
  const r = await q('UPDATE social_queues SET paused=? WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [paused ? 1 : 0, Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Queue not found');
  return { id: Number(id), paused: !!paused };
}

/** Sends every not-yet-published post this queue already placed back to "queued"; fillQueues reassigns fresh slots. */
export async function rescheduleQueue(scope, id) {
  const qu = await one('SELECT id FROM social_queues WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(id), scope.workspaceId, scope.projectId]);
  if (!qu) fail(404, 'Queue not found');
  const r = await q('UPDATE social_posts SET status="queued", scheduled_at=NULL, planned_at=NULL WHERE queue_id=? AND project_id=? AND status="scheduled" AND external_id IS NULL AND published_at IS NULL', [qu.id, scope.projectId]);
  return { id: qu.id, moved: r.affectedRows };
}

/** The queue's next slots as a calendar list, each with the queued post (oldest first) that would take it. */
export async function queueCalendar(scope, id, count = 10) {
  const qu = await one('SELECT * FROM social_queues WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(id), scope.workspaceId, scope.projectId]);
  if (!qu) fail(404, 'Queue not found');
  const slots = JSON.parse(qu.slots || '[]');
  const waiting = await q('SELECT id, channel, body FROM social_posts WHERE project_id=? AND queue_id=? AND status="queued" ORDER BY id LIMIT ?', [scope.projectId, qu.id, count]);
  const used = await q('SELECT scheduled_at FROM social_posts WHERE project_id=? AND queue_id=? AND status IN ("scheduled","published") AND scheduled_at > NOW()', [scope.projectId, qu.id]);
  const taken = new Set(used.map((u) => new Date(u.scheduled_at).getTime()));
  const times = nextSlots(slots, new Date(Date.now() + 5 * 60000), count, taken);
  return times.map((t, i) => ({ at: t.toISOString(), post: waiting[i] ? { id: waiting[i].id, channel: waiting[i].channel, body: String(waiting[i].body).slice(0, 120) } : null }));
}

export async function listQueues(scope) {
  const rows = await q('SELECT * FROM social_queues WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY id', [scope.workspaceId, scope.projectId]);
  const out = [];
  for (const r of rows) {
    const waiting = Number((await one('SELECT COUNT(*) AS n FROM social_posts WHERE project_id=? AND queue_id=? AND status="queued"', [scope.projectId, r.id])).n);
    out.push({ ...r, slots: JSON.parse(r.slots || '[]'), waiting });
  }
  return out;
}

export async function closeQueue(scope, id) {
  const r = await q('UPDATE social_queues SET active=0 WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Queue not found');
  await q('UPDATE social_posts SET status="draft", queue_id=NULL WHERE queue_id=? AND project_id=? AND status="queued"', [Number(id), scope.projectId]);
  return { id: Number(id) };
}

/** Pure. The next `count` slot times after `from`, skipping any in `taken` (a Set of epoch ms). Looks ahead 8 weeks. */
export function nextSlots(slots, from, count, taken = new Set()) {
  const out = [];
  const day0 = Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate());
  for (let d = 0; d < 56 && out.length < count; d++) {
    const dayMs = day0 + d * 86400000;
    const dow = new Date(dayMs).getUTCDay();
    const todays = slots.filter((s) => s.dow === dow).map((s) => { const [h, m] = s.time.split(':').map(Number); return dayMs + (h * 60 + m) * 60000; }).sort((a, b) => a - b);
    for (const t of todays) if (t > from.getTime() && !taken.has(t)) { out.push(new Date(t)); if (out.length >= count) break; }
  }
  return out;
}

/**
 * Gives every queued post the next free slot of its queue (oldest first), respecting the per-platform daily cap.
 * Returns the number of posts scheduled. Run by the worker tick.
 */
export async function fillQueues(now = new Date()) {
  // GHL-280: a paused queue keeps its posts waiting; its slots are not filled until it resumes.
  const queues = await q('SELECT u.* FROM social_queues u JOIN projects p ON p.id = u.project_id AND p.workspace_id = u.workspace_id WHERE u.active=1 AND COALESCE(u.paused, 0)=0 ORDER BY u.id LIMIT 500');
  let assigned = 0;
  const caps = capsFromRules();
  for (const qu of queues) {
    const waiting = await q('SELECT id, channel FROM social_posts WHERE project_id=? AND queue_id=? AND status="queued" ORDER BY id LIMIT 50', [qu.project_id, qu.id]);
    if (!waiting.length) continue;
    const slots = JSON.parse(qu.slots || '[]');
    const used = await q('SELECT scheduled_at FROM social_posts WHERE project_id=? AND queue_id=? AND status IN ("scheduled","published") AND scheduled_at > NOW()', [qu.project_id, qu.id]);
    const taken = new Set(used.map((u) => new Date(u.scheduled_at).getTime()));
    for (const p of waiting) {
      const times = nextSlots(slots, new Date(now.getTime() + 5 * 60000), 12, taken);
      let chosen = null;
      for (const t of times) { if (!(await capBlock(qu.project_id, p.channel, t, { caps }))) { chosen = t; break; } }
      if (!chosen) continue; // every near slot is full for this channel; try again next sweep
      const r = await q('UPDATE social_posts SET status="scheduled", scheduled_at=?, planned_at=? WHERE id=? AND project_id=? AND status="queued"', [chosen, chosen, p.id, qu.project_id]);
      if (r.affectedRows) { taken.add(chosen.getTime()); assigned++; }
    }
  }
  return assigned;
}

// ---------- copy a failed post (D-A5-026) ----------

/**
 * A failed post's words, picture, title and link become a NEW draft on the same network. The failed row is not touched,
 * nothing is scheduled and nothing is retried: the new draft follows the same route as any other compose without a time
 * (schedulePost writes it as 'draft'), so it reaches the publisher only after a person schedules or approves it.
 * Off unless CRM_SOCIAL_FAILED_COPY=1 (config.crm.socialFailedCopy).
 */
export async function copyFailedToDraft(scope, postId) {
  if (config.crm?.socialFailedCopy !== true) fail(404, 'Copying a failed post is not turned on for this install.');
  const owned = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!owned) fail(404, 'No failed post with that id');
  const post = await one('SELECT id, channel, body, media_url, meta FROM social_posts WHERE id=? AND project_id=? AND status="failed"', [Number(postId), scope.projectId]);
  if (!post) fail(404, 'No failed post with that id');
  let extraMeta = {};
  try { extraMeta = typeof post.meta === 'string' ? JSON.parse(post.meta) : post.meta || {}; } catch { extraMeta = {}; }
  const c = await compose(scope, { text: post.body, mediaUrl: post.media_url || '', title: extraMeta.title || '', link: extraMeta.link || '', channels: [post.channel] });
  const made = c.results[0] || {};
  return { from: Number(post.id), ok: !!made.ok, id: made.id ?? null, status: made.ok ? 'draft' : (made.status || made.reason || 'not copied') };
}

// ---------- retry a failed post (D-A5-026, Batch S) ----------

export const MAX_RETRIES = 3;

/**
 * Puts a failed post back to "scheduled" for now, so the SAME publish job (gate, caps, approval rules) runs it
 * again — there is no second route into the publisher. A post still waiting for approval, or one rejected, is
 * refused; so is a post that already used its tries. Behind CRM_SOCIAL_RETRY (default off); the copy-to-draft
 * action above stays available either way.
 */
export async function retryFailed(scope, postId) {
  if (config.crm?.socialRetry !== true) fail(404, 'Retrying a failed post is not turned on for this install.');
  const post = await one('SELECT id, retry_count, approval_status FROM social_posts WHERE id=? AND project_id=? AND status="failed"', [Number(postId), scope.projectId]);
  if (!post) fail(404, 'No failed post with that id');
  if (post.approval_status === 'pending' || post.approval_status === 'rejected') fail(409, 'This post is still in approval; it cannot be retried around the approver.');
  if (Number(post.retry_count || 0) >= MAX_RETRIES) fail(409, `This post has already been retried ${MAX_RETRIES} times. Copy it to a draft and fix what is failing.`);
  const r = await q('UPDATE social_posts SET status="scheduled", scheduled_at=NOW(), retry_count=retry_count+1, error=NULL WHERE id=? AND project_id=? AND status="failed"', [post.id, scope.projectId]);
  if (!r.affectedRows) fail(409, 'This post changed while you were retrying it');
  return { id: post.id, retryCount: Number(post.retry_count || 0) + 1, status: 'scheduled' };
}

// ---------- best time to post (D-A5-003, Batch S) ----------

/**
 * Pure. rows: [{ network, dow (0=Sun), hour, engagement, posts }] aggregated from published posts + their stats.
 * Returns { [network]: { dow, hour, avg, posts } } for networks with at least 8 measured posts; a network with
 * less data is simply absent (compose shows no suggestion rather than a guess). Plain arithmetic, no AI.
 */
export function bestTimeFromRows(rows) {
  const byNet = new Map();
  for (const r of rows || []) {
    const net = byNet.get(r.network) || { totalPosts: 0, buckets: new Map() };
    const posts = Number(r.posts) || 0;
    net.totalPosts += posts;
    const k = `${r.dow}|${r.hour}`;
    const b = net.buckets.get(k) || { dow: Number(r.dow), hour: Number(r.hour), engagement: 0, posts: 0 };
    b.engagement += Number(r.engagement) || 0; b.posts += posts;
    net.buckets.set(k, b);
    byNet.set(r.network, net);
  }
  const out = {};
  for (const [network, net] of byNet) {
    if (net.totalPosts < 8) continue;
    let best = null;
    for (const b of net.buckets.values()) { const avg = b.posts ? b.engagement / b.posts : 0; if (!best || avg > best.avg) best = { dow: b.dow, hour: b.hour, avg: Math.round(avg * 100) / 100, posts: b.posts }; }
    if (best) out[network] = best;
  }
  return out;
}

/** This project's own numbers: published posts joined to their latest like+comment stats. Behind CRM_SOCIAL_BEST_TIME. */
export async function bestTimes(scope) {
  if (config.crm?.socialBestTime !== true) return {};
  const rows = await q(`SELECT p.channel AS network, DAYOFWEEK(p.published_at)-1 AS dow, HOUR(p.published_at) AS hour,
      SUM(COALESCE(st.value, 0)) AS engagement, COUNT(*) AS posts
    FROM social_posts p
    LEFT JOIN social_stats st ON st.project_id = p.project_id AND st.scope = 'post' AND st.ref = p.external_id AND st.network = p.channel AND st.metric IN ('likes', 'like_count', 'comments', 'comments_count')
    WHERE p.project_id = ? AND p.status = 'published' AND p.published_at IS NOT NULL AND p.external_id IS NOT NULL
    GROUP BY p.channel, dow, hour`, [scope.projectId]);
  return bestTimeFromRows(rows);
}
