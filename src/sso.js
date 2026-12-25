// W1.7 (D-A1-125, D-A1-126): sign in with an identity provider (OpenID Connect, authorization code flow with PKCE).
//   - "Sign in with Google": a server flag (SSO_GOOGLE_ENABLED=1) over GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET. Matches an existing, email-verified
//     login by the address Google has verified.
//   - Single sign-on (Microsoft Entra ID, Okta, any OIDC provider): the owner saves one provider per workspace under Settings > Single sign-on
//     (table sso_providers, secret sealed). Switched on by SSO_OIDC_ENABLED=1 on the server and `enabled` on the provider. Signs in only the
//     logins of that workspace, only for the email domains the owner listed.
// Both only sign in people who already have a login: nothing is created here. The ID token is verified (RS256 signature from the provider's
// published keys, issuer, audience, expiry, nonce); a login that has RankHub two-factor on still gets the code step unless the provider says
// it already asked for a second factor (amr). Nothing is stored about the provider's response beyond one audit line.
import crypto from 'node:crypto';
import { config } from './config.js';
import { q, one } from './db.js';
import { seal, unseal } from './vault.js';
import { signSession, readSession, findUserByEmail } from './auth.js';
import dns from 'node:dns';
import { Agent, buildConnector, fetch as undiciFetch } from 'undici';
import { guardedLookup, guardedConnect, hostChecker } from './engines/broken-links-guard.js';

export class SsoError extends Error { constructor(statusCode, message) { super(message); this.statusCode = statusCode; this.sso = true; } }
const fail = (code, message) => { throw new SsoError(code, message); };

export const SSO_COOKIE = 'rh_sso';
const STATE_MINUTES = 10;
const MAX_DOC = 200000;

// ---------- settings ----------
export const googleAvailable = () => !!(config.sso.googleEnabled && config.google.clientId && config.google.clientSecret);
export const oidcAvailable = () => !!config.sso.oidcEnabled;
export const redirectUri = () => `${config.appUrl}/sso/callback`;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const domainOf = (email) => String(email || '').trim().toLowerCase().split('@')[1] || '';
export function cleanDomains(value) {
  const list = [].concat(value ?? []).flatMap((v) => String(v).split(/[\s,;]+/)).map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  for (const d of list) if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) fail(400, `"${d}" is not an email domain (example: yourcompany.com)`);
  return [...new Set(list)];
}
// https only, no address literals or local names (the server fetches this URL); a local http address is allowed outside production, for tests.
export function cleanIssuer(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  let u; try { u = new URL(raw); } catch { fail(400, 'The issuer must be a web address such as https://login.microsoftonline.com/<tenant id>/v2.0'); }
  const local = isLocalProvider(u);
  if (!local) {
    if (u.protocol !== 'https:') fail(400, 'The issuer must start with https://');
    if (u.username || u.password || u.search || u.hash) fail(400, 'The issuer is a plain address without a login, query or fragment');
    if (/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname) || u.hostname.includes(':') || u.hostname === 'localhost' || !u.hostname.includes('.') || /\.(local|internal|localhost)$/.test(u.hostname)) fail(400, 'The issuer must be a public host name');
  }
  return raw;
}

// ---------- the provider's published documents ----------
// Every request to a provider goes through this: https only, the host name is resolved once, every answer must be a public address
// (loopback, private, link-local, unique-local, CGNAT and mapped forms are refused by the shared guard), and the connection is made to the
// address that was checked, so a name that changes its answer afterwards cannot redirect it. No redirects, a time limit and a size cap.
// Test-only: config.sso.allowLocal is the exact origin (http://127.0.0.1:<port>) of the stand-in provider; no other local address is ever allowed.
const localOrigin = () => (!config.isProd() && typeof config.sso.allowLocal === 'string' && config.sso.allowLocal ? config.sso.allowLocal : null);
const isLocalProvider = (u) => !!localOrigin() && u.protocol === 'http:' && u.origin === localOrigin();
const GENERIC = 'The identity provider could not be reached or answered something this server cannot use. Try again, or ask the owner to check the provider settings.';
let agent = null; let agentLocal = null;
function dispatcher() {
  const local = localOrigin();
  if (!agent || agentLocal !== local) {
    const plain = buildConnector({ timeout: 8000 });
    const guarded = guardedConnect(buildConnector({ timeout: 8000, lookup: guardedLookup({ allowLoopback: false, lookup: dns.lookup }) }), { allowLoopback: false });
    const lo = local ? new URL(local) : null;
    agent = new Agent({ connect: (opts, cb) => (lo && String(opts.hostname) === lo.hostname && String(opts.port || 80) === String(lo.port || 80) ? plain(opts, cb) : guarded(opts, cb)), headersTimeout: 8000, bodyTimeout: 8000, maxRedirections: 0 });
    agentLocal = local;
  }
  return agent;
}
export function resetDispatcher() { agent = null; }
export function checkProviderUrl(raw) {
  let u; try { u = new URL(String(raw)); } catch { fail(502, GENERIC); }
  if (u.protocol !== 'https:' && !isLocalProvider(u)) fail(502, GENERIC);
  if (u.username || u.password) fail(502, GENERIC);
  return u;
}
export async function guardedFetch(url, init = {}) {
  const u = checkProviderUrl(url);
  try {
    const res = await undiciFetch(u, { ...init, dispatcher: dispatcher(), redirect: 'error', signal: AbortSignal.timeout(10000) });
    const text = await readCapped(res);
    return { ok: res.ok, status: res.status, text };
  } catch (e) { if (e.sso) throw e; fail(502, GENERIC); }
}
async function readCapped(res) {
  if (Number(res.headers.get('content-length') || 0) > MAX_DOC) fail(502, GENERIC);
  const chunks = []; let n = 0;
  for await (const c of res.body ?? []) { n += c.length; if (n > MAX_DOC) { res.body.cancel?.().catch(() => {}); fail(502, GENERIC); } chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}
const cache = new Map(); // url -> { at, value }
async function getJson(url, { ttl = 600000 } = {}) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const res = await guardedFetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) fail(502, GENERIC);
  let value; try { value = JSON.parse(res.text); } catch { fail(502, GENERIC); }
  cache.set(url, { at: Date.now(), value });
  return value;
}
export function forgetProviderDocuments() { cache.clear(); }
export async function discover(issuer, opts = {}) {
  const doc = await getJson(`${issuer}/.well-known/openid-configuration`, opts);
  if (String(doc.issuer || '').replace(/\/+$/, '') !== issuer) { cache.delete(`${issuer}/.well-known/openid-configuration`); fail(502, GENERIC); }
  const check = hostChecker({ allowLoopback: false });
  for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
    const u = checkProviderUrl(doc[k]); // https only; the same rule as the issuer
    if (!isLocalProvider(u) && await check(u.href)) fail(502, GENERIC); // its name must resolve to public addresses only
  }
  return doc;
}

// ---------- ID token ----------
function decodeJwt(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) fail(401, 'The sign-in answer from the provider was not valid.');
  try { return { header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')), claims: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')), signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') }; } catch { fail(401, 'The sign-in answer from the provider was not valid.'); }
}
// Verifies an RS256 ID token against the provider's keys and returns its claims. Throws SsoError(401) on any mismatch.
export async function verifyIdToken(token, { issuer, clientId, nonce, jwksUri, now = Date.now() }) {
  const jwt = decodeJwt(token);
  if (jwt.header.alg !== 'RS256') fail(401, 'The provider signed the sign-in with an algorithm this server does not accept.');
  let jwks = await getJson(jwksUri);
  let jwk = (jwks.keys || []).find((k) => k.kid === jwt.header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig'));
  if (!jwk) { cache.delete(jwksUri); jwks = await getJson(jwksUri, { ttl: 0 }); jwk = (jwks.keys || []).find((k) => k.kid === jwt.header.kid && k.kty === 'RSA' && (!k.use || k.use === 'sig')); }
  if (!jwk) fail(401, 'The provider signed the sign-in with a key this server does not know.');
  let okSig = false;
  try { okSig = crypto.verify('RSA-SHA256', Buffer.from(jwt.signingInput), crypto.createPublicKey({ key: jwk, format: 'jwk' }), jwt.signature); } catch { okSig = false; }
  if (!okSig) fail(401, 'The sign-in answer from the provider could not be verified.');
  const c = jwt.claims;
  if (String(c.iss || '').replace(/\/+$/, '') !== issuer) fail(401, 'The sign-in came from a different issuer.');
  const aud = [].concat(c.aud ?? []);
  if (!aud.includes(clientId) || (aud.length > 1 && c.azp && c.azp !== clientId)) fail(401, 'The sign-in was not issued for this application.');
  const exp = Number(c.exp) * 1000;
  if (!Number.isFinite(exp) || exp + 60000 < now) fail(401, 'The sign-in has expired. Start again.');
  if (c.iat != null && Number(c.iat) * 1000 > now + 300000) fail(401, 'The sign-in is dated in the future.');
  if (!nonce || c.nonce !== nonce) fail(401, 'The sign-in does not belong to this browser. Start again.');
  return c;
}
// The verified address the provider vouches for. Entra often omits `email`; its sign-in name is the work address.
export function emailFromClaims(c, { requireVerified }) {
  const raw = String(c.email || (/^[^@\s]+@[^@\s]+$/.test(String(c.preferred_username || '')) ? c.preferred_username : '') || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(raw)) fail(401, 'The provider did not send an email address for you.');
  if (c.email_verified === false || c.email_verified === 'false' || (requireVerified && c.email_verified !== true && c.email_verified !== 'true')) fail(401, 'The provider has not verified your email address.');
  return raw;
}
export const mfaFromClaims = (c) => [].concat(c.amr ?? []).some((m) => ['mfa', 'otp', 'hwk', 'fpt', 'swk', 'sms'].includes(String(m).toLowerCase()));

// ---------- the owner's provider ----------
const shape = (r) => r && { id: Number(r.id), workspace_id: Number(r.workspace_id), label: r.label, issuer: r.issuer, client_id: r.client_id, email_domains: r.email_domains ? r.email_domains.split(',') : [], enabled: !!Number(r.enabled), has_secret: !!r.client_secret_sealed, updated_at: r.updated_at };
export async function readProvider(workspaceId) { return shape(await one('SELECT * FROM sso_providers WHERE workspace_id=?', [workspaceId])); }
const bindingOf = (workspaceId) => `sso:${workspaceId}`;
async function requireOwner(auth) {
  if (!auth || auth.kind === 'api-key' || auth.kind === 'device' || auth.impersonator || auth.support) fail(403, 'Single sign-on is changed from a signed-in browser session by the owner.');
  const me = await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [auth.user.id, auth.workspace.id]);
  if (me?.role !== 'owner') fail(403, 'Only the workspace owner can change single sign-on.');
}
export async function saveProvider(auth, input) {
  await requireOwner(auth);
  const workspaceId = auth.workspace.id;
  const issuer = cleanIssuer(input.issuer);
  const clientId = String(input.client_id || '').trim().slice(0, 300);
  if (!clientId) fail(400, 'Enter the client ID from your identity provider');
  const domains = cleanDomains(input.email_domains);
  const label = String(input.label || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const enabled = ['1', 'true', 'on', true, 1].includes(input.enabled) ? 1 : 0;
  const cur = await one('SELECT * FROM sso_providers WHERE workspace_id=?', [workspaceId]);
  const secretIn = String(input.client_secret || '').trim();
  if (!secretIn && !cur) fail(400, 'Enter the client secret from your identity provider');
  if (enabled && !domains.length) fail(400, 'List at least one email domain before switching single sign-on on');
  for (const d of domains) {
    const clash = (await q("SELECT workspace_id, email_domains FROM sso_providers WHERE workspace_id<>? AND enabled=1 AND CONCAT(',', email_domains, ',') LIKE ?", [workspaceId, `%,${d},%`]))[0];
    if (clash && enabled) fail(409, `${d} already signs in through another workspace.`);
  }
  if (enabled) await discover(issuer); // the issuer must answer with a valid configuration before it is switched on
  const sealed = secretIn ? JSON.stringify(seal(secretIn, bindingOf(workspaceId))) : cur.client_secret_sealed;
  if (cur) await q('UPDATE sso_providers SET label=?, issuer=?, client_id=?, client_secret_sealed=?, email_domains=?, enabled=? WHERE workspace_id=?', [label, issuer, clientId, sealed, domains.join(','), enabled, workspaceId]);
  else await q('INSERT INTO sso_providers (workspace_id, label, issuer, client_id, client_secret_sealed, email_domains, enabled, created_by) VALUES (?,?,?,?,?,?,?,?)', [workspaceId, label, issuer, clientId, sealed, domains.join(','), enabled, auth.user.id]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)", [workspaceId, auth.user.id, 'sso.saved', null, `${issuer} ${enabled ? 'on' : 'off'}`.slice(0, 500)]);
  return readProvider(workspaceId);
}
export async function removeProvider(auth) {
  await requireOwner(auth);
  await q('DELETE FROM sso_providers WHERE workspace_id=?', [auth.workspace.id]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)", [auth.workspace.id, auth.user.id, 'sso.removed', null, '']);
  return { removed: true };
}
// What the sign-in page offers.
export async function loginOptions() {
  const providers = oidcAvailable() ? Number((await one('SELECT COUNT(*) AS n FROM sso_providers WHERE enabled=1')).n) : 0;
  return { google: googleAvailable(), sso: providers > 0 };
}
async function providerForEmail(email) {
  if (!oidcAvailable()) return null;
  const d = domainOf(email);
  if (!d) return null;
  const rows = await q("SELECT * FROM sso_providers WHERE enabled=1 AND CONCAT(',', email_domains, ',') LIKE ? ORDER BY id LIMIT 2", [`%,${d},%`]);
  return rows.length === 1 ? rows[0] : null; // two workspaces never share a domain (checked on save); more than one is treated as none
}

// ---------- the round trip ----------
function stateCookie(payload) { return signSession({ sso: 1, ...payload, exp: Date.now() + STATE_MINUTES * 60000 }); }
export function readStateCookie(req) { const p = readSession(req.cookies?.[SSO_COOKIE]); return p && p.sso === 1 ? p : null; }
export function setStateCookie(reply, payload) {
  reply.setCookie(SSO_COOKIE, stateCookie(payload), { path: '/sso', httpOnly: true, sameSite: 'lax', secure: config.isProd(), maxAge: STATE_MINUTES * 60 });
}
export const clearStateCookie = (reply) => reply.clearCookie(SSO_COOKIE, { path: '/sso' });

function authorizeUrl(doc, { clientId, state, nonce, challenge, hint }) {
  const u = new URL(doc.authorization_endpoint);
  u.searchParams.set('client_id', clientId);
  u.searchParams.set('redirect_uri', redirectUri());
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'openid email profile');
  u.searchParams.set('state', state);
  u.searchParams.set('nonce', nonce);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (hint) u.searchParams.set('login_hint', hint);
  return u.toString();
}
// Starts a sign-in: returns { url, cookie } (the caller sets the cookie and redirects). kind 'google' or 'oidc' (needs the person's work email).
export async function begin({ kind, email = '', next = '' }, opts = {}) {
  let issuer; let clientId; let ref; let wid = 0;
  if (kind === 'google') {
    if (!googleAvailable()) fail(404, 'Sign in with Google is not turned on.');
    issuer = config.sso.googleIssuer; clientId = config.google.clientId; ref = 'google';
  } else {
    if (!oidcAvailable()) fail(404, 'Single sign-on is not turned on.');
    const cleaned = String(email).trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cleaned)) fail(400, 'Enter your work email address.');
    const p = await providerForEmail(cleaned);
    if (!p) fail(404, 'Single sign-on is not set up for that email address. Sign in with your password instead.');
    issuer = p.issuer; clientId = p.client_id; ref = `p${p.id}`; wid = p.workspace_id;
  }
  const doc = await discover(issuer, opts);
  const state = b64u(crypto.randomBytes(24)); const nonce = b64u(crypto.randomBytes(24)); const verifier = b64u(crypto.randomBytes(48));
  const challenge = b64u(crypto.createHash('sha256').update(verifier).digest());
  return { url: authorizeUrl(doc, { clientId, state, nonce, challenge, hint: kind === 'google' ? '' : String(email).trim().toLowerCase() }), cookie: { st: state, nn: nonce, cv: verifier, pr: ref, pw: wid, n: String(next || '').slice(0, 300) } };
}

// Finishes a sign-in from the provider's redirect. Returns { user, mfa, next } for an existing, allowed login; throws SsoError otherwise.
export async function complete({ query, cookie }, opts = {}) {
  if (!cookie) fail(400, 'This sign-in expired or was started in another browser. Start again.');
  if (query.error) fail(401, 'The provider did not sign you in.');
  const state = String(query.state || '');
  if (!state || state.length !== cookie.st.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(cookie.st))) fail(400, 'This sign-in does not match the one you started. Start again.');
  const code = String(query.code || '');
  if (!code || code.length > 2000) fail(400, 'The provider sent no sign-in code.');
  let issuer; let clientId; let secret; let provider = null;
  if (cookie.pr === 'google') {
    if (!googleAvailable()) fail(404, 'Sign in with Google is not turned on.');
    issuer = config.sso.googleIssuer; clientId = config.google.clientId; secret = config.google.clientSecret;
  } else {
    if (!oidcAvailable()) fail(404, 'Single sign-on is not turned on.');
    provider = await one('SELECT * FROM sso_providers WHERE id=? AND workspace_id=? AND enabled=1', [Number(String(cookie.pr).slice(1)) || 0, Number(cookie.pw) || 0]);
    if (!provider) fail(404, 'Single sign-on is not switched on for this workspace.');
    issuer = provider.issuer; clientId = provider.client_id;
    try { secret = unseal(provider.client_secret_sealed, bindingOf(provider.workspace_id)); } catch { fail(500, 'The saved client secret cannot be read. The owner needs to enter it again.'); }
  }
  const doc = await discover(issuer, opts);
  const tokenRes = await guardedFetch(doc.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), client_id: clientId, client_secret: secret, code_verifier: cookie.cv }).toString() });
  let tokens = {}; try { tokens = JSON.parse(tokenRes.text); } catch { /* not JSON */ }
  if (!tokenRes.ok || !tokens.id_token) fail(401, 'The provider did not accept the sign-in.');
  const claims = await verifyIdToken(tokens.id_token, { issuer, clientId, nonce: cookie.nn, jwksUri: doc.jwks_uri, now: opts.now });
  const email = emailFromClaims(claims, { requireVerified: !provider });
  const user = await findUserByEmail(email);
  const none = () => fail(403, 'There is no login for that email address here. Ask the workspace owner to invite you, then try again.');
  if (!user) none();
  if (provider) {
    if (Number(user.workspace_id) !== Number(provider.workspace_id)) none();
    const allowed = provider.email_domains ? provider.email_domains.split(',') : [];
    if (!allowed.includes(domainOf(email))) none();
  } else if (!user.email_verified_at) {
    fail(403, 'Confirm your email address with the link we sent you first, then sign in with Google.');
  }
  if (user.deactivated_at) fail(403, 'This login is deactivated. Ask the workspace owner to reactivate it.');
  await q('UPDATE users SET last_login_at = NOW() WHERE id = ? AND workspace_id = ?', [user.id, user.workspace_id]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,0,?,?,?,?)", [user.workspace_id, user.id, 'sso.login', null, provider ? 'single sign-on' : 'google']);
  return { user, mfa: mfaFromClaims(claims), next: cookie.n || '' };
}
