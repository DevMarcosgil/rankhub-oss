// W10.4 with every flag OFF (the default): none of the new routes exists, and the key lookup is the same as before, so a key
// unused for 90 days still works. The same behaviour is what a production deploy without the flags gets.
delete process.env.RANKHUB_API_COUNTDOWN;
delete process.env.RANKHUB_API_EMAIL_READ;
delete process.env.RANKHUB_API_INBOUND_RECORD;
delete process.env.RANKHUB_WEBHOOK_LOG_SEARCH;
delete process.env.RANKHUB_KEY_IDLE_EXPIRY;
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const skip = ok ? {} : { skip: 'test database unavailable' };
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { resetRateLimits, createKey } = await import('../src/api/keys.js');

let app;
before(async () => { if (!ok) return; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { if (!ok) return; await resetTables(); resetRateLimits(); });

test('flags off: the W10.4 routes are not registered and answer 404 with the same body as any unknown route', skip, async () => {
  const browser = createBrowser(app);
  await browser.post('/signup', { email: 'w104off1@example.com', password: 'longenough123', name: 'off', workspace: 'off co' });
  await browser.post('/projects/new', { domain: 'off.example.com', name: 'Main', location_code: '2840' });
  const mint = await browser.post('/settings/api-keys', { name: 'agent', scopes: ['read', 'run', 'write', 'publish'], expires_days: '90' });
  const key = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const H = { authorization: `Bearer ${key}` };
  const unknown = await app.inject({ method: 'GET', url: '/api/v1/no-such-thing', headers: H });
  for (const [method, url, payload] of [
    ['GET', '/api/v1/countdown-timers'],
    ['POST', '/api/v1/countdown-timers', { name: 'x', kind: 'fixed', ends_at: '2099-01-01T00:00' }],
    ['GET', '/api/v1/email/campaigns'],
    ['GET', '/api/v1/email/templates'],
    ['POST', '/api/v1/conversations/inbound-messages', { contact_id: 1, channel: 'sms', body: 'x' }],
    ['GET', '/api/v1/webhooks/deliveries'],
  ]) {
    const r = await app.inject({ method, url, headers: H, ...(payload ? { payload } : {}) });
    assert.equal(r.statusCode, 404, `${method} ${url}: ${r.body}`);
    assert.equal(r.json().error, unknown.json().error, `${method} ${url}: same answer as an unknown route`);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_messages')).n), 0, 'nothing was written');
});

test('flags off: a key unused for 100 days still works, as before', skip, async () => {
  const browser = createBrowser(app);
  await browser.post('/signup', { email: 'w104off2@example.com', password: 'longenough123', name: 'off2', workspace: 'off2 co' });
  const user = await one('SELECT * FROM users WHERE email = ?', ['w104off2@example.com']);
  const k = await createKey({ workspaceId: user.workspace_id, userId: user.id, name: 'old', scopes: ['read'] });
  await q('UPDATE api_keys SET created_at = DATE_SUB(NOW(), INTERVAL 100 DAY) WHERE id = ?', [k.id]);
  const r = await app.inject({ method: 'GET', url: '/api/v1/me', headers: { authorization: `Bearer ${k.raw}` } });
  assert.equal(r.statusCode, 200, r.body);
  const { listKeys } = await import('../src/api/keys.js');
  assert.equal((await listKeys(user.workspace_id)).find((x) => x.id === k.id).expires_at, null, 'nothing is stamped when the flag is off');
});
