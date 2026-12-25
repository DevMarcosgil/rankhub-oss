// W10.4 key rules and flags. The idle rule (src/api/keys.js idleKeyClause) starts at RANKHUB_KEY_IDLE_SINCE and is read-only;
// it applies to every place a key is accepted (the bearer lookup, the internal session in src/auth.js, the upload link in
// src/field/plan-upload-link.js). Turning the flags off restores every key and leaves no route behind.
process.env.RANKHUB_KEY_IDLE_EXPIRY = '1';
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
process.env.RANKHUB_KEY_IDLE_SINCE = daysAgo(80); // today the feature has 10 days of the 90 left
process.env.RANKHUB_API_COUNTDOWN = '1';
process.env.RANKHUB_API_EMAIL_READ = '1';
process.env.RANKHUB_API_INBOUND_RECORD = '1';
process.env.RANKHUB_WEBHOOK_LOG_SEARCH = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits, createKey, listKeys, idleKeyClause } = await import('../src/api/keys.js');
const { currentUser, internalHeaders } = await import('../src/auth.js');
const { resolveUploadClaims } = await import('../src/field/plan-upload-link.js');

let app;
before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { if (!ok) return; await resetTables(); resetRateLimits(); process.env.RANKHUB_KEY_IDLE_EXPIRY = '1'; process.env.RANKHUB_KEY_IDLE_SINCE = daysAgo(80); });

async function account(email) {
  const browser = createBrowser(app);
  await browser.post('/signup', { email, password: 'longenough123', name: email.split('@')[0], workspace: `${email} co` });
  await browser.post('/projects/new', { domain: `${email.split('@')[0]}.example.com`, name: 'Main', location_code: '2840' });
  const user = await one('SELECT * FROM users WHERE email = ?', [email]);
  const project = await one('SELECT * FROM projects WHERE workspace_id = ?', [user.workspace_id]);
  return { user, project, wid: user.workspace_id };
}
// A key created a year ago and never used, owned by the account's owner.
async function oldKey(acc, name = 'old') {
  const k = await createKey({ workspaceId: acc.wid, userId: acc.user.id, name, scopes: ['read'] });
  await q('UPDATE api_keys SET created_at = DATE_SUB(NOW(), INTERVAL 365 DAY) WHERE id = ?', [k.id]);
  return k;
}
const bearer = (raw) => ({ authorization: `Bearer ${raw}` });

test('idle rule: a key idle for a year still works on the day the feature is enabled', skip, async () => {
  const acc = await account('w104k1@example.com');
  const k = await oldKey(acc);
  const r = await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(k.raw) });
  assert.equal(r.statusCode, 200, r.body);
});
test('idle rule: the key stops 90 days after the since date, and a use before then keeps it', skip, async () => {
  const acc = await account('w104k2@example.com');
  const k = await oldKey(acc);
  process.env.RANKHUB_KEY_IDLE_SINCE = daysAgo(100); // 100 days past the start: the 90-day window is over
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(k.raw) })).statusCode, 401, 'idle past 90 days');
  const used = await oldKey(acc, 'used');
  await q('UPDATE api_keys SET last_used_at = NOW() WHERE id = ?', [used.id]);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(used.raw) })).statusCode, 200, 'used today');
});
test('idle rule is read-only: listing keys writes nothing, shows idle_blocked, and turning the flag off restores the key at once', skip, async () => {
  const acc = await account('w104k3@example.com');
  const k = await oldKey(acc);
  process.env.RANKHUB_KEY_IDLE_SINCE = daysAgo(100);
  const before = await one('SELECT expires_at, revoked_at, last_used_at FROM api_keys WHERE id = ?', [k.id]);
  const rows = await listKeys(acc.wid);
  assert.equal(rows.find((r) => r.id === k.id).idle_blocked, true, 'shown as idle, not accepted');
  const after = await one('SELECT expires_at, revoked_at, last_used_at FROM api_keys WHERE id = ?', [k.id]);
  assert.deepEqual(after, before, 'the table is unchanged by the list');
  assert.equal(after.expires_at, null, 'expires_at is never written');
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(k.raw) })).statusCode, 401);
  process.env.RANKHUB_KEY_IDLE_EXPIRY = '0';
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(k.raw) })).statusCode, 200, 'flag off: accepted again at once');
  assert.equal((await listKeys(acc.wid)).find((r) => r.id === k.id).idle_blocked, false);
});
test('idle rule needs a since date: the flag on without one stays off', skip, async () => {
  const acc = await account('w104k4@example.com');
  const k = await oldKey(acc);
  delete process.env.RANKHUB_KEY_IDLE_SINCE;
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(k.raw) })).statusCode, 200, 'no date: the feature is off');
});
test('idle rule applies to the internal session path (src/auth.js)', skip, async () => {
  const acc = await account('w104k5@example.com');
  const fresh = await oldKey(acc, 'fresh');
  await q('UPDATE api_keys SET last_used_at = NOW() WHERE id = ?', [fresh.id]);
  const idle = await oldKey(acc, 'idle');
  process.env.RANKHUB_KEY_IDLE_SINCE = daysAgo(100);
  const user = await one('SELECT * FROM users WHERE id = ?', [acc.user.id]);
  const sessionFor = (kid) => currentUser({ headers: internalHeaders({ user, workspace: { id: acc.wid }, apiKey: { id: kid } }), url: '/api/v1/me' });
  assert.ok(await sessionFor(fresh.id), 'a used key is accepted through the session path');
  assert.equal(await sessionFor(idle.id), null, 'an idle key is refused through the session path');
});
test('idle rule applies to the upload link (src/field/plan-upload-link.js)', skip, async () => {
  const acc = await account('w104k6@example.com');
  const fresh = await oldKey(acc, 'fresh');
  await q('UPDATE api_keys SET last_used_at = NOW() WHERE id = ?', [fresh.id]);
  const idle = await oldKey(acc, 'idle');
  process.env.RANKHUB_KEY_IDLE_SINCE = daysAgo(100);
  const claims = (kid) => ({ kid: String(kid), u: acc.user.id, w: acc.wid, sv: Number(acc.user.session_version || 0), j: 1, pr: acc.project.id });
  assert.notEqual((await resolveUploadClaims(claims(fresh.id))).error, 'invalid_token', 'a used key keeps its link alive');
  assert.equal((await resolveUploadClaims(claims(idle.id))).error, 'invalid_token', 'an idle key kills its link');
});
test('turning every flag off after use leaves no behaviour behind: routes gone, keys accepted, lists unchanged', skip, async () => {
  const acc = await account('w104k7@example.com');
  const k = await oldKey(acc);
  process.env.RANKHUB_KEY_IDLE_SINCE = daysAgo(100);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(k.raw) })).statusCode, 401, 'blocked while on');
  // switch everything off, then build the app again (routes are registered at startup)
  for (const v of ['RANKHUB_API_COUNTDOWN', 'RANKHUB_API_EMAIL_READ', 'RANKHUB_API_INBOUND_RECORD', 'RANKHUB_WEBHOOK_LOG_SEARCH', 'RANKHUB_KEY_IDLE_EXPIRY', 'RANKHUB_KEY_IDLE_SINCE']) delete process.env[v];
  assert.deepEqual(idleKeyClause(), { sql: '', args: [] }, 'the shared key condition is empty with the flag off: the lookup SQL is the original');
  const off = await buildApp({ logger: false });
  const w = await createKey({ workspaceId: acc.wid, userId: acc.user.id, name: 'write', scopes: ['read', 'write'] });
  try {
    const unknown = await off.inject({ method: 'GET', url: '/api/v1/no-such-thing', headers: bearer(w.raw) });
    for (const [method, url, payload] of [
      ['GET', '/api/v1/countdown-timers'],
      ['GET', '/api/v1/email/campaigns'],
      ['POST', '/api/v1/conversations/inbound-messages', { contact_id: 1, channel: 'sms', body: 'x' }],
      ['GET', '/api/v1/webhooks/deliveries'],
    ]) {
      const r = await off.inject({ method, url, headers: bearer(w.raw), ...(payload ? { payload } : {}) });
      assert.equal(r.statusCode, 404, `${method} ${url}`);
      assert.equal(r.json().error, unknown.json().error, `${method} ${url}: same answer as an unknown route`);
    }
    assert.equal((await off.inject({ method: 'GET', url: '/api/v1/me', headers: bearer(k.raw) })).statusCode, 200, 'the key is accepted again');
  } finally { await off.close(); }
  assert.equal((await listKeys(acc.wid)).find((r) => r.id === k.id).idle_blocked, false, 'the list shows no idle key');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_countdown_timers')).n), 0, 'nothing was written by the feature');
});
