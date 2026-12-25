// test/ios.apns-config.test.js — APNs key + Team ID stored sealed (no env var), operator-only form, universal-link file.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const cfg = await import('../src/integrations/apns-config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); cfg.resetApnsConfigCache(); });

const p8 = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
async function owner(plan) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `${plan}@example.com`, password: 'longenough123', workspaceName: `WS ${plan}`, plan });
  return createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
}
const save = (b, body) => b.request({ method: 'POST', url: '/account/devices/apns', payload: body, headers: { accept: 'application/json' } });

test('only the internal workspace owner may save; others get 403 and nothing is stored', async () => {
  const free = await owner('free');
  assert.equal((await save(free, { team_id: 'ABCDE12345', key_id: 'KEY1234567', p8: p8() })).statusCode, 403);
  assert.equal(await one('SELECT id FROM apns_config'), null);
});

test('validation: 10-char IDs, a P-256 .p8; the key is sealed, never stored or shown in plain text', async () => {
  const op = await owner('internal');
  assert.equal((await save(op, { team_id: 'short', key_id: 'KEY1234567', p8: p8() })).statusCode, 400);
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  assert.equal((await save(op, { team_id: 'ABCDE12345', key_id: 'KEY1234567', p8: rsa })).statusCode, 400);
  const key = p8();
  assert.equal((await save(op, { team_id: 'abcde12345', key_id: 'key1234567', p8: key })).statusCode, 200);
  const row = await one('SELECT team_id, key_id, bundle_id, key_sealed FROM apns_config WHERE id = 1');
  assert.equal(row.team_id, 'ABCDE12345'); assert.equal(row.bundle_id, 'pro.centraltree.rankhub');
  assert.ok(!row.key_sealed.includes('PRIVATE KEY'));
  const got = await cfg.getApnsConfig();
  assert.equal(got.privateKeyPem.trim(), crypto.createPrivateKey(key).export({ type: 'pkcs8', format: 'pem' }).toString().trim());
  const page = await op.request({ url: '/account/devices' });
  assert.ok(!page.body.includes('PRIVATE KEY'));
  assert.match(page.body, /ABCDE12345/);
  // Saving IDs again without a new p8 keeps the stored key.
  assert.equal((await save(op, { team_id: 'ABCDE12345', key_id: 'KEY7654321', p8: '' })).statusCode, 200);
  cfg.resetApnsConfigCache();
  assert.equal((await cfg.getApnsConfig()).keyId, 'KEY7654321');
});

test('apple-app-site-association: 404 before a Team ID, then JSON with appIDs and the Field paths, no redirect', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/.well-known/apple-app-site-association' })).statusCode, 404);
  const op = await owner('internal');
  await save(op, { team_id: 'ABCDE12345', key_id: 'KEY1234567', p8: '' });
  const r = await app.inject({ method: 'GET', url: '/.well-known/apple-app-site-association' });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /^application\/json/);
  const body = JSON.parse(r.body);
  assert.deepEqual(body.applinks.details[0].appIDs, ['ABCDE12345.pro.centraltree.rankhub']);
  assert.deepEqual(body.applinks.details[0].components.map((c) => c['/']), ['/field/*', '/crm/notifications/*']);
  assert.equal(await cfg.getApnsConfig(), null, 'no key yet: no push config');
});
