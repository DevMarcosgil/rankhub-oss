// BQ-06: TOTP two-factor sign-in (RFC 6238 via node:crypto). Enrol (secret + QR link), confirm with a code, recovery
// codes (hashed, one-time), the login step for enrolled users, the owner's reset, and the bypass checks: an API key,
// an old session, a half-finished sign-in cookie and a magic-link-style session without the second factor all fail.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const acc = await import('../src/accounts.js');
const auth = await import('../src/auth.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

const PW = 'longenough123';
async function owner(email = 'owner@example.com') {
  const b = createBrowser(app);
  await b.post('/signup', { email, password: PW, name: 'Owner', workspace: 'Co' });
  return { b, user: await one('SELECT * FROM users WHERE email = ?', [email]) };
}
// The secret shown on the enrolment page.
const secretFrom = (html) => (html.match(/data-totp-secret>([A-Z2-7 ]+)</) || [])[1]?.replace(/ /g, '');
async function enrol(b) {
  await b.post('/account/two-factor/start', {});
  const page = await b.get('/account/two-factor');
  const secret = secretFrom(page.body);
  assert.ok(secret, 'secret shown');
  assert.match(page.body, /data-otpauth="otpauth:\/\/totp\//);
  const res = await b.post('/account/two-factor/confirm', { code: acc.totp(secret) });
  assert.equal(res.statusCode, 200);
  const codes = [...res.body.matchAll(/<li>([a-f0-9]{5}-[a-f0-9]{5})<\/li>/g)].map((m) => m[1]);
  return { secret, codes, res };
}

test('BQ-06: RFC 6238 vectors (SHA-1, 6 digits) and replay window', () => {
  const s = acc.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(acc.totp(s, 59 * 1000), '287082');
  assert.equal(acc.totp(s, 1111111109 * 1000), '081804');
  assert.equal(acc.totp(s, 1234567890 * 1000), '005924');
  const now = 1234567890 * 1000;
  const step = acc.verifyTotp(s, '005924', { now });
  assert.equal(step, Math.floor(1234567890 / 30));
  assert.equal(acc.verifyTotp(s, '005924', { now, lastStep: step }), null, 'a used step is refused');
  assert.equal(acc.verifyTotp(s, acc.totp(s, now - 30000), { now }) != null, true, 'one step of drift');
  assert.equal(acc.verifyTotp(s, acc.totp(s, now - 90000), { now }), null);
  const sealed = acc.sealTotp(s, 7);
  assert.equal(acc.unsealTotp(sealed, 7), s);
  assert.equal(acc.unsealTotp(sealed, 8), null, 'bound to the user');
  assert.ok(!sealed.includes(s));
});

test('BQ-06: enrol, then sign-in needs the code; recovery codes work once; stored only as hashes', async () => {
  const { b, user } = await owner();
  const { secret, codes } = await enrol(b);
  assert.equal(codes.length, 10);
  const row = await one('SELECT totp_secret, totp_enabled_at FROM users WHERE id = ?', [user.id]);
  assert.ok(row.totp_enabled_at);
  assert.ok(!String(row.totp_secret).includes(secret), 'secret sealed at rest');
  const hashes = await q('SELECT code_hash FROM user_recovery_codes WHERE user_id = ?', [user.id]);
  assert.equal(hashes.length, 10);
  assert.ok(hashes.every((h) => !codes.includes(h.code_hash)));

  // Password alone: no session, a code form instead.
  const c = createBrowser(app);
  let res = await c.post('/login', { email: user.email, password: PW });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /data-two-factor/);
  assert.equal((await c.get('/seo/dashboard')).statusCode, 302, 'not signed in yet');
  res = await c.post('/login', { step: '2fa', code: '000000' });
  assert.equal(res.statusCode, 401);
  // Wait out the step used at enrolment so the code is fresh (replay protection), then sign in.
  await q('UPDATE users SET totp_last_step = totp_last_step - 5 WHERE id = ?', [user.id]);
  res = await c.post('/login', { step: '2fa', code: acc.totp(secret) });
  assert.equal(res.statusCode, 302);
  assert.equal((await c.get('/seo/dashboard')).statusCode, 200, 'signed in after the code');
  // The same code again is refused (replay).
  const d = createBrowser(app);
  await d.post('/login', { email: user.email, password: PW });
  assert.equal((await d.post('/login', { step: '2fa', code: acc.totp(secret) })).statusCode, 401, 'a code works once');
  // A recovery code works once.
  assert.equal((await d.post('/login', { step: '2fa', code: codes[0].toUpperCase() })).statusCode, 302);
  const e = createBrowser(app);
  await e.post('/login', { email: user.email, password: PW });
  assert.equal((await e.post('/login', { step: '2fa', code: codes[0] })).statusCode, 401, 'recovery code spent');
});

test('BQ-06: no bypass: old sessions, the pending cookie, a session without the factor, API keys', async () => {
  const { b, user } = await owner();
  const before = b.cookie();
  // A second browser signed in before enrolment.
  const old = createBrowser(app);
  await old.post('/login', { email: user.email, password: PW });
  assert.equal((await old.get('/seo/dashboard')).statusCode, 200);
  // An API key minted by the owner.
  const mint = await b.post('/settings/api-keys', { name: 'agent', scopes: ['read'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(key, 'api key minted');
  await enrol(b);
  assert.equal((await old.get('/seo/dashboard')).statusCode, 302, 'sessions from before enrolment are signed out');
  assert.notEqual(b.cookie(), before);
  assert.equal((await b.get('/seo/dashboard')).statusCode, 200, 'the enrolling browser keeps a fresh session');

  // A session minted without the second factor (as a magic link or invitation would) is refused.
  const fresh = await one('SELECT * FROM users WHERE id = ?', [user.id]);
  const noMfa = auth.signSession({ uid: fresh.id, wid: fresh.workspace_id, sv: Number(fresh.session_version), exp: Date.now() + 60000 });
  assert.equal((await app.inject({ method: 'GET', url: '/seo/dashboard', headers: { cookie: `rh_session=${noMfa}` } })).statusCode, 302);
  // The half-finished sign-in marker is not a session, even copied into rh_session.
  const c = createBrowser(app);
  const step1 = await c.post('/login', { email: user.email, password: PW });
  const pending = [].concat(step1.headers['set-cookie']).find((x) => /^rh_2fa=/.test(x)).split(';')[0].split('=')[1];
  assert.equal((await app.inject({ method: 'GET', url: '/seo/dashboard', headers: { cookie: `rh_session=${pending}` } })).statusCode, 302);

  // An API key cannot open, enrol, read or switch off two-factor.
  const H = { authorization: `Bearer ${key}` };
  for (const [method, url] of [['GET', '/account/two-factor'], ['POST', '/account/two-factor/start'], ['POST', '/account/two-factor/disable'], ['POST', `/settings/members/${user.id}/reset-2fa`]]) {
    const r = await app.inject({ method, url, headers: H, payload: method === 'POST' ? {} : undefined });
    assert.ok([401, 403].includes(r.statusCode), `${method} ${url} with an API key -> ${r.statusCode}`);
  }
  assert.ok((await one('SELECT totp_enabled_at FROM users WHERE id = ?', [user.id])).totp_enabled_at, 'still on');
  // Turning off needs the password and a code.
  assert.equal((await b.post('/account/two-factor/disable', { password: PW, code: '000000' })).statusCode, 400);
});

test('BQ-06: the owner resets a member; a non-owner cannot', async () => {
  const { b, user } = await owner();
  const mem = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?, "m@example.com", ?, "M", "admin", NOW())', [user.workspace_id, auth.hashPassword(PW)]);
  const m = createBrowser(app);
  await m.post('/login', { email: 'm@example.com', password: PW });
  const { secret } = await enrol(m);
  assert.ok(secret);
  // The admin member cannot reset the owner's (or anyone's) 2FA.
  assert.equal((await m.post(`/settings/members/${user.id}/reset-2fa`, {})).statusCode, 403);
  const page = await b.get('/settings/members');
  assert.match(page.body, /data-reset-2fa/);
  const r = await b.post(`/settings/members/${mem.insertId}/reset-2fa`, {});
  assert.equal(r.statusCode, 302);
  const row = await one('SELECT totp_enabled_at, totp_secret FROM users WHERE id = ?', [mem.insertId]);
  assert.equal(row.totp_enabled_at, null);
  assert.equal(row.totp_secret, null);
  assert.equal((await one('SELECT COUNT(*) AS n FROM user_recovery_codes WHERE user_id = ?', [mem.insertId])).n, 0);
  assert.equal((await m.get('/seo/dashboard')).statusCode, 302, 'the member is signed out');
  const again = createBrowser(app);
  assert.equal((await again.post('/login', { email: 'm@example.com', password: PW })).statusCode, 302, 'password alone signs in after the reset');
});
