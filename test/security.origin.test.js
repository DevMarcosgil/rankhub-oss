import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb } from './helpers.js';

const cookieOf = (r) => [].concat(r.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

test('origin: a same-site form POST with Origin null passes; a foreign Origin is refused', async () => {
  await ensureTestDb();
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  const page = await app.inject({ method: 'GET', url: '/login' });
  assert.equal(page.headers['referrer-policy'], 'same-origin');
  const token = page.body.match(/name="_csrf" value="([^"]+)"/)[1];
  const cookie = cookieOf(page);
  const post = (origin) => app.inject({ method: 'POST', url: '/login', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, payload: `_csrf=${encodeURIComponent(token)}&email=nobody%40example.com&password=wrong-password` });
  const ok = await post('null');
  assert.notEqual(ok.statusCode, 403, ok.body.slice(0, 120));
  const bad = await post('https://evil.example');
  assert.equal(bad.statusCode, 403);
  assert.match(bad.body, /origin_invalid/);
  await app.close();
});

after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });
