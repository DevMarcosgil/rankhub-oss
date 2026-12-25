// test/r12-photos-inbox.png-bomb.test.js — round 12 fix: the server-made PNG thumb (BUG-020, decodePng in
// src/field/exif-strip.js) must not let a small, crafted PNG (a decompression bomb) drive the server to large CPU or
// memory use. It is reachable logged out (guest upload on a share link). Dimensions and decompressed size are capped
// from IHDR before inflating; inflate is capped at the size IHDR promises. Over the cap: no thumb, original kept.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r12-pngbomb-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const share = await import('../src/field/share.js');
const ingest = await import('../src/field/photo-ingest.js');
const ex = await import('../src/field/exif-strip.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => {
  try { ingest.setThumbTools({ ffmpeg: false }); await app?.close(); } finally {
    await closePool();
    fs.rmSync(STORE, { recursive: true, force: true });
  }
});
beforeEach(async () => { await resetTables(); ingest.setThumbTools({ ffmpeg: false }); });

// ---------- fixtures ----------
const chunk = (t, d) => {
  const l = Buffer.alloc(4); l.writeUInt32BE(d.length);
  const td = Buffer.concat([Buffer.from(t, 'latin1'), d]);
  const c = Buffer.alloc(4); c.writeUInt32BE(zlib.crc32(td));
  return Buffer.concat([l, td, c]);
};
// A PNG whose IHDR says W x H (colour type `color`, `depth` bits) and whose IDAT inflates to `rawBytes` zero bytes
// (filter 0, all-black / transparent pixels). Zeros compress about 1000:1, so the file stays small.
function pngOf(W, H, { depth = 8, color = 6, rawBytes = null } = {}) {
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[color];
  const need = H * (Math.ceil((W * ch * depth) / 8) + 1);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = depth; ihdr[9] = color;
  const idat = zlib.deflateSync(Buffer.alloc(rawBytes ?? need), { level: 9 });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
let bomb6000 = null; // built once: 6000 x 6000, 16-bit RGBA
const bigBomb = () => (bomb6000 ||= pngOf(6000, 6000, { depth: 16 }));
// zlib.inflateSync, recording each call's options and output size.
function spyInflate() {
  const calls = [];
  const fn = (data, opts) => {
    const c = { opts: opts || null, out: -1, threw: false }; calls.push(c);
    try { const r = zlib.inflateSync(data, opts); c.out = r.length; return r; } catch (e) { c.threw = true; throw e; }
  };
  return { fn, calls };
}
function multipart(fields, files) {
  const boundary = `----rh${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const [k, v] of Object.entries(fields)) chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) { chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.type}\r\n\r\n`)); chunks.push(f.data, Buffer.from('\r\n')); }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

// ---------- pure ----------
test('decodePng: a dimension bomb (6000 x 6000, 16-bit RGBA = 288 MB of pixels) is refused before inflating', () => {
  const bomb = bigBomb();
  assert.ok(bomb.length < 1024 * 1024, `the file is small (${bomb.length} bytes)`);
  const spy = spyInflate();
  const t0 = Date.now();
  assert.equal(ex.decodePng(bomb, spy.fn), null);
  assert.equal(spy.calls.length, 0, 'never inflated');
  assert.equal(ex.makeThumb(bomb, { inflate: spy.fn }), null, 'no thumb');
  assert.ok(Date.now() - t0 < 1000, `fast (${Date.now() - t0} ms)`);
});

test('decodePng: within the pixel cap but over the decompressed-size cap (4000 x 4000, 16-bit RGBA) is refused', () => {
  assert.ok(4000 * 4000 <= ex.PNG_MAX_PIXELS);
  const spy = spyInflate();
  assert.equal(ex.decodePng(pngOf(4000, 4000, { depth: 16 }), spy.fn), null);
  assert.equal(spy.calls.length, 0, 'never inflated');
});

test('decodePng: an IDAT that inflates past what IHDR promises is cut off at that size', () => {
  const W = 1000; const H = 1000; const need = H * (W * 4 + 1);
  const lying = pngOf(W, H, { rawBytes: 96 * 1024 * 1024 }); // 4 MB promised, 96 MB in the stream
  const spy = spyInflate();
  const img = ex.decodePng(lying, spy.fn);
  assert.equal(spy.calls.length, 1);
  assert.equal(spy.calls[0].opts?.maxOutputLength, need, 'inflate is capped at the IHDR size');
  assert.ok(spy.calls[0].out <= need, `never more than ${need} bytes out (got ${spy.calls[0].out})`);
  assert.equal(img, null, 'a stream longer than its header is not decoded');
});

test('decodePng: an ordinary PNG under the caps still decodes', () => {
  const spy = spyInflate();
  const img = ex.decodePng(pngOf(1200, 800, { color: 2 }), spy.fn);
  assert.ok(img, 'decoded');
  assert.deepEqual([img.width, img.height, img.fullWidth, img.fullHeight], [400, 267, 1200, 800]);
  assert.equal(spy.calls[0].threw, false);
});

// ---------- through the logged-out guest upload ----------
test('guest upload (no login) of a PNG bomb: 200, original stored, no server thumb, answered quickly', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'o@example.com', password: 'longenough123', workspaceName: 'WS bomb' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'bomb.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const job = await field.createJobTx(scope, { customer_name: 'Test Customer' });
  const link = await share.createShareLink(scope, { kind: 'guest', job_id: job.id, allow_upload: true });
  const guest = createBrowser(app);
  await guest.get(`/g/${link.token}`);
  const bomb = bigBomb();
  const m = multipart({ client_uuid: crypto.randomUUID(), guest_name: 'Visitor' }, [{ name: 'original', filename: 'x.png', type: 'image/png', data: bomb }]);
  const t0 = Date.now();
  const r = await guest.request({ method: 'POST', url: `/g/${link.token}/upload`, payload: m.payload, headers: m.headers });
  const ms = Date.now() - t0;
  assert.equal(r.statusCode, 200, r.body);
  const row = await one('SELECT thumb IS NOT NULL AS has_thumb, thumb_source, storage_path, bytes FROM field_photos WHERE id=?', [r.json().id]);
  assert.equal(Number(row.has_thumb), 0, 'no thumb');
  assert.equal(row.thumb_source, 'none', 'marked so it is not retried');
  assert.ok(row.storage_path && fs.existsSync(row.storage_path), 'the original is kept');
  assert.ok(ms < 5000, `answered in ${ms} ms`);
});
