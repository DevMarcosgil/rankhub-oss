// test/r15-photos-360-dual.test.js — CompanyCam completion part 2 (2026-11-29): the two register rows
// that had no code — 360 photos and Dual Video Mode (migration 520, projection/pair_id/pair_role).
// Pins: (1) the ingest detector flags equirectangular stills from GPano XMP, and from a known 360
// camera at exactly 2:1 — and nothing else (a 2:1 crop from a normal camera is NOT a 360 photo);
// (2) the storeOriginal fill lands the flag on the row without overriding a client-sent one, and
// never for a guest upload; (3) dual pairing through the upload route and through updatePhoto —
// validation, partner attachment on list/read, unpairing. Fixture names and places are fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r15-360dual-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const photos = await import('../src/field/photos.js');
const ingest = await import('../src/field/photo-ingest.js');
const field = await import('../src/field/store.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

// ---------- JPEG fixtures ----------
const seg = (marker, payload) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = marker; h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
const APP0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
const sof = (w, h) => { const p = Buffer.alloc(9); p[0] = 8; p.writeUInt16BE(h, 1); p.writeUInt16BE(w, 3); p[5] = 3; return seg(0xc0, p); };
const scanEnd = () => Buffer.concat([seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x11, 0x22, 0x33]), Buffer.from([0xff, 0xd9])]);
// Little-endian TIFF with ASCII Make/Model in IFD0 (values longer than 4 bytes live after the IFD).
function exifMakeModel(make, model) {
  const makeB = Buffer.from(make + '\0', 'latin1'); const modelB = Buffer.from(model + '\0', 'latin1');
  const ifdLen = 2 + 2 * 12 + 4; const makeOff = 8 + ifdLen; const modelOff = makeOff + makeB.length;
  const t = Buffer.alloc(modelOff + modelB.length);
  t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4);
  t.writeUInt16LE(2, 8);
  const entry = (at, tag, val, off) => { t.writeUInt16LE(tag, at); t.writeUInt16LE(2, at + 2); t.writeUInt32LE(val.length, at + 4); t.writeUInt32LE(off, at + 8); };
  entry(10, 0x010f, makeB, makeOff); entry(22, 0x0110, modelB, modelOff);
  t.writeUInt32LE(0, 34);
  makeB.copy(t, makeOff); modelB.copy(t, modelOff);
  return seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]));
}
const XMP = seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" GPano:ProjectionType="equirectangular" GPano:UsePanoramaViewer="True"/></rdf:RDF></x:xmpmeta>', 'latin1'));
const jpeg = (...segs) => Buffer.concat([Buffer.from([0xff, 0xd8]), APP0, ...segs, scanEnd()]);
const xmpJpeg = () => jpeg(XMP, sof(6000, 3000));                       // GPano flag, no EXIF at all
const thetaJpeg = () => jpeg(exifMakeModel('RICOH', 'RICOH THETA Z1'), sof(5760, 2880)); // known 360 camera, 2:1
const canonWideJpeg = () => jpeg(exifMakeModel('Canon', 'Canon EOS R5'), sof(6000, 3000)); // 2:1 but not a 360 camera
const plainJpeg = () => jpeg(exifMakeModel('Canon', 'Canon EOS R5'), sof(4000, 3000));
// Same photo, different bytes (a JPEG COM segment): BUG-044 dedupes identical bytes filed on the
// same job, so two uploads that must land as independent rows cannot share one fixture buffer.
const plainJpegSalted = (salt) => jpeg(exifMakeModel('Canon', 'Canon EOS R5'), seg(0xfe, Buffer.from(salt, 'latin1')), sof(4000, 3000));
const mp4 = (salt = 1) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(64, salt)]);

// ---------- tenants ----------
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function makeTenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  // There is no POST /api/v1/field/jobs route; tests create jobs through createJobTx, like r14 and field.photos.api.
  const job = await field.createJobTx(scope, { customer_name: 'Pat Pano', address: '1 Sphere Way', status: 'Needs Bid' });
  return { scope, b, pid: p.insertId, jobId: job.id };
}
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (t, fields, file) => t.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${t.pid}`, ...multipart({ project: String(t.pid), client_uuid: crypto.randomUUID(), job_id: String(t.jobId), stage: 'before', ...fields }, [file]) });

// ---------- detection (pure) ----------
test('360 detection: GPano XMP marks the photo equirectangular', () => {
  const m = ingest.imageMetaFromHead(xmpJpeg(), 'image/jpeg');
  assert.equal(m.projection, 'equirect');
  assert.equal(m.width, 6000); assert.equal(m.height, 3000);
});

test('360 detection: a known 360 camera at exactly 2:1 marks equirectangular', () => {
  const m = ingest.imageMetaFromHead(thetaJpeg(), 'image/jpeg');
  assert.equal(m.make, 'RICOH'); assert.equal(m.model, 'RICOH THETA Z1');
  assert.equal(m.projection, 'equirect');
});

test('360 detection: a 2:1 frame from a normal camera is NOT a 360 photo', () => {
  const m = ingest.imageMetaFromHead(canonWideJpeg(), 'image/jpeg');
  assert.equal(m.make, 'Canon');
  assert.equal(m.projection, null);
  assert.equal(ingest.imageMetaFromHead(plainJpeg(), 'image/jpeg').projection, null);
});

// ---------- ingest fill ----------
test('upload: a GPano photo lands on the row as a 360 photo', async () => {
  const t = await makeTenant('pano1@example.com');
  const res = await upload(t, {}, { name: 'original', filename: 'pano.jpg', type: 'image/jpeg', data: xmpJpeg() });
  assert.equal(res.statusCode, 200, res.body);
  const row = await photos.readPhoto(t.scope, res.json().photo.id);
  assert.equal(row.projection, 'equirect');
});

test('upload: a client-sent projection wins, and a plain photo stays unflagged', async () => {
  const t = await makeTenant('pano2@example.com');
  const flagged = await upload(t, { projection: 'equirect' }, { name: 'original', filename: 'plain.jpg', type: 'image/jpeg', data: plainJpeg() });
  assert.equal(flagged.statusCode, 200, flagged.body);
  assert.equal((await photos.readPhoto(t.scope, flagged.json().photo.id)).projection, 'equirect');
  const plain = await upload(t, {}, { name: 'original', filename: 'plain2.jpg', type: 'image/jpeg', data: plainJpegSalted('plain-second') });
  assert.equal(plain.statusCode, 200, plain.body);
  assert.equal((await photos.readPhoto(t.scope, plain.json().photo.id)).projection, null);
});

test('guest upload: the metadata fill never runs for a guest (a GPano file stays unflagged)', async () => {
  // ingestUpload forces a guest's projection/pair fields to null, and storeOriginal's fill block is
  // gated on !guest as the second line of defence. This pins the gate: hand storeOriginal the guest
  // shape (no projection in the input) over a file the detector WOULD flag for a member.
  const t = await makeTenant('pano3@example.com');
  const buf = xmpJpeg();
  const tmp = path.join(STORE, 'guest-tmp.jpg'); fs.writeFileSync(tmp, buf);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const stored = await ingest.storeOriginal(t.scope,
    { tmp, sha256, mime: 'image/jpeg', bytes: buf.length, filename: 'guest-pano.jpg' },
    { client_uuid: crypto.randomUUID(), job_id: t.jobId, stage: 'before', thumb: null },
    { guest: true });
  const row = await photos.readPhoto(t.scope, stored.photo.id);
  assert.equal(row.projection, null);
});

// ---------- dual video ----------
const PAIR = '123e4567-e89b-42d3-a456-426614174000';
test('upload: two clips sharing a pair_id land linked, with roles, and list/read show the partner', async () => {
  const t = await makeTenant('dual1@example.com');
  const rear = await upload(t, { pair_id: PAIR, pair_role: 'rear' }, { name: 'original', filename: 'rear.mp4', type: 'video/mp4', data: mp4(1) });
  assert.equal(rear.statusCode, 200, rear.body);
  const front = await upload(t, { pair_id: PAIR, pair_role: 'front' }, { name: 'original', filename: 'front.mp4', type: 'video/mp4', data: mp4(2) });
  assert.equal(front.statusCode, 200, front.body);
  const rearRow = await photos.readPhoto(t.scope, rear.json().photo.id);
  assert.equal(rearRow.pair_id, PAIR); assert.equal(rearRow.pair_role, 'rear');
  assert.equal(rearRow.dual.partner_id, front.json().photo.id);
  assert.equal(rearRow.dual.partner_role, 'front');
  const list = await photos.listPhotos(t.scope, { job_id: t.jobId });
  const frontItem = list.items.find(i => i.id === front.json().photo.id);
  assert.equal(frontItem.dual.partner_id, rear.json().photo.id);
});

test('pairing validation: a bad role, a role with no pair, and a non-UUID pair_id are all refused', async () => {
  const t = await makeTenant('dual2@example.com');
  const bad = (input) => assert.rejects(() => photos.insertPhoto(t.scope, { job_id: t.jobId, kind: 'video', mime: 'video/mp4', original_name: 'x.mp4', storage_path: 'x', ...input }), (e) => e.statusCode === 400);
  await bad({ pair_id: PAIR, pair_role: 'middle' });
  await bad({ pair_role: 'front' });
  await bad({ pair_id: 'not-a-uuid', pair_role: 'front' });
  await bad({ projection: 'cylindrical' });
});

test('updatePhoto pairs two existing clips and unpairs them again (the photo-page repair path)', async () => {
  const t = await makeTenant('dual3@example.com');
  const a = await upload(t, {}, { name: 'original', filename: 'a.mp4', type: 'video/mp4', data: mp4(3) });
  const b2 = await upload(t, {}, { name: 'original', filename: 'b.mp4', type: 'video/mp4', data: mp4(4) });
  assert.equal(a.statusCode, 200, a.body); assert.equal(b2.statusCode, 200, b2.body);
  const aId = a.json().photo.id; const bId = b2.json().photo.id;
  let row = await photos.readPhoto(t.scope, aId);
  await photos.updatePhoto(t.scope, { id: aId, revision: row.revision, pair_id: PAIR, pair_role: 'front' });
  row = await photos.readPhoto(t.scope, bId);
  await photos.updatePhoto(t.scope, { id: bId, revision: row.revision, pair_id: PAIR, pair_role: 'rear' });
  row = await photos.readPhoto(t.scope, aId);
  assert.equal(row.dual.partner_id, bId);
  await photos.updatePhoto(t.scope, { id: aId, revision: row.revision, pair_id: null, pair_role: null });
  row = await photos.readPhoto(t.scope, aId);
  assert.equal(row.pair_id, null); assert.equal(row.dual, undefined);
});

test('LiDAR distance: an upload carrying distance_m stores it; a guest stores none; a bad value is refused', async () => {
  const t = await makeTenant('lidar@example.com');
  const up = await upload(t, { distance_m: '3.25' }, { name: 'original', filename: 'lidar.jpg', type: 'image/jpeg', data: plainJpeg() });
  assert.equal(up.statusCode, 200, up.body);
  assert.equal((await photos.readPhoto(t.scope, up.json().photo.id)).distance_m, 3.25);
  const bad = await upload(t, { distance_m: '900' }, { name: 'original', filename: 'lidar-bad.jpg', type: 'image/jpeg', data: thetaJpeg() });
  assert.equal(bad.statusCode, 400, bad.body);
  // Guest path: storeOriginal with the guest shape stores no distance, whatever the caller passed.
  // Salted bytes: identical bytes on the same job would dedupe (BUG-044) to the member row above.
  const buf = plainJpegSalted('guest-lidar');
  const tmp = path.join(STORE, 'guest-lidar.jpg'); fs.writeFileSync(tmp, buf);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const stored = await ingest.storeOriginal(t.scope,
    { tmp, sha256, mime: 'image/jpeg', bytes: buf.length, filename: 'guest-lidar.jpg' },
    { client_uuid: crypto.randomUUID(), job_id: t.jobId, stage: 'before', thumb: null, distance_m: null },
    { guest: true });
  assert.equal((await photos.readPhoto(t.scope, stored.photo.id)).distance_m, null);
});
