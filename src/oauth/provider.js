// RankHub as an OAuth 2.0 provider (GHL-239 to 243, 248, 262-marketplace side; migration 306).
//
// Flow: a developer registers an app (client id + one-time secret + exact redirect URIs + the most scope it may ask for).
// A workspace owner/admin, signed in with a browser session, sees a consent screen and approves. The app swaps the one-time
// code (PKCE S256 required) for a one-hour access token and a rotating 30-day refresh token. The access token is a normal
// request credential of the SAME kind as an API key (auth.kind 'api-key'), so every rule that already limits API keys applies
// to it unchanged: scopes cap the role, never admin, never minting keys, never /account, never browser form posts.
//
// Never weakened on purpose: secrets/codes/tokens are stored as SHA-256 only; redirect URIs match exactly; PKCE is mandatory;
// a code works once and replaying it kills the tokens it made; a reused refresh token kills the grant; a revoked install,
// suspended app, deactivated user or a user who moved to another workspace stops the token at the next request.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { SCOPES } from '../security.js';
import { AgencyError, fail, cleanText, safeUrl, sha256, randomToken, tokenEquals, positiveInt } from '../agency/util.js';

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_DAYS = 30;
export const CODE_TTL_S = 600;
export const MAX_APPS_PER_WORKSPACE = 20;
export const PRIVATE_INSTALL_CAP = 5;
export const APP_SCOPES = SCOPES; // read | run | write | publish. admin is not a scope and can never be granted.

const CLIENT_ID = /^rhapp_[A-Za-z0-9_-]{24}$/;
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
export const ACCESS_RX = /^Bearer\s+(rho_(\d{1,12})\.([A-Za-z0-9_-]{43}))$/;
const REFRESH_RX = /^rhr_(\d{1,12})\.([A-Za-z0-9_-]{43})$/;

export const isOAuthHeader = (header) => /^Bearer\s+rho_/.test(String(header || ''));
/** Where an OAuth bearer is accepted: the versioned API and, since G-02 (MCP spec 2025-11-25
 * authorization), the remote MCP endpoint /mcp. Not browser pages, not the GHL webhook. */
export const oauthAllowed = (req) => { const p = String(req.url || '').split('?')[0]; return /^\/api\/v1(\/|$)/.test(p) || p === '/mcp'; };

// ---------- G-02: MCP authorization floor (spec 2025-11-25) ----------
// The two resources an OAuth grant can be audience-bound to (RFC 8707). A token issued before
// G-02 (or without a resource request) carries audience NULL and is accepted for both, exactly
// as every existing grant behaved; a bound token is accepted only for its own resource.
export const mcpResource = (appUrl = config.appUrl) => `${String(appUrl || '').replace(/\/$/, '')}/mcp`;
export const apiResource = (appUrl = config.appUrl) => `${String(appUrl || '').replace(/\/$/, '')}/api/v1`;
export const allowedResources = (appUrl = config.appUrl) => [mcpResource(appUrl), apiResource(appUrl)];
/** The resource a request path belongs to, or null outside the OAuth bearer's reach. */
export function resourceForPath(path) {
  const p = String(path || '').split('?')[0];
  if (p === '/mcp') return mcpResource();
  if (/^\/api\/v1(\/|$)/.test(p)) return apiResource();
  return null;
}
/** True when the token's audience binding (if any) covers this request path. */
export function tokenAudienceOk(token, path) {
  if (!token?.audience) return true;
  return token.audience === resourceForPath(path);
}

export function pkceChallenge(verifier) { return crypto.createHash('sha256').update(String(verifier)).digest('base64url'); }
export function pkceOk(verifier, challenge) { return VERIFIER.test(String(verifier || '')) && CHALLENGE.test(String(challenge || '')) && tokenEquals(pkceChallenge(verifier), challenge); }

export function parseScopes(value, fallback = []) {
  const list = (Array.isArray(value) ? value : String(value || '').split(/[\s,]+/)).map((s) => String(s).trim()).filter(Boolean);
  const out = [...new Set(list)];
  const bad = out.find((s) => !APP_SCOPES.includes(s));
  if (bad) fail(400, `Unknown scope "${bad}". Scopes are ${APP_SCOPES.join(', ')}.`, 'invalid_scope');
  return out.length ? APP_SCOPES.filter((s) => out.includes(s)) : fallback;
}

export function parseRedirects(value) {
  const lines = (Array.isArray(value) ? value : String(value || '').split(/\r?\n/)).map((s) => String(s).trim()).filter(Boolean);
  if (!lines.length) fail(400, 'Add at least one redirect URL.');
  if (lines.length > 5) fail(400, 'Use five redirect URLs or fewer.');
  return [...new Set(lines.map((u) => {
    const ok = safeUrl(u, { label: 'Redirect URL', max: 400, allowLocalHttp: true });
    if (ok.includes('#')) fail(400, 'A redirect URL cannot contain a # fragment.');
    return ok;
  }))];
}

const appView = (a) => ({ ...a, redirect_uris: JSON.parse(a.redirect_uris || '[]'), scope_list: String(a.scopes || '').split(',').filter(Boolean) });

// ---------------------------------------------------------------------------------------------------------- developer side
export async function listApps(workspaceId) {
  const apps = await q('SELECT id, name, description, logo_url, support_url, privacy_url, refund_policy, client_id, redirect_uris, scopes, visibility, status, created_at FROM oauth_apps WHERE workspace_id = ? ORDER BY id DESC LIMIT 100', [Number(workspaceId)]);
  const counts = apps.length ? new Map((await q('SELECT app_id, COUNT(*) AS n FROM oauth_installs WHERE app_id IN (?) AND revoked_at IS NULL GROUP BY app_id', [apps.map((a) => a.id)])).map((r) => [Number(r.app_id), Number(r.n)])) : new Map();
  return apps.map((a) => ({ ...appView(a), installs: counts.get(Number(a.id)) || 0 }));
}
export async function ownApp(workspaceId, appId) {
  const a = await one('SELECT id, workspace_id, name, description, logo_url, support_url, privacy_url, refund_policy, client_id, redirect_uris, scopes, visibility, status FROM oauth_apps WHERE id = ? AND workspace_id = ?', [positiveInt(appId, 'App'), Number(workspaceId)]);
  if (!a) fail(404, 'App not found.', 'not_found');
  return appView(a);
}

function appInput(input) {
  const visibility = ['private', 'public'].includes(input.visibility) ? input.visibility : 'private';
  return {
    name: cleanText(input.name, 80, { required: true, label: 'App name' }),
    description: cleanText(input.description, 500),
    logo_url: safeUrl(input.logo_url, { label: 'Logo URL' }),
    support_url: safeUrl(input.support_url, { label: 'Support URL', max: 300 }),
    privacy_url: safeUrl(input.privacy_url, { label: 'Privacy policy URL', max: 300 }),
    refund_policy: cleanText(input.refund_policy, 1000),
    redirect_uris: parseRedirects(input.redirect_uris),
    scopes: parseScopes(input.scopes, ['read']),
    visibility,
  };
}

/** Registers an app. The secret is returned here and never again. */
export async function createApp(workspaceId, userId, input) {
  const v = appInput(input);
  const count = Number((await one('SELECT COUNT(*) AS n FROM oauth_apps WHERE workspace_id = ?', [Number(workspaceId)]))?.n || 0);
  if (count >= MAX_APPS_PER_WORKSPACE) fail(409, `A workspace can register ${MAX_APPS_PER_WORKSPACE} apps.`, 'conflict');
  const clientId = `rhapp_${crypto.randomBytes(18).toString('base64url')}`;
  const secret = randomToken('rhsec_', 32);
  const status = v.visibility === 'private' ? 'active' : 'draft';
  const r = await q('INSERT INTO oauth_apps (workspace_id, created_by, name, description, logo_url, support_url, privacy_url, refund_policy, client_id, client_secret_hash, redirect_uris, scopes, visibility, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [Number(workspaceId), userId || null, v.name, v.description, v.logo_url, v.support_url, v.privacy_url, v.refund_policy, clientId, sha256(secret), JSON.stringify(v.redirect_uris), v.scopes.join(','), v.visibility, status]);
  return { id: r.insertId, client_id: clientId, client_secret: secret, status };
}

export async function updateApp(workspaceId, appId, input) {
  const app = await ownApp(workspaceId, appId);
  const v = appInput(input);
  // A public app that asks for more than it was reviewed for, or changes where codes are sent, goes back to review.
  const widened = v.scopes.some((s) => !app.scope_list.includes(s));
  const moved = JSON.stringify(v.redirect_uris) !== JSON.stringify(app.redirect_uris);
  let status = app.status;
  if (v.visibility === 'public' && app.visibility === 'private') status = 'draft';
  else if (v.visibility === 'public' && (widened || moved) && app.status === 'active') status = 'draft';
  else if (v.visibility === 'private' && app.status === 'draft') status = 'active';
  await q('UPDATE oauth_apps SET name = ?, description = ?, logo_url = ?, support_url = ?, privacy_url = ?, refund_policy = ?, redirect_uris = ?, scopes = ?, visibility = ?, status = ? WHERE id = ? AND workspace_id = ?',
    [v.name, v.description, v.logo_url, v.support_url, v.privacy_url, v.refund_policy, JSON.stringify(v.redirect_uris), v.scopes.join(','), v.visibility, status, app.id, Number(workspaceId)]);
  return { ok: true, status };
}

export async function rotateSecret(workspaceId, appId) {
  const app = await ownApp(workspaceId, appId);
  const secret = randomToken('rhsec_', 32);
  await q('UPDATE oauth_apps SET client_secret_hash = ? WHERE id = ? AND workspace_id = ?', [sha256(secret), app.id, Number(workspaceId)]);
  return { client_secret: secret };
}

export async function submitForReview(workspaceId, appId) {
  const app = await ownApp(workspaceId, appId);
  if (app.visibility !== 'public') fail(409, 'Only a public app goes to review.', 'conflict');
  if (!app.privacy_url || !app.support_url) fail(400, 'A public app needs a support URL and a privacy policy URL.');
  if (!['draft', 'suspended'].includes(app.status)) fail(409, 'This app is already in review or live.', 'conflict');
  await q("UPDATE oauth_apps SET status = 'pending_review' WHERE id = ? AND workspace_id = ?", [app.id, Number(workspaceId)]);
  return { ok: true };
}

/** The platform operator's decision on a public app. The caller checks it is an internal-plan owner. */
export async function reviewApp(appId, reviewerId, approve) {
  const r = await q("UPDATE oauth_apps SET status = ?, reviewed_by = ?, reviewed_at = NOW() WHERE id = ? AND visibility = 'public' AND status = 'pending_review'", [approve ? 'active' : 'draft', reviewerId, positiveInt(appId, 'App')]);
  if (!r.affectedRows) fail(404, 'No public app is waiting for review under that id.', 'not_found');
  return { ok: true };
}
export async function pendingReviews() {
  return q("SELECT a.id, a.name, a.description, a.scopes, a.support_url, a.privacy_url, a.refund_policy, w.name AS workspace FROM oauth_apps a JOIN workspaces w ON w.id = a.workspace_id WHERE a.status = 'pending_review' AND a.visibility = 'public' ORDER BY a.id LIMIT 100");
}

export async function setSuspended(workspaceId, appId, suspended) {
  const app = await ownApp(workspaceId, appId);
  await q('UPDATE oauth_apps SET status = ? WHERE id = ? AND workspace_id = ?', [suspended ? 'suspended' : (app.visibility === 'private' ? 'active' : 'draft'), app.id, Number(workspaceId)]);
  return { ok: true };
}

export async function deleteApp(workspaceId, appId) {
  const app = await ownApp(workspaceId, appId);
  await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE app_id = ? AND revoked_at IS NULL', [app.id]);
  await q('DELETE FROM oauth_codes WHERE app_id = ?', [app.id]);
  await q('DELETE FROM oauth_installs WHERE app_id = ?', [app.id]);
  await q('DELETE FROM oauth_apps WHERE id = ? AND workspace_id = ?', [app.id, Number(workspaceId)]);
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------------------- marketplace
/** Public, active apps (the listing) plus the viewer's own and their agency's private apps. */
export async function marketplace(workspace) {
  const parent = workspace.parent_workspace_id ? Number(workspace.parent_workspace_id) : 0;
  const rows = await q("SELECT a.id, a.name, a.description, a.logo_url, a.support_url, a.privacy_url, a.refund_policy, a.scopes, a.visibility, a.client_id, w.name AS developer FROM oauth_apps a JOIN workspaces w ON w.id = a.workspace_id WHERE a.status = 'active' AND a.registration <> 'dynamic' AND (a.visibility = 'public' OR a.workspace_id = ? OR a.workspace_id = ?) ORDER BY a.name LIMIT 200", [Number(workspace.id), parent]);
  const mine = rows.length ? new Map((await q('SELECT app_id, installed_at FROM oauth_installs WHERE app_id IN (?) AND workspace_id = ? AND revoked_at IS NULL', [rows.map((r) => r.id), Number(workspace.id)])).map((r) => [Number(r.app_id), r.installed_at])) : new Map();
  return rows.map((r) => ({ ...r, installed_at: mine.get(Number(r.id)) || null, scope_list: String(r.scopes).split(',').filter(Boolean) }));
}

export async function listInstalls(workspaceId) {
  return q('SELECT i.app_id, a.name, a.description, a.refund_policy, a.support_url, i.scopes, i.installed_at FROM oauth_installs i JOIN oauth_apps a ON a.id = i.app_id WHERE i.workspace_id = ? AND i.revoked_at IS NULL ORDER BY a.name LIMIT 100', [Number(workspaceId)]);
}
export async function revokeInstall(workspaceId, appId) {
  const id = positiveInt(appId, 'App');
  const r = await q('UPDATE oauth_installs SET revoked_at = NOW() WHERE app_id = ? AND workspace_id = ? AND revoked_at IS NULL', [id, Number(workspaceId)]);
  await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE app_id = ? AND workspace_id = ? AND revoked_at IS NULL', [id, Number(workspaceId)]);
  return { ok: r.affectedRows > 0 };
}

// ---------------------------------------------------------------------------------------------------------- authorize
class OAuthError extends AgencyError {
  constructor(error, description, { redirect = false, status = 400 } = {}) { super(status, description, error); this.oauth = true; this.redirect = redirect; this.error_description = description; }
}
export { OAuthError };

/** Can this workspace install this app? Private: its developer workspace and that agency's sub-accounts, at most five. */
async function installable(app, workspace) {
  if (app.status !== 'active') return 'This app is not available.';
  if (app.visibility === 'public') return null;
  // The session's workspace row does not carry the agency link; read it fresh.
  const ws = await one('SELECT id, parent_workspace_id FROM workspaces WHERE id = ?', [Number(workspace.id)]);
  const own = Number(workspace.id) === Number(app.workspace_id) || (!!ws?.parent_workspace_id && Number(ws.parent_workspace_id) === Number(app.workspace_id));
  if (!own) return 'This app is private and cannot be installed here.';
  const current = await one('SELECT revoked_at FROM oauth_installs WHERE app_id = ? AND workspace_id = ?', [app.id, Number(workspace.id)]);
  if (current && !current.revoked_at) return null;
  const n = Number((await one('SELECT COUNT(*) AS n FROM oauth_installs WHERE app_id = ? AND revoked_at IS NULL', [app.id]))?.n || 0);
  return n >= PRIVATE_INSTALL_CAP ? `A private app can be installed on ${PRIVATE_INSTALL_CAP} workspaces at most.` : null;
}

/**
 * Validates an authorize request. Problems with client_id or redirect_uri are NOT redirectable (they would send a code or an
 * error to an address nobody vouched for): they throw with redirect:false. Everything else throws with redirect:true.
 */
export async function validateAuthorize(params, workspace) {
  const clientId = String(params.client_id || '');
  if (!CLIENT_ID.test(clientId)) throw new OAuthError('invalid_request', 'Unknown application.');
  const row = await one('SELECT id, workspace_id, name, description, logo_url, support_url, privacy_url, refund_policy, redirect_uris, scopes, visibility, status FROM oauth_apps WHERE client_id = ?', [clientId]);
  if (!row) throw new OAuthError('invalid_request', 'Unknown application.');
  const app = appView(row);
  const redirectUri = String(params.redirect_uri || '');
  if (!redirectUri || !app.redirect_uris.includes(redirectUri)) throw new OAuthError('invalid_request', 'The redirect URL is not registered for this app.');
  const base = { app, redirectUri, state: String(params.state || '').slice(0, 500) };
  const bad = (error, description) => Object.assign(new OAuthError(error, description, { redirect: true }), base);
  if (params.response_type !== 'code') throw bad('unsupported_response_type', 'response_type must be code.');
  if (!CHALLENGE.test(String(params.code_challenge || '')) || params.code_challenge_method !== 'S256') throw bad('invalid_request', 'PKCE is required: send code_challenge and code_challenge_method=S256.');
  let scopes;
  try { scopes = parseScopes(params.scope, app.scope_list); } catch { throw bad('invalid_scope', 'Unknown scope.'); }
  if (scopes.some((s) => !app.scope_list.includes(s))) throw bad('invalid_scope', 'The app asked for more than it is registered for.');
  // RFC 8707: a resource indicator names the ONE resource the grant is for. Anything we do not
  // serve is invalid_target — never silently widened to "everywhere".
  let audience = null;
  if (params.resource != null && String(params.resource) !== '') {
    if (!allowedResources().includes(String(params.resource))) throw bad('invalid_target', 'Unknown resource. Ask for the MCP endpoint or the API, by their full URLs.');
    audience = String(params.resource);
  }
  const why = await installable(row, workspace);
  if (why) throw bad('access_denied', why);
  return { app, redirectUri, state: base.state, scopes, codeChallenge: String(params.code_challenge), audience };
}

/** The signed-in owner/admin approves. Returns the URL to send the browser to (code + state). */
export async function approve(v, auth) {
  if (!auth || auth.kind !== 'session' || !['owner', 'admin'].includes(auth.user.role)) throw Object.assign(new OAuthError('access_denied', 'Only a workspace owner or admin can install an app.', { redirect: true }), v);
  const code = randomToken('rhc_', 32);
  await q('INSERT INTO oauth_codes (code_hash, app_id, workspace_id, user_id, scopes, redirect_uri, code_challenge, audience, expires_at) VALUES (?,?,?,?,?,?,?,?, DATE_ADD(NOW(), INTERVAL ? SECOND))', [sha256(code), v.app.id, auth.workspace.id, auth.user.id, v.scopes.join(','), v.redirectUri, v.codeChallenge, v.audience || null, CODE_TTL_S]);
  await q('INSERT INTO oauth_installs (app_id, workspace_id, installed_by, scopes) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE installed_by = VALUES(installed_by), scopes = VALUES(scopes), revoked_at = NULL, installed_at = NOW()', [v.app.id, auth.workspace.id, auth.user.id, v.scopes.join(',')]);
  return redirectWith(v.redirectUri, { code, ...(v.state ? { state: v.state } : {}) });
}
export function deny(v) { return redirectWith(v.redirectUri, { error: 'access_denied', ...(v.state ? { state: v.state } : {}) }); }
export function redirectWith(base, params) {
  const u = new URL(base);
  for (const [k, val] of Object.entries(params)) u.searchParams.set(k, val);
  return u.toString();
}

// ---------------------------------------------------------------------------------------------------------- token endpoint
export function clientCredentials(req) {
  const basic = /^Basic\s+(.+)$/i.exec(String(req.headers?.authorization || ''));
  if (basic) {
    const [id, ...rest] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
    return { clientId: decodeURIComponent(id || ''), secret: decodeURIComponent(rest.join(':')) };
  }
  return { clientId: String(req.body?.client_id || ''), secret: String(req.body?.client_secret || '') };
}

export async function authenticateClient(clientId, secret) {
  if (!CLIENT_ID.test(String(clientId || ''))) return null;
  const app = await one('SELECT id, workspace_id, status, client_secret_hash, token_auth_method FROM oauth_apps WHERE client_id = ?', [clientId]);
  if (!app) return null;
  // G-02: a public client (token_auth_method 'none', from Dynamic Client Registration) has no
  // secret at all — PKCE S256, mandatory for every grant here, is its proof of possession.
  if (app.token_auth_method === 'none') return app;
  if (!/^rhsec_[A-Za-z0-9_-]{43}$/.test(String(secret || ''))) return null;
  if (!tokenEquals(app.client_secret_hash, sha256(secret))) return null;
  return app;
}

async function issue(app, { workspaceId, userId, scopes, prevRefreshHash = null, tokenId = null, audience = null }) {
  const access = `rho_${app.id}.${crypto.randomBytes(32).toString('base64url')}`;
  const refresh = `rhr_${app.id}.${crypto.randomBytes(32).toString('base64url')}`;
  if (tokenId) {
    const r = await q('UPDATE oauth_tokens SET access_hash = ?, refresh_hash = ?, prev_refresh_hash = ?, access_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND), refresh_expires_at = DATE_ADD(NOW(), INTERVAL ? DAY) WHERE id = ? AND app_id = ? AND workspace_id = ? AND refresh_hash = ? AND revoked_at IS NULL', [sha256(access), sha256(refresh), prevRefreshHash, ACCESS_TTL_S, REFRESH_TTL_DAYS, tokenId, app.id, workspaceId, prevRefreshHash]);
    if (!r.affectedRows) return null; // someone else rotated it first
  } else {
    await q('INSERT INTO oauth_tokens (app_id, workspace_id, user_id, scopes, access_hash, refresh_hash, audience, access_expires_at, refresh_expires_at) VALUES (?,?,?,?,?,?,?, DATE_ADD(NOW(), INTERVAL ? SECOND), DATE_ADD(NOW(), INTERVAL ? DAY))', [app.id, workspaceId, userId, scopes.join(','), sha256(access), sha256(refresh), audience || null, ACCESS_TTL_S, REFRESH_TTL_DAYS]);
  }
  return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(' ') };
}

async function grantStillValid(app, workspaceId, userId) {
  const live = await one("SELECT status FROM oauth_apps WHERE id = ? AND workspace_id = ?", [app.id, app.workspace_id]);
  if (!live || live.status !== 'active') return false;
  const inst = await one('SELECT 1 AS x FROM oauth_installs WHERE app_id = ? AND workspace_id = ? AND revoked_at IS NULL', [app.id, workspaceId]);
  if (!inst) return false;
  const user = await one('SELECT id FROM users WHERE id = ? AND workspace_id = ? AND deactivated_at IS NULL', [userId, workspaceId]);
  return !!user;
}

const err = (error, description, status = 400) => ({ status, body: { error, error_description: description } });

/** POST /oauth/token. Returns { status, body }. Client auth happens first and answers 401 on any failure. */
export async function exchange(client, body) {
  const app = client;
  const grant = String(body.grant_type || '');
  if (grant === 'authorization_code') {
    const code = String(body.code || '');
    if (!/^rhc_[A-Za-z0-9_-]{43}$/.test(code)) return err('invalid_grant', 'The code is not valid.');
    const hash = sha256(code);
    const row = await one('SELECT code_hash, workspace_id, user_id, scopes, redirect_uri, code_challenge, audience, used_at, expires_at FROM oauth_codes WHERE code_hash = ? AND app_id = ?', [hash, app.id]);
    if (!row) return err('invalid_grant', 'The code is not valid.');
    if (row.used_at) {
      // A used code presented again: assume it leaked and end the grant it produced.
      await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE app_id = ? AND workspace_id = ? AND user_id = ? AND revoked_at IS NULL', [app.id, row.workspace_id, row.user_id]);
      return err('invalid_grant', 'The code was already used.');
    }
    const claim = await q('UPDATE oauth_codes SET used_at = NOW() WHERE code_hash = ? AND app_id = ? AND used_at IS NULL AND expires_at > NOW()', [hash, app.id]);
    if (!claim.affectedRows) return err('invalid_grant', 'The code expired.');
    if (String(body.redirect_uri || '') !== row.redirect_uri) return err('invalid_grant', 'redirect_uri does not match.');
    if (!pkceOk(body.code_verifier, row.code_challenge)) return err('invalid_grant', 'The code_verifier does not match.');
    // RFC 8707: a resource named at token time must be a resource we serve and must match the
    // binding the user consented to at authorize time — it can narrow nothing and widen nothing.
    let audience = row.audience || null;
    if (body.resource != null && String(body.resource) !== '') {
      if (!allowedResources().includes(String(body.resource))) return err('invalid_target', 'Unknown resource.');
      if (audience && audience !== String(body.resource)) return err('invalid_target', 'resource does not match the authorized resource.');
      audience = String(body.resource);
    }
    if (!(await grantStillValid(app, row.workspace_id, row.user_id))) return err('invalid_grant', 'The app is no longer installed here.');
    // One live grant per (app, workspace, user): a fresh authorization replaces the earlier tokens.
    await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE app_id = ? AND workspace_id = ? AND user_id = ? AND revoked_at IS NULL', [app.id, row.workspace_id, row.user_id]);
    const out = await issue(app, { workspaceId: row.workspace_id, userId: row.user_id, scopes: String(row.scopes).split(',').filter(Boolean), audience });
    return { status: 200, body: out };
  }
  if (grant === 'refresh_token') {
    const m = REFRESH_RX.exec(String(body.refresh_token || ''));
    if (!m || Number(m[1]) !== Number(app.id)) return err('invalid_grant', 'The refresh token is not valid.');
    const hash = sha256(body.refresh_token);
    const t = await one('SELECT id, workspace_id, user_id, scopes, refresh_hash, refresh_expires_at, revoked_at FROM oauth_tokens WHERE app_id = ? AND refresh_hash = ?', [app.id, hash]);
    if (!t) {
      const reused = await one('SELECT id, workspace_id FROM oauth_tokens WHERE app_id = ? AND prev_refresh_hash = ?', [app.id, hash]);
      if (reused) await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE id = ? AND app_id = ? AND workspace_id = ?', [reused.id, app.id, reused.workspace_id]); // reuse: end the grant
      return err('invalid_grant', 'The refresh token is not valid.');
    }
    if (t.revoked_at || new Date(t.refresh_expires_at) < new Date()) return err('invalid_grant', 'The refresh token is not valid.');
    if (!(await grantStillValid(app, t.workspace_id, t.user_id))) return err('invalid_grant', 'The app is no longer installed here.');
    const out = await issue(app, { workspaceId: t.workspace_id, userId: t.user_id, scopes: String(t.scopes).split(',').filter(Boolean), prevRefreshHash: hash, tokenId: t.id });
    if (!out) return err('invalid_grant', 'The refresh token is not valid.');
    return { status: 200, body: out };
  }
  return err('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
}

/** RFC 7009: always answers 200 so a probe learns nothing. Only the app that owns the token can revoke it. */
export async function revokeToken(app, token) {
  const t = String(token || '');
  const a = ACCESS_RX.exec(`Bearer ${t}`);
  const r = REFRESH_RX.exec(t);
  if (a && Number(a[2]) === Number(app.id)) await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE app_id = ? AND access_hash = ? AND revoked_at IS NULL', [app.id, sha256(t)]);
  else if (r && Number(r[1]) === Number(app.id)) await q('UPDATE oauth_tokens SET revoked_at = NOW() WHERE app_id = ? AND refresh_hash = ? AND revoked_at IS NULL', [app.id, sha256(t)]);
}

// ---------------------------------------------------------------------------------------------------------- request side
const tokenScopes = (t) => parseScopes(t.scopes, []);
const USER_COLS = 'id, workspace_id, email, name, role, email_verified_at, session_version, deactivated_at, ui_mode';

/** Resolves `Authorization: Bearer rho_<app>.<secret>` to { token, user, scopes, apiKey } or null. Fails closed on any doubt. */
export async function lookupOAuthToken(header) {
  const m = ACCESS_RX.exec(String(header || ''));
  if (!m) return null;
  const appId = Number(m[2]);
  const t = await one("SELECT t.id, t.app_id, t.workspace_id, t.user_id, t.scopes, t.audience, a.name AS app_name FROM oauth_tokens t JOIN oauth_apps a ON a.id = t.app_id AND a.status = 'active' JOIN oauth_installs i ON i.app_id = t.app_id AND i.workspace_id = t.workspace_id AND i.revoked_at IS NULL WHERE t.app_id = ? AND t.access_hash = ? AND t.revoked_at IS NULL AND t.access_expires_at > NOW()", [appId, sha256(m[1])]);
  if (!t) return null;
  return shape(t);
}
/** For in-process re-entry (the signed internal header names the token by id and workspace). */
export async function oauthTokenById(tokenId, workspaceId) {
  const t = await one("SELECT t.id, t.app_id, t.workspace_id, t.user_id, t.scopes, t.audience, a.name AS app_name FROM oauth_tokens t JOIN oauth_apps a ON a.id = t.app_id AND a.status = 'active' JOIN oauth_installs i ON i.app_id = t.app_id AND i.workspace_id = t.workspace_id AND i.revoked_at IS NULL WHERE t.id = ? AND t.workspace_id = ? AND t.revoked_at IS NULL AND t.access_expires_at > NOW()", [Number(tokenId), Number(workspaceId)]);
  return t ? shape(t) : null;
}
async function shape(t) {
  const user = await one(`SELECT ${USER_COLS} FROM users WHERE id = ? AND workspace_id = ? AND deactivated_at IS NULL`, [t.user_id, t.workspace_id]);
  if (!user) return null;
  await q('UPDATE oauth_tokens SET last_used_at = NOW() WHERE id = ? AND app_id = ? AND (last_used_at IS NULL OR last_used_at < DATE_SUB(NOW(), INTERVAL 1 MINUTE))', [t.id, t.app_id]).catch(() => {});
  return { token: t, user, scopes: tokenScopes(t), apiKey: { id: `o${t.id}`, name: t.app_name, prefix: 'rho_', rate_per_min: 60, oauth: true, app_id: Number(t.app_id), token_id: Number(t.id) } };
}

export function metadata(appUrl) {
  const base = String(appUrl || '').replace(/\/$/, '');
  return {
    issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, revocation_endpoint: `${base}/oauth/revoke`,
    registration_endpoint: `${base}/oauth/register`, authorization_response_iss_parameter_supported: true,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'], scopes_supported: APP_SCOPES,
  };
}

/** RFC 9728 Protected Resource Metadata for the remote MCP server. */
export function protectedResourceMetadata(appUrl) {
  const base = String(appUrl || '').replace(/\/$/, '');
  return {
    resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: APP_SCOPES,
    bearer_methods_supported: ['header'], resource_documentation: `${base}/api/v1/docs`,
  };
}

/** OpenID Connect Discovery 1.0 view of the same authorization server. RankHub issues no ID
 * tokens and offers no `openid` scope; this document exists so MCP clients that discover via
 * OIDC find the OAuth endpoints, and it claims nothing beyond them. */
export function openIdConfiguration(appUrl) {
  return {
    ...metadata(appUrl), subject_types_supported: ['public'],
    service_documentation: `${String(appUrl || '').replace(/\/$/, '')}/api/v1/docs`,
  };
}

// ---------------------------------------------------------------------------------------------------------- G-02: Dynamic Client Registration (RFC 7591)
/** A remote MCP client self-registers. No workspace owns the row (workspace_id 0 sentinel): the
 * client is 'dynamic', visibility public + status active so any workspace MAY install it, but
 * the only path in is the per-user consent screen, and it never appears in the marketplace.
 * Public clients (token_auth_method 'none') get no secret; PKCE S256 is their proof. */
export async function registerClient(input = {}) {
  const name = cleanText(input.client_name, 80, { required: true, label: 'Client name' });
  if (input.token_endpoint_auth_method != null && !['none', 'client_secret_post', 'client_secret_basic'].includes(input.token_endpoint_auth_method)) throw new OAuthError('invalid_client_metadata', `token_endpoint_auth_method "${input.token_endpoint_auth_method}" is not supported. Use none, client_secret_post or client_secret_basic.`);
  const authMethod = input.token_endpoint_auth_method || 'client_secret_post';
  const grants = Array.isArray(input.grant_types) && input.grant_types.length ? [...new Set(input.grant_types.map(String))] : ['authorization_code', 'refresh_token'];
  if (grants.some((g) => !['authorization_code', 'refresh_token'].includes(g)) || !grants.includes('authorization_code')) throw new OAuthError('invalid_client_metadata', 'grant_types must include authorization_code and may include refresh_token only.');
  if (Array.isArray(input.response_types) && input.response_types.length && (input.response_types.length !== 1 || input.response_types[0] !== 'code')) throw new OAuthError('invalid_client_metadata', 'response_types must be ["code"].');
  let redirectUris;
  try { redirectUris = parseRedirects(input.redirect_uris); } catch (e) { throw new OAuthError('invalid_redirect_uri', e.message); }
  let scopes;
  try { scopes = parseScopes(input.scope, ['read']); } catch (e) { throw new OAuthError('invalid_scope', e.message); }
  const clientId = `rhapp_${crypto.randomBytes(18).toString('base64url')}`;
  const secret = authMethod === 'none' ? null : randomToken('rhsec_', 32);
  // The secret-hash column is NOT NULL: a public client stores the hash of a random value that
  // is never issued to anyone, so no presentable secret exists for it.
  const secretHash = sha256(secret || randomToken('rhsec_', 32));
  await q("INSERT INTO oauth_apps (workspace_id, created_by, name, description, logo_url, support_url, privacy_url, refund_policy, client_id, client_secret_hash, redirect_uris, scopes, visibility, status, registration, token_auth_method) VALUES (0, NULL, ?, '', '', '', '', '', ?, ?, ?, ?, 'public', 'active', 'dynamic', ?)",
    [name, clientId, secretHash, JSON.stringify(redirectUris), scopes.join(','), authMethod]);
  return {
    client_id: clientId, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    client_id_issued_at: Math.floor(Date.now() / 1000), client_name: name, redirect_uris: redirectUris,
    token_endpoint_auth_method: authMethod, grant_types: grants, response_types: ['code'], scope: scopes.join(' '),
  };
}

/** G-02 audit: one row per OAuth-authenticated MCP tools/call (migration 946). Best-effort by
 * design — an audit-table failure must never take the agent's call down with it; the caller
 * logs the failure. */
export async function logMcpOAuthAudit(auth, { tool, isWrite, requiredScope, status }) {
  if (!auth?.oauth || !auth.apiKey?.app_id) return;
  await q('INSERT INTO mcp_oauth_audit_log (workspace_id, user_id, app_id, token_id, tool_name, is_write, required_scope, status) VALUES (?,?,?,?,?,?,?,?)',
    [Number(auth.workspace.id), Number(auth.user.id), Number(auth.apiKey.app_id), Number(auth.apiKey.token_id), String(tool || '').slice(0, 191), isWrite ? 1 : 0, requiredScope || null, status == null ? null : Number(status)]);
}
