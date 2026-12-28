// test/oauth.provider.test.js - RankHub as an OAuth 2.0 provider (migration 306): app registration, consent, PKCE, code and
// refresh-token handling, scope enforcement, cross-workspace isolation, install rules, revocation. Fixture data is fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';
import { tenant, addUser, newSub } from './agency.helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { pkceChallenge } = await import('../src/oauth/provider.js');
const { createKey, resetRateLimits } = await import('../src/api/keys.js');
const { sha256 } = await import('../src/agency/util.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); resetRateLimits(); });

const REDIRECT = 'https://app.vendor.example/callback';
const verifierOf = () => crypto.randomBytes(48).toString('base64url');
const bearer = (token, method = 'GET', url = '/api/v1/me', payload) => app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
const tokenCall = (body, headers = {}) => app.inject({ method: 'POST', url: '/oauth/token', payload: body, headers });

async function register(dev, extra = {}) {
  const res = await dev.post('/settings/developer/apps', { name: 'Vendor App', description: 'Syncs jobs', redirect_uris: REDIRECT, scopes: ['read', 'write'], visibility: 'private', ...extra });
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

/** Runs authorize as `who` (a tenant helper). Returns { res, code, params, verifier }. */
async function authorize(who, client, { scope = 'read write', state = 'st-1', redirect = REDIRECT, decision = 'allow', verifier = verifierOf(), challenge, method = 'S256' } = {}) {
  const params = { response_type: 'code', client_id: client.client_id, redirect_uri: redirect, scope, state, code_challenge: challenge ?? pkceChallenge(verifier), code_challenge_method: method };
  const qs = new URLSearchParams(params).toString();
  const page = await who.b.get(`/oauth/authorize?${qs}`);
  if (page.statusCode !== 200) { const loc = page.headers.location ? new URL(page.headers.location, 'https://rankhub.test') : null; return { res: page, page, params, verifier, location: loc, code: loc?.searchParams.get('code') || null }; }
  const res = await who.b.post('/oauth/authorize', { ...params, decision });
  const loc = res.headers.location ? new URL(res.headers.location) : null;
  return { res, page, params, verifier, location: loc, code: loc?.searchParams.get('code') || null };
}
async function exchange(client, codeInfo, extra = {}) {
  return tokenCall({ grant_type: 'authorization_code', code: codeInfo.code, redirect_uri: codeInfo.params.redirect_uri, code_verifier: codeInfo.verifier, client_id: client.client_id, client_secret: client.client_secret, ...extra });
}
async function connect(dev, who, opts = {}) {
  const client = opts.client || await register(dev, opts.app);
  const a = await authorize(who, client, opts.auth);
  assert.ok(a.code, `no code: ${a.res.statusCode} ${a.res.headers.location || a.res.body.slice(0, 200)}`);
  const t = await exchange(client, a);
  assert.equal(t.statusCode, 200, t.body);
  return { client, tokens: t.json(), a };
}

test('developer and marketplace pages render empty and registered app lists', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const emptyDeveloper = await dev.b.get('/settings/developer');
  assert.equal(emptyDeveloper.statusCode, 200);
  assert.match(emptyDeveloper.body, /You have not registered an app/);
  const emptyMarketplace = await dev.b.get('/marketplace');
  assert.equal(emptyMarketplace.statusCode, 200);
  assert.match(emptyMarketplace.body, /No apps are listed yet/);

  const registered = await register(dev);
  const developer = await dev.b.get('/settings/developer');
  assert.equal(developer.statusCode, 200);
  assert.match(developer.body, /Vendor App/);
  assert.ok(developer.body.includes(REDIRECT));
  assert.ok(!developer.body.includes(registered.client_secret));
  assert.equal((await dev.get('/settings/developer')).json().apps[0].client_id, registered.client_id);

  const marketplace = await dev.b.get('/marketplace');
  assert.equal(marketplace.statusCode, 200);
  assert.match(marketplace.body, /Vendor App/);
  assert.match(marketplace.body, /Asks for: read, write/);
});

test('registering: exact https redirects, no admin scope, secret shown once and stored as a hash, members and keys refused', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  for (const bad of [{ redirect_uris: 'http://vendor.example/cb' }, { redirect_uris: 'https://vendor.example/cb#frag' }, { redirect_uris: '' }, { redirect_uris: 'javascript:alert(1)' }, { redirect_uris: Array.from({ length: 6 }, (_, i) => `https://v.example/${i}`).join('\n') }, { scopes: ['read', 'admin'] }, { scopes: ['billing'] }, { name: '' }, { logo_url: 'http://x.example/l.png' }]) {
    const res = await dev.post('/settings/developer/apps', { name: 'Bad', redirect_uris: REDIRECT, scopes: ['read'], ...bad });
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM oauth_apps')).n), 0);
  const app1 = await register(dev, { redirect_uris: `${REDIRECT}\nhttp://localhost:8080/cb` });
  assert.match(app1.client_id, /^rhapp_[A-Za-z0-9_-]{24}$/);
  assert.match(app1.client_secret, /^rhsec_[A-Za-z0-9_-]{43}$/);
  const row = await one('SELECT client_secret_hash, redirect_uris, scopes, status FROM oauth_apps WHERE client_id = ?', [app1.client_id]);
  assert.equal(row.client_secret_hash, sha256(app1.client_secret));
  assert.ok(!JSON.stringify(row).includes(app1.client_secret));
  assert.equal(row.status, 'active', 'a private app is usable at once');
  const list = await dev.get('/settings/developer');
  assert.ok(!list.body.includes(app1.client_secret) && !list.body.includes(row.client_secret_hash), 'the secret is never shown again');
  const rotated = (await dev.post(`/settings/developer/apps/${app1.id}/secret`)).json();
  assert.notEqual(rotated.client_secret, app1.client_secret);
  assert.equal(await one('SELECT 1 AS x FROM oauth_apps WHERE client_secret_hash = ?', [sha256(app1.client_secret)]), null, 'the old secret is gone');
  const member = await addUser(app, dev.workspaceId, 'member@example.com', 'member');
  assert.equal((await member.post('/settings/developer/apps', { name: 'M', redirect_uris: REDIRECT, scopes: ['read'] })).statusCode, 403);
  const key = await createKey({ workspaceId: dev.workspaceId, userId: dev.userId, scopes: ['read', 'run', 'write', 'publish'] });
  const viaKey = await app.inject({ method: 'POST', url: '/settings/developer/apps', headers: { authorization: `Bearer ${key.raw}`, accept: 'application/json' }, payload: { name: 'K', redirect_uris: REDIRECT, scopes: ['read'] } });
  assert.ok([401, 403].includes(viaKey.statusCode));
  const other = await tenant(app, 'other@example.com', { plan: 'pro' });
  assert.equal((await other.post(`/settings/developer/apps/${app1.id}/secret`)).statusCode, 404, 'another workspace cannot rotate it');
  assert.equal((await other.post(`/settings/developer/apps/${app1.id}/delete`)).statusCode, 404);
  assert.ok(!(await other.get('/settings/developer')).body.includes(app1.client_id));
});

test('authorize: bad client or redirect never redirects; other problems come back as errors, never as a code', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const client = await register(dev);
  const get = (params) => dev.b.get(`/oauth/authorize?${new URLSearchParams(params)}`);
  const good = { response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, scope: 'read', state: 's', code_challenge: pkceChallenge(verifierOf()), code_challenge_method: 'S256' };
  assert.equal((await get(good)).statusCode, 200);
  for (const bad of [{ client_id: 'rhapp_' + 'x'.repeat(24) }, { client_id: 'nope' }, { redirect_uri: 'https://evil.example/callback' }, { redirect_uri: REDIRECT + '/' }, { redirect_uri: REDIRECT + '?x=1' }, { redirect_uri: '' }]) {
    const res = await get({ ...good, ...bad });
    assert.equal(res.statusCode, 400, JSON.stringify(bad));
    assert.equal(res.headers.location, undefined, 'never redirected to an address nobody vouched for');
  }
  for (const [bad, error] of [[{ response_type: 'token' }, 'unsupported_response_type'], [{ code_challenge: undefined }, 'invalid_request'], [{ code_challenge_method: 'plain' }, 'invalid_request'], [{ code_challenge: 'short' }, 'invalid_request'], [{ scope: 'read admin' }, 'invalid_scope'], [{ scope: 'publish' }, 'invalid_scope']]) {
    const params = { ...good, ...bad }; for (const k of Object.keys(params)) if (params[k] === undefined) delete params[k];
    const res = await get(params);
    assert.equal(res.statusCode, 303, JSON.stringify(bad));
    const loc = new URL(res.headers.location);
    assert.equal(loc.origin + loc.pathname, REDIRECT);
    assert.equal(loc.searchParams.get('error'), error, JSON.stringify(bad));
    assert.equal(loc.searchParams.get('state'), 's');
    assert.equal(loc.searchParams.get('code'), null);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM oauth_codes')).n), 0);
  const anon = await app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(good)}` });
  assert.equal(anon.statusCode, 302, 'signed-out visitors are sent to sign in');
  assert.match(anon.headers.location, /^\/login\?next=/);
  const member = await addUser(app, dev.workspaceId, 'member@example.com', 'member');
  assert.equal((await member.b.get(`/oauth/authorize?${new URLSearchParams(good)}`)).statusCode, 403, 'a plain member cannot install an app');
  // The approve POST needs the CSRF token like any form.
  const noCsrf = await app.inject({ method: 'POST', url: '/oauth/authorize', payload: { ...good, decision: 'allow' }, headers: { cookie: dev.b.cookie() } });
  assert.equal(noCsrf.statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM oauth_codes')).n), 0);
});

test('consent: deny sends access_denied and no code; allow sends a hashed single-use code and installs', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const client = await register(dev);
  const denied = await authorize(dev, client, { decision: 'deny' });
  assert.equal(denied.location.searchParams.get('error'), 'access_denied');
  assert.equal(denied.code, null);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM oauth_installs')).n), 0);
  const page = (await authorize(dev, client)).page;
  assert.match(page.body, /Vendor App/);
  assert.match(page.body, /see your saved data/);
  assert.match(page.body, /add and change records/);
  assert.ok(!/publish: send/.test(page.body), 'only the scopes asked for are listed');
  const allowed = await authorize(dev, client, { state: 'abc' });
  assert.equal(allowed.location.searchParams.get('state'), 'abc');
  assert.match(allowed.code, /^rhc_[A-Za-z0-9_-]{43}$/);
  const row = await one('SELECT code_hash, scopes, workspace_id, user_id FROM oauth_codes WHERE code_hash = ?', [sha256(allowed.code)]);
  assert.equal(row.code_hash, sha256(allowed.code));
  assert.equal(row.scopes, 'read,write');
  assert.equal(Number(row.workspace_id), dev.workspaceId);
  assert.equal((await one('SELECT scopes FROM oauth_installs WHERE workspace_id = ?', [dev.workspaceId])).scopes, 'read,write');
  const narrower = await authorize(dev, client, { scope: 'read' });
  assert.equal((await one('SELECT scopes FROM oauth_codes WHERE code_hash = ?', [sha256(narrower.code)])).scopes, 'read', 'an app can ask for less than it is registered for');
});

test('token exchange: PKCE, redirect, client secret and one-time code are all enforced', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const client = await register(dev);
  const second = await register(dev, { name: 'Second App' });
  // Wrong verifier.
  let a = await authorize(dev, client);
  let r = await exchange(client, a, { code_verifier: verifierOf() });
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error, 'invalid_grant');
  // The code was spent by that attempt: even the right verifier now fails.
  assert.equal((await exchange(client, a)).statusCode, 400);
  // Redirect mismatch.
  a = await authorize(dev, client);
  assert.equal((await exchange(client, a, { redirect_uri: 'https://app.vendor.example/other' })).json().error, 'invalid_grant');
  // Missing / short verifier.
  a = await authorize(dev, client);
  assert.equal((await exchange(client, a, { code_verifier: undefined })).statusCode, 400);
  a = await authorize(dev, client);
  assert.equal((await exchange(client, a, { code_verifier: 'short' })).statusCode, 400);
  // Wrong secret / unknown client / secret of another app / no auth at all.
  a = await authorize(dev, client);
  for (const creds of [{ client_secret: 'rhsec_' + 'x'.repeat(43) }, { client_secret: second.client_secret }, { client_id: 'rhapp_' + 'x'.repeat(24) }, { client_secret: undefined }]) {
    const res = await exchange(client, a, creds);
    assert.equal(res.statusCode, 401, JSON.stringify(creds));
    assert.equal(res.json().error, 'invalid_client');
  }
  // The code belongs to its client: another app cannot redeem it.
  assert.equal((await exchange(second, a)).statusCode, 400);
  // The right client finally gets tokens, with HTTP Basic as well as in the body.
  const basic = `Basic ${Buffer.from(`${client.client_id}:${client.client_secret}`).toString('base64')}`;
  const ok1 = await tokenCall({ grant_type: 'authorization_code', code: a.code, redirect_uri: REDIRECT, code_verifier: a.verifier }, { authorization: basic });
  assert.equal(ok1.statusCode, 200, ok1.body);
  const t = ok1.json();
  assert.equal(t.token_type, 'Bearer');
  assert.equal(t.expires_in, 3600);
  assert.equal(t.scope, 'read write');
  assert.match(t.access_token, /^rho_\d+\.[A-Za-z0-9_-]{43}$/);
  assert.match(t.refresh_token, /^rhr_\d+\.[A-Za-z0-9_-]{43}$/);
  assert.equal(ok1.headers['cache-control'], 'no-store');
  const tok = await one('SELECT access_hash, refresh_hash FROM oauth_tokens');
  assert.equal(tok.access_hash, sha256(t.access_token));
  assert.equal(tok.refresh_hash, sha256(t.refresh_token));
  assert.equal((await tokenCall({ grant_type: 'password', client_id: client.client_id, client_secret: client.client_secret })).json().error, 'unsupported_grant_type');
  assert.equal((await tokenCall({ grant_type: 'authorization_code', code: 'rhc_' + 'x'.repeat(43), redirect_uri: REDIRECT, code_verifier: verifierOf(), client_id: client.client_id, client_secret: client.client_secret })).json().error, 'invalid_grant');
});

test('a replayed code ends the tokens it made; an expired code is refused', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const { client, tokens, a } = await connect(dev, dev);
  assert.equal((await bearer(tokens.access_token)).statusCode, 200);
  const again = await exchange(client, a);
  assert.equal(again.statusCode, 400);
  assert.equal((await bearer(tokens.access_token)).statusCode, 401, 'the first token died with the replay');
  const b = await authorize(dev, client);
  await q('UPDATE oauth_codes SET expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE code_hash = ?', [sha256(b.code)]);
  assert.equal((await exchange(client, b)).statusCode, 400);
});

test('the access token acts only inside its workspace, only on /api/v1, as a key of the same kind', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const other = await tenant(app, 'other@example.com', { plan: 'pro' });
  const { tokens } = await connect(dev, dev);
  const me = await bearer(tokens.access_token);
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().workspace.id, dev.workspaceId);
  assert.equal(me.json().user.email, 'dev@example.com');
  assert.equal(me.json().key.prefix, 'rho_');
  const projects = (await bearer(tokens.access_token, 'GET', '/api/v1/projects')).json().projects;
  assert.deepEqual(projects.map((p) => p.id), [dev.projectId]);
  assert.equal((await bearer(tokens.access_token, 'GET', `/api/v1/projects/${other.projectId}`)).statusCode, 404, 'another workspace\'s project is invisible');
  assert.equal((await bearer(tokens.access_token, 'POST', `/api/v1/projects/${other.projectId}/keywords`, { keywords: ['x'] })).statusCode, 404, 'and cannot be written');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM keywords k JOIN projects p ON p.id = k.project_id WHERE p.workspace_id = ?', [other.workspaceId])).n), 0);
  // Not accepted anywhere else. (G-02: /mcp moved OFF this list — OAuth tokens are now a
  // first-class /mcp credential under the MCP authorization floor; see oauth.mcp-g02.test.js.)
  for (const [method, url] of [['GET', '/settings/api-keys'], ['GET', '/crm/contacts?format=json'], ['GET', '/account/devices'], ['POST', '/settings/developer/apps'], ['GET', '/agency'], ['POST', '/oauth/authorize']]) {
    const res = await bearer(tokens.access_token, method, url, method === 'POST' ? {} : undefined);
    assert.ok([401, 403].includes(res.statusCode), `${method} ${url} -> ${res.statusCode}`);
  }
  // A token cannot become an API key or another token.
  const mint = await bearer(tokens.access_token, 'POST', '/settings/api-keys', { name: 'sneaky', scopes: ['read'] });
  assert.ok([401, 403].includes(mint.statusCode));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM api_keys')).n), 0);
  // The token string with another app id in it is nothing.
  const [, secret] = tokens.access_token.split('.');
  assert.equal((await bearer(`rho_${tokens.access_token.slice(4).split('.')[0] * 1 + 1}.${secret}`)).statusCode, 401);
});

test('scopes are enforced: read cannot write, write cannot exceed the approver\'s role, nothing reaches admin', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const readOnly = await connect(dev, dev, { auth: { scope: 'read' } });
  assert.equal((await bearer(readOnly.tokens.access_token, 'GET', '/api/v1/projects')).statusCode, 200);
  const denied = await bearer(readOnly.tokens.access_token, 'POST', `/api/v1/projects/${dev.projectId}/keywords`, { keywords: ['roof repair'] });
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM keywords')).n), 0);
  assert.equal((await bearer(readOnly.tokens.access_token, 'POST', '/api/v1/projects', { domain: 'new.example' })).statusCode, 403);
  const writer = await connect(dev, dev, { auth: { scope: 'read write' } });
  const wrote = await bearer(writer.tokens.access_token, 'POST', `/api/v1/projects/${dev.projectId}/keywords`, { keywords: ['roof repair'] });
  assert.equal(wrote.statusCode, 200, wrote.body);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM keywords')).n), 1);
  // 'run' (spend) and 'publish' are separate: a read+write token has neither.
  const run = await bearer(writer.tokens.access_token, 'POST', '/api/v1/jobs', { type: 'x' });
  assert.equal(run.statusCode, 403, 'starting a paid job needs the run scope');
  // An app registered for read only can never be granted write at authorize time.
  const small = await register(dev, { name: 'Small', scopes: ['read'] });
  const a = await authorize(dev, small, { scope: 'read write' });
  assert.equal(a.location.searchParams.get('error'), 'invalid_scope');
  // The token is only as strong as the person who approved it: after they are demoted, writes stop.
  await q("UPDATE users SET role = 'viewer' WHERE id = ?", [dev.userId]);
  assert.equal((await bearer(writer.tokens.access_token, 'POST', `/api/v1/projects/${dev.projectId}/keywords`, { keywords: ['second'] })).statusCode, 403);
  assert.equal((await bearer(writer.tokens.access_token, 'GET', '/api/v1/projects')).statusCode, 200);
});

test('refresh tokens rotate; reusing an old one ends the grant; the old access token stops at once', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const { client, tokens } = await connect(dev, dev);
  const refresh = (token, creds = client) => tokenCall({ grant_type: 'refresh_token', refresh_token: token, client_id: creds.client_id, client_secret: creds.client_secret });
  const r1 = await refresh(tokens.refresh_token);
  assert.equal(r1.statusCode, 200, r1.body);
  const t2 = r1.json();
  assert.notEqual(t2.access_token, tokens.access_token);
  assert.notEqual(t2.refresh_token, tokens.refresh_token);
  assert.equal(t2.scope, 'read write', 'scope cannot widen');
  assert.equal((await bearer(tokens.access_token)).statusCode, 401);
  assert.equal((await bearer(t2.access_token)).statusCode, 200);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM oauth_tokens')).n), 1, 'one grant, one row');
  // Replaying the first refresh token: refused, and the grant is revoked.
  const replay = await refresh(tokens.refresh_token);
  assert.equal(replay.statusCode, 400);
  assert.equal(replay.json().error, 'invalid_grant');
  assert.equal((await bearer(t2.access_token)).statusCode, 401, 'the whole grant died');
  assert.equal((await refresh(t2.refresh_token)).statusCode, 400);
  // Another app cannot use this app's refresh token.
  const dev2 = await tenant(app, 'dev2@example.com', { plan: 'pro' });
  const c2 = await connect(dev2, dev2);
  const stranger = await register(dev2, { name: 'Stranger' });
  assert.equal((await refresh(c2.tokens.refresh_token, stranger)).statusCode, 400);
  assert.equal((await bearer(c2.tokens.access_token)).statusCode, 200, 'a failed attempt on someone else\'s token leaves it alone');
  // Expiry.
  await q('UPDATE oauth_tokens SET refresh_expires_at = DATE_SUB(NOW(), INTERVAL 1 DAY) WHERE workspace_id = ?', [dev2.workspaceId]);
  assert.equal((await refresh(c2.tokens.refresh_token, c2.client)).statusCode, 400);
  await q('UPDATE oauth_tokens SET access_expires_at = DATE_SUB(NOW(), INTERVAL 1 MINUTE) WHERE workspace_id = ?', [dev2.workspaceId]);
  assert.equal((await bearer(c2.tokens.access_token)).statusCode, 401);
});

test('revocation: the app can revoke its own tokens; nobody else\'s; the owner can disconnect; suspended, deleted and deactivated all stop', async () => {
  const dev = await tenant(app, 'dev@example.com', { plan: 'pro' });
  const { client, tokens } = await connect(dev, dev);
  const other = await register(dev, { name: 'Other' });
  const revoke = (token, creds) => app.inject({ method: 'POST', url: '/oauth/revoke', payload: { token, client_id: creds.client_id, client_secret: creds.client_secret } });
  assert.equal((await revoke(tokens.access_token, other)).statusCode, 200);
  assert.equal((await bearer(tokens.access_token)).statusCode, 200, 'another app\'s revoke does nothing');
  assert.equal((await revoke(tokens.access_token, { client_id: client.client_id, client_secret: 'rhsec_' + 'x'.repeat(43) })).statusCode, 401);
  assert.equal((await revoke(tokens.access_token, client)).statusCode, 200);
  assert.equal((await bearer(tokens.access_token)).statusCode, 401);
  assert.equal((await revoke('garbage', client)).statusCode, 200, 'a probe learns nothing');

  // Disconnecting the install.
  let c = await connect(dev, dev, { client });
  assert.equal((await dev.post(`/settings/developer/installs/${client.id}/revoke`)).statusCode, 200);
  assert.equal((await bearer(c.tokens.access_token)).statusCode, 401);
  assert.equal((await tokenCall({ grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: client.client_id, client_secret: client.client_secret })).statusCode, 400);
  // Pausing the app.
  c = await connect(dev, dev, { client });
  assert.equal((await dev.post(`/settings/developer/apps/${client.id}/suspend`, { suspend: '1' })).statusCode, 200);
  assert.equal((await bearer(c.tokens.access_token)).statusCode, 401);
  assert.equal((await tokenCall({ grant_type: 'refresh_token', refresh_token: c.tokens.refresh_token, client_id: client.client_id, client_secret: client.client_secret })).statusCode, 400);
  assert.equal((await authorize(dev, client)).location.searchParams.get('error'), 'access_denied');
  await dev.post(`/settings/developer/apps/${client.id}/suspend`, { suspend: '0' });
  // A deactivated person, and a person who moved to another workspace, stop their tokens.
  c = await connect(dev, dev, { client });
  assert.equal((await bearer(c.tokens.access_token)).statusCode, 200);
  await q('UPDATE users SET deactivated_at = NOW() WHERE id = ?', [dev.userId]);
  assert.equal((await bearer(c.tokens.access_token)).statusCode, 401);
  await q('UPDATE users SET deactivated_at = NULL WHERE id = ?', [dev.userId]);
  assert.equal((await bearer(c.tokens.access_token)).statusCode, 200);
  await q('UPDATE users SET workspace_id = workspace_id + 1000 WHERE id = ?', [dev.userId]);
  assert.equal((await bearer(c.tokens.access_token)).statusCode, 401);
  await q('UPDATE users SET workspace_id = ? WHERE id = ?', [dev.workspaceId, dev.userId]);
  // Deleting the app kills every token and install.
  assert.equal((await dev.post(`/settings/developer/apps/${client.id}/delete`)).statusCode, 200);
  assert.equal((await bearer(c.tokens.access_token)).statusCode, 401);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM oauth_installs WHERE app_id = ?', [client.id])).n), 0);
});

test('private apps: only the developer and their agency\'s accounts, five installs at most; public apps wait for review', async () => {
  const dev = await tenant(app, 'dev@example.com', { agencyOn: true });
  const stranger = await tenant(app, 'stranger@example.com', { plan: 'pro' });
  const client = await register(dev);
  assert.equal((await authorize(stranger, client)).location.searchParams.get('error'), 'access_denied', 'an unrelated workspace cannot install a private app');
  assert.equal(await one('SELECT 1 AS x FROM oauth_installs WHERE workspace_id = ?', [stranger.workspaceId]), null);
  // The agency's own sub-accounts can (their owner signs in to them).
  const subs = [];
  for (let i = 0; i < 5; i++) {
    const sub = await newSub(dev, `Client ${i}`);
    const owner = await addUser(app, sub.id, `owner${i}@client.example`, 'owner');
    subs.push(owner);
  }
  for (let i = 0; i < 4; i++) assert.ok((await authorize(subs[i], client)).code, `install ${i}`);
  assert.ok((await authorize(dev, client)).code, 'the fifth install is the developer\'s own workspace');
  assert.equal((await authorize(subs[4], client)).location.searchParams.get('error'), 'access_denied', 'the sixth is over the cap');
  // Re-authorizing an existing install is not a new install.
  assert.ok((await authorize(subs[0], client)).code);

  // Public.
  const pub = await register(dev, { name: 'Public App', visibility: 'public', support_url: 'https://vendor.example/help', privacy_url: 'https://vendor.example/privacy', refund_policy: 'Prorated refund in the first 3 days.' });
  assert.equal(pub.status, 'draft');
  assert.equal((await authorize(stranger, pub)).location.searchParams.get('error'), 'access_denied', 'not live before review');
  const noUrls = await register(dev, { name: 'No urls', visibility: 'public' });
  assert.equal((await dev.post(`/settings/developer/apps/${noUrls.id}/submit`)).statusCode, 400);
  assert.equal((await dev.post(`/settings/developer/apps/${pub.id}/submit`)).statusCode, 200);
  assert.equal((await one('SELECT status FROM oauth_apps WHERE id = ?', [pub.id])).status, 'pending_review');
  assert.equal((await authorize(stranger, pub)).location.searchParams.get('error'), 'access_denied');
  assert.equal((await dev.post(`/settings/developer/review/${pub.id}`, { decision: 'approve' })).statusCode, 403, 'the developer cannot approve their own app');
  const operator = await tenant(app, 'operator@example.com', { plan: 'internal' });
  assert.equal((await operator.post(`/settings/developer/review/${pub.id}`, { decision: 'approve' })).statusCode, 200);
  const live = await authorize(stranger, pub);
  assert.ok(live.code, 'approved, any workspace can install');
  assert.match(live.page.body, /Prorated refund/);
  // Editing a live public app so that it asks for more, or sends codes elsewhere, sends it back to review.
  assert.equal((await dev.post(`/settings/developer/apps/${pub.id}`, { name: 'Public App', redirect_uris: 'https://app.vendor.example/elsewhere', scopes: ['read', 'write'], visibility: 'public', support_url: 'https://vendor.example/help', privacy_url: 'https://vendor.example/privacy' })).json().status, 'draft');
  assert.equal((await authorize(stranger, pub, { redirect: 'https://app.vendor.example/elsewhere' })).location.searchParams.get('error'), 'access_denied');
  // The marketplace lists what the viewer may see.
  const listing = (await stranger.get('/marketplace')).json().apps;
  assert.ok(!listing.some((x) => x.name === 'Vendor App'), 'a private app is not listed for outsiders');
  assert.ok(!JSON.stringify(listing).includes('client_id'));
  const mine = (await dev.get('/marketplace')).json().apps;
  assert.ok(mine.some((x) => x.name === 'Vendor App'));
});

test('the discovery document and the token endpoint need no cookie; everything else about the flow does', async () => {
  const meta = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' });
  assert.equal(meta.statusCode, 200);
  assert.deepEqual(meta.json().code_challenge_methods_supported, ['S256']);
  assert.ok(!meta.json().scopes_supported.includes('admin'));
  const noClient = await tokenCall({ grant_type: 'authorization_code' });
  assert.equal(noClient.statusCode, 401);
  assert.equal(noClient.json().error, 'invalid_client');
  const get = await app.inject({ method: 'GET', url: '/oauth/token' });
  assert.ok([302, 404, 405].includes(get.statusCode), 'GET is not an endpoint: the signed-in-only tool route sends an anonymous visitor to login (302), never a token'); assert.ok(!/access_token/.test(get.body));
});
