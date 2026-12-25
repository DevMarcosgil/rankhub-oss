// WordPress REST client — the write side of the site connection (2026-11-30, Fix-it lane).
//
// The rule this module exists to enforce: a write counts only when it READS BACK. The old send
// path (src/routes/saas.js, pre-2026-11-30) trusted the POST response, followed no redirects
// (redirect:'error' turned any 3xx into a bare "Redirect limit exceeded"), and both routes
// swallowed the thrown error in an empty catch — so a send could report "already sent" while
// no draft existed in WordPress and no error was recorded anywhere. Here every failure is a
// WordPressError carrying the real reason and a `definitive` flag:
//   definitive = true  — WordPress (or the path to it) answered and refused, or redirected the
//                        request away: nothing was created, so a retry after fixing the cause
//                        is safe and the caller's claim row may be marked failed.
//   definitive = false — the outcome is unknown (transport cut, missing post ID, read-back
//                        mismatch): the object may exist, so the caller must keep the claim
//                        in an unconfirmed state and never auto-retry.
// Nothing here ever publishes: creates are hard-coded status 'draft', updates touch only the
// fields the caller passes. All traffic goes through the injected fetcher (safeFetch in
// production — SSRF-guarded, DNS-pinned; a stub in tests).
import { safeFetch } from '../util/safe-fetch.js';

export class WordPressError extends Error {
  constructor(message, { definitive = false, status = null, postId = null } = {}) {
    super(message);
    this.name = 'WordPressError';
    this.definitive = definitive;
    this.status = status;
    this.postId = postId;
  }
}

const base = (c) => String(c?.url || '').replace(/\/+$/, '');
const authHeaders = (c) => ({
  Authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}`,
  'Content-Type': 'application/json',
});
const hostOf = (url) => { try { return new URL(url).host; } catch { return 'the saved site address'; } };

async function call(fetchImpl, url, opts) {
  try {
    return await fetchImpl(url, { redirect: 'manual', ...opts });
  } catch (e) {
    // A transport failure says nothing reliable about whether WordPress processed the
    // request (a timeout can land after the write), so it is never definitive.
    throw new WordPressError(`Could not reach WordPress at ${hostOf(url)}: ${e.message}`, { definitive: false });
  }
}

function redirectError(response, url) {
  const loc = response.headers.get('location') || '';
  let dest = 'another address';
  try { dest = new URL(loc, url).origin; } catch { /* never expose redirect credentials */ }
  return new WordPressError(
    `WordPress redirected the request (HTTP ${response.status} → ${dest}) instead of answering it. The site address saved in Connections is probably not the canonical one (www vs non-www, or http vs https), and a redirected write is never followed. Nothing was created.`,
    { definitive: true, status: response.status },
  );
}

async function refuseReason(response) {
  let text = '';
  try { text = await response.text(); } catch { /* body unreadable: the status still speaks */ }
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not a WP error body */ }
  const msg = String(parsed?.message || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const code = String(parsed?.code || '').slice(0, 80);
  return `WordPress refused the request (HTTP ${response.status}${code ? `, ${code}` : ''})${msg ? `: ${msg}` : ''}. Nothing was changed.`;
}

async function jsonBody(response, what) {
  const body = await response.json().catch(() => null);
  if (!body || typeof body !== 'object') throw new WordPressError(`WordPress answered ${what} without a readable object, so the result cannot be confirmed. Check WordPress before retrying.`, { definitive: false });
  return body;
}

// Create a post as a DRAFT (status hard-coded) and prove it by reading it back: the returned
// object is the POST body, but the promise resolves only after a GET of the same ID answers
// with status 'draft'. Any other outcome throws a WordPressError with the real reason.
export async function createDraft(c, { title, content, excerpt }, fetchImpl = safeFetch) {
  const payload = { title, content, status: 'draft' };
  if (excerpt) payload.excerpt = excerpt;
  const url = `${base(c)}/wp-json/wp/v2/posts`;
  const res = await call(fetchImpl, url, { method: 'POST', headers: authHeaders(c), body: JSON.stringify(payload) });
  if (res.status >= 300 && res.status < 400) throw redirectError(res, url);
  // A timeout or upstream failure can occur after a successful insert.
  // Never clear the claim or retry the POST in that case.
  if (!res.ok && (res.status >= 500 || res.status === 408)) {
    throw new WordPressError(`WordPress returned HTTP ${res.status}. The draft may already exist.`, {status:res.status});
  }
  if (!res.ok) throw new WordPressError(await refuseReason(res), { definitive: true, status: res.status });
  const post = await jsonBody(res, 'the draft create');
  if (!['number','string'].includes(typeof post.id) || !/^[1-9]\d*$/.test(post.id) || !Number.isSafeInteger(Number(post.id))) {
    throw new WordPressError('WordPress answered the create without a post ID, so the draft cannot be confirmed. Check WordPress before sending again.', { definitive: false });
  }
  if (post.status && post.status !== 'draft') {
    throw new WordPressError(`WordPress saved the post as "${post.status}", not as a draft (post #${post.id}). It exists in WordPress — check it there; this send will not be repeated automatically.`, { postId:post.id });
  }
  let back;
  try {
    back = await getObject(c, 'posts', post.id, fetchImpl);
  } catch (e) {
    throw new WordPressError(`WordPress answered the create with draft #${post.id}, but the read-back check failed: ${e.message} The draft may exist — check WordPress before sending again.`, { postId:post.id });
  }
  if (!['number','string'].includes(typeof back.id) || String(back.id) !== String(post.id) || back.status !== 'draft') {
    throw new WordPressError(`The read-back for draft #${post.id} came back as post #${back.id} with status "${back.status}", not the draft just created. Check WordPress before sending again.`, { postId:post.id });
  }
  // Some REST proxies strip raw edit fields. Keep ID/status verification for
  // those legacy endpoints, but never silently accept conflicting raw copy.
  if ((back.title?.raw !== undefined && back.title.raw !== title) ||
      (back.content?.raw !== undefined && back.content.raw !== content)) {
    throw new WordPressError(`Draft #${post.id} was returned with different copy. Review it in WordPress before sending again.`, {postId:post.id});
  }
  return post;
}

// Read one object with edit context (drafts and raw content included; needs the app password's
// edit rights, which the connection's user has).
export async function getObject(c, type, id, fetchImpl = safeFetch) {
  const url = `${base(c)}/wp-json/wp/v2/${type}/${Number(id)}?context=edit`;
  const res = await call(fetchImpl, url, { headers: authHeaders(c) });
  if (res.status >= 300 && res.status < 400) throw redirectError(res, url);
  if (!res.ok) throw new WordPressError(await refuseReason(res), { definitive: res.status === 404, status: res.status });
  return jsonBody(res, 'the read-back');
}

// Find a post or page by slug (posts first, then pages). Returns { type, object } or null.
export async function findBySlug(c, slug, fetchImpl = safeFetch) {
  for (const type of ['posts', 'pages']) {
    const url = `${base(c)}/wp-json/wp/v2/${type}?slug=${encodeURIComponent(slug)}&context=edit`;
    const res = await call(fetchImpl, url, { headers: authHeaders(c) });
    if (res.status >= 300 && res.status < 400) throw redirectError(res, url);
    if (!res.ok) throw new WordPressError(await refuseReason(res), { definitive: true, status: res.status });
    const rows = await res.json().catch(() => []);
    if (Array.isArray(rows) && rows.length) return { type, object: rows[0] };
  }
  return null;
}

// Update fields on an existing post/page. The caller verifies by reading back (getObject) —
// this returns the update response, which is evidence, not proof.
export async function updateObject(c, type, id, fields, fetchImpl = safeFetch) {
  const url = `${base(c)}/wp-json/wp/v2/${type}/${Number(id)}`;
  const res = await call(fetchImpl, url, { method: 'POST', headers: authHeaders(c), body: JSON.stringify(fields) });
  if (res.status >= 300 && res.status < 400) throw redirectError(res, url);
  if (!res.ok) throw new WordPressError(await refuseReason(res), { definitive: true, status: res.status });
  return jsonBody(res, 'the update');
}

// Delete (trash) an object. Used to clean up verification drafts; a 404 already counts as gone.
export async function deleteObject(c, type, id, fetchImpl = safeFetch) {
  const url = `${base(c)}/wp-json/wp/v2/${type}/${Number(id)}`;
  const res = await call(fetchImpl, url, { method: 'DELETE', headers: authHeaders(c) });
  if (res.status >= 300 && res.status < 400) throw redirectError(res, url);
  if (!res.ok && res.status !== 404) throw new WordPressError(await refuseReason(res), { definitive: true, status: res.status });
  return true;
}
