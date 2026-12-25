// test/field.exif-strip.test.js — no database. Public downloads must never carry EXIF GPS (src/field/exif-strip.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripMetadata, stripJpeg, exifOrientation } from '../src/field/exif-strip.js';

const seg = (marker, payload) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(payload.length + 2, 2); return Buffer.concat([h, payload]); };
// Little-endian EXIF: IFD0 with Orientation=6 and a GPS IFD pointer; the GPS IFD holds a latitude ref and a marker string.
function exifApp1({ orientation = 6 } = {}) {
  const t = Buffer.alloc(80);
  t.write('II', 0, 'latin1'); t.writeUInt16LE(42, 2); t.writeUInt32LE(8, 4);
  t.writeUInt16LE(2, 8);
  t.writeUInt16LE(0x0112, 10); t.writeUInt16LE(3, 12); t.writeUInt32LE(1, 14); t.writeUInt16LE(orientation, 18);
  t.writeUInt16LE(0x8825, 22); t.writeUInt16LE(4, 24); t.writeUInt32LE(1, 26); t.writeUInt32LE(38, 30);
  t.writeUInt32LE(0, 34);
  t.writeUInt16LE(1, 38); t.writeUInt16LE(0x0001, 40); t.writeUInt16LE(2, 42); t.writeUInt32LE(2, 44); t.write('N\0', 48, 'latin1');
  t.writeUInt32LE(0, 52);
  t.write('GPSSECRET37.7461', 56, 'latin1');
  return seg(0xe1, Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), t]));
}
const SOI = Buffer.from([0xff, 0xd8]);
const APP0 = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'));
const XMP = seg(0xe1, Buffer.from('http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>GPSSECRET</x:xmpmeta>', 'latin1'));
const IPTC = seg(0xed, Buffer.from('Photoshop 3.0\0GPSSECRET', 'latin1'));
const COM = seg(0xfe, Buffer.from('GPSSECRET comment', 'latin1'));
const DQT = seg(0xdb, Buffer.alloc(65, 1));
const SCAN = Buffer.concat([seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0])), Buffer.from([0x12, 0x34, 0xff, 0x00, 0x56]), Buffer.from([0xff, 0xd9])]);
const jpeg = (...parts) => Buffer.concat([SOI, ...parts, SCAN]);

test('JPEG: EXIF (incl. GPS), XMP, IPTC and comments are removed; Orientation survives; image data is byte-identical', () => {
  const src = jpeg(APP0, exifApp1({ orientation: 6 }), XMP, IPTC, COM, DQT);
  assert.ok(src.includes('GPSSECRET'), 'fixture carries the marker');
  const out = stripMetadata(src);
  assert.ok(out, 'cleaned');
  assert.equal(out.includes('GPSSECRET'), false, 'no GPS / XMP / IPTC / comment bytes left');
  assert.equal(out.includes(Buffer.from([0x88, 0x25])), false, 'no GPS IFD pointer tag');
  assert.deepEqual(out.subarray(0, 2), SOI);
  assert.ok(out.subarray(out.length - SCAN.length).equals(SCAN), 'scan data copied as is');
  assert.ok(out.includes(APP0) && out.includes(DQT), 'JFIF and tables kept');
  const app1 = out.indexOf(Buffer.from([0xff, 0xe1]));
  assert.ok(app1 > 0, 'an Orientation-only EXIF block is written');
  assert.equal(exifOrientation(out.subarray(app1 + 4, app1 + 4 + out.readUInt16BE(app1 + 2) - 2)), 6);
});

test('JPEG: orientation 1 or absent writes no EXIF at all', () => {
  const out = stripJpeg(jpeg(APP0, exifApp1({ orientation: 1 }), DQT));
  assert.equal(out.indexOf(Buffer.from([0xff, 0xe1])), -1);
  assert.deepEqual(stripJpeg(jpeg(APP0, DQT)), jpeg(APP0, DQT), 'a clean JPEG comes back unchanged');
});

test('PNG eXIf/tEXt and WebP EXIF/XMP are removed; HEIC, video and damaged files are refused (null)', () => {
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, data, Buffer.alloc(4)]); };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.alloc(13)), chunk('eXIf', Buffer.from('GPSSECRET')), chunk('tEXt', Buffer.from('loc\0GPSSECRET')), chunk('IDAT', Buffer.alloc(4, 7)), chunk('IEND', Buffer.alloc(0))]);
  const p = stripMetadata(png);
  assert.ok(p && !p.includes('GPSSECRET') && p.includes('IDAT') && p.includes('IEND'));
  const rc = (type, data) => { const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data, data.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
  const vp8x = Buffer.alloc(10); vp8x[0] = 0x08 | 0x04;
  const body = Buffer.concat([rc('VP8X', vp8x), rc('VP8 ', Buffer.alloc(10, 3)), rc('EXIF', Buffer.from('GPSSECRET')), rc('XMP ', Buffer.from('GPSSECRET!'))]);
  const head = Buffer.alloc(12); head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(body.length + 4, 4); head.write('WEBP', 8, 'latin1');
  const w = stripMetadata(Buffer.concat([head, body]));
  assert.ok(w && !w.includes('GPSSECRET'));
  assert.equal(w.readUInt32LE(4), w.length - 8, 'RIFF size fixed');
  assert.equal(w[20] & 0x0c, 0, 'VP8X EXIF/XMP flags cleared');
  const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic', 'latin1'), Buffer.alloc(16)]);
  assert.equal(stripMetadata(heic), null);
  assert.equal(stripMetadata(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(16)])), null);
  assert.equal(stripMetadata(Buffer.concat([SOI, Buffer.from([0xff, 0xe1, 0xff, 0xff, 1, 2])])), null, 'truncated segment');
});

// ---- r7 (PR #101 review): everything after the primary image's EOI, progressive scans, MPF, GIF XMP ----
const sos = () => seg(0xda, Buffer.from([1, 1, 0, 0, 0x3f, 0]));
const DHT = seg(0xc4, Buffer.alloc(20, 2));
// Entropy data with a stuffed 0xFF00, a restart marker and fill bytes, so a naive "first 0xFFD9" or "first 0xFF" walk fails.
const ECS1 = Buffer.from([0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33, 0xff, 0xd7, 0x44]);
const ECS2 = Buffer.from([0x55, 0xff, 0x00, 0x66]);
const EOI = Buffer.from([0xff, 0xd9]);
const MPF = seg(0xe2, Buffer.from('MPF\0MM\0*\0\0\0\x08GPSSECRET-index', 'latin1'));
const ICC = seg(0xe2, Buffer.concat([Buffer.from('ICC_PROFILE\0\x01\x01', 'latin1'), Buffer.alloc(16, 9)]));

test('JPEG: MPF secondary image (own EXIF + GPS) and a Motion Photo MP4 trailer after the primary EOI are cut', () => {
  const primary = Buffer.concat([SOI, APP0, exifApp1({ orientation: 6 }), MPF, ICC, DQT, DHT, sos(), ECS1, DHT, sos(), ECS2, Buffer.from([0xff, 0xff]), EOI]);
  const secondary = Buffer.concat([SOI, exifApp1({ orientation: 1 }), DQT, sos(), Buffer.from([0x77]), EOI]);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42', 'latin1'), Buffer.alloc(8), Buffer.from('\xa9xyz+37.7461-084.2947/ GPSSECRET-MP4', 'latin1')]);
  const src = Buffer.concat([primary, secondary, mp4]);
  const out = stripMetadata(src);
  assert.ok(out, 'cleaned');
  assert.equal(out.includes('GPSSECRET'), false, 'no GPS from the primary, the MPF index, the secondary image or the MP4');
  assert.equal(out.includes('+37.7461'), false, 'no MP4 location string');
  assert.equal(out.includes('ftyp'), false, 'no MP4 trailer');
  assert.equal(out.includes('MPF\0'), false, 'MPF index dropped');
  assert.ok(out.includes(ICC), 'the ICC profile (also APP2) stays');
  assert.deepEqual(out.subarray(out.length - 2), EOI, 'ends at the primary EOI');
  assert.equal(out.indexOf(SOI, 2), -1, 'no second SOI (secondary image) left');
  assert.ok(out.includes(Buffer.concat([sos(), ECS1, DHT, sos(), ECS2])), 'both progressive scans and the DHT between them kept byte-identical');
});

test('JPEG: a scan with no EOI (truncated) is refused, not served as is', () => {
  assert.equal(stripJpeg(Buffer.concat([SOI, DQT, sos(), ECS1])), null);
});

test('PNG and WebP: bytes appended after IEND / past the RIFF size are dropped', () => {
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, data, Buffer.alloc(4)]); };
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', Buffer.alloc(13)), chunk('IDAT', Buffer.alloc(4, 7)), chunk('IEND', Buffer.alloc(0))]);
  const p = stripMetadata(Buffer.concat([png, Buffer.from('GPSSECRET trailer', 'latin1')]));
  assert.ok(p && p.equals(png), 'PNG ends at IEND');
  const rc = (type, data) => { const h = Buffer.alloc(8); h.write(type, 0, 'latin1'); h.writeUInt32LE(data.length, 4); return Buffer.concat([h, data]); };
  const body = rc('VP8 ', Buffer.alloc(10, 3));
  const head = Buffer.alloc(12); head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(body.length + 4, 4); head.write('WEBP', 8, 'latin1');
  const w = stripMetadata(Buffer.concat([head, body, Buffer.from('GPSSECRET trailer', 'latin1')]));
  assert.ok(w && !w.includes('GPSSECRET') && w.length === 12 + body.length);
});

test('GIF: XMP / comment / plain-text extensions and trailing bytes go; frames, GCE and the NETSCAPE loop stay', () => {
  const sub = (data) => { const parts = []; for (let i = 0; i < data.length; i += 255) { const c = data.subarray(i, i + 255); parts.push(Buffer.from([c.length]), c); } parts.push(Buffer.from([0])); return Buffer.concat(parts); };
  const head = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([2, 0, 2, 0, 0x80, 0, 0]), Buffer.alloc(6, 0xaa)]); // 2x2, 2-colour GCT
  const loop = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('NETSCAPE2.0', 'latin1'), Buffer.from([3, 1, 0, 0, 0])]);
  const xmp = Buffer.concat([Buffer.from([0x21, 0xff, 11]), Buffer.from('XMP DataXMP', 'latin1'), sub(Buffer.from('<x:xmpmeta>GPSSECRET 37.7461</x:xmpmeta>', 'latin1'))]);
  const com = Buffer.concat([Buffer.from([0x21, 0xfe]), sub(Buffer.from('GPSSECRET comment', 'latin1'))]);
  const txt = Buffer.concat([Buffer.from([0x21, 0x01, 12]), Buffer.alloc(12), sub(Buffer.from('GPSSECRET text', 'latin1'))]);
  const gce = Buffer.from([0x21, 0xf9, 4, 0, 10, 0, 0, 0]);
  const frame = Buffer.concat([Buffer.from([0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0]), Buffer.from([2]), sub(Buffer.from([0x44, 0x01]))]);
  const src = Buffer.concat([head, loop, xmp, com, gce, txt, frame, Buffer.from([0x3b]), Buffer.from('GPSSECRET after trailer', 'latin1')]);
  const out = stripMetadata(src);
  assert.ok(out, 'cleaned');
  assert.equal(out.includes('GPSSECRET'), false);
  assert.equal(out.includes('XMP DataXMP'), false);
  assert.deepEqual(out, Buffer.concat([head, loop, gce, frame, Buffer.from([0x3b])]));
  assert.equal(stripMetadata(Buffer.concat([head, frame])), null, 'no trailer: refused');
});
