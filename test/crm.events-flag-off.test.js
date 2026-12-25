// test/crm.events-flag-off.test.js — GHL parity D-A5-103 with CRM_EVENTS OFF (the default): the public event paths are not public and
// the sign-up POST is not CSRF-exempt, exactly as on main. Needs MariaDB (for the "nothing was stored" check):
// TEST_DATABASE_URL=.../rankhub_test_x node --test test/crm.events-flag-off.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.events = false; app = await buildApp({ logger: false }); });
after(async () => { config.crm.events = false; await app?.close(); await closePool(); });
beforeEach(resetTables);

const TOKEN = 'a'.repeat(32);

test('flag off: the event page is not a public path (an anonymous visitor is sent to sign in, as for any private page)', async () => {
  const r = await app.inject({ method: 'GET', url: `/ev/${TOKEN}` });
  assert.equal(r.statusCode, 302, r.body.slice(0, 120));
  assert.match(r.headers.location, /^\/login\?next=/);
});

test('flag off: the sign-up POST is not exempt: an anonymous POST is refused and stores nothing', async () => {
  const r = await app.inject({ method: 'POST', url: `/ev/${TOKEN}/register`, payload: { name: 'Anon', email: 'anon@example.com', attendees: '1' } });
  // Refused before any handler: the sign-in redirect for an anonymous request (302), or the CSRF check (403) for a browser form.
  assert.ok([302, 403].includes(r.statusCode), r.body.slice(0, 160));
  if (r.statusCode === 302) assert.match(r.headers.location, /^\/login\?next=/);
  else assert.equal(JSON.parse(r.body).error, 'csrf_invalid');
  assert.equal(Number((await q('SELECT COUNT(*) n FROM crm_event_registrations'))[0].n), 0);
  assert.equal(Number((await q("SELECT COUNT(*) n FROM crm_contacts WHERE email='anon@example.com'"))[0].n), 0);
});
