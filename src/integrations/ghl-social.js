// GoHighLevel Social Planner (LeadConnector v2), used for Google Business Profile posting.
// Endpoints (docs: marketplace.gohighlevel.com/docs/ghl/social-planner):
//   GET    /social-media-posting/{loc}/accounts
//   POST   /social-media-posting/{loc}/posts          create (body: accountIds, type, summary, media, scheduleDate, gmbPostDetails)
//   POST   /social-media-posting/{loc}/posts/list     list  (body: type, accounts, skip, limit, fromDate, toDate, includeUsers)
//   GET    /social-media-posting/{loc}/posts/{id}     one post (status polling)
//   DELETE /social-media-posting/{loc}/posts/{id}
// gmbPostDetails is only documented as { gmbEventType: STANDARD, actionType: BOOK, url } (Discoveries D-053), so
// STANDARD posts with a CTA are the supported live path; EVENT/OFFER are refused unless allowUnverifiedTypes is set.
// Two locations: 'crr' (GHL_LOCATION_ID) and 'realty' (GHL_LOCATION_ID_REALTY, dormant when unset).
// The PIT is never logged or echoed in an error message.
import { config } from '../config.js';
import { connectionFor } from '../connections.js';
import { currentContext } from '../context.js';

const BASE = 'https://services.leadconnectorhq.com';
const VERSION = '2021-07-28';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

export const CTA_TYPES = ['BOOK', 'ORDER', 'SHOP', 'LEARN_MORE', 'SIGN_UP', 'CALL'];
export const GBP_TYPES = ['STANDARD', 'EVENT', 'OFFER'];

export const CONNECT_STEPS = 'GoHighLevel > Marketing > Social Planner > Settings (gear icon) > Connect Google Business Profile. Sign in with your Google Business Profile owner account and select the profile.';

/** Configured locations: [{ key, locationId, pit }]. Realty is dormant without GHL_LOCATION_ID_REALTY. */
export function locations() {
  const scope = currentContext();
  if (scope.connections?.ghl) {
    const c = scope.connections.ghl;
    return [{ key: 'crr', locationId: c.locationId, pit: c.token }];
  }
  if ((scope.workspaceId && scope.workspacePlan !== 'internal') || (!scope.workspaceId && config.isProd())) return [];
  const out = [];
  if (config.ghl.pit && config.ghl.locationId) out.push({ key: 'crr', locationId: config.ghl.locationId, pit: config.ghl.pit });
  if (config.ghl.locationIdRealty && (config.ghl.pitRealty || config.ghl.pit)) out.push({ key: 'realty', locationId: config.ghl.locationIdRealty, pit: config.ghl.pitRealty || config.ghl.pit });
  return out;
}
export function isConfigured() { return locations().length > 0; }
export function needs() {
  return { what: 'GoHighLevel private-integration token with the social scope + location id', envVar: 'GHL_PIT, GHL_LOCATION_ID (optional second location: GHL_LOCATION_ID_REALTY, GHL_PIT_REALTY)', how: 'GHL > Settings > Private Integrations: token with Social Planner read/write.' };
}

/** Resolve a location key ('crr' | 'realty'); realty falls back to the default location (accounts are then matched by name). */
export function resolveLocation(key = 'crr') {
  const all = locations();
  return all.find((l) => l.key === key) || all.find((l) => l.key === 'crr') || null;
}

const scrub = (msg, pit) => (pit ? String(msg).split(pit).join('[token]') : String(msg));

async function call(loc, path, { method = 'GET', body, http = globalThis.fetch } = {}) {
  if (!loc) throw Object.assign(new Error('GHL is not configured (GHL_PIT, GHL_LOCATION_ID)'), { code: 'not_configured' });
  const res = await http(`${BASE}${path.replace('{loc}', encodeURIComponent(loc.locationId))}`, {
    method,
    headers: { Authorization: `Bearer ${loc.pit}`, Version: VERSION, Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': UA },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const m = json?.message || json?.error || JSON.stringify(json || {}).slice(0, 200);
    throw Object.assign(new Error(scrub(`GHL ${res.status}: ${Array.isArray(m) ? m.join('; ') : m}`, loc.pit)), { code: 'ghl_http', status: res.status });
  }
  return json || {};
}

const isGoogleAccount = (a) => /google|gmb|business/i.test(`${a.platform} ${a.type}`);

function normAccount(a) {
  return {
    id: String(a.id || a._id || ''),
    name: String(a.name || a.displayName || a.profileName || ''),
    platform: String(a.platform || a.type || ''),
    type: String(a.type || ''),
    originId: String(a.originId || a.locationId || a.placeId || ''),
    expired: !!(a.isExpired || a.expired || a.status === 'expired'),
  };
}

/** Connected social accounts of the location, normalised. `google` is the Google Business Profile subset. */
export async function listAccounts({ location = 'crr', http } = {}) {
  const loc = resolveLocation(location);
  const json = await call(loc, '/social-media-posting/{loc}/accounts', { http });
  const raw = json?.results?.accounts || json?.accounts || json?.data?.accounts || json?.results || json?.data || [];
  const accounts = (Array.isArray(raw) ? raw : []).map(normAccount).filter((a) => a.id);
  return { location: loc.key, accounts, google: accounts.filter(isGoogleAccount) };
}

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };
const mediaOf = (m) => {
  const url = typeof m === 'string' ? m : m?.url;
  if (!url) return null;
  const ext = (/\.([a-z0-9]{3,4})(?:\?|$)/i.exec(url) || [])[1]?.toLowerCase();
  return { url, type: (typeof m === 'object' && m.type) || MIME[ext] || 'image/jpeg', ...(m?.caption ? { caption: m.caption } : {}) };
};

const bad = (message, code = 'bad_input') => Object.assign(new Error(message), { code });

/** Build the request body. Throws on invalid input; never sends a post the docs cannot describe. */
export function buildPostBody({ accountIds, type = 'post', summary, media = [], scheduleDate, gbp = {}, userId, status, allowUnverifiedTypes = false } = {}) {
  const ids = (accountIds || []).map(String).filter(Boolean);
  if (!ids.length) throw bad('accountIds is required');
  const text = String(summary || '').trim();
  if (!text) throw bad('summary is required');
  const gtype = String(gbp.type || 'STANDARD').toUpperCase();
  if (!GBP_TYPES.includes(gtype)) throw bad(`unknown GBP post type ${gtype}`);
  const details = { gmbEventType: gtype };
  const cta = gbp.ctaType ? String(gbp.ctaType).toUpperCase() : '';
  if (cta) {
    if (!CTA_TYPES.includes(cta)) throw bad(`unknown CTA type ${cta}`);
    details.actionType = cta;
    if (cta !== 'CALL') {
      if (!/^https:\/\/\S+$/i.test(gbp.ctaUrl || '')) throw bad('a https ctaUrl is required for this CTA');
      details.url = gbp.ctaUrl;
    }
  }
  if (gtype !== 'STANDARD') {
    if (!allowUnverifiedTypes) throw bad('EVENT and OFFER posts are not sent: GoHighLevel does not document their fields. Post STANDARD, or set allowUnverifiedTypes after a manual test.', 'unsupported_type');
    const o = gtype === 'OFFER' ? gbp.offer || {} : gbp.event || {};
    if (!o.title || !o.start || !o.end) throw bad(`${gtype} posts need title + start + end`);
    Object.assign(details, { title: o.title, startDate: o.start, endDate: o.end }, gtype === 'OFFER' ? { couponCode: o.couponCode, redeemOnlineUrl: o.redeemUrl, termsConditions: o.terms } : {});
  }
  const body = { accountIds: ids, type, summary: text, media: (media || []).map(mediaOf).filter(Boolean), gmbPostDetails: details };
  if (scheduleDate) { body.scheduleDate = new Date(scheduleDate).toISOString(); body.status = 'scheduled'; } else body.status = status || 'published';
  const uid = userId || config.ghl.userId;
  if (uid) body.userId = uid;
  return body;
}

/** Create a post. Returns { id, status, raw }; throws when GHL answers without a post id (no faked success). */
export async function createPost({ location = 'crr', http, ...post } = {}) {
  const loc = resolveLocation(location);
  const json = await call(loc, '/social-media-posting/{loc}/posts', { method: 'POST', body: buildPostBody(post), http });
  const p = json?.results?.post || json?.post || (Array.isArray(json?.results?.posts) ? json.results.posts[0] : null) || (Array.isArray(json?.results) ? json.results[0] : json?.results) || {};
  let id = String(p?._id || p?.id || json?.postId || json?.id || '');
  if (id) return { id, status: String(p.status || 'pending'), raw: p };
  // 2026-10-07: the live API answered 201 with a body our readers did not recognise; the post was
  // created (seen in /posts/list) but RankHub held it as "outcome unknown". Reconcile by listing the
  // same account's posts and accepting the ONE post with our exact summary created in the last
  // 10 minutes. An identical caption alone is not a receipt (another account may have posted it),
  // so the match is scoped to our account ids and the time window; anything else stays ambiguous.
  const summary = String(post.summary || '').trim();
  let match = null;
  try {
    const recent = await listPosts({ location, http, accounts: post.accountIds, limit: 20 });
    const cutoff = Date.now() - 10 * 60 * 1000;
    const hits = recent.filter((x) => x.summary && String(x.summary).trim() === summary && (!x.createdAt || Date.parse(x.createdAt) >= cutoff));
    if (hits.length === 1) match = hits[0];
  } catch { match = null; }
  if (match) return { id: match.id, status: match.status || 'pending', raw: { ...match, reconciled: true } };
  const shape = json && typeof json === 'object' ? Object.keys(json).join(',') : typeof json;
  throw bad(`GHL accepted the request but returned no post id (response keys: ${shape || 'none'})`, 'no_post_id');
}

export function normPost(p = {}) {
  const status = String(p.status || '').toLowerCase();
  return {
    id: String(p._id || p.id || ''),
    status,
    state: status === 'published' ? 'published' : ['failed', 'deleted'].includes(status) ? status : 'pending',
    url: String(p.postUrl || p.permalink || p.link || p.url || '') || null,
    error: String(p.error || p.failureReason || p.errorMessage || '') || null,
    summary: p.summary || null,
    createdAt: p.createdAt || p.created_at || null,
    // When GoHighLevel says it went out; null when the response does not carry it (then the check time is used).
    publishedAt: p.publishedAt || p.published_at || null,
  };
}

export async function listPosts({ location = 'crr', http, type = 'all', accounts, skip = 0, limit = 20, fromDate, toDate } = {}) {
  const body = { type, skip: String(skip), limit: String(limit), includeUsers: 'false' };
  if (accounts?.length) body.accounts = [].concat(accounts).join(',');
  if (fromDate) body.fromDate = fromDate;
  if (toDate) body.toDate = toDate;
  const json = await call(resolveLocation(location), '/social-media-posting/{loc}/posts/list', { method: 'POST', body, http });
  const raw = json?.results?.posts || json?.posts || [];
  return (Array.isArray(raw) ? raw : []).map(normPost);
}

export async function getPost(id, { location = 'crr', http } = {}) {
  const json = await call(resolveLocation(location), `/social-media-posting/{loc}/posts/${encodeURIComponent(id)}`, { http });
  return normPost(json?.results?.post || json?.post || json?.results || json);
}

export async function deletePost(id, { location = 'crr', http } = {}) {
  await call(resolveLocation(location), `/social-media-posting/{loc}/posts/${encodeURIComponent(id)}`, { method: 'DELETE', http });
  return { ok: true };
}

/** Poll until published/failed/deleted or the tries run out. Returns the last normalised post. */
export async function pollPost(id, { location = 'crr', http, tries = 5, delayMs = 3000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let last = null;
  for (let i = 0; i < tries; i++) {
    last = await getPost(id, { location, http });
    if (last.state !== 'pending') return last;
    if (i < tries - 1) await sleep(delayMs);
  }
  return last;
}
