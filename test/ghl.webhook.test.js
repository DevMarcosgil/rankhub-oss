import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.GHL_WEBHOOK_SECRET = 'whsec-test';
process.env.GHL_PIT = 'pit-test';
process.env.GHL_LOCATION_ID = 'loc-test';
process.env.SMTP_HOST = '';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const ghl = await import('../src/integrations/ghl.js');

let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  // routes/extra.js is registered by buildApp() since the phase-E merge
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

test('webhook: wrong secret -> 403; right secret provisions and records billing without logging a magic link', async () => {
  let res = await app.inject({ method: 'POST', url: '/api/ghl/webhook', headers: { 'x-rankhub-secret': 'nope' }, payload: { email: 'buyer@example.com', plan: 'pro', action: 'provision' } });
  assert.equal(res.statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM workspaces')).n), 0);

  // GHL calls are mocked at the fetch layer; the route uses the module's default fetch, so stub globalThis.fetch.
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, opts });
    assert.match(opts.headers['User-Agent'], /Mozilla/, 'browser UA on every GHL call');
    if (url.endsWith('/contacts/upsert')) return { ok: true, status: 200, json: async () => ({ contact: { id: 'c1' } }) };
    if (/\/contacts\/c1\/tags$/.test(url)) return { ok: true, status: 200, json: async () => ({ tags: [] }) };
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    res = await app.inject({ method: 'POST', url: '/api/ghl/webhook', headers: { 'x-rankhub-secret': 'whsec-test' }, payload: { email: 'Buyer@Example.com', plan: 'pro', action: 'provision', name: 'Pat Buyer', eventId: 'evt-1', customerId: 'c1', subscriptionId: 'sub-1', occurredAt: '2026-09-01T00:00:00.000Z' } });
  } finally { globalThis.fetch = realFetch; }
  assert.equal(res.statusCode, 200, res.body);
  const j = res.json();
  assert.equal(j.ok, true);
  assert.equal(j.created, true);
  assert.equal(j.plan, 'pro');
  assert.equal(j.magicLink, 'email_not_configured');
  const ws = await one('SELECT * FROM workspaces');
  assert.equal(ws.plan, 'pro');
  const user = await one('SELECT * FROM users');
  assert.equal(user.email, 'buyer@example.com');
  assert.equal(user.role, 'owner');
  const upsert = calls.find((c) => c.url.endsWith('/contacts/upsert'));
  assert.deepEqual(JSON.parse(upsert.opts.body).tags, ['rankhub-plan-pro']);
  const del = calls.find((c) => c.opts.method === 'DELETE');
  assert.ok(del && JSON.parse(del.opts.body).tags.includes('rankhub-plan-free'));
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM login_tokens WHERE user_id = ?', [user.id])).n), 0);

  // cancel -> plan free (no new user)
  globalThis.fetch = async (url, opts) => ({ ok: true, status: 200, json: async () => ({ contact: { id: 'c1' } }) });
  try {
    res = await app.inject({ method: 'POST', url: '/api/ghl/webhook', headers: { 'x-rankhub-secret': 'whsec-test' }, payload: { email: 'buyer@example.com', action: 'cancel', eventId: 'evt-2', customerId: 'c1', subscriptionId: 'sub-1', occurredAt: '2026-09-02T00:00:00.000Z' } });
  } finally { globalThis.fetch = realFetch; }
  assert.equal(res.json().plan, 'free');
  assert.equal((await one('SELECT plan FROM workspaces')).plan, 'free');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM users')).n), 1);

  // bad payload
  res = await app.inject({ method: 'POST', url: '/api/ghl/webhook', headers: { 'x-rankhub-secret': 'whsec-test' }, payload: { plan: 'pro' } });
  assert.equal(res.statusCode, 400);
});

test('magic link: consume once, sets the session, second use is 410', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-2", "pro")');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, role) VALUES (?, "m@example.com", "x", "owner")', [ws.insertId]);
  const link = await ghl.createMagicLink(u.insertId);
  assert.match(link.url, /\/auth\/magic\//);
  const token = link.url.split('/auth/magic/')[1];
  let res = await app.inject({ method: 'GET', url: `/auth/magic/${token}` });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/seo/dashboard');
  const cookie = cookieFrom(res);
  assert.match(cookie, /rh_session=/);
  const dash = await app.inject({ method: 'GET', url: '/seo/dashboard', headers: { cookie } });
  assert.equal(dash.statusCode, 200);
  res = await app.inject({ method: 'GET', url: `/auth/magic/${token}` });
  assert.equal(res.statusCode, 410);
  // expired token fixture must fail
  await q('UPDATE login_tokens SET used_at = NULL, expires_at = NOW() - INTERVAL 1 DAY');
  res = await app.inject({ method: 'GET', url: `/auth/magic/${token}` });
  assert.equal(res.statusCode, 410);
});

test('upsertContact keeps the phase-A contract and adds the browser UA', async () => {
  let seen;
  const r = await ghl.upsertContact({ email: 'a@b.com', name: 'Ann Lee', tags: ['rankhub-signup'], http: async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ contact: { id: 'z' } }) }; } });
  assert.equal(r.contact.id, 'z');
  assert.equal(seen.opts.headers.Version, '2021-07-28');
  assert.match(seen.opts.headers['User-Agent'], /Chrome/);
  const body = JSON.parse(seen.opts.body);
  assert.equal(body.firstName, 'Ann');
  assert.equal(body.lastName, 'Lee');
  assert.equal(body.locationId, 'loc-test');
});
