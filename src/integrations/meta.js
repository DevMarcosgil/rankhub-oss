// Meta Graph API (Facebook Page). Needs META_PAGE_TOKEN (a long-lived Page access token
// with pages_manage_posts + pages_read_engagement) and META_PAGE_ID. Every function
// returns an honest error when not configured; nothing is published silently.
import { config } from '../config.js';
import { connectionFor } from '../connections.js';

const GRAPH = 'https://graph.facebook.com/v21.0';

export function pageId() {
  return connectionFor('meta')?.pageId || '';
}

export function isConfigured() {
  return !!(connectionFor('meta')?.token && pageId());
}

export function needs() {
  return { what: 'a Facebook Page token and Page ID', envVar: 'META_PAGE_TOKEN, META_PAGE_ID', how: 'Meta for Developers -> your app -> Graph API Explorer -> Page token with pages_manage_posts, pages_read_engagement; paste the Page ID from the Page "About" panel.' };
}

async function graph(path, { method = 'GET', params = {}, http = fetch } = {}) {
  const url = new URL(GRAPH + path);
  const token = connectionFor('meta')?.token;
  if (!token) throw new Error('Connect a Facebook Page for this project');
  if (method === 'GET') for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await http(url.toString(), {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
    body: method === 'GET' ? undefined : JSON.stringify(params),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.error) throw new Error(`Meta ${res.status}: ${json.error?.message || JSON.stringify(json).slice(0, 200)}`);
  return json;
}

// Text post -> /{page}/feed; with a media URL -> /{page}/photos (url + caption).
export async function publishPost({ message, mediaUrl, link, placeId }, { http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured (META_PAGE_TOKEN, META_PAGE_ID).'), { code: 'needs_credentials' });
  // D-A5-002 (Batch S): an optional location tag (a Facebook Place id) rides on feed posts.
  if (mediaUrl) return graph(`/${pageId()}/photos`, { method: 'POST', params: { url: mediaUrl, caption: message }, http });
  return graph(`/${pageId()}/feed`, { method: 'POST', params: { message, link: link || undefined, place: placeId || undefined }, http });
}

// GHL-276 (Batch S): Facebook Page Stories. A photo is uploaded unpublished, then handed to photo_stories; a video is
// uploaded by URL, then handed to video_stories. Returns the story id Meta reports (or the media id when it reports none).
export async function publishStory({ mediaUrl, mediaType }, { http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured (META_PAGE_TOKEN, META_PAGE_ID).'), { code: 'needs_credentials' });
  if (!mediaUrl) throw new Error('A Facebook Story needs an image or a video.');
  if (mediaType === 'video') {
    const up = await graph(`/${pageId()}/videos`, { method: 'POST', params: { file_url: mediaUrl, published: false }, http });
    const story = await graph(`/${pageId()}/video_stories`, { method: 'POST', params: { video_id: up.id }, http });
    return { id: String(story.id || up.id) };
  }
  const photo = await graph(`/${pageId()}/photos`, { method: 'POST', params: { url: mediaUrl, published: false }, http });
  const story = await graph(`/${pageId()}/photo_stories`, { method: 'POST', params: { photo_id: photo.id }, http });
  return { id: String(story.id || photo.id) };
}

// D-A5-015 (Batch S): Facebook Reels — the Page video_reels three-step upload (start, upload by file_url, finish).
export async function publishReel({ mediaUrl, description }, { http = fetch } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured (META_PAGE_TOKEN, META_PAGE_ID).'), { code: 'needs_credentials' });
  if (!mediaUrl) throw new Error('A Reel needs a video.');
  const token = connectionFor('meta')?.token;
  const start = await graph(`/${pageId()}/video_reels`, { method: 'POST', params: { upload_phase: 'start' }, http });
  const up = await http(start.upload_url, { method: 'POST', headers: { Authorization: `OAuth ${token}`, file_url: mediaUrl } });
  if (!up.ok) throw new Error(`Meta reel upload answered ${up.status}`);
  const fin = await graph(`/${pageId()}/video_reels`, { method: 'POST', params: { upload_phase: 'finish', video_id: start.video_id, video_state: 'PUBLISHED', description: description || '' }, http });
  return { id: String(fin.video_id || start.video_id) };
}

// D-A5-006 (Batch S): a comment under one of the Page's own posts (the planner's "first comment").
export async function postComment(postId, message, { http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured (META_PAGE_TOKEN, META_PAGE_ID).'), { code: 'needs_credentials' });
  const r = await graph(`/${encodeURIComponent(postId)}/comments`, { method: 'POST', params: { message }, http });
  return { id: String(r.id || '') };
}

// Insights metrics valid after Meta's deprecations (developers.facebook.com, "Deprecated Facebook Page Insights
// Metrics", updated 2026-03-02): impressions -> media views (Nov 15 2025), page_fans -> page_follows,
// *_impressions_unique -> *_total_media_view_unique (Jun 15 2025). post_engaged_users is gone too.
export const POST_METRICS = ['post_media_view', 'post_total_media_view_unique', 'post_clicks', 'post_reactions_by_type_total'];
export const PAGE_METRICS = ['page_media_view', 'page_total_media_view_unique', 'page_post_engagements', 'page_follows'];
export const isMetricError = (e) => /valid insights metric|\(#100\)/i.test(String(e?.message || ''));

// Ask for every metric at once; when Meta rejects one as invalid, probe them one by one (cheap reads), keep
// the ones that answer and report the rest as unavailable instead of failing the whole page.
export async function withValidMetrics(metrics, fetchWith) {
  try {
    return { json: await fetchWith(metrics, false), unavailable: [] };
  } catch (e) {
    if (!isMetricError(e)) throw e;
    const ok = [];
    const unavailable = [];
    for (const m of metrics) {
      try { await fetchWith([m], true); ok.push(m); } catch (e2) { if (!isMetricError(e2)) throw e2; unavailable.push({ metric: m, reason: e2.message }); }
    }
    return { json: ok.length ? await fetchWith(ok, false) : { data: [] }, unavailable };
  }
}

export async function pagePosts({ limit = 25, http, metrics = POST_METRICS } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const { json, unavailable } = await withValidMetrics(metrics, (ms, probe) => graph(`/${pageId()}/posts`, { params: { limit: probe ? 1 : limit, fields: `id,message,created_time,permalink_url,insights.metric(${ms.join(',')})` }, http }));
  return { ...json, unavailable };
}

export async function pageInsights({ period = 'days_28', http, metrics = PAGE_METRICS } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const { json, unavailable } = await withValidMetrics(metrics, (ms) => graph(`/${pageId()}/insights`, { params: { metric: ms.join(','), period }, http }));
  return { ...json, unavailable };
}

// ---- wave 2 lane 13: comments inbox + post sync (reads, plus one reply call that only runs on an explicit press) ----
// pages_read_user_content is needed to read other people's comments; without it Meta answers with an error that is
// surfaced as-is. Nothing here posts except replyToComment.
export async function pageComments({ limit = 10, http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const json = await graph(`/${pageId()}/posts`, { params: { limit, fields: 'id,message,permalink_url,comments.limit(25){id,message,from{id,name},created_time}' }, http });
  const out = [];
  for (const p of json.data || []) for (const c of p.comments?.data || []) out.push({ postId: String(p.id), id: String(c.id), text: c.message || '', authorId: String(c.from?.id || ''), authorName: c.from?.name || '', at: c.created_time || null });
  return out;
}

/** The Page's own published posts (id, text, time, link) for the planner sync. */
export async function publishedPosts({ limit = 25, http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const json = await graph(`/${pageId()}/posts`, { params: { limit, fields: 'id,message,created_time,permalink_url' }, http });
  return (json.data || []).map((p) => ({ id: String(p.id), text: p.message || '', at: p.created_time || null, url: p.permalink_url || null }));
}

/** A public reply under a comment. Only called from an explicit "Send reply" press by an owner or admin. */
export async function replyToComment(commentId, message, { http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const json = await graph(`/${encodeURIComponent(commentId)}/comments`, { method: 'POST', params: { message }, http });
  return { id: String(json.id || '') };
}

/** One lead from a lead-ad form (leadgen webhook). Needs leads_retrieval on the Page token. */
export async function leadById(leadgenId, { http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const json = await graph(`/${encodeURIComponent(leadgenId)}`, { params: { fields: 'id,created_time,field_data,form_id,ad_id' }, http });
  const fields = {};
  for (const f of json.field_data || []) fields[String(f.name || '').toLowerCase()] = (f.values || [])[0] || '';
  return { id: String(json.id || leadgenId), formId: String(json.form_id || ''), adId: String(json.ad_id || ''), at: json.created_time || null, fields };
}

/** The recent leads of one lead-ad form (Batch T D-A5-050 "Sync now"). Needs leads_retrieval on the Page token. */
export async function leadsForForm(formId, { http, limit = 50 } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const json = await graph(`/${encodeURIComponent(formId)}/leads`, { params: { fields: 'id,created_time,field_data,form_id,ad_id', limit: String(Math.min(100, Math.max(1, limit))) }, http });
  return (json.data || []).map((row) => {
    const fields = {};
    for (const f of row.field_data || []) fields[String(f.name || '').toLowerCase()] = (f.values || [])[0] || '';
    return { id: String(row.id || ''), formId: String(row.form_id || formId), adId: String(row.ad_id || ''), at: row.created_time || null, fields };
  }).filter((l) => l.id);
}

/** Create an instant lead form on the Page (draft in our table first; this is the explicit send). */
export async function createLeadForm(spec, { http } = {}) {
  if (!isConfigured()) throw Object.assign(new Error('Meta is not configured.'), { code: 'needs_credentials' });
  const json = await graph(`/${pageId()}/leadgen_forms`, { method: 'POST', params: spec, http });
  return { id: String(json.id || '') };
}
