// test/pm-photos.app.test.js — Listing photos (2026-11-01) through the whole app: needs the MySQL test database (CLAUDE.md
// "Working loop"). The owner of the internal workspace sees the screen ("not connected yet" with no LUX_* settings, the
// listings from a fake lux-photo API with them); a member, an admin-less session and a customer workspace are refused on the
// page and on the byte routes; the upload needs the CSRF header like every other write. Fake names and addresses only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const ent = await import('../src/entitlements.js');
const { config } = await import('../src/config.js');

const TOKEN = 'fixture-admin-token-0123456789';
let app; let fake; let base;
before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
  fake = http.createServer((req, res) => {
    const send = (s, b, h = {}) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(JSON.stringify(b)); res.writeHead(s, { 'Content-Type': 'application/json', ...h }); res.end(buf); };
    req.resume();
    req.on('end', () => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { detail: 'admin token required' });
      if (req.url === '/api/listings') return send(200, [{ id: 'aaa111bbb222', address: '1 Test Way', look: 'natural', disclose: true, photo_count: 0, created_at: '2026-11-01T12:00:00+00:00' }]);
      if (req.url === '/api/photos/ppp111/versions/vvv111/web') return send(200, Buffer.from('webp-bytes'), { 'Content-Type': 'image/webp' });
      return send(404, { detail: 'not found' });
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fake.address().port}`;
});
after(async () => { await app?.close(); await closePool(); await new Promise((r) => fake?.close(r)); });
beforeEach(async () => { await resetTables(); Object.assign(config.lux, { apiUrl: '', adminToken: '' }); });

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email, plan) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}`, plan });
  await ent.setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' });
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Realty', `realty-${email.split('@')[0]}.example`]);
  return { workspaceId, userId, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}-${t.workspaceId}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
  return createBrowser(app, { cookie: `rh_session=${session(r.insertId, t.workspaceId)}` });
}

test('owner of the internal workspace: "not connected yet" without settings, the listings with them; no key or address on the page', async () => {
  const t = await tenant('owner@example.com', 'internal');
  const off = await t.b.get('/pm/listing-photos');
  assert.equal(off.statusCode, 200);
  assert.match(off.body, /Photos is not connected yet/);
  Object.assign(config.lux, { apiUrl: base, adminToken: TOKEN });
  const on = await t.b.get('/pm/listing-photos');
  assert.equal(on.statusCode, 200);
  assert.match(on.body, /1 Test Way/);
  assert.ok(!on.body.includes(TOKEN) && !on.body.includes(base));
  const img = await t.b.get('/pm/listing-photos/file/ppp111/vvv111/web');
  assert.equal(img.statusCode, 200); assert.equal(img.headers['content-type'], 'image/webp'); assert.equal(img.body, 'webp-bytes');
});

test('a member, a viewer and a customer workspace owner are refused on the page and on the byte routes', async () => {
  Object.assign(config.lux, { apiUrl: base, adminToken: TOKEN });
  const t = await tenant('owner2@example.com', 'internal');
  for (const role of ['member', 'viewer']) {
    const b = await member(t, role);
    const page = await b.get('/pm/listing-photos');
    assert.equal(page.statusCode, 403, `${role} page`);
    assert.match(page.body, /owner and admins/);
    const bytes = await b.get('/pm/listing-photos/queue/aaa111bbb222');
    assert.equal(bytes.statusCode, 403, `${role} bytes`);
  }
  const admin = await member(t, 'admin');
  assert.equal((await admin.get('/pm/listing-photos')).statusCode, 200, 'an admin may');
  const c = await tenant('customer@example.com', 'pro');
  const cp = await c.b.get('/pm/listing-photos');
  assert.equal(cp.statusCode, 403); assert.match(cp.body, /owner workspace/);
  assert.equal((await c.b.get('/pm/listing-photos/file/ppp111/vvv111/web')).statusCode, 403);
});

test('upload without the CSRF header is refused before anything is streamed', async () => {
  Object.assign(config.lux, { apiUrl: base, adminToken: TOKEN });
  const t = await tenant('owner3@example.com', 'internal');
  const b = '----x';
  const res = await app.inject({ method: 'POST', url: '/pm/listing-photos/upload/aaa111bbb222', headers: { cookie: `rh_session=${session(t.userId, t.workspaceId)}`, 'content-type': `multipart/form-data; boundary=${b}` }, payload: `--${b}\r\nContent-Disposition: form-data; name="files"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\nx\r\n--${b}--\r\n` });
  assert.equal(res.statusCode, 403);
});
