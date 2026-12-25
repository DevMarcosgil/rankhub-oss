// Google Business Profile posting through GoHighLevel Social Planner: profile/account mapping, the
// connect-status card, publish (after the gate) and status polling. Nothing here fakes success:
// zero connected Google accounts means the post is held with the exact click path.
import { q, one } from '../db.js';
import * as ghl from '../integrations/ghl-social.js';
import crypto from 'node:crypto';
import { currentContext, withContext } from '../context.js';

export const HINTS = {
  crr: ['central roof', 'roof repair', 'Acme Roofing'],
  realty: ['realty', 'Workspace Owner', 'owner'],
};
const lc = (s) => String(s || '').toLowerCase();

/** Which Google profile a project posts to. */
export function profileFor(project = {}) {
  const t = lc(`${project.name} ${project.domain}`);
  return HINTS.realty.some((h) => t.includes(h)) ? 'realty' : 'crr';
}

const parseMeta = (m) => { if (!m) return {}; if (typeof m === 'object') return m; try { return JSON.parse(m); } catch { return {}; } };

/**
 * Pick the Google account for a profile by name (or id / originId via env override GHL_GBP_ACCOUNT_<KEY>).
 * A lone account is used only when its name does not belong to the other profile.
 */
export function pickAccount(google, profile, override = process.env[`GHL_GBP_ACCOUNT_${String(profile).toUpperCase()}`]) {
  const live = google.filter((a) => !a.expired);
  if (override) {
    const o = lc(override);
    return live.find((a) => lc(a.id) === o || lc(a.originId) === o || lc(a.name).includes(o)) || null;
  }
  const mine = live.filter((a) => HINTS[profile].some((h) => lc(a.name).includes(h)));
  // "Acme Property Group" contains "realty"; a roofing profile must never match it and vice versa.
  const other = profile === 'crr' ? 'realty' : 'crr';
  const clean = mine.filter((a) => profile === 'realty' || !HINTS[other].some((h) => lc(a.name).includes(h)));
  if (clean.length) return clean[0];
  const rest = live.filter((a) => !HINTS[other].some((h) => lc(a.name).includes(h)));
  return live.length === 1 && rest.length === 1 ? rest[0] : null;
}

const cache = new Map();
const TTL = 5 * 60 * 1000;
export function clearCache() { cache.clear(); }

function scopedAccount(accounts, profile) {
  const scope = currentContext();
  const customer = scope.workspaceId && scope.workspacePlan !== 'internal';
  // Operator environment overrides must never select a customer's profile.
  if (!customer) return pickAccount(accounts, profile);
  const live = accounts.filter((account) => !account.expired);
  const selected = String(scope.connections?.ghl?.gbpAccountId || '');
  if (selected) return live.find((account) => account.id === selected || account.originId === selected) || null;
  return live.length === 1 ? live[0] : null;
}

async function accountsFor(profile, { http, refresh = false } = {}) {
  const loc = ghl.resolveLocation(profile);
  const scope = currentContext();
  // A location alias such as "crr" is not a tenant identity. Include both
  // ownership and the resolved location; token rotation invalidates the cache.
  const fingerprint = crypto.createHash('sha256').update(loc?.pit || '').digest('hex');
  const key = JSON.stringify([scope.workspaceId || null, scope.projectId || null, loc?.locationId || null, fingerprint]);
  const hit = cache.get(key);
  if (!refresh && hit && Date.now() - hit.at < TTL) return hit.value;
  const value = await ghl.listAccounts({ location: loc?.key || profile, http });
  if (cache.size > 1000) cache.clear();
  cache.set(key, { at: Date.now(), value });
  return value;
}

/**
 * Card state for the poster page.
 * state: not_configured | needs_connect | needs_account | ok | error
 */
export async function gbpStatus({ project, http, refresh = false } = {}) {
  const profile = profileFor(project || {});
  const base = { profile, steps: ghl.CONNECT_STEPS, locations: ghl.locations().map((l) => l.key) };
  if (!ghl.isConfigured()) return { ...base, state: 'not_configured', message: 'GoHighLevel is not configured for posting.', needs: ghl.needs() };
  try {
    const r = await accountsFor(profile, { http, refresh });
    if (!r.google.length) return { ...base, state: 'needs_connect', message: 'No Google Business Profile is connected in GoHighLevel yet.', accounts: r.accounts.map((a) => a.name) };
    const account = scopedAccount(r.google, profile);
    if (!account) {
      const customer = currentContext().workspaceId && currentContext().workspacePlan !== 'internal';
      return { ...base, state: 'needs_account', message: customer ? 'Choose the Google Business Profile account ID for this project in Settings > Connections.' : `Google profiles are connected (${r.google.map((a) => a.name || a.id).join(', ')}) but none matches this project. Connect the right profile, or set GHL_GBP_ACCOUNT_${profile.toUpperCase()}.`, accounts: r.google.map((a) => a.name) };
    }
    return { ...base, state: 'ok', message: `Posting to "${account.name}" through GoHighLevel.`, account: { id: account.id, name: account.name }, accounts: r.google.map((a) => a.name) };
  } catch (e) {
    return { ...base, state: 'error', message: `GoHighLevel request failed: ${e.message}` };
  }
}

const hold = async (post, error) => { await q('UPDATE social_posts SET error = ? WHERE id = ? AND status IN ("draft","scheduled","failed")', [String(error).slice(0, 500), post.id]); return { held: true, error }; };

/** Publish one queued gbp post through GHL. Returns { held | published | submitted | failed }. */
export async function publishGbpPost(post, { http, sleep, pollTries = 3, pollDelayMs = 2000 } = {}) {
  const project = await one('SELECT id, workspace_id, name, domain FROM projects WHERE id = ?', [post.project_id]);
  const scope = currentContext();
  if (!project || (scope.workspaceId && Number(scope.workspaceId) !== Number(project.workspace_id))) return { held: true, error: 'Project does not belong to the active workspace.' };
  const profile = profileFor(project || {});
  if (!ghl.isConfigured()) return hold(post, 'needs GHL_PIT, GHL_LOCATION_ID');
  let r;
  try { r = await accountsFor(profile, { http, refresh: true }); } catch (e) { return hold(post, `GoHighLevel accounts request failed: ${e.message}`); }
  if (!r.google.length) return hold(post, `No Google Business Profile connected in GoHighLevel. ${ghl.CONNECT_STEPS} Then press Refresh and publish again.`);
  const account = scopedAccount(r.google, profile);
  if (!account) return hold(post, `No connected Google profile matches this project (found: ${r.google.map((a) => a.name || a.id).join(', ')}).`);
  const meta = parseMeta(post.meta);
  const request = { location: r.location, http, accountIds: [account.id], summary: post.body, media: post.media_url ? [post.media_url] : [], gbp: { type: meta.gbpType || 'STANDARD', ctaType: meta.ctaType, ctaUrl: meta.ctaUrl, offer: meta.offer, event: meta.event } };
  // Validate before claiming. After claiming, any ambiguous response needs
  // reconciliation, even if the network request threw before an id was recorded.
  try { ghl.buildPostBody(request); } catch (error) { return hold(post, error.message); }
  const claim = await q('UPDATE social_posts SET status = "submitting", error = NULL, claimed_at = NOW(), account_id = ?, location_key = ? WHERE id = ? AND project_id = ? AND status IN ("draft","scheduled","failed") AND external_id IS NULL', [account.id, r.location, post.id, post.project_id]);
  if (!claim.affectedRows) return { held: true, error: 'This post is already being submitted or requires reconciliation.' };
  try {
    const created = await ghl.createPost(request);
    await q('UPDATE social_posts SET status = "submitted", external_id = ?, account_id = ?, location_key = ?, ghl_status = ?, error = NULL WHERE id = ? AND status = "submitting"', [created.id.slice(0, 191), account.id, r.location, created.status.slice(0, 32), post.id]);
    const st = await ghl.pollPost(created.id, { location: r.location, http, tries: pollTries, delayMs: pollDelayMs, sleep }).catch(() => null);
    if (st) return applyStatus({ ...post, external_id: created.id }, st, 'submitted');
    return { submitted: true, id: created.id };
  } catch (e) {
    const rejected = e.code === 'ghl_http' && [400, 401, 403, 404, 422].includes(e.status);
    const message = rejected ? e.message : `Submission outcome unknown; reconcile in GoHighLevel before retrying. ${e.message}`;
    await q('UPDATE social_posts SET status = ?, error = ? WHERE id = ? AND status = "submitting"', [rejected ? 'failed' : 'submitting', String(message).slice(0, 500), post.id]);
    return rejected ? { failed: true, error: message } : { held: true, error: message };
  }
}

// GoHighLevel's own publish time when it gives one (and it is not in the future); null -> the check time.
function ghlPublishedAt(st) {
  const t = st?.publishedAt ? Date.parse(st.publishedAt) : NaN;
  return Number.isFinite(t) && t <= Date.now() + 60000 ? new Date(Math.min(t, Date.now())) : null;
}

async function applyStatus(post, st, prev) {
  if (st.state === 'published') {
    await q('UPDATE social_posts SET status = "published", ghl_status = ?, post_url = ?, error = NULL, published_at = COALESCE(published_at, ?, NOW()) WHERE id = ? AND project_id = ? AND status = "submitted" AND external_id = ?', [st.status.slice(0, 32), st.url ? st.url.slice(0, 500) : null, ghlPublishedAt(st), post.id, post.project_id, post.external_id]);
    return { published: true, url: st.url };
  }
  if (st.state === 'failed' || st.state === 'deleted') {
    await q('UPDATE social_posts SET status = "failed", ghl_status = ?, error = ? WHERE id = ? AND status = "submitted" AND external_id = ?', [st.status.slice(0, 32), (st.error || `GoHighLevel marked the post ${st.state}`).slice(0, 500), post.id, post.external_id]);
    return { failed: true, error: st.error };
  }
  await q('UPDATE social_posts SET ghl_status = ? WHERE id = ? AND status = "submitted" AND external_id = ?', [st.status.slice(0, 32) || null, post.id, post.external_id]);
  return { submitted: true, prev };
}

// Rows left in "submitting" because GoHighLevel accepted the request but returned no post id (publishGbpPost wrote
// the "outcome unknown" error). createPost looks back only 10 minutes, once; this check-back runs on every poll.
export const RECONCILE_DAYS = 30;
async function reconcileSubmitting({ http, workspaceId, out }) {
  const rows = await q(`SELECT s.id, s.project_id, s.body, s.account_id, s.location_key, COALESCE(s.claimed_at, s.scheduled_at) AS attempted_at, p.workspace_id FROM social_posts s JOIN projects p ON p.id = s.project_id
    WHERE s.channel = "gbp" AND s.status = "submitting" AND s.external_id IS NULL AND s.account_id IS NOT NULL AND s.error IS NOT NULL
      AND COALESCE(s.claimed_at, s.scheduled_at) >= NOW() - INTERVAL ${RECONCILE_DAYS} DAY ${workspaceId ? 'AND p.workspace_id = ?' : ''} ORDER BY s.id LIMIT 20`, workspaceId ? [workspaceId] : []);
  for (const p of rows) {
    try {
      await withContext({ workspaceId: p.workspace_id, projectId: p.project_id, allowPaid: false }, async () => {
        if (!ghl.isConfigured()) return;
        const list = await ghl.listPosts({ location: p.location_key || 'crr', http, accounts: [p.account_id], limit: 50 });
        const summary = String(p.body || '').trim();
        // Exactly one post of this account with our exact caption, created after the submit attempt: claimed_at
        // (scheduled_at for rows claimed before that column existed), less 2 minutes of clock skew. created_at is when
        // the draft was written and can be weeks earlier, so a same-caption post made by hand in between would match.
        // A post with no createdAt cannot be placed after the attempt and is not a receipt.
        const floor = new Date(p.attempted_at).getTime() - 2 * 60 * 1000;
        const hits = list.filter((x) => x.id && x.summary && String(x.summary).trim() === summary && x.createdAt && Date.parse(x.createdAt) >= floor);
        if (hits.length !== 1) return;
        // Any project of this workspace: a realty project can share the default location's accounts.
        const taken = await one('SELECT s.id FROM social_posts s JOIN projects pr ON pr.id = s.project_id WHERE pr.workspace_id = ? AND s.channel = "gbp" AND s.external_id = ? AND s.id <> ?', [p.workspace_id, hits[0].id.slice(0, 191), p.id]);
        if (taken) return;
        const upd = await q('UPDATE social_posts SET status = "submitted", external_id = ?, ghl_status = ?, error = NULL WHERE id = ? AND project_id = ? AND status = "submitting" AND external_id IS NULL', [hits[0].id.slice(0, 191), (hits[0].status || '').slice(0, 32) || null, p.id, p.project_id]);
        if (upd.affectedRows) out.reconciled++;
      });
    } catch { /* keep submitting; next tick retries */ }
  }
}

/** Poll every submitted gbp post once (after resolving stuck "submitting" rows). Errors leave the row as it is. */
export async function pollSubmitted({ http, workspaceId = currentContext().workspaceId || null } = {}) {
  const out = { polled: 0, published: 0, failed: 0, reconciled: 0 };
  await reconcileSubmitting({ http, workspaceId, out });
  const rows = await q(`SELECT s.id, s.project_id, s.external_id, s.location_key, p.workspace_id FROM social_posts s JOIN projects p ON p.id = s.project_id
    WHERE s.channel = "gbp" AND s.status = "submitted" AND s.external_id IS NOT NULL ${workspaceId ? 'AND p.workspace_id = ?' : ''} ORDER BY s.id LIMIT 50`, workspaceId ? [workspaceId] : []);
  for (const p of rows) {
    try {
      await withContext({ workspaceId: p.workspace_id, projectId: p.project_id, allowPaid: false }, async () => {
        if (!ghl.isConfigured()) return;
        const st = await ghl.getPost(p.external_id, { location: p.location_key || 'crr', http });
        const r = await applyStatus(p, st);
        out.polled++;
        if (r.published) out.published++;
        if (r.failed) out.failed++;
      });
    } catch { /* keep submitted; next tick retries */ }
  }
  return out;
}
