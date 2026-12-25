// test/r11-photos.items.test.js — r11 photos track (2026-10-05), through the real app with signed-in browsers.
// One test (or more) per item: BUG-021 (no EXIF GPS in any derived image), BUG-022 (crew pairs), BUG-044 (sha256
// dedupe per job), BUG-047 (snippets on the photo page), BUG-050 (photo_ids without a job), BUG-055 (webhook
// delivery headers), BUG-026 (/r branding), BQ-13 (geofence radius + assigned-only job list), BQ-31 (photo map).
// Fixture names and places are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r11-photos-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const photos = await import('../src/field/photos.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

// ---------- fixtures ----------
const seg = (marker, payload) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
// Little-endian EXIF with Orientation and a GPS IFD whose bytes carry the marker GPSSECRET.
function exifGps() {
  const t = Buffer.alloc(80);
  t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4);
  t.writeUInt16LE(2, 8);
  t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(1, 18);
  t.writeUInt16LE(0x8825, 22); t.writeUInt16LE(4, 24); t.writeUInt32LE(1, 26); t.writeUInt32LE(38, 30);
  t.writeUInt32LE(0, 34);
  t.writeUInt16LE(1, 38); t.writeUInt16LE(0x0001, 40); t.writeUInt16LE(2, 42); t.writeUInt32LE(2, 44); t.write('N\0', 48, 'latin1');
  t.writeUInt32LE(0, 52);
  t.write('GPSSECRET37.7461', 56, 'latin1');
  return seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]));
}
const APP0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
const DQT = seg(0xdb, Buffer.alloc(65, 1));
const scan = (salt = 0) => Buffer.concat([seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, salt & 0xff, (salt >> 8) & 0xff, 0x56]), Buffer.from([0xff, 0xd9])]);
const gpsJpeg = (salt = 0) => Buffer.concat([Buffer.from([0xff, 0xd8]), APP0, exifGps(), DQT, scan(salt)]);
const cleanJpeg = (salt = 0) => Buffer.concat([Buffer.from([0xff, 0xd8]), APP0, DQT, scan(salt)]);
const hasGps = (buf) => Buffer.from(buf).includes('GPSSECRET') || Buffer.from(buf).includes(Buffer.from([0x88, 0x25]));

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const browser = (userId, workspaceId) => createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
// original defaults to fresh bytes each call (salted scan), so two uploads never share a sha unless a test says so.
let salt = 1;
function upload(u, pid, fields = {}, { original = cleanJpeg(salt++), thumb = cleanJpeg(0) } = {}) {
  const files = [{ name: 'original', filename: 'IMG.jpg', type: 'image/jpeg', data: original }];
  if (thumb) files.push({ name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: thumb });
  const m = multipart({ client_uuid: crypto.randomUUID(), ...fields }, files);
  return u.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${pid}`, payload: m.payload, headers: m.headers });
}
const api = (u, method, url, payload) => u.b.request({ method, url, payload, headers: payload ? { 'content-type': 'application/json' } : {} });
async function tenant(email = 'owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  return { scope, pid: p.insertId, userId, b: browser(userId, workspaceId) };
}
// A member login holding a field role. assignedOnly adds the 'jobs.assigned_only' restriction (the default Crew shape).
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.scope.workspaceId, email, hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: r.insertId, role_id: role.id });
  const scope = { workspaceId: t.scope.workspaceId, projectId: t.pid, userId: r.insertId };
  return { userId: r.insertId, scope, b: browser(r.insertId, t.scope.workspaceId) };
}
const crewPerms = ['jobs.view', 'jobs.assigned_only'];

// ---------- BUG-021 ----------
test('BUG-021: a GPS-tagged thumb is stored and served without EXIF; annotated thumbs and pre-r11 rows too', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Ada Alder' });
  assert.ok(hasGps(gpsJpeg()), 'fixture carries GPS');
  const r = await upload(t, t.pid, { job_id: job.id, lat: '37.74', lng: '-84.29' }, { original: gpsJpeg(7), thumb: gpsJpeg(0) });
  assert.equal(r.statusCode, 200, r.body);
  const id = r.json().id;
  const row = await one('SELECT thumb, lat, lng, storage_path FROM field_photos WHERE id=?', [id]);
  assert.equal(hasGps(row.thumb), false, 'stored staff thumb has no GPS EXIF');
  assert.equal(Number(row.lat), 37.74, 'GPS stays in the database column');
  assert.ok(hasGps(fs.readFileSync(row.storage_path)), 'the original keeps its EXIF (staff original download is not a derived image)');
  const served = await t.b.request({ method: 'GET', url: `/api/v1/field/photos/${id}/thumb?project=${t.pid}` });
  assert.equal(served.statusCode, 200);
  assert.equal(hasGps(served.rawPayload), false, 'served staff thumb has no GPS EXIF');

  // annotated thumb (the editor's rendered JPEG) sent with EXIF GPS
  const rev = (await one('SELECT revision FROM field_photos WHERE id=?', [id])).revision;
  const patch = await api(t, 'PATCH', `/api/v1/field/photos/${id}?project=${t.pid}`, { revision: rev, annotations: [{ type: 'arrow', x1: 0.1, y1: 0.1, x2: 0.5, y2: 0.5, color: '#ff0000', width: 4 }], annotated_thumb: gpsJpeg(3).toString('base64') });
  assert.equal(patch.statusCode, 200, patch.body);
  const ann = await one('SELECT annotated_thumb FROM field_photos WHERE id=?', [id]);
  assert.ok(ann.annotated_thumb, 'annotated thumb saved');
  assert.equal(hasGps(ann.annotated_thumb), false, 'stored annotated thumb has no GPS EXIF');
  const servedAnn = await t.b.request({ method: 'GET', url: `/api/v1/field/photos/${id}/thumb?project=${t.pid}&annotated=1` });
  assert.equal(hasGps(servedAnn.rawPayload), false);

  // a row written before r11 (raw SQL, thumb with GPS) is cleaned on the way out, and so is its duplicate
  await q('UPDATE field_photos SET thumb=? WHERE id=?', [gpsJpeg(5), id]);
  const legacy = await t.b.request({ method: 'GET', url: `/api/v1/field/photos/${id}/thumb?project=${t.pid}` });
  assert.equal(legacy.statusCode, 200);
  assert.equal(hasGps(legacy.rawPayload), false, 'legacy thumb cleaned when served');
  const dup = await api(t, 'POST', `/api/v1/field/photos/${id}/duplicate?project=${t.pid}`, {});
  assert.equal(dup.statusCode, 200, dup.body);
  const dupRow = await one('SELECT thumb FROM field_photos WHERE id=?', [dup.json().id]);
  assert.equal(hasGps(dupRow.thumb), false, 'a duplicate carries the cleaned thumb');
  // every derived blob in the table is clean
  for (const x of await q('SELECT thumb, annotated_thumb FROM field_photos WHERE id<>?', [id])) {
    for (const b of [x.thumb, x.annotated_thumb]) if (b) assert.equal(hasGps(b), false);
  }
});

// ---------- BUG-022 ----------
test('BUG-022: an assigned-only crew pairs photos on its job (both pair routes); 404 on an unassigned job; 403 without jobs.view', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew@example.com', crewPerms);
  const noView = await member(t, 'docs@example.com', ['documents.view']);
  const mine = await field.createJobTx(t.scope, { customer_name: 'Basil Birch' });
  const other = await field.createJobTx(t.scope, { customer_name: 'Cedar Cole' });
  await team.assign(t.scope, { job_id: mine.id, user_id: crew.userId });
  const ids = [];
  for (const [job, stage] of [[mine, 'before'], [mine, 'after'], [other, 'before'], [other, 'after']]) {
    const r = await upload(t, t.pid, { job_id: job.id, stage });
    assert.equal(r.statusCode, 200, r.body);
    ids.push(r.json().id);
  }
  const P = `?project=${t.pid}`;
  const a = await api(crew, 'POST', `/api/v1/field/photos/pair${P}`, { ids: [ids[0], ids[1]], job_id: mine.id });
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(a.json().before_photo_id, ids[0]);
  assert.equal(a.json().after_photo_id, ids[1]);
  const b = await api(crew, 'POST', `/api/v1/field/pairs${P}`, { before_photo_id: ids[0], after_photo_id: ids[1], title: 'Ridge' });
  assert.equal(b.statusCode, 200, b.body);
  const c = await api(crew, 'POST', `/api/v1/field/photos/pair${P}`, { ids: [ids[2], ids[3]] });
  assert.equal(c.statusCode, 404, 'photos on an unassigned job look missing');
  const d = await api(crew, 'POST', `/api/v1/field/pairs${P}`, { before_photo_id: ids[0], after_photo_id: ids[1], job_id: other.id });
  assert.equal(d.statusCode, 404, 'pairing onto an unassigned job is refused');
  const e = await api(noView, 'POST', `/api/v1/field/photos/pair${P}`, { ids: [ids[0], ids[1]] });
  assert.equal(e.statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photo_pairs')).n), 2);
});

// ---------- BUG-044 ----------
test('BUG-044: same bytes with a new client_uuid on the same job return the existing photo; other job or trashed = new photo; lazy hash backfill', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Dahlia Dunn' });
  const job2 = await field.createJobTx(t.scope, { customer_name: 'Elm Ellis' });
  const bytes = cleanJpeg(9001);
  const first = await upload(t, t.pid, { job_id: job.id }, { original: bytes });
  assert.equal(first.statusCode, 200, first.body);
  assert.equal(first.json().duplicate, false);
  const again = await upload(t, t.pid, { job_id: job.id }, { original: bytes });
  assert.equal(again.statusCode, 200, again.body);
  assert.equal(again.json().duplicate, true, 'flagged as a duplicate');
  assert.equal(again.json().match, 'sha256');
  assert.equal(again.json().id, first.json().id, 'returns the existing photo');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_photos WHERE job_id=?', [job.id])).n), 1);
  const path1 = (await one('SELECT storage_path FROM field_photos WHERE id=?', [first.json().id])).storage_path;
  assert.ok(fs.existsSync(path1), 'the first photo keeps its file');

  const elsewhere = await upload(t, t.pid, { job_id: job2.id }, { original: bytes });
  assert.equal(elsewhere.json().duplicate, false, 'per job: the same bytes on another job are a new photo');

  await photos.trashPhoto(t.scope, { id: first.json().id });
  const afterTrash = await upload(t, t.pid, { job_id: job.id }, { original: bytes });
  assert.equal(afterTrash.json().duplicate, false, 'a trashed photo does not swallow a re-upload');

  // a row stored without a hash (pre-r11 / integration) is hashed lazily on the next upload to its job
  const legacyBytes = cleanJpeg(9002);
  const legacy = await upload(t, t.pid, { job_id: job2.id }, { original: legacyBytes });
  await q('UPDATE field_photos SET sha256=NULL WHERE id=?', [legacy.json().id]);
  const dupLegacy = await upload(t, t.pid, { job_id: job2.id }, { original: legacyBytes });
  assert.equal(dupLegacy.json().duplicate, true);
  assert.equal(dupLegacy.json().id, legacy.json().id);
  assert.match((await one('SELECT sha256 FROM field_photos WHERE id=?', [legacy.json().id])).sha256, /^[0-9a-f]{64}$/);

  // Duplicate (on purpose, from the photo page) still makes a second photo with the same bytes
  const dup = await api(t, 'POST', `/api/v1/field/photos/${elsewhere.json().id}/duplicate?project=${t.pid}`, {});
  assert.equal(dup.statusCode, 200, dup.body);
  assert.notEqual(dup.json().id, elsewhere.json().id);
});

// ---------- BUG-047 ----------
test('BUG-047: the photo page loads the snippet picker on caption and comment, with the saved snippets', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Fern Flint' });
  const r = await upload(t, t.pid, { job_id: job.id });
  const id = r.json().id;
  await api(t, 'POST', `/api/v1/field/snippets?project=${t.pid}`, { name: 'Drip edge', body: 'Replaced drip edge on the north side.' });
  const page = await t.b.get(`/field/photo?project=${t.pid}&id=${id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<script src="\/static\/field-share\.js\?v=[^"]+" defer><\/script>/, 'snippet picker script loaded');
  assert.match(page.body, /<textarea name="caption"[^>]*data-snippets/, 'caption box offers snippets');
  assert.match(page.body, /<textarea id="pe-comment"[^>]*data-snippets/, 'comment box offers snippets');
  const vm = await t.b.get(`/field/photo?format=json&project=${t.pid}&id=${id}`);
  assert.equal(vm.statusCode, 200);
  assert.deepEqual(vm.json().extra.snippets.map(s => s.name), ['Drip edge']);
});

// ---------- BUG-050 ----------
test('BUG-050: Photo Report / Progress Recap with photo_ids and no job seed those photos; Photo AI estimate counts them', async () => {
  const t = await tenant();
  const job = await field.createJobTx(t.scope, { customer_name: 'Gale Green' });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await upload(t, t.pid, { job_id: job.id, stage: 'after' })).json().id);
  const make = (kind) => t.b.post(`/field/reports?format=json&project=${t.pid}`, { action: 'make-report', kind, photo_ids: ids.slice(0, 2).join(',') });
  for (const kind of ['photo_report', 'progress_recap']) {
    const r = await make(kind);
    assert.ok([200, 302, 303].includes(r.statusCode), r.body);
    const rep = await one('SELECT * FROM field_photo_reports WHERE kind=? ORDER BY id DESC LIMIT 1', [kind]);
    assert.ok(rep, `${kind} made`);
    assert.equal(rep.job_id, null);
    assert.deepEqual((Array.isArray(rep.photo_ids) ? rep.photo_ids : JSON.parse(rep.photo_ids)).map(Number), ids.slice(0, 2), `${kind} seeded with the picked photos`);
  }
  const page = await t.b.get(`/field/reports?project=${t.pid}&photos=${ids[0]},${ids[1]}`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /<select name="job_id" required>/, 'with picked photos the job is optional');

  const ai = await t.b.get(`/field/photo-ai?format=json&project=${t.pid}&photo_ids=${ids.join(',')}`);
  assert.equal(ai.statusCode, 200, ai.body);
  const vm = ai.json();
  assert.equal(vm.kpis[0].value, 3, 'KPI counts the picked photos');
  assert.equal(vm.extra.estimates.summary.photos, 3, 'AI estimate counts the picked photos (not 0)');
  assert.match(vm.extra.cost_lines.summary, /3 photos/);
  const html = await t.b.get(`/field/photo-ai?project=${t.pid}&photo_ids=${ids.join(',')}`);
  assert.match(html.body, /Summarize the picked photos/);
});

test('r11 photos: the report/share photo pickers hide photos on jobs an assigned-only crew is not on', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew2@example.com', crewPerms);
  const mine = await field.createJobTx(t.scope, { customer_name: 'Holly Hale' });
  const other = await field.createJobTx(t.scope, { customer_name: 'Iris Ivy' });
  await team.assign(t.scope, { job_id: mine.id, user_id: crew.userId });
  const a = (await upload(t, t.pid, { job_id: mine.id })).json().id;
  const b = (await upload(t, t.pid, { job_id: other.id })).json().id;
  const pages = await import('../src/field/share-pages.js');
  assert.deepEqual((await pages.photosByIds(crew.scope, [a, b])).map(p => p.id), [a]);
  assert.deepEqual((await pages.jobPhotos(crew.scope, other.id)), []);
  assert.deepEqual((await pages.photosByIds(t.scope, [a, b])).map(p => p.id).sort(), [a, b].sort(), 'the owner sees both');
});

// ---------- BUG-055 ----------
test('BUG-055: the webhook delivery log stores and shows the sent headers (signature verifies); the secret is never shown in the log', async () => {
  const t = await tenant();
  const hooks = await import('../src/field/webhooks.js');
  const crmHooks = await import('../src/crm/webhooks.js');
  const h = await hooks.createWebhook(t.scope, { name: 'Recv', url: 'https://recv.example.com/h' });
  await hooks.emitFieldEvent(t.scope, 'photo.created', { photo: { id: 1 } });
  const row = (await q("SELECT * FROM jobs WHERE type='field_webhook_deliver' ORDER BY id"))[0];
  const job = { ...row, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload };
  let sentBody = null;
  await hooks.deliver(job, { post: async (req) => { sentBody = req.body; return { ok: true, statusCode: 204, ms: 9 }; } });
  const log = await hooks.recentDeliveries(t.scope, 10);
  assert.equal(log.length, 1);
  const hd = log[0].request_headers;
  assert.ok(hd, 'headers stored');
  assert.equal(hd['x-rankhub-event'], 'photo.created');
  assert.equal(hd['x-rankhub-delivery'], job.payload.key);
  assert.equal(hd['x-rankhub-signature'], crmHooks.signBody(h.secret, sentBody), 'the stored signature is what a receiver verifies');
  assert.ok(crmHooks.verifySignature(h.secret, sentBody, hd['x-rankhub-signature']));
  assert.equal(JSON.stringify(hd).includes(h.secret), false, 'the secret itself is not in the stored headers');

  const page = await t.b.get(`/field/webhooks?project=${t.pid}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Sent headers/);
  assert.match(page.body, /x-rankhub-signature/);
  assert.ok(page.body.includes(hd['x-rankhub-signature']));
  const logPart = page.body.slice(page.body.indexOf('Delivery log'));
  assert.equal(logPart.includes(h.secret), false, 'the delivery log never prints the secret');
});

// ---------- BUG-026 (/r half) ----------
test('BUG-026: the public photo report (/r) shows the workspace logo and brand colour; none saved = no logo', async () => {
  const t = await tenant();
  const reports = await import('../src/field/photo-reports.js');
  const settings = await import('../src/field/settings.js');
  const job = await field.createJobTx(t.scope, { customer_name: 'Juniper Jay' });
  const id = (await upload(t, t.pid, { job_id: job.id, stage: 'after' })).json().id;
  const rep = await reports.createReport(t.scope, { job_id: job.id, kind: 'photo_report', title: 'Close-out', photo_ids: [id] });
  const fin = await reports.finalizeReport(t.scope, { id: rep.id });
  const anon = createBrowser(app);
  const plain = await anon.get(`/r/${fin.public_token}`);
  assert.equal(plain.statusCode, 200);
  assert.doesNotMatch(plain.body, /gp-logo-img/, 'no logo saved: none shown');

  await settings.saveBranding(t.scope.workspaceId, { brand_color: '#1a2b3c', logo_url: 'https://cdn.example.com/brand/logo.png' });
  const branded = await anon.get(`/r/${fin.public_token}`);
  assert.equal(branded.statusCode, 200);
  assert.match(branded.body, /<img class="gp-logo-img" src="https:\/\/cdn\.example\.com\/brand\/logo\.png"/, 'logo shown');
  assert.match(branded.body, /--accent:#1a2b3c/, 'brand colour applied as tokens');
  const printed = await anon.get(`/r/${fin.public_token}?print=1`);
  assert.match(printed.body, /gp-logo-img/, 'the print / PDF layout carries the logo too');
});

// ---------- BQ-13 ----------
test('BQ-13: Camera job list carries each job radius (default 150 m); an assigned-only crew gets only its jobs; radius REST needs jobs.edit', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew3@example.com', crewPerms);
  const mine = await field.createJobTx(t.scope, { customer_name: 'Kale Knox' });
  const other = await field.createJobTx(t.scope, { customer_name: 'Lily Lane' });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [37.74, -84.29, mine.id]);
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [37.7401, -84.29, other.id]); // overlapping site, NOT assigned
  await team.assign(t.scope, { job_id: mine.id, user_id: crew.userId });
  const P = `project=${t.pid}`;

  const set = await api(t, 'POST', `/api/v1/field/photos/geofence?${P}`, { job_id: other.id, radius_m: 300 });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal(set.json().radius_m, 300);
  assert.equal((await api(t, 'POST', `/api/v1/field/photos/geofence?${P}`, { job_id: other.id, radius_m: 5 })).statusCode, 400, 'below the minimum');
  assert.equal((await api(crew, 'POST', `/api/v1/field/photos/geofence?${P}`, { job_id: mine.id, radius_m: 200 })).statusCode, 403, 'crew cannot change a radius');
  assert.equal((await api(crew, 'GET', `/api/v1/field/photos/geofence?${P}&job_id=${other.id}`)).statusCode, 404, 'unassigned job looks missing');
  const read = await api(crew, 'GET', `/api/v1/field/photos/geofence?${P}&job_id=${mine.id}`);
  assert.equal(read.statusCode, 200);
  assert.equal(read.json().radius_m, 150);
  assert.equal(read.json().default, true);

  const owner = (await t.b.get(`/field/camera?format=json&${P}`)).json();
  const byId = new Map(owner.extra.jobs.map(j => [j.id, j]));
  assert.equal(byId.get(other.id).radius_m, 300);
  assert.equal(byId.get(mine.id).radius_m, 150);
  assert.equal(owner.extra.geofence.default_m, 150);
  const crewVm = (await crew.b.get(`/field/camera?format=json&${P}`)).json();
  assert.deepEqual(crewVm.extra.jobs.map(j => j.id), [mine.id], 'the overlapping unassigned job is never offered, so never auto-filed');
  const html = await crew.b.get(`/field/camera?${P}`);
  assert.match(html.body, /data-geofence-m="150"/);
  assert.equal(html.body.includes(`"id":${other.id},`), false);
  // an upload filed onto the unassigned job is refused
  assert.equal((await upload(crew, t.pid, { job_id: other.id, lat: '37.7401', lng: '-84.29' })).statusCode, 404);

  // the job Photos tab shows the circle; the owner can edit it, the crew sees it read-only
  const tab = await t.b.get(`/field/photos?${P}&job=${other.id}`);
  assert.match(tab.body, /Camera auto-filing: 300 m around this job/);
  assert.match(tab.body, /data-geofence-form/);
  const crewTab = await crew.b.get(`/field/photos?${P}&job=${mine.id}`);
  assert.match(crewTab.body, /Camera auto-filing: 150 m around this job \(default\)/);
  assert.doesNotMatch(crewTab.body, /data-geofence-form/);
  const back = await api(t, 'POST', `/api/v1/field/photos/geofence?${P}`, { job_id: other.id, radius_m: '' });
  assert.equal(back.json().radius_m, 150, 'empty = back to the default');
});

// ---------- BQ-31 (photo map) ----------
test('BQ-31: the job Photos tab maps its photos by stored GPS (staff only); crews see only their jobs; public pages carry no coordinates', async () => {
  const t = await tenant();
  const crew = await member(t, 'crew4@example.com', crewPerms);
  const job = await field.createJobTx(t.scope, { customer_name: 'Maple Moss' });
  const other = await field.createJobTx(t.scope, { customer_name: 'Nettle North' });
  await q('UPDATE field_jobs SET lat=?, lng=? WHERE id=?', [37.74, -84.29, job.id]);
  await team.assign(t.scope, { job_id: job.id, user_id: crew.userId });
  const a = (await upload(t, t.pid, { job_id: job.id, lat: '37.7401', lng: '-84.2901', caption: 'Ridge </script><b>x' })).json().id;
  const b = (await upload(t, t.pid, { job_id: job.id })).json().id; // no GPS
  const c = (await upload(t, t.pid, { job_id: other.id, lat: '37.9', lng: '-84.4' })).json().id;
  const P = `project=${t.pid}`;
  const tab = await t.b.get(`/field/photos?${P}&job=${job.id}`);
  assert.equal(tab.statusCode, 200);
  assert.match(tab.body, /<div id="ph-map" class="ph-map-canvas"/, 'a map, not just a table');
  assert.match(tab.body, /Photo map \(1 with a location\)/);
  const raw = tab.body.match(/<script type="application\/json" id="ph-map-data">([\s\S]*?)<\/script>/)[1];
  assert.equal(raw.includes('</script'), false, 'caption cannot close the data block');
  const data = JSON.parse(raw);
  assert.deepEqual(data.points.map(p => p.id), [a]);
  assert.equal(data.points[0].lat, 37.7401);
  assert.equal(data.job.lat, 37.74, 'the job pin');
  assert.equal(data.points.some(p => p.id === b || p.id === c), false);
  // the job page's Photos tab uses the same partial
  const jobTab = await t.b.get(`/field/job?${P}&job=${job.id}&tab=photos`);
  assert.equal(jobTab.statusCode, 200); assert.match(jobTab.body, /id="ph-map"/);

  // assigned-only crew: all-photos map lists only its job's photo; the other job's tab is not reachable
  const crewAll = await crew.b.get(`/field/photos?format=json&${P}`);
  assert.deepEqual(crewAll.json().extra.photos.mapped.map(m => m.id), [a]);
  assert.notEqual((await crew.b.get(`/field/photos?${P}&job=${other.id}`)).statusCode, 200);

  // the client loads MapLibre from the vendored copy (no CDN) and only for the open panel
  const js = fs.readFileSync(path.resolve(import.meta.dirname, '../public/field-photos.js'), 'utf8');
  assert.match(js, /import\('\/static\/vendor\/maplibre-gl\.mjs'\)/);

  // public gallery of the same photo: no coordinates anywhere
  const share = await import('../src/field/share.js');
  const link = await share.createShareLink(t.scope, { kind: 'gallery', photo_ids: [a], title: 'Ridge' });
  const pub = await createBrowser(app).get(`/g/${link.token}?format=json`);
  assert.equal(pub.statusCode, 200);
  assert.equal(/37\.7401|-84\.2901/.test(pub.body), false, 'public JSON carries no GPS');
  const pubHtml = await createBrowser(app).get(`/g/${link.token}`);
  assert.equal(/37\.7401|-84\.2901|ph-map/.test(pubHtml.body), false, 'public page carries no map and no GPS');
});
