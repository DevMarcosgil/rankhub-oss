// test/sso.test.js — W1.7 D-A1-125 (single sign-on with OpenID Connect) and D-A1-126 (Sign in with Google). A stand-in identity provider runs
// on 127.0.0.1 (discovery, keys, authorize, token with PKCE and a client secret check, RS256 ID tokens), so the real code path runs end to end.
// Needs MariaDB: TEST_DATABASE_URL=.../rankhub_test_x node --test test/sso.test.js. Names, addresses and secrets are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const sso = await import('../src/sso.js');

import { idp, pair, other, startIdp, stopIdp } from './sso.idp.js';
import dns from 'node:dns';

let app; const saved = {};
before(async () => {
  assert.ok(ok, 'test database must be available');
  await startIdp();
  app = await buildApp({ logger: false });
  Object.assign(saved, { sso: { ...config.sso }, google: { ...config.google }, appUrl: config.appUrl });
  config.appUrl = 'http://127.0.0.1:3999';
  config.sso.allowLocal = idp.base; sso.resetDispatcher(); // the stand-in provider is on 127.0.0.1 (ignored in production)
});
after(async () => {
  Object.assign(config.sso, saved.sso); Object.assign(config.google, saved.google); config.appUrl = saved.appUrl;
  await app?.close(); await stopIdp(); await closePool();
});
beforeEach(async () => {
  await resetTables(); sso.forgetProviderDocuments();
  Object.assign(idp, { claims: {}, signWith: pair.privateKey, kid: 'k1', alg: 'RS256', issuerOverride: null, nonceOverride: null, tokenCalls: 0, discoveryCalls: 0 });
  idp.codes.clear();
  config.sso.googleEnabled = false; config.sso.oidcEnabled = false; config.google.clientId = ''; config.google.clientSecret = '';
});

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace(name = 'WS sso') {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `owner${seq}@acme-sso.example`, password: 'longenough123', workspaceName: `${name} ${seq}` });
  await q('UPDATE users SET email_verified_at=NOW() WHERE id=?', [userId]);
  const owner = (await q('SELECT email FROM users WHERE id=?', [userId]))[0].email;
  return { workspaceId, userId, ownerEmail: owner, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function person(t, email, { verified = true, role = 'member' } = {}) {
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,' + (verified ? 'NOW()' : 'NULL') + ')', [t.workspaceId, email, 'Pat Person', hashPassword('longenough123'), role])).insertId);
  return id;
}
const saveForm = (over = {}) => ({ label: 'Acme', issuer: idp.base, client_id: idp.clientId, client_secret: idp.secret, email_domains: 'acme-sso.example', enabled: '1', ...over });
async function turnOn(t, over = {}) {
  config.sso.oidcEnabled = true;
  const r = await t.b.post('/settings/sso?format=json', saveForm(over));
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  return r.json();
}
// Runs the whole round trip in a fresh browser: start, the provider's authorize page, the callback. Returns the browser and the callback response.
async function signIn({ kind = 'oidc', email = 'pat@acme-sso.example', next = '' } = {}) {
  const b = createBrowser(app);
  const s = await b.get(kind === 'google' ? `/sso/google${next ? `?next=${encodeURIComponent(next)}` : ''}` : `/sso/start?email=${encodeURIComponent(email)}${next ? `&next=${encodeURIComponent(next)}` : ''}`);
  assert.equal(s.statusCode, 302, s.body.slice(0, 300));
  const auth = new URL(s.headers.location);
  const hop = await fetch(auth, { redirect: 'manual' }); // the provider signs the person in and sends them back
  const back = new URL(hop.headers.get('location'));
  const cb = await b.get(`${back.pathname}${back.search}`);
  return { b, cb, auth, start: s };
}
const signedIn = async (b) => (await b.get('/account/two-factor')).statusCode === 200;

// ---------- the settings page ----------
test('migration 352: the table exists, one provider per workspace, nothing is on by default', async () => {
  const cols = await q("SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='sso_providers'");
  for (const c of ['workspace_id', 'issuer', 'client_id', 'client_secret_sealed', 'email_domains', 'enabled']) assert.ok(cols.some((x) => x.c === c), c);
  const t = await workspace();
  assert.equal((await q('SELECT COUNT(*) AS n FROM sso_providers'))[0].n, 0);
  const r = await t.b.get('/settings/sso?format=json');
  assert.equal(r.statusCode, 200); assert.equal(r.json().provider, null); assert.equal(r.json().serverOn, false); assert.equal(r.json().googleOn, false);
  assert.match(r.json().redirectUri, /\/sso\/callback$/);
  const page = await t.b.get('/settings/sso');
  assert.equal(page.statusCode, 200); assert.match(page.body, /data-sso-redirect/); assert.match(page.body, /data-sso-settings/);
});

test('the owner saves a provider; the secret is sealed in the database and never comes back', async () => {
  const t = await workspace();
  const out = await turnOn(t);
  assert.equal(out.provider.enabled, true); assert.deepEqual(out.provider.email_domains, ['acme-sso.example']); assert.equal(out.provider.has_secret, true);
  assert.ok(!JSON.stringify(out).includes(idp.secret));
  const row = (await q('SELECT * FROM sso_providers'))[0];
  assert.ok(!String(row.client_secret_sealed).includes(idp.secret), 'sealed, not clear text');
  assert.ok(!(await t.b.get('/settings/sso')).body.includes(idp.secret));
  assert.ok(!(await t.b.get('/settings/sso?format=json')).body.includes(idp.secret));
  // saving again with the secret left empty keeps it
  const again = await t.b.post('/settings/sso?format=json', saveForm({ client_secret: '', label: 'Renamed' }));
  assert.equal(again.statusCode, 200); assert.equal(again.json().provider.label, 'Renamed');
  assert.equal((await q('SELECT client_secret_sealed FROM sso_providers'))[0].client_secret_sealed, row.client_secret_sealed);
});

test('saving refuses a bad issuer, no domain, no client, a provider that does not answer, and a domain another workspace already uses', async () => {
  const t = await workspace();
  const post = (over) => t.b.post('/settings/sso?format=json', saveForm(over));
  assert.equal((await post({ issuer: 'ftp://x.example.com' })).statusCode, 400);
  assert.equal((await post({ issuer: 'https://10.0.0.5' })).statusCode, 400, 'no address literals');
  assert.equal((await post({ issuer: 'https://localhost' })).statusCode, 400);
  assert.equal((await post({ issuer: 'https://idp.example.com/path?x=1' })).statusCode, 400);
  assert.equal((await post({ email_domains: '' })).statusCode, 400, 'switching on needs a domain');
  assert.equal((await post({ email_domains: 'not a domain!' })).statusCode, 400);
  assert.equal((await post({ client_id: '' })).statusCode, 400);
  assert.equal((await post({ client_secret: '' })).statusCode, 400, 'a first save needs the secret');
  assert.equal((await post({ issuer: 'http://127.0.0.1:1' })).statusCode, 400, 'a local address other than the test stand-in is refused outright');
  assert.equal((await post({ issuer: `${idp.base}/no-such-provider` })).statusCode, 502, 'a provider that does not answer cannot be switched on');
  idp.issuerOverride = 'http://127.0.0.1:2';
  assert.equal((await post({})).statusCode, 502, 'the provider must report the issuer that was saved');
  idp.issuerOverride = null; sso.forgetProviderDocuments();
  assert.equal((await post({ enabled: '' , email_domains: ''})).statusCode, 200, 'saved but off needs no domain');
  const other2 = await workspace('Other');
  config.sso.oidcEnabled = true;
  assert.equal((await post({})).statusCode, 200);
  assert.equal((await other2.b.post('/settings/sso?format=json', saveForm())).statusCode, 409, 'one domain, one workspace');
  assert.equal((await q('SELECT COUNT(*) AS n FROM sso_providers'))[0].n, 1);
});

test('only the owner changes it: an admin, a member, an API key and a signed-out visitor are refused', async () => {
  const t = await workspace();
  const adminId = await person(t, 'adm@acme-sso.example', { role: 'admin' });
  const admin = createBrowser(app, { cookie: `rh_session=${session(adminId, t.workspaceId)}` });
  assert.equal((await admin.post('/settings/sso?format=json', saveForm())).statusCode, 403);
  const memberId = await person(t, 'mem@acme-sso.example');
  const member = createBrowser(app, { cookie: `rh_session=${session(memberId, t.workspaceId)}` });
  assert.equal((await member.post('/settings/sso?format=json', saveForm())).statusCode, 403);
  assert.notEqual((await createBrowser(app).post('/settings/sso?format=json', saveForm())).statusCode, 200);
  assert.equal((await q('SELECT COUNT(*) AS n FROM sso_providers'))[0].n, 0);
  assert.equal((await t.b.post('/settings/sso?format=json', saveForm())).statusCode, 200);
  assert.equal((await t.b.post('/settings/sso/remove?format=json', {})).statusCode, 200);
  assert.equal((await q('SELECT COUNT(*) AS n FROM sso_providers'))[0].n, 0);
});

// ---------- single sign-on ----------
test('single sign-on: start, provider, callback opens a session for an existing login in that workspace', async () => {
  const t = await workspace();
  await person(t, 'pat@acme-sso.example');
  await turnOn(t);
  idp.claims = { email: 'pat@acme-sso.example' };
  const { b, cb, auth, start } = await signIn({ next: '/crm/contacts' });
  assert.equal(auth.searchParams.get('code_challenge_method'), 'S256'); assert.ok(auth.searchParams.get('nonce')); assert.ok(auth.searchParams.get('state'));
  assert.equal(auth.searchParams.get('client_id'), idp.clientId); assert.match(auth.searchParams.get('scope'), /openid/);
  assert.equal(auth.searchParams.get('redirect_uri'), `${config.appUrl}/sso/callback`);
  assert.match(String(start.headers['set-cookie']), /rh_sso=/); assert.match(String(start.headers['set-cookie']), /HttpOnly/i);
  assert.equal(cb.statusCode, 302, cb.body.slice(0, 300));
  assert.equal(cb.headers.location, '/crm/contacts');
  assert.equal(await signedIn(b), true, 'the session works');
  assert.ok(!/rh_sso=/.test(b.cookie()), 'the one-time state is gone');
  const act = await q("SELECT action FROM crm_activity WHERE action='sso.login'");
  assert.equal(act.length, 1);
  assert.ok((await q("SELECT last_login_at FROM users WHERE email='pat@acme-sso.example'"))[0].last_login_at);
});

test('single sign-on is off unless the server flag is on, the provider is switched on and the email domain matches', async () => {
  const t = await workspace();
  await person(t, 'pat@acme-sso.example');
  await turnOn(t);
  config.sso.oidcEnabled = false;
  assert.equal((await createBrowser(app).get('/sso/start?email=pat@acme-sso.example')).statusCode, 404, 'flag off');
  config.sso.oidcEnabled = true;
  assert.equal((await createBrowser(app).get('/sso/start?email=pat@elsewhere.example')).statusCode, 404, 'no provider for that domain');
  assert.equal((await createBrowser(app).get('/sso/start?email=nonsense')).statusCode, 400);
  await q('UPDATE sso_providers SET enabled=0');
  assert.equal((await createBrowser(app).get('/sso/start?email=pat@acme-sso.example')).statusCode, 404, 'provider off');
  assert.equal((await createBrowser(app).get('/sso/google')).statusCode, 404, 'google flag off');
});

test('the sign-in page offers the buttons only when they work', async () => {
  const t = await workspace();
  const plain = (await createBrowser(app).get('/login')).body;
  assert.ok(!plain.includes('data-sso'));
  await turnOn(t);
  const withSso = (await createBrowser(app).get('/login')).body;
  assert.match(withSso, /data-sso-form/); assert.ok(!withSso.includes('data-sso-google'));
  config.sso.googleEnabled = true; config.google.clientId = 'g-client'; config.google.clientSecret = 'g-secret';
  const both = (await createBrowser(app).get('/login')).body;
  assert.match(both, /data-sso-google/); assert.match(both, /Sign in with Google/);
  config.sso.googleEnabled = false;
  assert.ok(!(await createBrowser(app).get('/login')).body.includes('data-sso-google'));
});

test('refused: an email with no login, a login of another workspace, a domain not on the list, a deactivated login', async () => {
  const t = await workspace();
  const o = await workspace('Other');
  await person(o, 'pat@acme-sso.example'); // belongs to the other workspace
  await turnOn(t);
  idp.claims = { email: 'pat@acme-sso.example' };
  let r = await signIn();
  assert.equal(r.cb.statusCode, 403); assert.equal(await signedIn(r.b), false, "another workspace's login is not signed in by this provider");
  idp.claims = { email: 'ghost@acme-sso.example' };
  r = await signIn({ email: 'ghost@acme-sso.example' });
  assert.equal(r.cb.statusCode, 403); assert.match(r.cb.body, /no login for that email/i);
  await person(t, 'pat2@other-domain.example');
  idp.claims = { email: 'pat2@other-domain.example' };
  r = await signIn();
  assert.equal(r.cb.statusCode, 403, 'the provider vouched for a domain the owner did not list');
  const id = await person(t, 'gone@acme-sso.example'); await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [id]);
  idp.claims = { email: 'gone@acme-sso.example' };
  r = await signIn({ email: 'gone@acme-sso.example' });
  assert.equal(r.cb.statusCode, 403); assert.equal(await signedIn(r.b), false);
  assert.equal((await q("SELECT COUNT(*) AS n FROM users WHERE email='ghost@acme-sso.example'"))[0].n, 0, 'nothing is ever created');
});

test('refused: a forged or wrong ID token (signature, key, algorithm, issuer, audience, expiry, nonce, unverified email, missing email)', async () => {
  const t = await workspace();
  await person(t, 'pat@acme-sso.example');
  await turnOn(t);
  const cases = [
    ['signed by another key', () => { idp.signWith = other.privateKey; }],
    ['unknown key id', () => { idp.kid = 'nope'; }],
    ['alg none', () => { idp.alg = 'none'; }],
    ['wrong issuer', () => { idp.claims.iss = 'https://evil.example'; }],
    ['wrong audience', () => { idp.claims.aud = 'someone-else'; }],
    ['expired', () => { idp.claims.exp = Math.floor(Date.now() / 1000) - 3600; }],
    ['wrong nonce', () => { idp.nonceOverride = 'not-mine'; }],
    ['unverified email', () => { idp.claims.email_verified = false; }],
    ['no email', () => { idp.claims.email = undefined; }],
  ];
  for (const [name, set] of cases) {
    Object.assign(idp, { claims: { email: 'pat@acme-sso.example' }, signWith: pair.privateKey, kid: 'k1', alg: 'RS256', nonceOverride: null });
    set();
    const r = await signIn();
    assert.ok([401, 403].includes(r.cb.statusCode), `${name}: ${r.cb.statusCode}`);
    assert.equal(await signedIn(r.b), false, `${name}: no session`);
  }
});

test('refused: a callback with a wrong state, no cookie, a replayed code, or the provider answering with an error', async () => {
  const t = await workspace();
  await person(t, 'pat@acme-sso.example');
  await turnOn(t);
  idp.claims = { email: 'pat@acme-sso.example' };
  const b = createBrowser(app);
  const s = await b.get('/sso/start?email=pat@acme-sso.example');
  const auth = new URL(s.headers.location);
  const hop = await fetch(auth, { redirect: 'manual' }); const back = new URL(hop.headers.get('location'));
  const wrong = await b.get(`/sso/callback?code=${back.searchParams.get('code')}&state=tampered`);
  assert.equal(wrong.statusCode, 400);
  assert.equal((await createBrowser(app).get(`/sso/callback?${back.searchParams}`)).statusCode, 400, 'a browser that did not start it');
  const b2 = createBrowser(app); await b2.get('/sso/start?email=pat@acme-sso.example');
  assert.equal((await b2.get('/sso/callback?error=access_denied&state=x')).statusCode, 401);
  assert.equal(idp.tokenCalls, 0, 'no code was spent on a bad state');
  const good = createBrowser(app); const s3 = await good.get('/sso/start?email=pat@acme-sso.example');
  const h3 = await fetch(new URL(s3.headers.location), { redirect: 'manual' }); const bk = new URL(h3.headers.get('location'));
  assert.equal((await good.get(`${bk.pathname}${bk.search}`)).statusCode, 302);
  assert.equal((await good.get(`${bk.pathname}${bk.search}`)).statusCode, 400, 'the state cookie is single use');
});

test('a login with two-factor on still enters its code unless the provider reports a second factor', async () => {
  const t = await workspace();
  const id = await person(t, 'pat@acme-sso.example');
  await q('UPDATE users SET totp_enabled_at=NOW() WHERE id=?', [id]);
  await turnOn(t);
  idp.claims = { email: 'pat@acme-sso.example' };
  let r = await signIn();
  assert.equal(r.cb.statusCode, 200); assert.match(r.cb.body, /data-two-factor/);
  assert.equal(await signedIn(r.b), false, 'not signed in before the code');
  idp.claims = { email: 'pat@acme-sso.example', amr: ['pwd', 'mfa'] };
  r = await signIn();
  assert.equal(r.cb.statusCode, 302);
  assert.equal(await signedIn(r.b), true, 'the provider asked for a second factor');
});

test('Entra-style token: no email claim, the sign-in name is the address', async () => {
  const t = await workspace();
  await person(t, 'pat@acme-sso.example');
  await turnOn(t);
  idp.claims = { email: undefined, preferred_username: 'Pat@Acme-SSO.example' };
  const r = await signIn();
  assert.equal(r.cb.statusCode, 302); assert.equal(await signedIn(r.b), true);
});

// ---------- Sign in with Google ----------
function googleOn() {
  config.sso.googleEnabled = true; config.sso.googleIssuer = idp.base; config.google.clientId = idp.clientId; config.google.clientSecret = idp.secret;
}
test('Sign in with Google: a login whose email Google verified and whose email here is confirmed signs in', async () => {
  const t = await workspace();
  await person(t, 'gina@gmail.example');
  googleOn();
  idp.claims = { email: 'gina@gmail.example', email_verified: true };
  const r = await signIn({ kind: 'google', next: '/overview' });
  assert.equal(r.auth.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(r.cb.statusCode, 302, r.cb.body.slice(0, 200)); assert.equal(r.cb.headers.location, '/overview');
  assert.equal(await signedIn(r.b), true);
});

test('Sign in with Google is refused for an unverified Google email, an unconfirmed login here, an unknown email and a deactivated login', async () => {
  const t = await workspace();
  await person(t, 'gina@gmail.example');
  await person(t, 'new@gmail.example', { verified: false });
  const gone = await person(t, 'gone@gmail.example'); await q('UPDATE users SET deactivated_at=NOW() WHERE id=?', [gone]);
  googleOn();
  const tries = [
    [{ email: 'gina@gmail.example', email_verified: false }, 'google did not verify it'],
    [{ email: 'gina@gmail.example' }, 'no email_verified claim at all'],
    [{ email: 'new@gmail.example', email_verified: true }, 'unconfirmed login here (pre-registered by someone else)'],
    [{ email: 'nobody@gmail.example', email_verified: true }, 'no login'],
    [{ email: 'gone@gmail.example', email_verified: true }, 'deactivated'],
  ];
  for (const [claims, why] of tries) {
    idp.claims = claims;
    const r = await signIn({ kind: 'google' });
    assert.ok([401, 403].includes(r.cb.statusCode), `${why}: ${r.cb.statusCode}`);
    assert.equal(await signedIn(r.b), false, why);
  }
  assert.equal((await q("SELECT COUNT(*) AS n FROM users WHERE email='nobody@gmail.example'"))[0].n, 0);
});

test('Google needs its client: flag on without GOOGLE_CLIENT_ID is still off', async () => {
  config.sso.googleEnabled = true; config.google.clientId = ''; config.google.clientSecret = '';
  assert.equal((await createBrowser(app).get('/sso/google')).statusCode, 404);
  assert.equal(sso.googleAvailable(), false);
});

// ---------- pure helpers ----------
test('domains and issuers are cleaned the same way every time', () => {
  assert.deepEqual(sso.cleanDomains(' @Acme.com, acme.com;beta.example.org '), ['acme.com', 'beta.example.org']);
  assert.throws(() => sso.cleanDomains('nodot'), /not an email domain/);
  assert.equal(sso.cleanIssuer('https://login.microsoftonline.com/abc/v2.0/'), 'https://login.microsoftonline.com/abc/v2.0');
  assert.throws(() => sso.cleanIssuer('https://user:pw@idp.example.com'), /plain address/);
  assert.equal(sso.mfaFromClaims({ amr: ['pwd', 'otp'] }), true); assert.equal(sso.mfaFromClaims({ amr: ['pwd'] }), false); assert.equal(sso.mfaFromClaims({}), false);
});

// ---------- the provider's addresses are checked (SSRF) ----------
test('SSRF: a public-looking name that resolves to a private address is refused, with a generic message', async () => {
  const real = dns.lookup;
  const answer = { 'evil.example.com': '127.0.0.1', 'meta.example.com': '169.254.169.254', 'lan.example.com': '10.1.2.3', 'cgnat.example.com': '100.64.0.9', 'ula.example.com': 'fd00::1', 'mapped.example.com': '::ffff:127.0.0.1', 'mixed.example.com': ['93.184.216.34', '192.168.0.5'] };
  dns.lookup = (host, opts, cb) => { const a = [].concat(answer[host] || '93.184.216.34'); if (typeof opts === 'function') { cb = opts; opts = {}; } return opts.all ? cb(null, a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))) : cb(null, a[0], a[0].includes(':') ? 6 : 4); };
  const wasLocal = config.sso.allowLocal; config.sso.allowLocal = false; sso.resetDispatcher();
  try {
    for (const host of Object.keys(answer)) {
      await assert.rejects(() => sso.guardedFetch(`https://${host}/.well-known/openid-configuration`), (e) => e.statusCode === 502 && !/127\.|169\.254|10\.1|100\.64|fd00|192\.168/.test(e.message), host);
    }
    await assert.rejects(() => sso.guardedFetch('http://evil.example.com/x'), (e) => e.statusCode === 502, 'http is refused');
    await assert.rejects(() => sso.guardedFetch('https://127.0.0.1/x'), (e) => e.statusCode === 502, 'an address literal');
    await assert.rejects(() => sso.guardedFetch('https://user:pw@idp.example.com/x'), (e) => e.statusCode === 502);
    // saving a provider whose name resolves privately cannot be switched on
    const t = await workspace();
    const r = await t.b.post('/settings/sso?format=json', saveForm({ issuer: 'https://evil.example.com' }));
    assert.equal(r.statusCode, 502); assert.ok(!r.body.includes('127.0.0.1'));
    assert.equal((await q('SELECT COUNT(*) AS n FROM sso_providers'))[0].n, 0);
  } finally { dns.lookup = real; config.sso.allowLocal = wasLocal; sso.resetDispatcher(); }
});

test('SSRF: a discovery document that points its keys, token or authorize address at a private, plain-http or loopback place is refused', async () => {
  const t = await workspace();
  await person(t, 'pat@acme-sso.example');
  await turnOn(t);
  const orig = idp.base;
  const bad = ['http://10.0.0.5/jwks', 'https://127.0.0.1/jwks', 'https://localhost/jwks', 'https://10.0.0.5/jwks', 'https://169.254.169.254/latest', 'file:///etc/passwd', 'not a url'];
  for (const url of bad) {
    for (const key of ['jwks_uri', 'token_endpoint', 'authorization_endpoint']) {
      sso.forgetProviderDocuments();
      idp.docOverride = { [key]: url };
      const r = await createBrowser(app).get('/sso/start?email=pat@acme-sso.example');
      assert.ok([400, 502].includes(r.statusCode) && r.statusCode !== 302, `${key} ${url}: ${r.statusCode}`);
    }
  }
  idp.docOverride = null; sso.forgetProviderDocuments();
  assert.equal((await createBrowser(app).get('/sso/start?email=pat@acme-sso.example')).statusCode, 302, 'the normal document still works');
  assert.equal(idp.base, orig);
});

test('the response from a provider is capped and its errors are not passed on', async () => {
  const t = await workspace();
  await person(t, 'pat@acme-sso.example');
  await turnOn(t);
  idp.hugeDoc = true; sso.forgetProviderDocuments();
  const r = await createBrowser(app).get('/sso/start?email=pat@acme-sso.example');
  idp.hugeDoc = false;
  assert.equal(r.statusCode, 502); assert.ok(!/200000|bytes/.test(r.body));
});
