// test/field.camera.test.js — camera page markup, bottom nav scoping, PWA files (same harness as field.store.test.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  return { b: createBrowser(app, { cookie }), projectId: p.insertId, scope: { workspaceId, projectId: p.insertId, userId } };
}

test('camera page renders the viewfinder, settings, stage chips, job picker and the phone bottom nav', async () => {
  const t = await tenant('cam-a@example.com');
  await field.createJobTx(t.scope, { customer_name: 'Pat Moore', address: '5 Elm St' });
  const r = await t.b.get(`/field/camera?project=${t.projectId}`);
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const html = r.body;
  assert.match(html, /<video class="cam-video" data-cam="video"/);
  assert.match(html, /data-cam="shutter"/);
  for (const q of ['normal', 'high', 'superfine', 'ultra']) assert.match(html, new RegExp(`data-cam="quality" value="${q}"`));
  for (const a of ['4:3', '16:9']) assert.match(html, new RegExp(`data-cam="aspect" value="${a}"`));
  for (const k of ['stamp', 'edit', 'open', 'save']) assert.match(html, new RegExp(`data-cam="opt-${k}"`));
  for (const s of ['before', 'during', 'after', 'damage', 'materials', 'other']) assert.match(html, new RegExp(`data-cam="stage" value="${s}"`));
  assert.match(html, /data-cam="quick-caption"/);
  assert.match(html, /data-cam="file" multiple accept="image\/\*,video\/\*"/);
  assert.match(html, /data-cam="queue-retry"/);
  assert.match(html, /<option value="">Needs job<\/option>/);
  assert.match(html, /Pat Moore/, 'jobs reach the picker JSON');
  // r9 mobile: the phone tabs are Board, Camera, Jobs, Time + More; Photos and Feed live in the More sheet.
  assert.match(html, /<nav class="m-tabs" data-app-tabs="field"/);
  for (const href of ['/field/board\\?project=', '/field/camera\\?project=', '/field/board\\?view=list&amp;project=', '/field/timesheets\\?project=']) assert.match(html, new RegExp(`class="m-tabs"[\\s\\S]*?<a href="${href}`));
  for (const href of ['/field/photos', '/field/feed']) assert.match(html, new RegExp(`class="m-sheet"[\\s\\S]*href="${href}`));
  assert.match(html, /rel="manifest" href="\/static\/manifest\.webmanifest\?v=[^"]+"/);
  assert.match(html, /\/static\/sw-register\.js/);
  assert.match(html, /<body[^>]*data-app="field"/);
});

test('?job_id preselects and ?checklist_item_id is carried; junk is dropped', async () => {
  const t = await tenant('cam-c@example.com');
  const html = (await t.b.get(`/field/camera?project=${t.projectId}&job_id=7&checklist_item_id=42`)).body;
  assert.match(html, /data-preselect-job="7" data-checklist-item="42"/);
  assert.match(html, /data-cam="for-item-clear"/);
  const bad = (await t.b.get(`/field/camera?project=${t.projectId}&job_id=x%22%3E&checklist_item_id=1;drop`)).body;
  assert.match(bad, /data-preselect-job="" data-checklist-item=""/);
});

test('the bottom nav and PWA tags are absent outside the field app (MUST NOT leak into seo)', async () => {
  const t = await tenant('cam-b@example.com');
  const r = await t.b.get(`/seo/dashboard?project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.ok(!/data-app-tabs="field"/.test(r.body), 'no field tabs on seo (r9 mobile: seo has its own)');
  assert.ok(!/href="\/field\//.test(r.body.split('class="m-tabs"')[1] || ''), 'the seo phone nav carries no field links');
  assert.ok(!/manifest\.webmanifest/.test(r.body));
  assert.ok(!/sw-register/.test(r.body));
});

test('manifest and service worker are served with the right types; the worker may control /field/', async () => {
  const m = await app.inject({ method: 'GET', url: '/static/manifest.webmanifest' });
  assert.equal(m.statusCode, 200);
  assert.match(String(m.headers['content-type']), /manifest\+json|application\/json/);
  const man = JSON.parse(m.body);
  // Android (2026-11-23): installed from Chrome, the app opens on the Field home like the iPhone app (src/native.js
  // NATIVE_HOME) and keeps CRM and SEO pages inside its window (scope /). The id stays the old start_url, so a phone
  // that installed the Field camera app before keeps the same app.
  assert.equal(man.start_url, '/field/board');
  assert.equal(man.id, '/field/camera');
  assert.equal(man.scope, '/');
  assert.equal(man.name, 'RankHub');
  assert.equal(man.display, 'standalone');
  assert.ok(man.icons.some(i => i.src === '/static/favicon.svg' && i.type === 'image/svg+xml'));
  // Chrome's install rule asks for a 192 px and a 512 px icon: real PNGs of those sizes, not only the SVG.
  for (const size of [192, 512]) {
    const icon = man.icons.find(i => i.type === 'image/png' && i.sizes === `${size}x${size}`);
    assert.ok(icon, `a ${size} px PNG icon`);
    const png = await app.inject({ method: 'GET', url: icon.src });
    assert.equal(png.statusCode, 200);
    assert.match(String(png.headers['content-type']), /^image\/png/);
    const bytes = png.rawPayload;
    assert.equal(bytes.toString('ascii', 1, 4), 'PNG');
    assert.equal(bytes.readUInt32BE(16), size, `${icon.src} is ${size} px wide`);
    assert.equal(bytes.readUInt32BE(20), size, `${icon.src} is ${size} px high`);
  }
  const sw = await app.inject({ method: 'GET', url: '/static/sw.js' });
  assert.equal(sw.statusCode, 200);
  assert.match(String(sw.headers['content-type']), /javascript/);
  assert.equal(sw.headers['service-worker-allowed'], '/field/');
  assert.match(sw.body, /addEventListener\('sync'/);
  for (const f of ['camera.js', 'camera-core.js', 'sw-register.js']) assert.equal((await app.inject({ method: 'GET', url: `/static/${f}` })).statusCode, 200);
});

test('sw.js uploads the queue itself on sync and caches the camera page', async () => {
  const sw = (await app.inject({ method: 'GET', url: '/static/sw.js' })).body;
  assert.match(sw, /importScripts\(vurl\('\/static\/camera-core\.js'\)\)/);
  assert.match(sw, /function flushQueue/);
  assert.match(sw, /\/api\/v1\/field\/photos\/upload/);
  assert.match(sw, /req\.mode === 'navigate'/);
});
