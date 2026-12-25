// test/photo-inbox.pure.test.js — no database, no network. Photo Inbox (2026-10-23): the browser EXIF reader
// (public/photo-exif.js, in a vm sandbox like test/r11-photos.pure.test.js), the GPS auto-file plan and the Google
// Photos helpers that need no server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const src = fs.readFileSync(path.resolve(import.meta.dirname, '../public/photo-exif.js'), 'utf8');
const sandbox = { Math, Date, String, Number, Object, Array, isFinite, DataView, Uint8Array, Error };
sandbox.self = sandbox;
vm.runInNewContext(src, sandbox);
const X = sandbox.RankHubPhotoExif;
const inbox = await import('../src/field/photo-inbox.js');
const gp = await import('../src/field/gphotos.js');

// A minimal big-endian EXIF JPEG: DateTimeOriginal (+ optional OffsetTimeOriginal) and GPS 37°44'24"N 84°17'24"W.
function exifJpeg({ when = '2026:10:22 14:30:05', offset = null, latRef = 'N', lngRef = 'W', gps = true } = {}) {
  const t = new DataView(new ArrayBuffer(400)); let o = 0;
  const u16 = v => { t.setUint16(o, v); o += 2; }; const u32 = v => { t.setUint32(o, v); o += 4; };
  const exifEntries = offset ? 2 : 1;
  const ifd0 = 8; const exifIfd = ifd0 + 2 + 2 * 12 + 4; const exifData = exifIfd + 2 + exifEntries * 12 + 4;
  const offData = exifData + 20; const gpsIfd = offData + (offset ? 8 : 0); const latData = gpsIfd + 2 + 4 * 12 + 4; const lngData = latData + 24; const end = lngData + 24;
  u16(0x4d4d); u16(42); u32(ifd0);
  u16(2); u16(0x8769); u16(4); u32(1); u32(exifIfd); u16(0x8825); u16(4); u32(1); u32(gps ? gpsIfd : 0); u32(0);
  u16(exifEntries); u16(0x9003); u16(2); u32(20); u32(exifData);
  if (offset) { u16(0x9011); u16(2); u32(7); u32(offData); }
  u32(0);
  for (let i = 0; i < 20; i++) t.setUint8(exifData + i, i < when.length ? when.charCodeAt(i) : 0);
  if (offset) for (let i = 0; i < 7; i++) t.setUint8(offData + i, i < offset.length ? offset.charCodeAt(i) : 0);
  o = gpsIfd;
  u16(4);
  u16(1); u16(2); u32(2); t.setUint8(o, latRef.charCodeAt(0)); t.setUint8(o + 1, 0); o += 4;
  u16(2); u16(5); u32(3); u32(latData);
  u16(3); u16(2); u32(2); t.setUint8(o, lngRef.charCodeAt(0)); t.setUint8(o + 1, 0); o += 4;
  u16(4); u16(5); u32(3); u32(lngData);
  u32(0);
  o = latData; u32(37); u32(1); u32(44); u32(1); u32(2400); u32(100);
  o = lngData; u32(84); u32(1); u32(17); u32(1); u32(2400); u32(100);
  const tiff = new Uint8Array(t.buffer, 0, end);
  const out = new Uint8Array(2 + 4 + 6 + end + 2);
  out.set([0xff, 0xd8, 0xff, 0xe1, ((end + 8) >> 8) & 0xff, (end + 8) & 0xff, 0x45, 0x78, 0x69, 0x66, 0, 0]);
  out.set(tiff, 12); out.set([0xff, 0xd9], 12 + end);
  return out.buffer;
}
const plain = v => JSON.parse(JSON.stringify(v));

test('EXIF: DateTimeOriginal with an offset and GPS (N/W) are read', () => {
  const r = plain(X.read(exifJpeg({ offset: '-04:00' })));
  assert.equal(r.taken_at, '2026-10-22T18:30:05.000Z');
  assert.equal(r.lat, 37.74);
  assert.equal(r.lng, -84.29);
});

test('EXIF: without an offset the time is local; S negates the latitude, E keeps the longitude positive', () => {
  const r = plain(X.read(exifJpeg({ latRef: 'S', lngRef: 'E' })));
  assert.equal(r.taken_at, new Date(2026, 9, 22, 14, 30, 5).toISOString());
  assert.equal(r.lat, -37.74);
  assert.equal(r.lng, 84.29);
});

test('EXIF: no GPS block gives a time and null coordinates; not a JPEG or no EXIF gives null', () => {
  const r = plain(X.read(exifJpeg({ gps: false })));
  assert.ok(r.taken_at);
  assert.equal(r.lat, null);
  assert.equal(X.read(new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer), null);
  assert.equal(X.read(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 4, 0, 0]).buffer), null);
  assert.equal(X.read(new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, 2]).buffer), null, 'a truncated APP1 never throws');
  assert.equal(X.toIso('0000:00:00 00:00:00'), null);
  assert.equal(X.toIso('2026:13:01 00:00:00'), null);
});

const A = { id: 1, job_code: '26-101', lat: 37.7400, lng: -84.2900, radius_m: 150 };
const B = { id: 2, job_code: '26-102', lat: 37.7409, lng: -84.2900, radius_m: 150 }; // ~100 m north of A
const FAR = { id: 3, job_code: '26-103', lat: 38.0000, lng: -84.5000, radius_m: 150 };
const NOPIN = { id: 4, job_code: '26-104', lat: null, lng: null, radius_m: 150 };

test('auto-file plan: one circle files, two circles is ambiguous, none is no_match, no GPS is no_gps', () => {
  const plan = inbox.planAutoFile([
    { id: 10, lat: 37.7385, lng: -84.2900 }, // ~167 m south of A: outside A (150 m) and B
    { id: 11, lat: 37.7398, lng: -84.2900 }, // ~22 m from A, ~122 m from B: inside both
    { id: 12, lat: 37.7392, lng: -84.2900 }, // ~89 m from A, ~189 m from B: A only
    { id: 13, lat: 38.0001, lng: -84.5000 }, // FAR only
    { id: 14, lat: null, lng: null },
    { id: 15, lat: 37.7393, lng: -84.2901 }, // A only
  ], [A, B, FAR, NOPIN]);
  assert.deepEqual(plain(plan.groups.map(g => [g.job_id, g.ids])), [[1, [12, 15]], [3, [13]]]);
  assert.deepEqual(plan.ambiguous, [11]);
  assert.deepEqual(plan.no_match, [10]);
  assert.deepEqual(plan.no_gps, [14]);
});

test('auto-file plan: a job with a bigger saved circle catches more; distanceM is metres', () => {
  const plan = inbox.planAutoFile([{ id: 1, lat: 37.7385, lng: -84.2900 }], [{ ...A, radius_m: 400 }]);
  assert.deepEqual(plain(plan.groups[0].ids), [1]);
  const d = inbox.distanceM({ lat: 37.74, lng: -84.29 }, { lat: 37.7409, lng: -84.29 });
  assert.ok(d > 95 && d < 105, String(d));
});

test('default folder names', () => {
  assert.equal(inbox.defaultFolderName('upload', new Date('2026-10-23T15:00:00Z')), 'Upload Oct 23, 2026');
  assert.equal(inbox.defaultFolderName('gphotos', new Date('2026-10-24T02:00:00Z')), 'Google Photos Oct 23, 2026', 'Eastern date (22:00 ET on the 23rd)');
});

test('Google Photos helpers: stable item UUIDs, poll interval, safe return paths', () => {
  const u = gp.itemUuid(7, 'abc');
  assert.match(u, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(gp.itemUuid(7, 'abc'), u);
  assert.notEqual(gp.itemUuid(8, 'abc'), u);
  assert.equal(gp.durationMs('5s'), 5000);
  assert.equal(gp.durationMs('0.5s'), 2000);
  assert.equal(gp.durationMs('600s'), 30000);
  assert.equal(gp.durationMs(undefined), 5000);
  assert.equal(gp.safeNext('/field/photo-inbox?project=3'), '/field/photo-inbox?project=3');
  assert.equal(gp.safeNext('/field/photos?project=3&job=9'), '/field/photos?project=3&job=9');
  assert.equal(gp.safeNext('https://evil.example/field/photo-inbox?project=3'), null);
  assert.equal(gp.safeNext('/field/photo-inbox?project=3&x=//evil'), null);
  assert.equal(gp.safeNext(null), null);
});
