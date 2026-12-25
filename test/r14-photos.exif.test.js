// test/r14-photos.exif.test.js — server-side EXIF fill on upload (CompanyCam recheck, 2026-11-29).
// Browser uploads send taken_at / GPS / size as form fields (public/photo-exif.js). Uploads through REST / MCP /
// integrations sent none, so their rows landed with taken_at = upload time and no place or size. storeOriginal
// now fills ONLY the missing fields from the stored original's EXIF for non-guest JPEG/PNG uploads. These tests
// pin: fill-when-missing, client-fields-win, the guest exemption, and the parser itself.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-exif-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const { storeOriginal, imageMetaFromHead } = await import('../src/field/photo-ingest.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

// A JPEG carrying a little-endian EXIF block: DateTimeOriginal 2026:11:28 10:16:51, OffsetTimeOriginal -05:00,
// GPS 37.206601 N / 84.002620 W, SOF0 size 2048x1538. Layout offsets are fixed; see the data writes below.
export function exifJpeg({ taken = '2026:11:28 10:16:51', offset = '-05:00', width = 2048, height = 1538 } = {}) {
  const tiff = Buffer.alloc(198);
  tiff.write('II', 0, 'latin1'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  const entry = (at, tag, type, count, value) => { tiff.writeUInt16LE(tag, at); tiff.writeUInt16LE(type, at + 2); tiff.writeUInt32LE(count, at + 4); tiff.writeUInt32LE(value, at + 8); };
  tiff.writeUInt16LE(2, 8); // IFD0 @8: ExifIFD pointer + GPS pointer
  entry(10, 0x8769, 4, 1, 38); entry(22, 0x8825, 4, 1, 68); tiff.writeUInt32LE(0, 34);
  tiff.writeUInt16LE(2, 38); // ExifIFD @38: DateTimeOriginal + (OffsetTimeOriginal | unused tag)
  entry(40, 0x9003, 2, 20, 122); entry(52, offset ? 0x9011 : 0x9999, 2, 7, 142); tiff.writeUInt32LE(0, 64);
  tiff.writeUInt16LE(4, 68); // GPSIFD @68: N, lat rationals, W, lng rationals
  entry(70, 0x0001, 2, 2, 0x4e); entry(82, 0x0002, 5, 3, 150); entry(94, 0x0003, 2, 2, 0x57); entry(106, 0x0004, 5, 3, 174);
  tiff.writeUInt32LE(0, 118);
  tiff.write(`${taken}\0`, 122, 'latin1');
  if (offset) tiff.write(`${offset}\0`, 142, 'latin1');
  const rat = (at, d, m, sn, sd) => { tiff.writeUInt32LE(d, at); tiff.writeUInt32LE(1, at + 4); tiff.writeUInt32LE(m, at + 8); tiff.writeUInt32LE(1, at + 12); tiff.writeUInt32LE(sn, at + 16); tiff.writeUInt32LE(sd, at + 20); };
  rat(150, 37, 12, 237636, 10000); // 37 + 12/60 + 23.7636/3600 = 37.206601
  rat(174, 84, 0, 9432, 1000); // 84 + 0 + 9.432/3600 = 84.00262
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.alloc(2), Buffer.from('Exif\0\0', 'latin1'), tiff]);
  app1.writeUInt16BE(app1.length - 2, 2);
  const app0 = Buffer.from('ffe000104a46494600010100000100010000', 'hex');
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0); sof.writeUInt16BE(17, 2); sof[4] = 8;
  sof.writeUInt16BE(height, 5); sof.writeUInt16BE(width, 7); sof[9] = 3;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, app0, sof, Buffer.from([0xff, 0xd9])]);
}

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { scope, b, pid: p.insertId };
}
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`));
    chunks.push(f.data, Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (t, fields, data) => {
  const m = multipart(fields, [{ name: 'original', filename: 'IMG_1.jpg', type: 'image/jpeg', data }]);
  return t.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${t.pid}`, payload: m.payload, headers: m.headers });
};

test('parser: EXIF datetime with offset, GPS, SOF size; naive stamp reads as UTC; junk is empty', () => {
  const m = imageMetaFromHead(exifJpeg(), 'image/jpeg');
  assert.equal(m.taken_at.toISOString(), '2026-11-28T15:16:51.000Z');
  assert.equal(m.lat, 37.206601);
  assert.equal(m.lng, -84.00262);
  assert.equal(m.width, 2048);
  assert.equal(m.height, 1538);
  const naive = imageMetaFromHead(exifJpeg({ offset: null }), 'image/jpeg');
  assert.equal(naive.taken_at.toISOString(), '2026-11-28T10:16:51.000Z');
  assert.deepEqual(imageMetaFromHead(Buffer.from('not an image'), 'image/jpeg'), { taken_at: null, lat: null, lng: null, width: null, height: null, projection: null, make: null, model: null });
  const png = Buffer.alloc(33); png.write('IHDR', 12, 'latin1'); png.writeUInt32BE(800, 16); png.writeUInt32BE(600, 20);
  const pm = imageMetaFromHead(png, 'image/png');
  assert.equal(pm.width, 800); assert.equal(pm.height, 600);
});

test('upload without metadata fields: taken_at, GPS and size come from the photo EXIF', async () => {
  const t = await tenant('exif-a@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'EXIF Fill' });
  const r = await upload(t, { client_uuid: crypto.randomUUID(), job_id: job.id }, exifJpeg());
  assert.equal(r.statusCode, 200, r.body);
  const photo = r.json().photo;
  assert.equal(photo.taken_at, '2026-11-28T15:16:51.000Z');
  assert.equal(Number(photo.lat), 37.206601);
  assert.equal(Number(photo.lng), -84.00262);
  assert.equal(Number(photo.width), 2048);
  assert.equal(Number(photo.height), 1538);
});

test('upload with metadata fields: the client values win over EXIF', async () => {
  const t = await tenant('exif-b@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'EXIF Win' });
  const r = await upload(t, { client_uuid: crypto.randomUUID(), job_id: job.id, taken_at: '2026-10-04T14:00:00Z', lat: '38.0', lng: '-84.5', width: '100', height: '100' }, exifJpeg());
  assert.equal(r.statusCode, 200, r.body);
  const photo = r.json().photo;
  assert.equal(photo.taken_at, '2026-10-04T14:00:00.000Z');
  assert.equal(Number(photo.lat), 38.0);
  assert.equal(Number(photo.lng), -84.5);
  assert.equal(Number(photo.width), 100);
  assert.equal(Number(photo.height), 100);
});

test('guest store: EXIF is never read (server time, no GPS by design)', async () => {
  const t = await tenant('exif-c@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'EXIF Guest' });
  const data = exifJpeg();
  const tmp = path.join(STORE, 'guest-src.jpg');
  fs.writeFileSync(tmp, data);
  const before = Date.now();
  const out = await storeOriginal(t.scope, {
    tmp, sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length, mime: 'image/jpeg', filename: 'guest.jpg',
  }, {
    client_uuid: crypto.randomUUID(), job_id: job.id, taken_at: new Date(), lat: null, lng: null, gps_accuracy_m: null, caption_source: null, checklist_item_id: null, created_by: null,
  }, { guest: true });
  assert.ok(out.id);
  assert.equal(out.photo.lat, null);
  assert.equal(out.photo.lng, null);
  assert.ok(new Date(out.photo.taken_at).getTime() >= before - 5000, 'guest taken_at stays server time');
});
