// test/camera.ios.test.js — no database. iPhone Safari limits the Field camera must live within (fix-photos-camera
// 2026-10-06), checked on public/camera-core.js in a vm sandbox like test/camera.queue.test.js:
//   - a canvas over 16,777,216 px (iOS's canvas area cap) cannot be exported: toBlob hands back null. Every quality
//     (Ultra keeps the camera size; an imported 48 MP iPhone photo is 8064 x 6048) must be planned under it;
//   - Safari Private Browsing refuses Blobs in IndexedDB ("Error preparing Blob/File data to be stored in object
//     store"), and Blobs read back from IndexedDB on iOS can be unreadable: the queue stores { buffer, type } and
//     turns it back into a Blob when it sends;
//   - Safari's MediaRecorder records MP4, not WebM: the upload names and types the file from what was recorded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/camera-core.js'), 'utf8');
const sandbox = { crypto: webcrypto, FormData, Blob, ArrayBuffer, Math, Date, String, Number, Object, Array, isFinite, Uint8Array, Error };
sandbox.self = sandbox;
vm.runInNewContext(src, sandbox);
const C = sandbox.RankHubCameraCore;
const IOS_MAX = 16777216;

test('every quality plans a canvas under the iOS 16.7 MP cap, keeping the aspect and never upscaling', () => {
  assert.equal(C.MAX_CANVAS_PIXELS, IOS_MAX);
  for (const q of ['normal', 'high', 'superfine', 'ultra']) {
    for (const [w, h] of [[8064, 6048], [6048, 8064], [4032, 3024], [5712, 4284], [1920, 1440], [640, 480]]) {
      const s = C.canvasSize(w, h, C.qualityPixels(q));
      assert.ok(s.width * s.height <= IOS_MAX, `${q} ${w}x${h} -> ${s.width}x${s.height} is over the cap`);
      assert.ok(s.width <= w && s.height <= h, `${q} ${w}x${h} never upscales`);
      assert.ok(Math.abs(s.width / s.height - w / h) < 0.01, `${q} ${w}x${h} keeps its aspect`);
      assert.ok(s.width >= 1 && s.height >= 1);
    }
  }
  assert.deepEqual(JSON.parse(JSON.stringify(C.canvasSize(4032, 3024, 0))), { width: 4032, height: 3024 }, 'Ultra keeps a 12 MP frame as is');
  assert.deepEqual(JSON.parse(JSON.stringify(C.canvasSize(1920, 1440, 1920))), { width: 1920, height: 1440 });
});

test('a queue item may hold { buffer, type } instead of Blobs; the upload turns them back into typed files', async () => {
  const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  const item = { client_uuid: C.uuid(), original: { buffer: bytes.buffer.slice(0), type: 'image/jpeg' }, thumb: { buffer: bytes.buffer.slice(0), type: 'image/jpeg' }, meta: { stage: 'before', job_id: 7 } };
  assert.doesNotThrow(() => C.validateItem(item));
  const fd = C.buildFormData(item, FormData);
  const orig = fd.get('original'); const thumb = fd.get('thumb');
  assert.equal(orig.type, 'image/jpeg'); assert.equal(orig.size, bytes.length); assert.match(orig.name, /\.jpg$/);
  assert.deepEqual([...new Uint8Array(await orig.arrayBuffer())], [...bytes]);
  assert.equal(thumb.type, 'image/jpeg'); assert.match(thumb.name, /-thumb\.jpg$/);
  assert.equal(fd.get('job_id'), '7');
  // An empty buffer is no file at all.
  assert.throws(() => C.validateItem({ ...item, original: { buffer: new ArrayBuffer(0), type: 'image/jpeg' } }), /no original/);
  assert.throws(() => C.validateItem({ ...item, thumb: { buffer: new ArrayBuffer(0), type: 'image/jpeg' } }), /no thumb/);
});

test('an empty Blob is refused before it is queued (a canvas that could not export)', () => {
  const ok = new Blob(['x'], { type: 'image/jpeg' });
  assert.throws(() => C.validateItem({ client_uuid: C.uuid(), original: new Blob([], { type: 'image/jpeg' }), thumb: ok, meta: {} }), /no original/);
  assert.throws(() => C.validateItem({ client_uuid: C.uuid(), original: ok, thumb: new Blob([], { type: 'image/jpeg' }), meta: {} }), /no thumb/);
});

test('Safari MP4 recordings upload as video/mp4 named .mp4; codec parameters are dropped from the type', () => {
  const thumb = new Blob(['t'], { type: 'image/jpeg' });
  for (const [type, ext, mime] of [['video/mp4', 'mp4', 'video/mp4'], ['video/mp4;codecs=avc1,mp4a.40.2', 'mp4', 'video/mp4'], ['video/webm;codecs=vp9,opus', 'webm', 'video/webm'], ['video/quicktime', 'mov', 'video/quicktime']]) {
    const fd = C.buildFormData({ client_uuid: C.uuid(), original: new Blob(['v'], { type }), thumb, meta: { kind: 'video' } }, FormData);
    assert.match(fd.get('original').name, new RegExp(`\\.${ext}$`), type);
    assert.equal(fd.get('original').type, mime, type);
  }
  assert.equal(C.baseMime('video/mp4; codecs="avc1"'), 'video/mp4');
  assert.equal(C.baseMime(''), '');
});
