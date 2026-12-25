import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb } from './helpers.js';

test('static: /static/app.css is served with its body, not an empty 200', async () => {
  await ensureTestDb();
  const { buildApp } = await import('../src/app.js');
  const app = await buildApp({ logger: false });
  const r = await app.inject({ method: 'GET', url: '/static/app.css' });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['content-type']), /text\/css/);
  assert.ok(r.body.length > 1000, `css body length ${r.body.length}`);
  await app.close();
});

after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });
