// Passwords: Node's built-in scrypt (no native addon to compile on shared hosting).
// Sessions: HMAC-signed cookie carrying {uid, wid, exp}. No server-side session table.
import * as membershipCache from './field/membership-cache.js'; // 109: switcher list cache
import crypto from 'node:crypto';
import { config } from './config.js';
import { resolveActing, supportStatus, sendHome } from './acting-as.js'; // W1.6: login as another user, support access
import { one, q, getPool } from './db.js';
import { parseScopes } from './security.js';
import { setWorkspaceApps } from './entitlements.js';
import { PLANS } from './plans.js';
import { stampActivationEvent } from './activation-events.js';
import { bearerAllowed, lookupKey, touchKey, idleKeyClause, resolveMasterWorkspace } from './api/keys.js';
import { isDeviceHeader, deviceAllowed, lookupDeviceToken } from './devices.js'; // 262: iPhone app device tokens
import { isOAuthHeader, oauthAllowed, lookupOAuthToken, oauthTokenById, tokenAudienceOk } from './oauth/provider.js'; // lane 15 (306): OAuth app tokens

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const [algo, N, r, p, saltB64, keyB64] = stored.split('$');
  if (algo !== 'scrypt') return false;
  if (Number(N) !== SCRYPT.N || Number(r) !== SCRYPT.r || Number(p) !== SCRYPT.p) return false;
  try {
    const salt = Buffer.from(saltB64 || '', 'base64');
    const expected = Buffer.from(keyB64 || '', 'base64');
    if (salt.length !== 16 || expected.length !== SCRYPT.keylen) return false;
    const got = crypto.scryptSync(password, salt, expected.length, { N: Number(N), r: Number(r), p: Number(p) });
    return crypto.timingSafeEqual(got, expected);
  } catch { return false; }
}

export const COOKIE = 'rh_session';
const SESSION_DAYS = 14;

function secret() {
  const s = config.sessionSecret || (config.isProd() ? '' : 'dev-secret-not-for-production');
  if (!s) throw new Error('SESSION_SECRET is not set');
  return s;
}

// The server's signing secret, for purpose-bound tokens that must never validate as a session (src/field/plan-upload-link.js).
export function serverSecret() { return secret(); }

export function signSession(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function readSession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  const [body, mac] = parts;
  if (!body || !mac || parts.length !== 2 || token.length > 2000) return null;
  const expect = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!Number.isFinite(p.exp) || p.exp < Date.now()) return null;
    return p;
  } catch {
    return null;
  }
}

// BQ-06: `mfa` records that this session passed the second factor. For an account with two-factor on, a session without
// it is refused by currentUser, so no other way of minting a session (magic link, invitation, workspace switch) can
// skip the code. Callers pass { mfa: true } only after checkSecondFactor or a fresh enrolment.
export function setSessionCookie(reply, user, { mfa = false } = {}) {
  const exp = Date.now() + SESSION_DAYS * 86400 * 1000;
  const token = signSession({ uid: user.id, wid: user.workspace_id, sv: Number(user.session_version || 0), ...(mfa ? { mfa: 1 } : {}), exp });
  reply.setCookie(COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProd(),
    maxAge: SESSION_DAYS * 86400,
  });
}

// BQ-06: between the password and the second factor the browser holds only this short-lived, signed marker. It is
// not a session (currentUser refuses any token carrying p2fa) and it names the session_version it was issued for.
export const PENDING_2FA_COOKIE = 'rh_2fa';
const PENDING_2FA_MS = 5 * 60 * 1000;
export function setPendingTwoFactor(reply, user, next = '') {
  reply.setCookie(PENDING_2FA_COOKIE, signSession({ p2fa: 1, uid: user.id, wid: user.workspace_id, sv: Number(user.session_version || 0), next: String(next || '').slice(0, 300), exp: Date.now() + PENDING_2FA_MS }), { path: '/login', httpOnly: true, sameSite: 'lax', secure: config.isProd(), maxAge: PENDING_2FA_MS / 1000 });
}
export function readPendingTwoFactor(req) {
  const p = readSession(req.cookies?.[PENDING_2FA_COOKIE]);
  return p && p.p2fa === 1 ? p : null;
}
export function clearPendingTwoFactor(reply) { reply.clearCookie(PENDING_2FA_COOKIE, { path: '/login' }); }

export function clearSessionCookie(reply) {
  reply.clearCookie(COOKIE, { path: '/' });
  reply.clearCookie('rh_csrf', { path: '/' });
  reply.setCookie('rh_project', '', { path: '/', sameSite: 'lax', maxAge: 0 });
}

// API keys (Authorization: Bearer rh_...) act as the user who created them (src/api/keys.js), and only
// where bearerAllowed() says: /api/*, /mcp and read-only ?format=json|csv GETs. The key row rides along
// as `apiKey` so the API can rate-limit it.
async function userFromApiKey(req) {
  if (!req.headers?.authorization || !bearerAllowed(req)) return null;
  const hit = await lookupKey(req.headers.authorization);
  if (!hit) return null;
  await touchKey(hit.key.id, String(req.url || '').startsWith('/mcp') ? 'mcp' : 'api');
  // Phase 6.2: the transport this credential arrived on, derived server-side
  // from the request URL (never a caller-supplied field): 'mcp' for the MCP
  // endpoint, 'rest' for everything else. The work log stamps it on every
  // entry so an agent's writes say which door they came through. (touchKey
  // above keeps its own last_used_via vocabulary — 'api' — untouched.)
  const via = String(req.url || '').startsWith('/mcp') ? 'mcp' : 'rest';
  // The MASTER key (migration 840): acts as its creator in any workspace the creator OWNS
  // (workspace_members role='owner'). The target comes from the x-rankhub-workspace header or
  // the ?workspace= query (an id or a slug) and defaults to the key's home workspace. A target
  // the creator does not own refuses the whole request — no fallback, no cross-tenant reach.
  if (hit.key.is_master) {
    const requested = req.headers['x-rankhub-workspace'] || req.query?.workspace;
    const target = await resolveMasterWorkspace(hit.key, hit.user, requested);
    if (!target) return null;
    const user = { ...hit.user, workspace_id: target.workspaceId, role: 'owner' };
    return { user, kind: 'api-key', scopes: parseScopes(hit.key.scopes), apiKeyId: hit.key.id, apiKey: hit.key, master: true, via };
  }
  // One key system: main's per-user keys (src/api/keys.js) with the SaaS scopes. A key never exceeds its
  // user's role (security.can), and a pre-API legacy key (no scopes recorded) is read-only.
  return { user: hit.user, kind: 'api-key', scopes: parseScopes(hit.key.scopes), apiKeyId: hit.key.id, apiKey: hit.key, via };
}

// In-process re-entry (app.inject from the API, MCP and API actions). The caller's identity travels in a
// short-lived signed header, never a browser cookie: an API key keeps its scopes (and is still checked for
// revocation), a session stays a session. Marked `int` so a browser cookie can never be replayed as one,
// and a custom header cannot be sent cross-site, so skipping the CSRF form token for it is safe.
export const INTERNAL_HEADER = 'x-rankhub-internal';
export function internalHeaders(auth) {
  // Phase 6.2: `via` rides the signed token so an MCP call that re-enters
  // through REST (app.inject) still stamps via='mcp' downstream — the stamp
  // names the door the AGENT used, not the internal hop.
  return { [INTERNAL_HEADER]: signSession({ int: 1, uid: auth.user.id, wid: auth.workspace.id, sv: Number(auth.user.session_version || 0), kid: auth.apiKey?.id || null, ...(auth.via ? { via: auth.via } : {}), ...(auth.impersonator ? { imp: auth.impersonator.sid } : {}), exp: Date.now() + 60000 }) };
}

// W1.6: an in-process call made while acting as another user stays an acting-as call, so the blocked routes stay blocked (src/acting-as.js).
async function internalAuth(token) {
  const auth = await internalAuth0(token);
  const imp = auth ? readSession(token)?.imp : null;
  return auth && imp ? { ...auth, impersonator: { sid: Number(imp), internal: true } } : auth;
}
async function internalAuth0(token) {
  const s = readSession(token);
  if (!s || s.int !== 1) return null;
  const viaStamp = s.via === 'mcp' || s.via === 'rest' ? { via: s.via } : {};
  const user = await one('SELECT id, workspace_id, email, name, role, email_verified_at, session_version, deactivated_at, ui_mode, must_change_at, must_change_note, reset_expires_at FROM users WHERE id = ?', [s.uid]);
  if (!user || user.deactivated_at || Number(s.sv || 0) !== Number(user.session_version)) return null;
  // Master key re-entry (migration 840): the signed header names the TARGET workspace, which can be
  // any workspace the key's creator owns — not necessarily the key's home workspace. The key row is
  // re-checked for revocation/expiry here like every other re-entry, and the target must be owned.
  if (s.kid && !/^o\d+$/.test(String(s.kid))) {
    const idleM = idleKeyClause();
    const mkey = await one(`SELECT id, workspace_id, created_by, name, prefix, rate_per_min, scopes, is_master FROM api_keys WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())${idleM.sql}`, [s.kid, ...idleM.args]);
    if (mkey?.is_master && Number(mkey.created_by) === Number(user.id)) {
      const target = await resolveMasterWorkspace(mkey, user, String(s.wid));
      if (!target || target.workspaceId !== Number(s.wid)) return null;
      const workspace = await one('SELECT id, name, slug, plan, settings, timezone FROM workspaces WHERE id = ?', [target.workspaceId]);
      if (!workspace) return null;
      return { user: { ...user, workspace_id: target.workspaceId, role: 'owner' }, workspace, kind: 'api-key', scopes: parseScopes(mkey.scopes), apiKeyId: mkey.id, apiKey: mkey, master: true, internal: true, ...viaStamp };
    }
  }
  if (Number(s.wid) !== Number(user.workspace_id)) return null;
  const workspace = await one('SELECT id, name, slug, plan, settings, timezone FROM workspaces WHERE id = ?', [user.workspace_id]);
  if (!workspace) return null;
  if (!s.kid) return { user, workspace, kind: 'session', internal: true };
  if (typeof s.kid === 'string' && /^o\d+$/.test(s.kid)) { // lane 15: an OAuth app token re-entering in process keeps its scopes and is re-checked for revocation
    const hit = await oauthTokenById(Number(s.kid.slice(1)), user.workspace_id);
    if (!hit || Number(hit.user.id) !== Number(user.id)) return null;
    // G-02 audience binding on re-entry: the stamp names the door the agent used (via='mcp'
    // for a call that entered on /mcp and re-entered here on a REST path), so an MCP-bound
    // token keeps working through its own re-entries and an API-bound one never gains /mcp.
    if (!tokenAudienceOk(hit.token, s.via === 'mcp' ? '/mcp' : '/api/v1')) return null;
    return { user, workspace, kind: 'api-key', scopes: hit.scopes, apiKeyId: s.kid, apiKey: hit.apiKey, oauth: true, internal: true, ...viaStamp };
  }
  const idle = idleKeyClause(); // W10.4: the idle-key rule applies to every place a key is accepted
  const key = await one(`SELECT id, workspace_id, created_by, name, prefix, rate_per_min, scopes, is_master, max_spend_usd_month FROM api_keys WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())${idle.sql}`, [s.kid, user.workspace_id, ...idle.args]);
  if (!key) return null;
  return { user, workspace, kind: 'api-key', scopes: parseScopes(key.scopes), apiKeyId: key.id, apiKey: key, internal: true, ...viaStamp };
}

export async function currentUser(req) {
  if (req.headers?.[INTERNAL_HEADER]) return internalAuth(req.headers[INTERNAL_HEADER]);
  // 262: iPhone app device token (src/devices.js). Only on its allowed paths; acts as the user with the user's role.
  if (req.headers?.authorization && isDeviceHeader(req.headers.authorization)) {
    if (!deviceAllowed(req.url)) return null;
    const hit = await lookupDeviceToken(req.headers.authorization);
    if (!hit) return null;
    const workspace = await one('SELECT id, name, slug, plan, settings, timezone FROM workspaces WHERE id = ?', [hit.user.workspace_id]);
    return workspace ? { user: hit.user, workspace, kind: 'device', deviceTokenId: Number(hit.row.id), mfa: !!Number(hit.row.mfa) } : null;
  }
  // lane 15 (306) + G-02: an OAuth app token (rho_...) is accepted on /api/v1 and on /mcp, as the same kind of credential as an API key.
  if (req.headers?.authorization && isOAuthHeader(req.headers.authorization)) {
    if (!oauthAllowed(req)) return null;
    const hit = await lookupOAuthToken(req.headers.authorization);
    if (!hit) return null;
    if (!tokenAudienceOk(hit.token, req.url)) return null; // G-02: an audience-bound grant only works on its own resource
    const workspace = await one('SELECT id, name, slug, plan, settings, timezone FROM workspaces WHERE id = ?', [hit.token.workspace_id]);
    return workspace ? { user: hit.user, workspace, kind: 'api-key', scopes: hit.scopes, apiKeyId: hit.apiKey.id, apiKey: hit.apiKey, oauth: true, via: String(req.url || '').startsWith('/mcp') ? 'mcp' : 'rest' } : null;
  }
  // An explicit API credential never inherits broader permissions from a browser cookie.
  if (req.headers?.authorization) {
    const auth = await userFromApiKey(req);
    if (!auth || auth.user.deactivated_at) return null; // a deactivated login's keys stop working with it (field-users-roles, 096)
    const workspace = await one('SELECT id, name, slug, plan, settings, timezone FROM workspaces WHERE id = ?', [auth.user.workspace_id]);
    return workspace ? { ...auth, workspace } : null;
  }
  const sess = readSession(req.cookies?.[COOKIE]);
  if (sess?.int || sess?.p2fa) return null; // BQ-06: a half-finished 2FA sign-in is never a session
  const user = sess ? await one('SELECT id, workspace_id, home_workspace_id, email, name, role, email_verified_at, session_version, deactivated_at, ui_mode, totp_enabled_at, must_change_at, must_change_note, reset_expires_at FROM users WHERE id = ? AND workspace_id = ?', [sess.uid, sess.wid]).catch((e) => (/totp_enabled_at/.test(e.message) ? one('SELECT id, workspace_id, home_workspace_id, email, name, role, email_verified_at, session_version, deactivated_at, ui_mode FROM users WHERE id = ?', [sess.uid]) : Promise.reject(e))) : null;
  if (!user || user.deactivated_at) return null;
  // W1.6 D-A1-127: a login-as cookie names the person being acted as; src/acting-as.js re-checks the act-as row and the real actor on every request.
  // The target never signed in here, so their two-factor is not asked; the actor's own two-factor is (resolveActing).
  const acting = sess.imp ? { sess } : null;
  if (!acting && user.totp_enabled_at && sess.mfa !== 1) return null; // BQ-06: two-factor on, second factor not passed in this session
  const mfa = acting ? true : sess.mfa === 1;
  delete user.totp_enabled_at;
  if (Number(sess.wid) !== Number(user.workspace_id) || Number(sess.sv || 0) !== Number(user.session_version)) return null;
  let impersonator = null;
  if (acting) { impersonator = await resolveActing(sess, user); if (!impersonator) return null; }
  // W1.6 D-A1-132: a support visitor (moved in by a time-limited grant) keeps the granted level only while the grant is live.
  const support = await supportStatus(user);
  if (support.visitor) {
    if (!support.ok) { await sendHome(user.id, user.workspace_id); return null; }
    user.role = support.level;
  }
  const workspace = await one('SELECT id, name, slug, plan, settings, timezone FROM workspaces WHERE id = ?', [user.workspace_id]);
  if (!workspace) return null;
  // 109 (JN-271): the workspaces this person belongs to, for the top-bar switcher (shown when there is more than one
  // and the workspace has not turned the switcher off). Tolerant of a database without migration 109.
  // Cached per process for a minute (src/field/membership-cache.js) so a request does not pay two more queries.
  const key = membershipCache.cacheKey(user);
  let shown = membershipCache.getCached(key);
  if (!shown) {
    const workspaces = await q('SELECT w.id, w.name FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name LIMIT 50', [user.id]).catch(() => []);
    const switcherOff = workspaces.length > 1 && (await one("SELECT v FROM field_workspace_kv WHERE workspace_id = ? AND k = 'feature.labs.workspace_switcher'", [workspace.id]).catch(() => null))?.v === '0';
    shown = switcherOff ? [] : workspaces;
    membershipCache.setCached(key, shown);
  }
  return { user, workspace, kind: 'session', workspaces: shown, mfa, ...(impersonator ? { impersonator } : {}), ...(support.visitor ? { support: { level: support.level } } : {}) };
}

export async function createWorkspaceWithOwner({ workspaceName, email, password, name, plan = 'free' }) {
  const slugBase = (workspaceName || email.split('@')[0]).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'ws';
  const slug = `${slugBase}-${crypto.randomBytes(3).toString('hex')}`;
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [ws] = await conn.query('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, ?)', [(workspaceName || `${email}'s workspace`).slice(0, 191), slug, plan]);
    const [u] = await conn.query('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?, ?, ?, ?, ?, ?)', [ws.insertId, email.toLowerCase(), hashPassword(password), name?.slice(0, 191) || null, 'owner', plan === 'internal' ? new Date() : null]);
    // 109: every login is a member of its own workspace (the switcher and the Team list read workspace_members).
    await conn.query('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?, ?, ?)', [u.insertId, ws.insertId, 'owner']);
    // program P1: the plan bundle becomes workspace_apps rows in the same transaction (src/entitlements.js).
    // The products are priced (Phase 0, Dec 2026): a signup gets exactly its plan's bundle from PLANS.
    await setWorkspaceApps(ws.insertId, (PLANS[plan] || PLANS.free).apps, { status: 'active', source: plan === 'internal' ? 'internal' : 'billing' }, conn);
    await conn.commit();
    // Phase A activation funnel: the signup stamp (first occurrence stands).
    // Best-effort — stampActivationEvent never throws (src/activation-events.js).
    await stampActivationEvent(ws.insertId, 'signup');
    return { workspaceId: ws.insertId, userId: u.insertId };
  } catch (err) { await conn.rollback(); throw err; } finally { conn.release(); }
}

export async function findUserByEmail(email) {
  return one('SELECT * FROM users WHERE email = ?', [email.toLowerCase()]);
}

export function randomPassword(len = 24) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
