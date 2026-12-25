// r11 platform track, app-level fixes: BUG-064 (format=html is the print view), BUG-070 (playbook tool_count from the
// catalog; 'collecting' documented), BUG-071 (public /status shows no app menus), BUG-072 (root manifest media type).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { allTools } = await import('../src/ia.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup(email = 'owner@example.com') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'Owner', workspace: 'Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"'); // the playbook is internal-only
  return cookie;
}

test('BUG-072: GET /manifest.webmanifest is the manifest with application/manifest+json; the /static copy too', async () => {
  let res = await app.inject({ method: 'GET', url: '/manifest.webmanifest' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /^application\/manifest\+json/);
  assert.ok(JSON.parse(res.body).name, 'a JSON manifest');
  res = await app.inject({ method: 'GET', url: '/static/manifest.webmanifest' });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /^application\/manifest\+json/);
});

test('BUG-071: logged-out /status shows the status, no API menu, crumbs or app links', async () => {
  const res = await app.inject({ method: 'GET', url: '/status' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<h1>Status<\/h1>/);
  assert.doesNotMatch(res.body, /api-keys|RANKHUB_API_KEY|\/api\/v1\/tools/, 'no API menu');
  assert.doesNotMatch(res.body, /class="crumbs"|Export to PDF|How to use/);
});

test('BUG-070: /api/playbook tool_count is the live catalog size; json states document collecting', async () => {
  const cookie = await signup();
  const res = await app.inject({ method: 'GET', url: '/api/playbook', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  const pb = res.json();
  assert.equal(pb.tool_count, allTools().length);
  assert.match(pb.json_states.collecting, /queued job/);
  for (const s of ['ok', 'empty', 'needs', 'error', 'collecting', 'spend_gate']) assert.ok(pb.json_states[s], s);
});

test('BUG-064: format=html gives the printable HTML view, never CSV (tools and report export)', async () => {
  const cookie = await signup();
  let res = await app.inject({ method: 'GET', url: '/apps/playbook?format=html', headers: { cookie } });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /text\/html/);
  assert.match(res.body, /<html/i);
  const ws = await one('SELECT id FROM workspaces ORDER BY id DESC LIMIT 1');
  const r = await q('INSERT INTO reports (workspace_id, name, widgets, share_token_hash, share_token_hint) VALUES (?, "R", "[]", ?, ?)', [ws.id, 'b'.repeat(64), 'bbbbbb']);
  res = await app.inject({ method: 'GET', url: `/reports/export/${r.insertId}?format=html`, headers: { cookie } });
  assert.notEqual(res.headers['content-type'] || '', 'text/csv; charset=utf-8');
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /format=pdf/);
  res = await app.inject({ method: 'GET', url: res.headers.location, headers: { cookie } });
  // S4: format=pdf is a server-made PDF of the report; the share token never leaves in a redirect.
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /application\/pdf/);
  assert.equal(res.headers.location, undefined);
  // csv still means CSV
  res = await app.inject({ method: 'GET', url: `/reports/export/${r.insertId}`, headers: { cookie } });
  assert.match(res.headers['content-type'], /text\/csv/);
});
