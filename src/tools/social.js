// Social toolkit (phase E). Poster = our own queue + calendar (social_posts); publishing
// goes through Meta Graph only when META_PAGE_TOKEN + META_PAGE_ID exist. Tracker,
// Content Insights and Analytics read Meta / GA4 when connected and say 'needs' otherwise.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { can } from '../security.js';
import * as meta from '../integrations/meta.js';
import * as google from '../integrations/google.js';
import * as ghlSocial from '../integrations/ghl-social.js';
import * as claude from '../integrations/claude.js';
import { gbpStatus } from '../social/gbp.js';
import { CHANNELS, capsFromRules, dayCounts, calendarCells } from '../social/scheduler.js';
import * as youtube from '../integrations/youtube.js';
import { refreshYoutube } from '../social/youtube-tracker.js';
import { ensureSocialReco, isoWeek } from '../jobs/social_reco.js';

export const deps = { youtubeHttp: undefined };

function noProject() {
  return { state: 'empty', message: 'Create a project first.', actions: [{ label: 'New project', href: '/projects/new' }] };
}

// submitting = handed to a publisher, outcome unknown; submitted = GoHighLevel accepted it and has not published yet.
const STATUSES = ['draft', 'scheduled', 'submitting', 'submitted', 'published', 'failed'];
const PUBLISHER = { facebook: 'Meta Graph', gbp: 'GoHighLevel' };

// ---------- Dashboard ----------
registerTool('social/dashboard', async ({ project, req }) => {
  if (!project) return noProject();
  const counts = await q('SELECT status, channel, COUNT(*) AS n FROM social_posts WHERE project_id = ? GROUP BY status, channel', [project.id]);
  const by = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const publishedBy = {};
  const gbpBy = { submitting: 0, submitted: 0 };
  const stuckBy = {}; // a non-GBP post left in "submitting" (e.g. Facebook, outcome unknown): not GoHighLevel's
  for (const c of counts) {
    by[c.status] = (by[c.status] || 0) + Number(c.n);
    if (c.status === 'published') publishedBy[c.channel] = (publishedBy[c.channel] || 0) + Number(c.n);
    if (c.channel === 'gbp' && c.status in gbpBy) gbpBy[c.status] += Number(c.n);
    else if (c.status === 'submitting') stuckBy[c.channel] = (stuckBy[c.channel] || 0) + Number(c.n);
  }
  const stuckTotal = Object.values(stuckBy).reduce((a, b) => a + b, 0);
  // Each published post names the channel and publisher that sent it (live 2026-10-12: a GBP post sent through
  // GoHighLevel was labelled "via Meta Graph").
  const publishedSub = Object.entries(publishedBy).map(([ch, n]) => `${ch} via ${PUBLISHER[ch] || ch}: ${n}`).join(' · ') || 'none yet';
  const next = await one('SELECT body, scheduled_at, channel FROM social_posts WHERE project_id = ? AND status = "scheduled" AND scheduled_at >= NOW() ORDER BY scheduled_at LIMIT 1', [project.id]);
  const configured = meta.isConfigured();
  // G107: the weekly AI recommendation note (social_reco job). Reading it is free; the job is queued here.
  await ensureSocialReco().catch(() => null);
  const reco = await one('SELECT week, posts_read, body, note, model, created_at FROM social_recommendations WHERE project_id = ? ORDER BY week DESC LIMIT 1', [project.id]);
  const recoRows = reco?.body ? reco.body.split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-*\u2022]|\d+[.)])\s*/, '').trim()).filter(Boolean).map((text, i) => ({ n: i + 1, text })) : [];
  return {
    state: 'ok',
    flash: req?.query?.reco ? 'Recommendation run queued; it is written on the next job tick (every 15 minutes).' : undefined,
    kpis: [
      { label: 'Scheduled', value: by.scheduled, sub: next ? `next ${new Date(next.scheduled_at).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'nothing queued' },
      { label: 'Published', value: by.published, sub: publishedSub },
      { label: 'Drafts', value: by.draft, sub: `${by.failed} failed` },
      { label: 'Waiting on GoHighLevel', value: gbpBy.submitting + gbpBy.submitted, sub: `${gbpBy.submitting} outcome unknown · ${gbpBy.submitted} accepted, not published yet` },
      ...(stuckTotal ? [{ label: 'Sent, outcome unknown', value: stuckTotal, sub: `${Object.entries(stuckBy).map(([ch, n]) => `${ch} via ${PUBLISHER[ch] || ch}: ${n}`).join(' · ')}; check there before retrying` }] : []),
      { label: 'Facebook Page', value: configured ? `connected (${meta.pageId()})` : 'not connected', sub: configured ? 'META_PAGE_TOKEN set' : 'needs META_PAGE_TOKEN, META_PAGE_ID' },
    ],
    tables: [{ title: 'Connected pages', columns: [{ key: 'channel', label: 'Channel' }, { key: 'status', label: 'Status' }, { key: 'env', label: 'Configured by' }], rows: [
      { channel: 'Facebook Page', status: configured ? 'connected' : 'not configured', env: 'META_PAGE_TOKEN, META_PAGE_ID' },
      { channel: 'Instagram (business)', status: 'planned', env: 'same token + IG account id (not wired yet)' },
      { channel: 'Google Business Profile posts', status: ghlSocial.isConfigured() ? 'via GoHighLevel Social Planner (connect a profile there)' : 'GoHighLevel not configured', env: 'GHL_PIT, GHL_LOCATION_ID (+ GHL_LOCATION_ID_REALTY)' },
    ] }, {
      title: reco ? `Weekly recommendations (${reco.week}, from ${reco.posts_read} of our posts)` : 'Weekly recommendations',
      columns: [{ key: 'n', label: '#', align: 'right' }, { key: 'text', label: 'Recommendation' }],
      rows: recoRows,
      note: !reco ? `None yet. The social_reco job writes one every Monday (05:00 UTC) for projects with posts in the last 28 days${claude.isConfigured() ? '' : '; it needs ANTHROPIC_API_KEY and writes nothing without it'}.` : reco.body ? `Written by Claude${reco.model ? ` (${reco.model})` : ''} from our own post queue only (no engagement data is read). Check before acting.` : reco.note,
    }],
    actions: [{ label: 'Write this week\'s recommendations now', href: `/x/social/recommendations?project=${project.id}`, method: 'post' }],
    source: { name: 'RankHub database (social_posts, social_recommendations) + connector state', fetchedAt: new Date() },
    computed: `Counts are our own queue. Nothing here is fetched from Meta until a page token exists. Weekly recommendations (${isoWeek()} is this week): Claude reads the last 28 days of our stored posts (channel, status, time, length, media, first 200 characters) and the counts computed from them, and writes 3-5 lines using only those figures. Without ANTHROPIC_API_KEY the job stores the reason and no text.`,
  };
});

// ---------- Poster (queue + calendar) ----------
registerTool('social/poster', async ({ project, req }) => {
  if (!project) return noProject();
  const posts = await q('SELECT * FROM social_posts WHERE project_id = ? ORDER BY COALESCE(scheduled_at, created_at) DESC LIMIT 200', [project.id]);
  const configured = meta.isConfigured();
  const caps = capsFromRules();
  const counts = await dayCounts(project.id, 14);
  const days = [];
  for (let i = 0; i < 14; i++) { const d = new Date(Date.now() + i * 86400000); const key = d.toISOString().slice(0, 10); days.push({ key, posts: posts.filter((p) => p.scheduled_at && new Date(p.scheduled_at).toISOString().slice(0, 10) === key) }); }
  const gbp = await gbpStatus({ project, refresh: req?.query?.gbp_refresh === '1' });
  const rows = posts.map((p) => ({ id: p.id, when: p.scheduled_at, channel: p.channel, status: p.status, body: String(p.body).slice(0, 140), media: p.media_url ? 'yes' : '', error: p.error || (p.post_url ? `posted: ${p.post_url}` : p.ghl_status ? `GHL: ${p.ghl_status}` : ''), published: p.published_at }));
  return {
    state: posts.length ? (configured ? 'ok' : 'needs') : 'empty',
    message: posts.length ? (configured ? undefined : 'Posts stay drafts/scheduled until a Facebook Page token is set; nothing is published.') : (configured ? 'Queue your first post. Meta is connected, so it publishes to the Facebook Page at the scheduled time.' : 'Queue your first post. Without a Meta token it is kept as a draft, with one it publishes at the scheduled time.'),
    needs: configured ? undefined : meta.needs(),
    kpis: [{ label: 'In queue', value: posts.filter((p) => p.status === 'scheduled').length }, { label: 'Drafts', value: posts.filter((p) => p.status === 'draft').length }, { label: 'Published', value: posts.filter((p) => p.status === 'published').length }, { label: 'Publisher', value: [configured ? 'Meta Graph' : null, ghlSocial.isConfigured() ? 'GoHighLevel (GBP)' : null].filter(Boolean).join(' + ') || 'off' }],
    tables: [{ title: 'Queue', columns: [{ key: 'when', label: 'Scheduled (UTC)', kind: 'datetime' }, { key: 'channel', label: 'Channel' }, { key: 'status', label: 'Status' }, { key: 'body', label: 'Post' }, { key: 'media', label: 'Media' }, { key: 'error', label: 'Note' }, { key: 'published', label: 'Published', kind: 'datetime' }], rows }],
    view: 'social-poster',
    extra: { posts, days, configured, gbp, ghlConfigured: ghlSocial.isConfigured(), cadence: { channels: CHANNELS, caps, cells: calendarCells(counts, caps), flash: { scheduled: String(req?.query?.scheduled || ''), cap: String(req?.query?.cap || '').slice(0, 300) } } },
    source: { name: 'RankHub database (social_posts)', fetchedAt: new Date() },
    computed: 'The social_publish job runs every tick (15 min) and publishes scheduled posts whose time has passed through POST /{page-id}/feed (text) or /{page-id}/photos (with a media URL). Brand rule: keep posts free of profanity, religion and politics.',
  };
});

// ---------- Tracker ----------
// Facebook / Instagram public pages need Meta's reviewed Page Public Content Access (not granted). YouTube
// channels (ours and competitors) are tracked through the YouTube Data API with an API key (G105): one
// stats row per channel per Run, so subscriber / video / view changes build up over time.
const META_TRACKER_NOTE = 'Facebook and Instagram competitor pages are unavailable without Meta approval.';

export { refreshYoutube };

async function channelHistory(workspaceId, projectId) {
  // The channel/id index gives the two newest snapshots for each channel.
  // Keep channels with no checks, and never infer a hidden count from a delta.
  const stored = await q(`SELECT c.id,c.channel_ref,c.channel_id,c.title,c.ours,c.auto_refresh,
    a.subscribers,a.subscribers_hidden,a.videos,a.views,a.fetched_at,
    b.subscribers AS prior_subs,b.subscribers_hidden AS prior_hidden,
    b.videos AS prior_videos,b.views AS prior_views,b.fetched_at AS prior_date
    FROM projects p JOIN youtube_channels c ON c.project_id=p.id
    LEFT JOIN youtube_channel_stats a ON a.channel_ref_id=c.id AND a.id=(
      SELECT id FROM youtube_channel_stats WHERE channel_ref_id=c.id ORDER BY id DESC LIMIT 1)
    LEFT JOIN youtube_channel_stats b ON b.channel_ref_id=c.id AND b.id=(
      SELECT id FROM youtube_channel_stats WHERE channel_ref_id=c.id AND id<a.id ORDER BY id DESC LIMIT 1)
    WHERE p.workspace_id=? AND p.id=? ORDER BY c.ours DESC,c.id`, [workspaceId,projectId]);
  const channels = stored.map(({id,channel_ref,channel_id,title,ours,auto_refresh}) =>
    ({id,channel_ref,channel_id,title,ours,auto_refresh}));
  const delta = (now,prior) => now == null || prior == null ? null : Number(now)-Number(prior);
  const rows = stored.map(c => ({
    id:c.id, channel:c.title || c.channel_ref, ref:c.channel_ref, whose:c.ours ? 'ours' : 'competitor',
    subscribers:c.subscribers_hidden ? null : c.subscribers,
    subsChange:c.subscribers_hidden || c.prior_hidden ? null : delta(c.subscribers,c.prior_subs),
    videos:c.videos, videosChange:delta(c.videos,c.prior_videos),
    views:c.views, viewsChange:delta(c.views,c.prior_views),
    fetched:c.fetched_at, previousFetched:c.prior_date,
    href:c.channel_id ? `https://www.youtube.com/channel/${encodeURIComponent(c.channel_id)}` : null,
  }));
  return {channels,rows};
}

registerTool('social/tracker', async ({ workspace, project, input, req }) => {
  if (!project) return noProject();
  const updating = input.run === true && req?.query?.action === 'youtube';
  const allowed = req?.auth?.user && req.auth.workspace?.id === workspace?.id;
  const mayRefresh = allowed && can(req.auth,'run') && req.query?.share_view !== '1';
  if (!allowed || (updating ? (!mayRefresh || req.method !== 'POST') : !can(req.auth,'read')) ||
      !await one('SELECT id FROM projects WHERE workspace_id=? AND id=?',[workspace.id,project.id])) {
    return { state:'empty', statusCode:403, message:'Channel tracking is unavailable.', tables:[] };
  }
  const configured = youtube.isConfigured();
  let flash = null, refreshed = false;
  if (updating) {
    if (!configured) flash = 'Refresh needs a YouTube API key. No requests were sent.';
    else {
      try {
        const r = await refreshYoutube(project.id, { http:deps.youtubeHttp });
        refreshed = r.ok > 0;
        flash = `Refreshed ${r.ok} channel(s).` +
          (r.missing ? ` YouTube could not find ${r.missing}.` : '') +
          (r.errors.length ? ` ${r.errors.length} check(s) failed. Review channel access and quota.` : '');
      } catch {
        // A transport error can contain a credential-bearing request URL.
        flash = 'Refresh failed. Check YouTube access and quota. Saved checks are still available.';
      }
    }
  }
  const { channels, rows } = await channelHistory(workspace.id,project.id);
  const last = rows.reduce((date,r) => r.fetched && (!date || r.fetched > date) ? r.fetched : date,null);
  const refreshNote = configured ? '' : ' Refresh is unavailable until YouTube access is configured.';
  const columns = [
    { key:'channel', label:'Channel', link:'href' }, { key:'whose', label:'Whose', kind:'chip' },
    { key:'subscribers', label:'Subscribers', align:'right', kind:'int' },
    { key:'subsChange', label:'Change', align:'right', kind:'delta' },
    { key:'videos', label:'Videos', align:'right', kind:'int' },
    { key:'videosChange', label:'Change', align:'right', kind:'delta' },
    { key:'views', label:'Views', align:'right', kind:'int' },
    { key:'viewsChange', label:'Change', align:'right', kind:'delta' },
    { key:'fetched', label:'Last run', kind:'datetime' },
    { key:'previousFetched', label:'Previous run', kind:'datetime' },
  ];
  const base = {
    view:'social-tracker', flash, extra:{ channels },
    tables:[{title:`YouTube channels (${rows.length})`,columns,rows,
      note:rows.length ? 'Changes compare the two dates shown for each channel.'+refreshNote : 'Add a channel URL, ID or @handle above.'}],
    computed:'YouTube checks use one quota unit per channel. Changes compare the two latest saved checks. '+
      'Subscriber changes stay blank if either count was hidden. '+META_TRACKER_NOTE,
    source:{name:'YouTube Data API v3 · stored channel statistics',fetchedAt:last,cost:0,cached:!refreshed},
  };
  if (!configured && !last) {
    const needs = youtube.needs();
    return {
      ...base, state:'needs', message:'There are no saved checks yet. Connect YouTube to refresh channels. '+META_TRACKER_NOTE,
      needs:{what:needs.what,envVar:needs.envVar+' · META_PAGE_TOKEN, META_PAGE_ID (separate Meta integration)',how:needs.how},
    };
  }
  return {
    ...base, state:rows.length ? 'ok' : 'empty',
    message:(rows.length ? 'Showing saved YouTube checks.' : 'Add a YouTube channel to start tracking.')+refreshNote+' '+META_TRACKER_NOTE,
    kpis:[
      { label:'Channels tracked',value:rows.length,sub:`${rows.filter(r => r.whose === 'ours').length} ours` },
      { label:'Last run',value:last ? last.toISOString().slice(0,10) : 'never',sub:'most recent saved check' },
      { label:'Refresh access',value:configured ? 'Connected' : 'Unavailable',sub:'YouTube Data API v3' },
      { label:'Weekly refresh',value:`${channels.filter(c => Number(c.auto_refresh)).length} channel(s)`,sub:'opt-in · Monday 05:00 UTC' },
    ],
    actions:configured && mayRefresh && rows.length ? [{
      method:'post',label:'Refresh YouTube stats (1 quota unit per channel)',href:`/social/tracker?project=${project.id}&run=1&action=youtube`,
    }] : [],
  };
});

// ---------- Content Insights ----------
// Post metrics after Meta's 2025 deprecations: views (post_media_view), viewers (post_total_media_view_unique),
// clicks and reactions. A metric Meta rejects is listed as unavailable; the page still shows the rest.
const sumReactions = (v) => (v && typeof v === 'object' ? Object.values(v).reduce((n, x) => n + (Number(x) || 0), 0) : v == null ? null : Number(v));
const unavailableNote = (u) => (u?.length ? `Unavailable from Meta right now: ${u.map((x) => x.metric).join(', ')} (${u[0].reason.slice(0, 160)}). Shown as blank.` : undefined);
registerTool('social/content-insights', async () => {
  const computed = `GET /{page-id}/posts with insights ${meta.POST_METRICS.join(', ')} (lifetime values). Views = post_media_view (Meta replaced post_impressions with it on 2025-11-15); viewers = post_total_media_view_unique; reactions = the sum of post_reactions_by_type_total. A metric Meta rejects as invalid is probed alone and reported as unavailable instead of failing the page.`;
  if (!meta.isConfigured()) return { state: 'needs', message: 'Post performance comes from Meta Graph for your own Page.', needs: meta.needs(), source: { name: 'Meta Graph (not connected)' }, computed };
  try {
    const r = await meta.pagePosts({ limit: 50 });
    // A post cannot have views and 0 unique viewers. Meta answers 0 for post_total_media_view_unique on every post
    // (live 2026-10-12, project 2: views 11/9/6, viewers 0), so that 0 is shown blank, not as a count.
    let impossibleViewers = 0;
    const rows = (r.data || []).map((p) => {
      const ins = {}; for (const i of p.insights?.data || []) ins[i.name] = i.values?.[0]?.value ?? null;
      const views = ins.post_media_view ?? null;
      let viewers = ins.post_total_media_view_unique ?? null;
      if (Number(viewers) === 0 && Number(views) > 0) { viewers = null; impossibleViewers++; }
      return { when: p.created_time, message: String(p.message || '').slice(0, 140), views, viewers, clicks: ins.post_clicks ?? null, reactions: sumReactions(ins.post_reactions_by_type_total), href: p.permalink_url };
    });
    const off = new Set((r.unavailable || []).map((x) => x.metric));
    // 'unavailable' when Meta rejected the metric or no post has a value; a sum of blanks is not 0.
    // Viewers: once any post's impossible 0 is blanked, the sum covers only some posts, so it is not the total either.
    const total = (k, m) => (off.has(m) || (rows.length && rows.every((x) => x[k] == null)) || (k === 'viewers' && impossibleViewers) ? 'unavailable' : rows.reduce((s, x) => s + (x[k] || 0), 0));
    const viewersNote = impossibleViewers ? `Meta returned 0 unique viewers for ${impossibleViewers} post(s) that have views; those are shown blank and the Viewers total as unavailable.` : undefined;
    const note = [unavailableNote(r.unavailable), viewersNote].filter(Boolean).join(' ') || undefined;
    return {
      state: rows.length ? 'ok' : 'empty',
      message: rows.length ? note : 'The Page has no posts yet.',
      kpis: [{ label: 'Posts', value: rows.length }, { label: 'Views', value: total('views', 'post_media_view'), sub: 'post_media_view' }, { label: 'Viewers', value: total('viewers', 'post_total_media_view_unique'), sub: 'unique, estimated by Meta' }, { label: 'Clicks', value: total('clicks', 'post_clicks') }, { label: 'Reactions', value: total('reactions', 'post_reactions_by_type_total') }],
      tables: [{ title: 'Posts', columns: [{ key: 'when', label: 'Posted', kind: 'datetime' }, { key: 'message', label: 'Post', link: 'href' }, { key: 'views', label: 'Views', align: 'right', kind: 'int' }, { key: 'viewers', label: 'Viewers', align: 'right', kind: 'int' }, { key: 'clicks', label: 'Clicks', align: 'right', kind: 'int' }, { key: 'reactions', label: 'Reactions', align: 'right', kind: 'int' }], rows, note }],
      source: { name: `Meta Graph (page ${meta.pageId()})`, fetchedAt: new Date(), cost: 0 },
      computed,
    };
  } catch (e) {
    return { state: 'error', message: `Meta request failed: ${e.message}`, source: { name: 'Meta Graph' }, computed };
  }
});

// ---------- Analytics ----------
registerTool('social/analytics', async ({ workspace, project, input }) => {
  if (!project) return noProject();
  const out = { kpis: [], tables: [], computed: 'Page-level Meta insights (28-day media views, unique viewers, post engagements, follows; Meta retired impressions and fans in 2025) plus GA4 sessions from Organic Social / Paid Social when the Google connector is set.' };
  const st = await google.state(workspace.id, project?.id ?? null);
  let any = false;
  if (meta.isConfigured()) {
    try {
      const r = await meta.pageInsights({ period: 'days_28' });
      for (const m of r.data || []) out.kpis.push({ label: m.name.replace(/_/g, ' '), value: m.values?.[m.values.length - 1]?.value ?? '—', sub: 'Meta, 28 days' });
      for (const u of r.unavailable || []) out.kpis.push({ label: u.metric.replace(/_/g, ' '), value: 'unavailable', sub: 'Meta rejected this metric' });
      any = true;
    } catch (e) { out.tables.push({ title: 'Meta', columns: [{ key: 'x', label: '' }], rows: [], note: `Meta request failed: ${e.message}` }); }
  }
  if (st.ga4) {
    try {
      const r = await google.ga4RunReport(workspace.id, { dateRanges: [google.rangeFor(input.date)], dimensions: [{ name: 'sessionDefaultChannelGroup' }, { name: 'sessionSource' }], metrics: [{ name: 'sessions' }, { name: 'conversions' }], dimensionFilter: { filter: { fieldName: 'sessionDefaultChannelGroup', inListFilter: { values: ['Organic Social', 'Paid Social'] } } }, orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 50 }, { projectId: project?.id ?? null });
      out.tables.push({ title: 'Sessions from social (GA4)', columns: [{ key: 'sessionDefaultChannelGroup', label: 'Channel' }, { key: 'sessionSource', label: 'Source' }, { key: 'sessions', label: 'Sessions', align: 'right', kind: 'int' }, { key: 'conversions', label: 'Key events', align: 'right', kind: 'int' }], rows: r.rows });
      any = true;
    } catch (e) { out.tables.push({ title: 'GA4', columns: [{ key: 'x', label: '' }], rows: [], note: `GA4 request failed: ${e.message}` }); }
  }
  if (!any) return { ...out, state: 'needs', message: 'Social analytics needs a Meta Page token (page insights) and/or the Google connector (GA4 social sessions).', needs: meta.isConfigured() ? st.needs : meta.needs(), source: { name: 'Meta Graph / GA4 (not connected)' } };
  return { ...out, state: 'ok', source: { name: [meta.isConfigured() ? 'Meta Graph' : null, st.ga4 ? 'GA4' : null].filter(Boolean).join(' + '), fetchedAt: new Date(), cost: 0 } };
});

// ---- r13-photos ----
// Drafts intake hook for job photos (src/field/photo-social.js): one social_posts row, status 'draft', never scheduled
// here (scheduled_at NULL), so the social_publish job (scheduled posts only) never picks it up. source/source_ref
// (migration 139) let the Poster badge where the draft came from. The caller has already run prePublishQA with the
// project; a blocked draft keeps its failing rule ids in `error`, the same shape the scheduler uses.
export const DRAFT_SOURCES = ['field_photos'];
export async function intakeDraft({ projectId, channel, body, mediaUrl, source, sourceRef = null, note = null }) {
  const ch = String(channel || 'facebook');
  const text = String(body || '').trim().slice(0, 5000);
  if (!text) throw Object.assign(new Error('A draft needs text.'), { code: 'empty' });
  if (!DRAFT_SOURCES.includes(source)) throw new Error(`Unknown draft source ${source}`);
  const media = String(mediaUrl || '').trim().slice(0, 1000) || null;
  const r = await q('INSERT INTO social_posts (project_id, channel, body, media_url, scheduled_at, status, error, source, source_ref) VALUES (?, ?, ?, ?, NULL, "draft", ?, ?, ?)',
    [Number(projectId), ch, text, media, note ? String(note).slice(0, 500) : null, source, sourceRef ? String(sourceRef).slice(0, 255) : null]);
  return { id: Number(r.insertId), status: 'draft' };
}
// ---- end r13-photos ----
