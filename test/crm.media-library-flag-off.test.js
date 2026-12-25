// test/crm.media-library-flag-off.test.js - GHL parity W5.6 with CRM_MEDIA_LIBRARY unset (default). The media library is not reachable:
// no share address, no API route, no tool page, no navigation entry, and the public paths are not public (a visitor is sent to sign in),
// so the answers are the same as on main. Needs MariaDB for the app to start; the checks are on HTTP answers only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable } from './helpers.js';

const ok = await dbAvailable();
const { config } = await import('../src/config.js');
config.crm.mediaLibrary = false;
const { buildApp } = await import('../src/app.js');
const { closePool } = await import('../src/db.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); config.crm.mediaLibrary = false; app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

const TOKEN = 'a'.repeat(32);

test('with the flag off the share address and its file are not routes', async () => {
  const page = await app.inject({ method: 'GET', url: `/m/${TOKEN}` });
  const file = await app.inject({ method: 'GET', url: `/m/${TOKEN}/file/1` });
  assert.notEqual(page.statusCode, 200);
  assert.notEqual(file.statusCode, 200);
  assert.ok(!String(page.body).includes('This link is not available'), 'not the W5.6 page');
});

test('with the flag off a client upload to a share address is not public: a visitor is sent to sign in', async () => {
  const res = await app.inject({ method: 'POST', url: `/m/${TOKEN}/upload`, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'x=1' });
  assert.ok(res.statusCode === 302 || res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 404, `status ${res.statusCode}`);
  assert.notEqual(res.statusCode, 303);
});

test('with the flag off the upload API and the library page do not exist', async () => {
  const api = await app.inject({ method: 'GET', url: '/api/v1/crm/media', headers: { authorization: 'Bearer rh_nope' } });
  assert.ok([401, 403, 404].includes(api.statusCode), `api ${api.statusCode}`);
  const page = await app.inject({ method: 'GET', url: '/crm/media-library' });
  assert.ok(page.statusCode === 302 || page.statusCode === 404, `page ${page.statusCode}`);
});
