// Social network adapters (GHL parity wave 2, lane 13). One entry per network: its posting limits, how a post looks
// there (preview), what credential it needs, and the call that publishes. Facebook Pages and Google Business Profile
// already publish through src/integrations/meta.js and src/social/gbp.js; this file adds the others behind the same
// "needs a key" rule: with no credential a post stays queued and says exactly what is missing. Nothing is faked as
// published, and every call takes an injectable `http` so tests never reach a network.
//
// Credentials, per project (Connections) or, for the internal workspace only, environment variables:
//   instagram  META_PAGE_TOKEN (the Facebook connection) + META_IG_USER_ID (needs the instagram_content_publish scope)
//   linkedin   SOCIAL_LINKEDIN_TOKEN + SOCIAL_LINKEDIN_AUTHOR (urn:li:organization:<id> or urn:li:person:<id>)
//   tiktok     SOCIAL_TIKTOK_TOKEN   (Content Posting API; an unaudited app can only post private drafts)
//   x          SOCIAL_X_TOKEN        (X API v2 user token; posting is a paid API tier)
//   pinterest  SOCIAL_PINTEREST_TOKEN + SOCIAL_PINTEREST_BOARD
//   youtube    SOCIAL_YOUTUBE_TOKEN  (OAuth access token with the youtube.upload scope)
//   threads    SOCIAL_THREADS_TOKEN + SOCIAL_THREADS_USER
//   bluesky    SOCIAL_BLUESKY_HANDLE + SOCIAL_BLUESKY_PASSWORD (an app password)
// Limits below are the networks' published posting limits. A value the network can change is checked again by the
// network itself; a post over our limit is held here with the reason instead of being sent to fail there.
import { currentContext } from '../context.js';
import { config } from '../config.js';
import { connectionFor } from '../connections.js';
import { safeFetch } from '../util/safe-fetch.js';

const code = (message, c) => Object.assign(new Error(message), { code: c });
export const NEEDS_CREDENTIALS = 'needs_credentials';

/** media: 'image' | 'video' | 'either' | null. */
export const NETWORKS = {
  // Facebook Stories publish through meta.publishStory (photo_stories / video_stories) since Batch S (GHL-276).
  facebook: { label: 'Facebook Page', max: 63206, media: null, stories: true, hashtagsMax: null, wired: true },
  instagram: { label: 'Instagram', max: 2200, media: 'either', stories: true, hashtagsMax: 30, kind: 'instagram', env: ['META_PAGE_TOKEN', 'META_IG_USER_ID'], how: 'Meta for Developers: add the instagram_content_publish permission to the Page token and set META_IG_USER_ID to the Instagram professional account id linked to the Page.' },
  linkedin: { label: 'LinkedIn', max: 3000, media: null, stories: false, hashtagsMax: null, kind: 'linkedin', env: ['SOCIAL_LINKEDIN_TOKEN', 'SOCIAL_LINKEDIN_AUTHOR'], how: 'LinkedIn developer app with the w_organization_social (Page) or w_member_social (profile) scope; the author is the organization or person urn.' },
  tiktok: { label: 'TikTok', max: 2200, media: 'video', stories: false, hashtagsMax: null, kind: 'tiktok', env: ['SOCIAL_TIKTOK_TOKEN'], how: 'TikTok for Developers: Content Posting API with the video.publish scope. Until TikTok audits the app, posts can only be private.' },
  x: { label: 'X', max: 280, media: null, stories: false, hashtagsMax: null, kind: 'x', env: ['SOCIAL_X_TOKEN'], how: 'X API v2 user access token with tweet.write. X sells posting as a paid API tier.' },
  pinterest: { label: 'Pinterest', max: 500, titleMax: 100, media: 'image', stories: false, hashtagsMax: null, kind: 'pinterest', env: ['SOCIAL_PINTEREST_TOKEN', 'SOCIAL_PINTEREST_BOARD'], how: 'Pinterest API v5 token with pins:write and boards:read, plus the board id to pin to.' },
  youtube: { label: 'YouTube', max: 5000, titleMax: 100, media: 'video', stories: false, hashtagsMax: 15, kind: 'youtube', env: ['SOCIAL_YOUTUBE_TOKEN'], how: 'Google OAuth access token with the youtube.upload scope for the channel.' },
  threads: { label: 'Threads', max: 500, media: null, stories: false, hashtagsMax: 1, kind: 'threads', env: ['SOCIAL_THREADS_TOKEN', 'SOCIAL_THREADS_USER'], how: 'Threads API token with threads_basic and threads_content_publish, and the Threads user id.' },
  bluesky: { label: 'Bluesky', max: 300, media: null, stories: false, hashtagsMax: null, kind: 'bluesky', env: ['SOCIAL_BLUESKY_HANDLE', 'SOCIAL_BLUESKY_PASSWORD'], how: 'The Bluesky handle and an app password (Settings > App passwords).' },
};
export const ADAPTER_NETWORKS = Object.keys(NETWORKS).filter((k) => !NETWORKS[k].wired);
export const connectKinds = () => [...new Set(Object.values(NETWORKS).map((n) => n.kind).filter((k) => k && k !== 'meta'))];

const envOf = (name) => process.env[name] || '';
const internalScope = () => {
  const s = currentContext();
  return !(s.workspaceId && s.workspacePlan !== 'internal') && !(!s.workspaceId && config.isProd());
};

/** The credential object for a network, or null. Project connection first; environment only for the internal workspace. */
export function credentials(network) {
  const n = NETWORKS[network];
  if (!n || n.wired) return null;
  if (network === 'instagram') {
    const meta = connectionFor('meta');
    const igUserId = currentContext().connections?.instagram?.igUserId || (internalScope() ? envOf('META_IG_USER_ID') : '');
    return meta?.token && igUserId ? { token: meta.token, igUserId } : null;
  }
  const saved = currentContext().connections?.[n.kind];
  if (saved) {
    if (network === 'bluesky') return saved.identifier && saved.password ? { identifier: saved.identifier, password: saved.password } : null;
    return saved.token ? saved : null;
  }
  if (!internalScope()) return null;
  const up = network.toUpperCase();
  if (network === 'bluesky') return envOf('SOCIAL_BLUESKY_HANDLE') && envOf('SOCIAL_BLUESKY_PASSWORD') ? { identifier: envOf('SOCIAL_BLUESKY_HANDLE'), password: envOf('SOCIAL_BLUESKY_PASSWORD') } : null;
  const token = envOf(`SOCIAL_${up}_TOKEN`);
  if (!token) return null;
  const extra = { linkedin: { author: envOf('SOCIAL_LINKEDIN_AUTHOR') }, pinterest: { boardId: envOf('SOCIAL_PINTEREST_BOARD') }, threads: { userId: envOf('SOCIAL_THREADS_USER') } }[network] || {};
  return { token, ...extra };
}

export function isConnected(network) {
  const c = credentials(network);
  if (!c) return false;
  if (network === 'linkedin') return !!c.author;
  if (network === 'pinterest') return !!c.boardId;
  if (network === 'threads') return !!c.userId;
  return true;
}

export function needs(network) {
  const n = NETWORKS[network];
  return n && !n.wired ? { what: `${n.label} credential`, envVar: n.env.join(', '), how: n.how } : null;
}

const MAX_HASHTAG = /(^|\s)#[\p{L}\p{N}_]+/gu;
const grapheme = (s) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(String(s))].length;

/** What the post looks like on a network, and what is wrong with it. `post` = { text, title?, mediaUrl?, mediaType?, story? }. */
export function preview(network, post = {}) {
  const n = NETWORKS[network];
  if (!n) return null;
  const text = String(post.text || '');
  const length = network === 'bluesky' ? grapheme(text) : [...text].length; // Bluesky counts graphemes, the rest count characters
  const errors = [];
  const warnings = [];
  if (!text.trim() && !post.mediaUrl) errors.push('Write some text or attach media.');
  if (length > n.max) errors.push(`${n.label} allows ${n.max} characters; this is ${length}.`);
  const tags = (text.match(MAX_HASHTAG) || []).length;
  if (n.hashtagsMax != null && tags > n.hashtagsMax) errors.push(`${n.label} allows ${n.hashtagsMax} hashtag${n.hashtagsMax === 1 ? '' : 's'}; this has ${tags}.`);
  const media = String(post.mediaUrl || '');
  const mediaType = post.mediaType || (/\.(mp4|mov|m4v|webm)(\?|$)/i.test(media) ? 'video' : media ? 'image' : '');
  if (n.media && !media) errors.push(`${n.label} needs ${n.media === 'either' ? 'an image or a video' : `a ${n.media}`}.`);
  if (n.media === 'video' && media && mediaType !== 'video') errors.push(`${n.label} needs a video file.`);
  if (n.media === 'image' && media && mediaType !== 'image') errors.push(`${n.label} needs an image.`);
  if (media && !/^https:\/\/\S+$/i.test(media)) errors.push('Media must be a public https link.');
  if (n.titleMax && !String(post.title || '').trim() && (network === 'youtube' || network === 'pinterest')) warnings.push(`No title: the first line of the text is used (max ${n.titleMax} characters).`);
  if (n.titleMax && String(post.title || '').length > n.titleMax) errors.push(`${n.label} titles are limited to ${n.titleMax} characters.`);
  if (post.story) {
    if (!n.stories) errors.push(`${n.label} has no Story format.`);
    else if (!media) errors.push('A Story needs an image or a video.');
    else if (text.trim()) warnings.push('Story text is not shown by the network; put words in the image.');
  }
  // D-A5-004 (Batch S): Instagram collaborators ride on feed posts and reels, never on Stories.
  if (network === 'instagram' && Array.isArray(post.collaborators) && post.collaborators.length) {
    if (post.collaborators.length > 3) errors.push('Instagram allows at most 3 collaborators.');
    if (post.story) errors.push('Collaborators cannot be added to a Story.');
    for (const u of post.collaborators) if (!/^@?[A-Za-z0-9._]{1,30}$/.test(String(u))) errors.push(`"${String(u).slice(0, 32)}" is not an Instagram username.`);
  }
  // D-A5-017 (Batch S): a LinkedIn poll is validated here so a bad one never reaches the API.
  if (network === 'linkedin' && post.poll) { const e = validatePoll(post.poll); if (e) errors.push(e); }
  if (network === 'x') warnings.push('X posting needs a paid X API tier.');
  return { network, label: n.label, text: text.slice(0, 700), length, max: n.max, over: length > n.max, hashtags: tags, media: media || null, mediaType: mediaType || null, errors, warnings, ok: errors.length === 0, connected: n.wired ? true : isConnected(network) };
}

/** The title YouTube/Pinterest show: explicit title, else the first line of the text. */
export const titleOf = (network, post) => String(post.title || String(post.text || '').split(/\r?\n/)[0]).trim().slice(0, NETWORKS[network]?.titleMax || 100) || 'Untitled';

// ---------- Batch S helpers (pure) ----------

/** D-A5-017: LinkedIn poll rules. Returns an error string or null. */
export function validatePoll(poll) {
  if (!poll || typeof poll !== 'object') return 'The poll is not readable.';
  const q = String(poll.question || '').trim();
  if (!q) return 'Write the poll question.';
  if (q.length > 140) return 'A LinkedIn poll question is at most 140 characters.';
  const opts = (Array.isArray(poll.options) ? poll.options : []).map((o) => String(o || '').trim()).filter(Boolean);
  if (opts.length < 2 || opts.length > 4) return 'A LinkedIn poll needs two to four options.';
  if (opts.some((o) => o.length > 30)) return 'A LinkedIn poll option is at most 30 characters.';
  const days = Number(poll.durationDays ?? 7);
  if (![1, 3, 7, 14].includes(days)) return 'A LinkedIn poll runs for 1, 3, 7 or 14 days.';
  return null;
}
export const pollBody = (poll) => ({ question: String(poll.question).trim(), options: poll.options.map((o) => ({ text: String(o).trim() })), duration: Number(poll.durationDays ?? 7) * 86400000 });

/** D-A5-001: @handles written in a post's text, in order, de-duplicated (the tag/mention picker stores the same list). */
export function extractMentions(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(^|\s)@([A-Za-z0-9._]{2,30})/g)) if (!out.includes(m[2])) out.push(m[2]);
  return out;
}

/**
 * GHL-288: is this failure the network telling us the saved login is dead? Pure: (network, status, parsed body).
 * Meta 190 = invalid OAuth token; 401 anywhere; LinkedIn/Google invalid-token shapes.
 */
export function classifyAuthFailure(network, status, body = {}) {
  const err = body?.error || {};
  const msg = String(err.message || body?.message || '');
  if (status === 401) return { auth: true, reason: `${NETWORKS[network]?.label || network} answered 401 — the saved login has expired or been revoked.` };
  if (Number(err.code) === 190) return { auth: true, reason: 'Meta error 190 — the Page token is invalid or expired.' };
  if ([102, 463, 467].includes(Number(err.code))) return { auth: true, reason: `Meta error ${err.code} — the session must be reconnected.` };
  if (/invalid_token|invalid grant|UNAUTHENTICATED|credentials.*(expired|revoked)/i.test(msg)) return { auth: true, reason: `${NETWORKS[network]?.label || network}: the saved credential was rejected (${msg.slice(0, 120)}).` };
  return { auth: false, reason: '' };
}

async function json(res) {
  const body = await res.json().catch(() => ({}));
  return body || {};
}
const scrub = (msg, ...secrets) => secrets.filter(Boolean).reduce((m, s) => String(m).split(s).join('[token]'), String(msg));
const fail = (label, res, body, ...secrets) => { throw code(scrub(`${label} ${res.status}: ${body?.error?.message || body?.message || body?.detail || (typeof body?.error === 'string' ? body.error : '') || JSON.stringify(body).slice(0, 200)}`, ...secrets), 'http_error'); };

const LI_VERSION = () => process.env.LINKEDIN_API_VERSION || '202510';
const liHeaders = (token, extra = {}) => ({ Authorization: `Bearer ${token}`, 'X-Restli-Protocol-Version': '2.0.0', 'Linkedin-Version': LI_VERSION(), ...extra });

/**
 * GHL-267 / D-A5-013 (Batch S): upload one file to LinkedIn and return its urn.
 * kind 'image' -> /rest/images, 'document' -> /rest/documents (the PDF carousel flow), 'video' -> /rest/videos
 * (chunked: initialize with the byte count, PUT each part, finalize with the etags). Bytes come through mediaHttp,
 * the same guarded fetcher the other adapters use, so tests never reach a network.
 */
export async function uploadLinkedInMedia(c, mediaUrl, kind, { http = globalThis.fetch, mediaHttp = safeFetch } = {}) {
  const file = await mediaHttp(mediaUrl, { maxBytes: 200 * 1024 * 1024, timeoutMs: 120000 });
  if (!file.ok) throw code(`The media link answered ${file.status}`, 'media');
  const bytes = Buffer.from(await file.arrayBuffer());
  const plural = { image: 'images', document: 'documents', video: 'videos' }[kind];
  const init = await http(`https://api.linkedin.com/rest/${plural}?action=initializeUpload`, { method: 'POST', headers: liHeaders(c.token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ initializeUploadRequest: { owner: c.author, ...(kind === 'video' ? { fileSizeBytes: bytes.length, uploadCaptions: false, uploadThumbnail: false } : {}) } }) });
  const ib = await json(init); if (!init.ok) fail('LinkedIn upload', init, ib, c.token);
  const v = ib.value || {};
  const urn = v.image || v.document || v.video;
  if (!urn) throw code('LinkedIn did not return an upload target', 'no_id');
  if (kind === 'video') {
    const parts = v.uploadUrls || [];
    if (!parts.length) throw code('LinkedIn returned no video upload parts', 'no_id');
    const size = Math.ceil(bytes.length / parts.length);
    const etags = [];
    for (let i = 0; i < parts.length; i++) {
      const part = bytes.subarray(i * size, Math.min(bytes.length, (i + 1) * size));
      if (!part.length) break;
      const put = await http(parts[i].url, { method: 'PUT', headers: { Authorization: `Bearer ${c.token}` }, body: part });
      if (!put.ok) fail('LinkedIn video part', put, await json(put), c.token);
      etags.push(put.headers?.get?.('etag') || put.headers?.get?.('ETag') || '');
    }
    const fin = await http('https://api.linkedin.com/rest/videos?action=finalizeUpload', { method: 'POST', headers: liHeaders(c.token, { 'Content-Type': 'application/json' }), body: JSON.stringify({ finalizeUploadRequest: { video: urn, uploadToken: v.uploadToken || '', uploadedPartIds: etags } }) });
    if (!fin.ok) fail('LinkedIn video finalize', fin, await json(fin), c.token);
    return urn;
  }
  const put = await http(v.uploadUrl, { method: 'PUT', headers: { Authorization: `Bearer ${c.token}` }, body: bytes });
  if (!put.ok) fail('LinkedIn upload', put, await json(put), c.token);
  return urn;
}

/** GHL-271 (Batch S): the account's Pinterest boards, for the compose board picker. */
export async function pinterestBoards({ http = globalThis.fetch } = {}) {
  if (!isConnected('pinterest')) throw code(`needs ${NETWORKS.pinterest.env.join(', ')}`, NEEDS_CREDENTIALS);
  const c = credentials('pinterest');
  const res = await http('https://api.pinterest.com/v5/boards?page_size=50', { headers: { Authorization: `Bearer ${c.token}` } });
  const b = await json(res); if (!res.ok) fail('Pinterest', res, b, c.token);
  return (b.items || []).map((x) => ({ id: String(x.id), name: String(x.name || x.id) }));
}

/** D-A5-006 (Batch S): the planner's first comment, posted after a publish. Instagram here; Facebook goes through meta.postComment. */
export async function postFirstComment(network, externalId, text, { http = globalThis.fetch } = {}) {
  if (network === 'instagram') {
    if (!isConnected('instagram')) throw code(`needs ${NETWORKS.instagram.env.join(', ')}`, NEEDS_CREDENTIALS);
    const c = credentials('instagram');
    const res = await http(`https://graph.facebook.com/v21.0/${encodeURIComponent(externalId)}/comments`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ message: String(text).slice(0, 2200) }) });
    const b = await json(res); if (!res.ok || !b.id) fail('Instagram comment', res, b, c.token);
    return { id: String(b.id) };
  }
  throw code(`First comments are wired for Instagram and Facebook, not ${network}.`, 'unsupported');
}

/**
 * publish(network, post, { http, sleep }) -> { externalId, url? }. Throws code NEEDS_CREDENTIALS with the exact missing
 * names when no credential exists. Callers must have run preview() and the publish gate first.
 */
export async function publish(network, post, { http = globalThis.fetch, mediaHttp = safeFetch } = {}) {
  const n = NETWORKS[network];
  if (!n || n.wired) throw code(`${network} does not publish through an adapter`, 'unsupported');
  if (!isConnected(network)) throw code(`needs ${n.env.join(', ')}`, NEEDS_CREDENTIALS);
  const c = credentials(network);
  const pv = preview(network, post);
  if (!pv.ok) throw code(pv.errors.join(' '), 'invalid');
  const text = String(post.text || '');
  const media = post.mediaUrl || '';
  if (network === 'instagram') {
    const base = `https://graph.facebook.com/v21.0/${encodeURIComponent(c.igUserId)}`;
    const create = { caption: post.story ? undefined : text, access_token: undefined };
    const isVideo = pv.mediaType === 'video';
    if (post.story) Object.assign(create, { media_type: 'STORIES', [isVideo ? 'video_url' : 'image_url']: media });
    else if (isVideo) Object.assign(create, { media_type: 'REELS', video_url: media });
    else create.image_url = media;
    // D-A5-004: collaborators (feed + reels only; preview refuses them on Stories). D-A5-002: a Place id as location_id.
    if (!post.story && Array.isArray(post.collaborators) && post.collaborators.length) create.collaborators = post.collaborators.map((u) => String(u).replace(/^@/, ''));
    if (post.locationId) create.location_id = String(post.locationId);
    const r1 = await http(`${base}/media`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify(create) });
    const b1 = await json(r1); if (!r1.ok || !b1.id) fail('Instagram', r1, b1, c.token);
    const r2 = await http(`${base}/media_publish`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ creation_id: b1.id }) });
    const b2 = await json(r2); if (!r2.ok || !b2.id) fail('Instagram', r2, b2, c.token);
    return { externalId: String(b2.id) };
  }
  if (network === 'linkedin') {
    const body = { author: c.author, commentary: text, visibility: 'PUBLIC', distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false };
    // GHL-267 + D-A5-013 (Batch S): media goes up first (image, document/PDF carousel, or chunked video) and the
    // post then carries the returned urn. D-A5-017: a poll rides in the same body.
    if (media) {
      const kind = /\.pdf(\?|$)/i.test(media) ? 'document' : pv.mediaType === 'video' ? 'video' : 'image';
      const urn = await uploadLinkedInMedia(c, media, kind, { http, mediaHttp });
      body.content = kind === 'document' ? { media: { id: urn, title: titleOf('linkedin', post) } } : { media: { id: urn } };
    }
    if (post.poll) body.content = { ...(body.content || {}), poll: pollBody(post.poll) };
    const res = await http('https://api.linkedin.com/rest/posts', {
      method: 'POST',
      headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json', 'X-Restli-Protocol-Version': '2.0.0', 'Linkedin-Version': process.env.LINKEDIN_API_VERSION || '202510' },
      body: JSON.stringify(body),
    });
    if (!res.ok) fail('LinkedIn', res, await json(res), c.token);
    const id = res.headers?.get?.('x-restli-id') || (await json(res)).id;
    if (!id) throw code('LinkedIn accepted the post but returned no id', 'no_id');
    return { externalId: String(id) };
  }
  if (network === 'x') {
    const res = await http('https://api.x.com/2/tweets', { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    const b = await json(res); if (!res.ok || !b.data?.id) fail('X', res, b, c.token);
    return { externalId: String(b.data.id) };
  }
  if (network === 'pinterest') {
    const res = await http('https://api.pinterest.com/v5/pins', { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ board_id: post.boardId || c.boardId, title: titleOf('pinterest', post), description: text.slice(0, 500), link: post.link || undefined, media_source: { source_type: 'image_url', url: media } }) });
    const b = await json(res); if (!res.ok || !b.id) fail('Pinterest', res, b, c.token);
    return { externalId: String(b.id) };
  }
  if (network === 'threads') {
    const base = `https://graph.threads.net/v1.0/${encodeURIComponent(c.userId)}`;
    const create = { media_type: media ? (pv.mediaType === 'video' ? 'VIDEO' : 'IMAGE') : 'TEXT', text, ...(media ? { [pv.mediaType === 'video' ? 'video_url' : 'image_url']: media } : {}) };
    const r1 = await http(`${base}/threads`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(create) });
    const b1 = await json(r1); if (!r1.ok || !b1.id) fail('Threads', r1, b1, c.token);
    const r2 = await http(`${base}/threads_publish`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ creation_id: b1.id }) });
    const b2 = await json(r2); if (!r2.ok || !b2.id) fail('Threads', r2, b2, c.token);
    return { externalId: String(b2.id) };
  }
  if (network === 'bluesky') {
    const host = 'https://bsky.social/xrpc';
    const r1 = await http(`${host}/com.atproto.server.createSession`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identifier: c.identifier, password: c.password }) });
    const s = await json(r1); if (!r1.ok || !s.accessJwt) fail('Bluesky', r1, s, c.password);
    const r2 = await http(`${host}/com.atproto.repo.createRecord`, { method: 'POST', headers: { Authorization: `Bearer ${s.accessJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ repo: s.did, collection: 'app.bsky.feed.post', record: { $type: 'app.bsky.feed.post', text, createdAt: new Date().toISOString() } }) });
    const b = await json(r2); if (!r2.ok || !b.uri) fail('Bluesky', r2, b, s.accessJwt, c.password);
    return { externalId: String(b.uri) };
  }
  if (network === 'tiktok') {
    const res = await http('https://open.tiktokapis.com/v2/post/publish/video/init/', { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ post_info: { title: text.slice(0, 2200), privacy_level: 'SELF_ONLY' }, source_info: { source: 'PULL_FROM_URL', video_url: media } }) });
    const b = await json(res); if (!res.ok || b.error?.code !== 'ok' || !b.data?.publish_id) fail('TikTok', res, { message: b.error?.message }, c.token);
    return { externalId: String(b.data.publish_id) };
  }
  if (network === 'youtube') {
    // GHL-270 (Batch S): the composer picks the privacy (default private, as before), a publish time for a private
    // video (YouTube only allows publishAt on private uploads), the Shorts tick (#Shorts in the title), and a
    // thumbnail that is set after the upload.
    const privacy = ['private', 'unlisted', 'public'].includes(post.privacy) ? post.privacy : 'private';
    let title = titleOf('youtube', post);
    if (post.shorts && !/#shorts/i.test(title)) title = `${title} #Shorts`.slice(0, 100);
    const status = { privacyStatus: privacy, selfDeclaredMadeForKids: false };
    if (post.publishAt && privacy === 'private') status.publishAt = new Date(post.publishAt).toISOString();
    const meta = { snippet: { title, description: text.slice(0, 5000) }, status };
    const init = await http('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': 'video/*' }, body: JSON.stringify(meta) });
    if (!init.ok) fail('YouTube', init, await json(init), c.token);
    const where = init.headers?.get?.('location');
    if (!where) throw code('YouTube did not return an upload location', 'no_id');
    const file = await mediaHttp(media, { maxBytes: 256 * 1024 * 1024, timeoutMs: 120000 });
    if (!file.ok) throw code(`The video link answered ${file.status}`, 'media');
    const up = await http(where, { method: 'PUT', headers: { 'Content-Type': 'video/*' }, body: Buffer.from(await file.arrayBuffer()) });
    const b = await json(up); if (!up.ok || !b.id) fail('YouTube', up, b, c.token);
    if (post.thumbnailUrl) {
      const thumb = await mediaHttp(post.thumbnailUrl, { maxBytes: 2 * 1024 * 1024, timeoutMs: 30000 });
      if (thumb.ok) await http(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(b.id)}`, { method: 'POST', headers: { Authorization: `Bearer ${c.token}`, 'Content-Type': 'image/*' }, body: Buffer.from(await thumb.arrayBuffer()) }).catch(() => {});
    }
    return { externalId: String(b.id), url: `https://www.youtube.com/watch?v=${b.id}` };
  }
  throw code(`${network} is not supported`, 'unsupported');
}

/** LinkedIn Page statistics (Pages only). Returns the totals the API reports, or throws NEEDS_CREDENTIALS. */
export async function linkedinStats({ http = globalThis.fetch } = {}) {
  if (!isConnected('linkedin')) throw code(`needs ${NETWORKS.linkedin.env.join(', ')}`, NEEDS_CREDENTIALS);
  const c = credentials('linkedin');
  if (!/^urn:li:organization:\d+$/.test(c.author)) throw code('LinkedIn statistics exist for company Pages only; the author is not an organization urn.', 'unsupported');
  const res = await http(`https://api.linkedin.com/rest/organizationalEntityShareStatistics?q=organizationalEntity&organizationalEntity=${encodeURIComponent(c.author)}`, { headers: { Authorization: `Bearer ${c.token}`, 'X-Restli-Protocol-Version': '2.0.0', 'Linkedin-Version': process.env.LINKEDIN_API_VERSION || '202510' } });
  const b = await json(res); if (!res.ok) fail('LinkedIn', res, b, c.token);
  const t = b.elements?.[0]?.totalShareStatistics || {};
  const out = {};
  for (const k of ['impressionCount', 'uniqueImpressionsCount', 'clickCount', 'likeCount', 'commentCount', 'shareCount', 'engagement']) if (typeof t[k] === 'number') out[k] = t[k];
  return out;
}

/** Instagram media with like and comment counts, for the post sync. */
export async function instagramMedia({ http = globalThis.fetch, limit = 25 } = {}) {
  if (!isConnected('instagram')) throw code(`needs ${NETWORKS.instagram.env.join(', ')}`, NEEDS_CREDENTIALS);
  const c = credentials('instagram');
  const res = await http(`https://graph.facebook.com/v21.0/${encodeURIComponent(c.igUserId)}/media?fields=id,caption,permalink,timestamp,like_count,comments_count&limit=${Math.min(50, limit)}`, { headers: { Authorization: `Bearer ${c.token}` } });
  const b = await json(res); if (!res.ok) fail('Instagram', res, b, c.token);
  return (b.data || []).map((m) => ({ id: String(m.id), text: m.caption || '', url: m.permalink || null, at: m.timestamp || null, likes: m.like_count ?? null, comments: m.comments_count ?? null }));
}

/** Instagram comments of one media item (the comments inbox poll). */
export async function instagramComments(mediaId, { http = globalThis.fetch } = {}) {
  if (!isConnected('instagram')) throw code(`needs ${NETWORKS.instagram.env.join(', ')}`, NEEDS_CREDENTIALS);
  const c = credentials('instagram');
  const res = await http(`https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}/comments?fields=id,text,username,timestamp&limit=50`, { headers: { Authorization: `Bearer ${c.token}` } });
  const b = await json(res); if (!res.ok) fail('Instagram', res, b, c.token);
  return (b.data || []).map((m) => ({ id: String(m.id), text: m.text || '', authorName: m.username || '', authorId: m.username || '', at: m.timestamp || null }));
}
