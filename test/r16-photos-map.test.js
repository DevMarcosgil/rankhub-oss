// test/r16-photos-map.test.js — CompanyCam completion (2026-11-29): Map This Photo. The register's
// partial said GPS is stored on every photo and a job-level map exists, but the photo detail page
// had no per-photo map view or link. This pins the detail page: a photo with GPS renders the
// Location panel (coordinates, the map data blob public/field-photo-map.js draws from, and the
// Google Maps links); a photo without GPS renders none of it.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex');
async function tenant(email = 'map@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'brand.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { scope, b, pid: p.insertId };
}

test('photo page: a photo with GPS shows the Location panel, its coordinates and map links', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Map Molly', address: '1 Pin Way' });
  const ph = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), thumb: JPEG, job_id: job.id, stage: 'before', caption: 'Ridge', lat: 38.0406, lng: -84.5037, gps_accuracy_m: 12.4 });
  const r = await t.b.get(`/field/photo?project=${t.pid}&id=${ph.id}`);
  assert.equal(r.statusCode, 200);
  assert.ok(r.body.includes('data-pd-map-panel'), 'map panel renders');
  assert.ok(r.body.includes('id="photo-map-data"'), 'map data blob renders');
  assert.ok(r.body.includes('38.0406') && r.body.includes('-84.5037'), 'coordinates shown');
  assert.ok(r.body.includes('https://www.google.com/maps?q=38.0406,-84.5037'), 'Google Maps link');
  assert.ok(r.body.includes('GPS accuracy ±12 m'), 'accuracy shown');
  assert.ok(r.body.includes('field-photo-map.js'), 'map script loaded');
});

test('photo page: a photo without GPS shows no Location panel', async () => {
  const t = await tenant('nomap@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'No Gps Ned', address: '2 Blank Rd' });
  const ph = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), thumb: JPEG, job_id: job.id, stage: 'before', caption: 'Wall' });
  const r = await t.b.get(`/field/photo?project=${t.pid}&id=${ph.id}`);
  assert.equal(r.statusCode, 200);
  assert.ok(!r.body.includes('data-pd-map-panel'), 'no map panel without GPS');
  assert.ok(!r.body.includes('id="photo-map-data"'), 'no map data without GPS');
});
