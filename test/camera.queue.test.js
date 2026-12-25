// test/camera.queue.test.js — no database. public/camera-core.js is a plain script; evaluate it in a vm sandbox.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/camera-core.js'), 'utf8');
const sandbox = { crypto: webcrypto, FormData, Blob, Math, Date, String, Number, Object, Array, isFinite, Uint8Array, Error };
sandbox.self = sandbox;
vm.runInNewContext(src, sandbox);
const raw = sandbox.RankHubCameraCore;
// Objects made inside the vm are from another realm; round-trip them so deepStrictEqual compares plain values.
const plain = (v) => JSON.parse(JSON.stringify(v));
const C = new Proxy(raw, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { const r = t[k](...a); return r && typeof r === 'object' && !(r instanceof FormData) ? plain(r) : r; } : t[k]) });

const good = (over = {}) => ({ client_uuid: C.uuid(), original: new Blob(['x'], { type: 'image/jpeg' }), thumb: new Blob(['t'], { type: 'image/jpeg' }), meta: { stage: 'before' }, ...over });

test('quality maps to 1280 / 1920 / 2560 / original', () => {
  assert.deepEqual([C.qualityPixels('normal'), C.qualityPixels('high'), C.qualityPixels('superfine'), C.qualityPixels('ultra')], [1280, 1920, 2560, 0]);
  assert.equal(C.qualityPixels('bogus'), 1920);
  assert.deepEqual(C.fitSize(4000, 3000, 1920), { width: 1920, height: 1440 });
  assert.deepEqual(C.fitSize(4000, 3000, 0), { width: 4000, height: 3000 }, 'Ultra = no resize');
  assert.deepEqual(C.fitSize(800, 600, 1920), { width: 800, height: 600 }, 'never upscales');
  assert.deepEqual(C.fitSize(3000, 4000, 400), { width: 300, height: 400 });
});

test('aspect crop is centered', () => {
  const c = C.cropToAspect(1920, 1080, 4 / 3);
  assert.deepEqual(c, { sx: 240, sy: 0, sw: 1440, sh: 1080 });
  assert.equal(C.cropToAspect(1080, 1920, 16 / 9).sw, 1080, 'portrait follows the source');
});

test('jobs sort by haversine distance; jobs without coordinates go last in order; no GPS keeps order', () => {
  const jobs = [{ id: 1, lat: 38.30, lng: -84.30 }, { id: 2 }, { id: 3, lat: 37.75, lng: -84.29 }, { id: 4, lat: 37.76, lng: -84.30 }, { id: 5 }];
  const here = { lat: 37.7479, lng: -84.2947 }; // Richmond KY
  assert.deepEqual(C.sortJobsByDistance(jobs, here).map(j => j.id), [3, 4, 1, 2, 5]);
  assert.deepEqual(C.sortJobsByDistance(jobs, null).map(j => j.id), [1, 2, 3, 4, 5]);
  assert.ok(Math.abs(C.haversineKm(37.7479, -84.2947, 38.0406, -84.5037) - 36) < 3, 'Richmond to Lexington is about 36 km');
  assert.equal(C.sortJobsByDistance(jobs, here)[0].distance_km < 1, true);
});

test('FormData carries exactly the contract fields and both files; empty fields are omitted', () => {
  const item = good({ meta: { job_id: 12, stage: 'damage', taken_at: '2026-10-04T12:00:00.000Z', lat: 37.7, lng: -84.3, gps_accuracy_m: 9, caption: 'Hail hits', caption_source: 'voice', device: 'Pixel', checklist_item_id: 42, kind: 'photo', width: 100 } });
  const fd = C.buildFormData(item, FormData);
  const keys = [...fd.keys()].sort();
  assert.deepEqual(keys, ['caption', 'caption_source', 'checklist_item_id', 'client_uuid', 'device', 'gps_accuracy_m', 'job_id', 'lat', 'lng', 'original', 'stage', 'taken_at', 'thumb']);
  assert.equal(fd.get('client_uuid'), item.client_uuid);
  assert.equal(fd.get('caption_source'), 'voice');
  assert.equal(fd.get('job_id'), '12');
  const bare = C.buildFormData(good({ meta: { job_id: null, stage: 'other', caption: '' } }), FormData);
  assert.ok(!bare.has('job_id') && !bare.has('caption') && !bare.has('lat'), 'Needs job = no job_id');
  const video = C.buildFormData(good({ original: new Blob(['v'], { type: 'video/webm' }) }), FormData);
  assert.match(video.get('original').name, /\.webm$/);
});

test('MUST FAIL: an item without client_uuid is rejected before any upload', () => {
  assert.throws(() => C.buildFormData(good({ client_uuid: undefined }), FormData), /no client_uuid/);
  assert.throws(() => C.buildFormData(good({ client_uuid: '' }), FormData), /no client_uuid/);
  assert.throws(() => C.validateItem(null), /missing/);
  assert.throws(() => C.validateItem(good({ thumb: null })), /no thumb/);
  assert.throws(() => C.validateItem(good({ meta: { stage: 'nonsense' } })), /unknown stage/);
  assert.doesNotThrow(() => C.validateItem(good()));
});

test('uuid is unique and well formed; backoff doubles to a cap; statuses classify', () => {
  const a = C.uuid(); assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); assert.notEqual(a, C.uuid());
  assert.deepEqual([1, 2, 3].map(C.backoffMs), [2000, 4000, 8000]);
  assert.equal(C.backoffMs(40), 300000);
  assert.deepEqual([200, 500, 429, 400, 403, 413].map(C.classifyStatus), ['done', 'retry', 'retry', 'failed', 'failed', 'too_large']);
});

test('stamp lines show date-time and GPS only when known', () => {
  const d = new Date(2026, 9, 4, 8, 5);
  assert.deepEqual(C.stampLines(d, null), ['2026-10-04 08:05']);
  assert.deepEqual(C.stampLines(d, { lat: 37.7479, lng: -84.2947 }), ['2026-10-04 08:05', '37.74790, -84.29470']);
});

test('project is sent; csrf meta parses; Retry-After is honored', () => {
  const fd = C.buildFormData(good({ meta: { project: 5, stage: 'other' } }), FormData);
  assert.equal(fd.get('project'), '5');
  assert.equal(C.parseCsrfMeta('<head><meta name="csrf-token" content="abc.def_1"></head>'), 'abc.def_1');
  assert.equal(C.parseCsrfMeta('<html></html>'), '');
  assert.equal(C.retryAfterMs('30'), 30000);
  assert.equal(C.retryAfterMs(''), 0);
  assert.equal(C.retryAfterMs('999999'), 3600000, 'capped at an hour');
});
