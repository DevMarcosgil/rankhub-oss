// test/r12-photos-inbox.thumbs.test.js — round 12, track 4, BUG-020: the server makes a thumbnail for uploads that
// arrive without one (REST/MCP/integration/import). Fixtures are built in the test (no binary files): a baseline
// JPEG carrying EXIF GPS + Orientation 6, a PNG, and fake video bytes. ffmpeg is switched off (or stubbed) so the
// result never depends on the machine.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r12-thumbs-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const photos = await import('../src/field/photos.js');
const ingest = await import('../src/field/photo-ingest.js');
const ex = await import('../src/field/exif-strip.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
// Teardown never re-enables the real ffmpeg probe, and the pool is closed even when app.close() throws: an open
// socket or child process would keep this file running after its last test.
after(async () => {
  try { ingest.setThumbTools({ ffmpeg: false }); await app?.close(); } finally {
    await closePool();
    fs.rmSync(STORE, { recursive: true, force: true });
  }
});
beforeEach(async () => { await resetTables(); ingest.setThumbTools({ ffmpeg: false }); });

// ---------- fixtures ----------
// W x H RGB: left half red, right half blue.
function halves(w, h) {
  const rgb = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = (y * w + x) * 3; if (x < w / 2) rgb[o] = 220; else rgb[o + 2] = 220; }
  return { width: w, height: h, rgb };
}
// APP1 EXIF (big-endian): IFD0 = Orientation + GPS IFD pointer; GPS IFD = latitude ref 'N'.
function exifApp1(orientation) {
  const t = Buffer.alloc(8 + 2 + 2 * 12 + 4 + 2 + 12 + 4);
  t.write('MM', 0, 'latin1'); t.writeUInt16BE(42, 2); t.writeUInt32BE(8, 4);
  let o = 8; t.writeUInt16BE(2, o); o += 2;
  t.writeUInt16BE(0x0112, o); t.writeUInt16BE(3, o + 2); t.writeUInt32BE(1, o + 4); t.writeUInt16BE(orientation, o + 8); o += 12;
  const gps = 8 + 2 + 24 + 4;
  t.writeUInt16BE(0x8825, o); t.writeUInt16BE(4, o + 2); t.writeUInt32BE(1, o + 4); t.writeUInt32BE(gps, o + 8); o += 12;
  t.writeUInt32BE(0, o); o += 4;
  t.writeUInt16BE(1, o); o += 2;
  t.writeUInt16BE(0x0001, o); t.writeUInt16BE(2, o + 2); t.writeUInt32BE(2, o + 4); t.write('N\0', o + 8, 'latin1');
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t, Buffer.from('GPS-MARKER-37.74,-84.29', 'latin1')]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]); head.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([head, payload]);
}
const withExif = (jpg, orientation) => Buffer.concat([jpg.subarray(0, 2), exifApp1(orientation), jpg.subarray(2)]);
// PNG (RGB, filter 0) from RGB pixels.
function png({ width, height, rgb }) {
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) Buffer.from(rgb.subarray(y * width * 3, (y + 1) * width * 3)).copy(raw, y * (width * 3 + 1) + 1);
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(Buffer.concat([Buffer.from(type), data]))); return Buffer.concat([len, Buffer.from(type), data, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const sofSize = (jpg) => { for (let i = 2; i < jpg.length;) { const m = jpg[i + 1]; const len = jpg.readUInt16BE(i + 2); if (m === 0xc0) return { height: jpg.readUInt16BE(i + 5), width: jpg.readUInt16BE(i + 7) }; i += 2 + len; } return null; };
const hasExif = (b) => b.includes(Buffer.from('Exif\0\0', 'latin1')) || b.includes(Buffer.from('GPS-MARKER', 'latin1'));

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  return { scope, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }), pid: p.insertId };
}
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) { chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`)); chunks.push(f.data, Buffer.from('\r\n')); }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (t, fields, files) => { const m = multipart(fields, files); return t.b.request({ method: 'POST', url: `/api/v1/field/photos/upload?project=${t.pid}`, payload: m.payload, headers: m.headers }); };

// ---------- pure ----------
test('codec: encodeJpeg -> decodeJpegDc round trip keeps the picture; tables are complete', () => {
  const jpg = ex.encodeJpeg(halves(160, 96), 85);
  assert.deepEqual(sofSize(jpg), { width: 160, height: 96 });
  const back = ex.decodeJpegDc(jpg);
  assert.deepEqual([back.width, back.height], [20, 12]);
  const px = (x, y) => Array.from(back.rgb.subarray((y * back.width + x) * 3, (y * back.width + x) * 3 + 3));
  const [r1, , b1] = px(2, 6); const [r2, , b2] = px(17, 6);
  assert.ok(r1 > 180 && b1 < 50, `left is red (${px(2, 6)})`);
  assert.ok(b2 > 180 && r2 < 50, `right is blue (${px(17, 6)})`);
  for (const t of [ex.STD_HUFF.acL, ex.STD_HUFF.acC]) assert.equal(new Set(t.symbols).size, 162);
});

test('makeThumb: a big JPEG with GPS + Orientation 6 -> a small upright JPEG with no EXIF', () => {
  const src = withExif(ex.encodeJpeg(halves(1600, 1200), 92), 6);
  assert.ok(hasExif(src));
  const t = ex.makeThumb(src, { inflate: zlib.inflateSync });
  assert.ok(t, 'made');
  assert.equal(t.source, 'decoded');
  assert.ok(t.buffer.length <= ex.THUMB_MAX_BYTES);
  assert.ok(!hasExif(t.buffer), 'no EXIF, no GPS in the thumb');
  assert.deepEqual(sofSize(t.buffer), { width: 300, height: 400 }, 'Orientation 6 applied: portrait, 400 px long side');
  const d = ex.decodeJpegDc(t.buffer);
  const at = (x, y) => Array.from(d.rgb.subarray((y * d.width + x) * 3, (y * d.width + x) * 3 + 3));
  assert.ok(at(19, 5)[0] > 150, 'the left (red) half is now on top');
  assert.ok(at(19, 45)[2] > 150, 'the right (blue) half is now at the bottom');
  // PNG
  const p = ex.makeThumb(png(halves(900, 300)), { inflate: zlib.inflateSync });
  assert.deepEqual(sofSize(p.buffer), { width: 400, height: 133 });
  // Not an image we can read: null (the caller falls back), never a throw.
  assert.equal(ex.makeThumb(Buffer.from('not an image')), null);
  assert.equal(ex.makeThumb(Buffer.from([0xff, 0xd8, 0xff, 0xc2, 0, 4, 0, 0])), null);
});

// ---------- through the API ----------
test('API upload with no thumb -> thumb exists (server), no GPS EXIF, served on the public share link', async () => {
  const t = await tenant('a@example.com');
  const job = await field.createJobTx(t.scope, { customer_name: 'Russ Smith' });
  const original = withExif(ex.encodeJpeg(halves(1200, 900), 90), 6);
  const r = await upload(t, { client_uuid: crypto.randomUUID(), job_id: job.id, stage: 'before' }, [{ name: 'original', filename: 'IMG_9.jpg', type: 'image/jpeg', data: original }]);
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.photo.has_thumb, true, 'the response says it has a thumb');
  const row = await one('SELECT thumb, thumb_source FROM field_photos WHERE id=?', [body.id]);
  assert.equal(row.thumb_source, 'server');
  const thumb = Buffer.from(row.thumb);
  assert.ok(thumb.length <= 150 * 1024);
  assert.ok(!hasExif(thumb), 'stored thumb has no EXIF/GPS');
  assert.deepEqual(sofSize(thumb), { width: 300, height: 400 }, 'orientation applied');
  const own = await t.b.get(`/api/v1/field/photos/${body.id}/thumb?project=${t.pid}`);
  assert.equal(own.statusCode, 200);
  assert.match(own.headers['content-type'], /image\/jpeg/);
  const link = await t.b.post(`/api/v1/field/share-links?project=${t.pid}`, { kind: 'gallery', photo_ids: [body.id], title: 'Smith roof' });
  assert.equal(link.statusCode, 200, link.body);
  const pub = (await app.inject({ method: 'GET', url: `/g/${link.json().token}?format=json` })).json();
  const pubThumb = await app.inject({ method: 'GET', url: pub.photos[0].thumb_url });
  assert.equal(pubThumb.statusCode, 200);
  assert.ok(!hasExif(pubThumb.rawPayload), 'public thumb carries no EXIF/GPS');
  assert.equal(pubThumb.rawPayload.subarray(0, 3).toString('hex'), 'ffd8ff');
});

test('a client thumb is kept as sent (thumb_source client); a PNG upload gets a server JPEG thumb', async () => {
  const t = await tenant('b@example.com');
  const small = ex.encodeJpeg(halves(64, 48), 80);
  const a = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'a.jpg', type: 'image/jpeg', data: ex.encodeJpeg(halves(640, 480), 80) }, { name: 'thumb', filename: 't.jpg', type: 'image/jpeg', data: small }]);
  assert.equal(a.statusCode, 200, a.body);
  const ra = await one('SELECT thumb, thumb_source FROM field_photos WHERE id=?', [a.json().id]);
  assert.equal(ra.thumb_source, 'client');
  assert.deepEqual(Buffer.from(ra.thumb), small);
  const p = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'shot.png', type: 'image/png', data: png(halves(800, 600)) }]);
  assert.equal(p.statusCode, 200, p.body);
  const rp = await one('SELECT thumb, thumb_source FROM field_photos WHERE id=?', [p.json().id]);
  assert.equal(rp.thumb_source, 'server');
  assert.deepEqual(sofSize(Buffer.from(rp.thumb)), { width: 400, height: 300 });
});

test('video: no ffmpeg -> the placeholder (404 thumb, not retried); with ffmpeg present -> a poster frame', async () => {
  const t = await tenant('c@example.com');
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64)]);
  const v = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'clip.mp4', type: 'video/mp4', data: mp4 }]);
  assert.equal(v.statusCode, 200, v.body);
  assert.equal(v.json().photo.has_thumb, false);
  assert.equal((await one('SELECT thumb_source FROM field_photos WHERE id=?', [v.json().id])).thumb_source, 'none');
  assert.equal((await t.b.get(`/api/v1/field/photos/${v.json().id}/thumb?project=${t.pid}`)).statusCode, 404);
  // The toolchain exists (stub): the next video gets the frame it returns, metadata stripped.
  const calls = [];
  const frame = withExif(ex.encodeJpeg(halves(320, 180), 80), 1);
  ingest.setThumbTools({ ffmpeg: async (file, seek) => { calls.push(seek); return frame; } });
  const v2 = await upload(t, { client_uuid: crypto.randomUUID() }, [{ name: 'original', filename: 'clip2.mp4', type: 'video/mp4', data: Buffer.concat([mp4, Buffer.from('x')]) }]);
  assert.equal(v2.statusCode, 200, v2.body);
  assert.equal(v2.json().photo.has_thumb, true);
  const row = await one('SELECT thumb, thumb_source FROM field_photos WHERE id=?', [v2.json().id]);
  assert.equal(row.thumb_source, 'server');
  assert.ok(!hasExif(Buffer.from(row.thumb)));
  assert.deepEqual(calls, [1]);
});

test('lazy: an older photo stored without a thumb gets one on first view', async () => {
  const t = await tenant('d@example.com');
  const bytes = ex.encodeJpeg(halves(800, 600), 85);
  const dir = path.join(STORE, String(t.scope.workspaceId), String(t.pid));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'old.jpg'); fs.writeFileSync(file, bytes);
  const p = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), mime: 'image/jpeg', storage_path: file, upload_status: 'stored' });
  assert.equal(p.has_thumb, false);
  const r = await t.b.get(`/api/v1/field/photos/${p.id}/thumb?project=${t.pid}`);
  assert.equal(r.statusCode, 200);
  assert.equal((await one('SELECT thumb_source FROM field_photos WHERE id=?', [p.id])).thumb_source, 'server');
  // A file outside the storage dir is never read.
  const outside = path.join(os.tmpdir(), `rh-outside-${crypto.randomUUID()}.jpg`); fs.writeFileSync(outside, bytes);
  const o = await photos.insertPhoto(t.scope, { client_uuid: crypto.randomUUID(), mime: 'image/jpeg', storage_path: outside, upload_status: 'stored' });
  assert.equal((await t.b.get(`/api/v1/field/photos/${o.id}/thumb?project=${t.pid}`)).statusCode, 404);
  fs.rmSync(outside, { force: true });
});
