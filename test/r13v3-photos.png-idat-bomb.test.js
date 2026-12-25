// test/r13v3-photos.png-idat-bomb.test.js — round 13 T6, third review (2026-10-06): the PNG decompression bomb must be
// closed through the IDAT stream, not only through the IHDR-claimed size. pdf-lib's embedPng (UPNG + fflate
// unzlibSync, no size limit) inflates the whole IDAT stream whatever IHDR says, and zTXt / iTXt text chunks too.
//   1. src/util/png-guard.js guardPng: an honest-small header over an IDAT that inflates to ~1.2 GB is refused (413)
//      fast and without the memory; a lying header (huge claim, tiny data) is refused; a header/data mismatch is
//      refused; zTXt / iTXt / APNG chunks are stripped; valid PNGs (gray, RGB, RGBA, palette + tRNS, 1-bit, 16-bit,
//      Adam7 interlaced) pass with the same pixels.
//   2. scanToPdf (src/field/photos-detail.js) refuses the IDAT bomb before pdf-lib and survives a zTXt bomb; a normal
//      PNG page still becomes a one-page PDF; the per-request pixel cap holds.
//   3. POST /api/v1/field/scans?format=pdf (jobs.view crew login, JSON base64, under the 2 MB body limit): 413 fast.
//   4. The other pdf-lib PNG embeds (proposal photos, drawn signature, logos) go through embedPngSafe.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-r13v3-idat-'));
process.env.FILE_STORAGE_DIR = STORE;
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const team = await import('../src/field/team.js');
const detail = await import('../src/field/photos-detail.js');
const { PDFDocument } = await import('@cantoo/pdf-lib');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(STORE, { recursive: true, force: true }); });
beforeEach(resetTables);

// ---------- fixtures ----------
const chunk = (t, d) => {
  const l = Buffer.alloc(4); l.writeUInt32BE(d.length);
  const td = Buffer.concat([Buffer.from(t, 'latin1'), d]);
  const c = Buffer.alloc(4); c.writeUInt32BE(zlib.crc32(td));
  return Buffer.concat([l, td, c]);
};
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ihdr = (w, h, depth = 8, color = 0, interlace = 0) => { const d = Buffer.alloc(13); d.writeUInt32BE(w, 0); d.writeUInt32BE(h, 4); d[8] = depth; d[9] = color; d[12] = interlace; return chunk('IHDR', d); };
const png = (head, ...rest) => Buffer.concat([SIG, head, ...rest, chunk('IEND', Buffer.alloc(0))]);

// A zlib stream that inflates to `total` zero bytes without ever holding them: one raw-deflate segment of 16 MB of
// zeros ended by a FULL flush (no history carried over, so copies of it chain), repeated, then a final empty block.
const SEG = 16 * 1024 * 1024;
let segCache = null;
function zeroZlib(total) {
  segCache ??= zlib.deflateRawSync(Buffer.alloc(SEG), { level: 9, finishFlush: zlib.constants.Z_FULL_FLUSH });
  const n = Math.ceil(total / SEG);
  const adler = Buffer.alloc(4); adler.writeUInt32BE((((n * SEG) % 65521) * 65536 + 1) >>> 0);
  return Buffer.concat([Buffer.from([0x78, 0xda]), ...Array(n).fill(segCache), Buffer.from([0x03, 0x00]), adler]);
}
const GB12 = 1.2e9;
// header says 100 x 100 gray (10,100 decoded bytes); the IDAT inflates to ~1.2 GB
const idatBomb = () => png(ihdr(100, 100), chunk('IDAT', zeroZlib(GB12)));
// header says 5000 x 5000 (25 M pixels); the data is a few bytes
const lyingHeader = () => png(ihdr(5000, 5000), chunk('IDAT', zlib.deflateSync(Buffer.alloc(10))));
// a valid 8 x 8 gray PNG
const gray = (w = 8, h = 8, v = 128) => { const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w, v)]); return png(ihdr(w, h), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(h).fill(row))))); };
// a valid image carrying a zTXt chunk whose text inflates to ~1.2 GB
const ztxtBomb = () => { const g = gray(); const iend = g.length - 12; return Buffer.concat([g.subarray(0, iend), chunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0', 'latin1'), zeroZlib(GB12)])), g.subarray(iend)]); };

// Adam7-interlaced RGB image whose pixel (x, y) = [x*20, y*20, 99]
function interlacedRgb(w, h) {
  const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
  const parts = [];
  for (const [x0, y0, dx, dy] of passes) {
    for (let y = y0; y < h; y += dy) {
      const px = []; for (let x = x0; x < w; x += dx) px.push(x * 20, y * 20, 99);
      if (px.length) parts.push(Buffer.from([0, ...px]));
    }
  }
  return png(ihdr(w, h, 8, 2, 1), chunk('IDAT', zlib.deflateSync(Buffer.concat(parts))));
}

async function measure(fn) {
  global.gc?.();
  const rss0 = process.memoryUsage().rss; const t0 = Date.now();
  let err = null; let val;
  try { val = await fn(); } catch (e) { err = e; }
  return { err, val, ms: Date.now() - t0, grewMb: (process.memoryUsage().rss - rss0) / 1048576 };
}

// ---------- 1. the guard ----------
test('fixtures are what they claim: the IDAT bomb is ~1 MB on the wire and inflates past 1 GB', () => {
  const b = idatBomb();
  assert.ok(b.length < 1.5 * 1024 * 1024, `bomb is ${b.length} bytes`);
  // count the inflated size in streaming fashion (never holding it)
  const inf = zlib.inflateSync(zeroZlib(64 * 1024 * 1024));
  assert.equal(inf.length, 64 * 1024 * 1024, 'the chained-segment stream is a valid zlib stream');
});

test('guardPng: honest-small header over a huge IDAT is refused (413) fast, without the memory', async () => {
  const { guardPng } = await import('../src/util/png-guard.js');
  const bomb = idatBomb();
  const r = await measure(() => guardPng(bomb));
  assert.ok(r.err, 'must throw');
  assert.equal(r.err.status, 413, r.err.message);
  assert.match(r.err.message, /inflates past/);
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
  assert.ok(r.grewMb < 200, `memory grew ${r.grewMb.toFixed(0)} MB`);
});

test('guardPng: a lying header, a short stream, junk data and bad formats are refused', async () => {
  const { guardPng } = await import('../src/util/png-guard.js');
  assert.throws(() => guardPng(lyingHeader()), e => e.status === 413 && /too large/.test(e.message));
  assert.throws(() => guardPng(png(ihdr(100, 100), chunk('IDAT', zlib.deflateSync(Buffer.alloc(50))))), e => e.status === 400 && /does not match/.test(e.message), 'short stream');
  assert.throws(() => guardPng(png(ihdr(8, 8), chunk('IDAT', Buffer.from('not zlib at all')))), e => e.status === 400);
  assert.throws(() => guardPng(png(ihdr(8, 8, 3, 2), chunk('IDAT', zlib.deflateSync(Buffer.alloc(72))))), e => e.status === 400, 'RGB at 3 bits is not a PNG format');
  assert.throws(() => guardPng(png(ihdr(8, 8, 8, 3), chunk('IDAT', zlib.deflateSync(Buffer.alloc(72))))), e => e.status === 400, 'palette without PLTE');
  assert.throws(() => guardPng(gray().subarray(0, 40)), e => e.status === 400, 'truncated');
  assert.throws(() => guardPng(Buffer.from('nope')), e => e.status === 400);
  assert.throws(() => guardPng(png(ihdr(0, 8), chunk('IDAT', zlib.deflateSync(Buffer.alloc(1))))), e => e.status === 400, 'zero width');
  // over the decoded-bytes cap even though under the pixel cap (16-bit RGBA 4000 x 4000 = 128 MB)
  assert.throws(() => guardPng(png(ihdr(4000, 4000, 16, 6), chunk('IDAT', zlib.deflateSync(Buffer.alloc(10))))), e => e.status === 413);
});

test('guardPng: valid PNGs pass with the same pixels; text/ICC/APNG chunks are dropped; interlaced works', async () => {
  const { guardPng, pngRawSize } = await import('../src/util/png-guard.js');
  const g = guardPng(gray(8, 8, 77));
  assert.deepEqual([g.width, g.height, g.raw], [8, 8, 72]);
  // RGBA 8-bit, palette + tRNS, 1-bit gray, 16-bit gray
  const rgba = png(ihdr(3, 2, 8, 6), chunk('IDAT', zlib.deflateSync(Buffer.concat([Buffer.from([0]), Buffer.alloc(12, 200), Buffer.from([0]), Buffer.alloc(12, 10)]))));
  assert.equal(guardPng(rgba).raw, 26);
  const pal = png(ihdr(4, 1, 8, 3), chunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0])), chunk('tRNS', Buffer.from([0])), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0, 1, 0, 1]))));
  const p = guardPng(pal).png;
  assert.ok(p.includes(Buffer.from('PLTE')) && p.includes(Buffer.from('tRNS')), 'palette and transparency kept');
  assert.equal(guardPng(png(ihdr(9, 2, 1, 0), chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0xaa, 0x80, 0, 0x55, 0]))))).raw, 6);
  assert.equal(guardPng(png(ihdr(2, 2, 16, 0), chunk('IDAT', zlib.deflateSync(Buffer.alloc(10))))).raw, 10);
  // stripped chunks
  const z = guardPng(ztxtBomb()).png;
  assert.ok(!z.includes(Buffer.from('zTXt')), 'zTXt dropped');
  // Adam7: 10 x 7 RGB; the decoded size is the seven sub-images' rows
  assert.equal(pngRawSize(10, 7, 8, 2, 1), [[2, 1], [1, 1], [3, 1], [2, 2], [5, 2], [5, 4], [10, 3]].reduce((n, [pw, ph]) => n + ph * (pw * 3 + 1), 0));
  const il = interlacedRgb(10, 7);
  const gi = guardPng(il);
  assert.equal(gi.raw, pngRawSize(10, 7, 8, 2, 1));
  // the rebuilt PNG decodes (pdf-lib) to the same size, interlace intact
  const doc = await PDFDocument.create();
  const img = await doc.embedPng(gi.png);
  assert.deepEqual([img.width, img.height], [10, 7]);
});

// ---------- 2. scanToPdf ----------
test('scanToPdf: the IDAT bomb page is refused (413) before pdf-lib, fast and without the memory', async () => {
  const bomb = idatBomb();
  const r = await measure(() => detail.scanToPdf([bomb]));
  assert.ok(r.err, `must be refused (it resolved after ${r.ms} ms, memory +${r.grewMb.toFixed(0)} MB)`);
  assert.equal(r.err.statusCode, 413, r.err.message);
  assert.match(r.err.message, /Page 1/);
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
  assert.ok(r.grewMb < 200, `memory grew ${r.grewMb.toFixed(0)} MB`);
});

test('scanToPdf: a zTXt bomb never reaches pdf-lib (the chunk is stripped, the page still files)', async () => {
  const r = await measure(() => detail.scanToPdf([ztxtBomb()], { at: new Date('2026-10-06T00:00:00Z') }));
  assert.equal(r.err, null, r.err?.message);
  assert.equal(r.val.subarray(0, 5).toString(), '%PDF-');
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
  assert.ok(r.grewMb < 200, `memory grew ${r.grewMb.toFixed(0)} MB`);
});

test('scanToPdf: a lying header and a mismatched stream are refused; a valid PNG page still works; request pixel cap', async () => {
  await assert.rejects(detail.scanToPdf([lyingHeader()]), e => e.statusCode === 413 && /too large/i.test(e.message));
  await assert.rejects(detail.scanToPdf([png(ihdr(100, 100), chunk('IDAT', zlib.deflateSync(Buffer.alloc(99))))]), e => e.statusCode === 400 && /Page 1/.test(e.message));
  const at = new Date('2026-10-06T00:00:00Z');
  const pdf = await detail.scanToPdf([gray(40, 50, 230), interlacedRgb(16, 16)], { at });
  assert.equal((pdf.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 2, 'two pages');
  assert.ok(pdf.equals(await detail.scanToPdf([gray(40, 50, 230), interlacedRgb(16, 16)], { at })), 'still deterministic');
  // per-request cap: three honest 4000 x 4000 PNG headers = 48 M pixels > 40 M (each page alone is allowed)
  assert.ok(detail.SCAN_MAX_TOTAL_PIXELS < 3 * 16e6);
  const solid = (() => { const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(4000)]); const z = zlib.deflateSync(Buffer.concat(Array(4000).fill(row)), { level: 9 }); return png(ihdr(4000, 4000), chunk('IDAT', z)); })();
  await assert.rejects(detail.scanToPdf([solid, solid, solid]), e => e.statusCode === 413 && /across all pages|scan is too large/.test(e.message));
});

// ---------- 3. through the app ----------
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
test('POST /api/v1/field/scans?format=pdf: a crew login (jobs.view) sending the IDAT bomb as JSON base64 gets 413 fast', async () => {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS idat' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'idat.example']);
  const scope = { workspaceId, projectId: p.insertId, userId };
  await field.createJobTx(scope, { customer_name: 'Ada Alder' });
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, 'crew@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const role = await team.createRole(scope, { name: 'Crew', permissions: ['jobs.view'] });
  await team.setUserRole(scope, { user_id: r.insertId, role_id: role.id });
  const crew = createBrowser(app, { cookie: `rh_session=${session(r.insertId, workspaceId)}` });
  const body = JSON.stringify({ project: String(p.insertId), title: 'x', pages: [idatBomb().toString('base64')] });
  assert.ok(body.length < 2 * 1024 * 1024, `body ${body.length} bytes is under the 2 MB limit`);
  const m = await measure(() => crew.request({ method: 'POST', url: `/api/v1/field/scans?format=pdf&project=${p.insertId}`, payload: body, headers: { 'content-type': 'application/json', accept: 'application/json' } }));
  assert.equal(m.err, null, m.err?.message);
  assert.equal(m.val.statusCode, 413, `${m.val.statusCode} ${String(m.val.body).slice(0, 200)} after ${m.ms} ms, +${m.grewMb.toFixed(0)} MB`);
  assert.ok(m.ms < 3000, `took ${m.ms} ms`);
  assert.ok(m.grewMb < 250, `memory grew ${m.grewMb.toFixed(0)} MB`);
  // a normal page through the same route still answers a PDF
  const good = await crew.request({ method: 'POST', url: `/api/v1/field/scans?format=pdf&project=${p.insertId}`, payload: JSON.stringify({ project: String(p.insertId), pages: [gray(20, 20).toString('base64')] }), headers: { 'content-type': 'application/json' } });
  assert.equal(good.statusCode, 200, String(good.body).slice(0, 200));
  assert.match(String(good.headers['content-type']), /application\/pdf/);
});

// ---------- 4. the other pdf-lib PNG embeds ----------
test('every pdf-lib PNG embed in src goes through embedPngSafe; it refuses the bombs and embeds a normal PNG', async () => {
  const { embedPngSafe, SMALL_PNG_PIXELS } = await import('../src/util/png-guard.js');
  const root = path.resolve(import.meta.dirname, '../src');
  const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []);
  const raw = walk(root).filter(f => !f.endsWith(path.join('util', 'png-guard.js'))).flatMap(f => fs.readFileSync(f, 'utf8').split('\n').map((l, i) => ({ f, i, l }))).filter(x => /\.embedPng\(/.test(x.l));
  // the one allowed direct call is scanToPdf, whose bytes come back from guardPng in scanPages
  assert.deepEqual(raw.filter(x => !x.f.endsWith('photos-detail.js')).map(x => `${path.relative(root, x.f)}:${x.i + 1}`), []);
  const doc = await PDFDocument.create();
  await assert.rejects(embedPngSafe(doc, idatBomb()), e => e.status === 413);
  await assert.rejects(embedPngSafe(doc, lyingHeader()), e => e.status === 413);
  await assert.rejects(embedPngSafe(doc, png(ihdr(2100, 2100), chunk('IDAT', zlib.deflateSync(Buffer.alloc(1)))), { maxPixels: SMALL_PNG_PIXELS }), e => e.status === 413, 'logo/signature cap');
  const img = await embedPngSafe(doc, gray(12, 9));
  assert.deepEqual([img.width, img.height], [12, 9]);
});

// ---------- 5. v4 review: real encoders split IDAT over many chunks; PLTE / tRNS size caps ----------
// The same image data split into IDAT chunks of `size` bytes (PIL / libpng write 8-64 KB chunks).
const splitIdat = (w, h, size, seed = 7) => {
  let st = seed >>> 0; const rnd = () => { st = (Math.imul(st, 1664525) + 1013904223) >>> 0; return st >>> 24; }; // noisy pixels: barely compressible
  const rows = []; for (let y = 0; y < h; y++) { const r = Buffer.alloc(w * 3 + 1); for (let x = 1; x < r.length; x++) r[x] = rnd(); rows.push(r); }
  const z = zlib.deflateSync(Buffer.concat(rows), { level: 1 });
  const parts = []; for (let i = 0; i < z.length; i += size) parts.push(chunk('IDAT', z.subarray(i, i + size)));
  assert.ok(parts.length > 1, `fixture has ${parts.length} IDAT chunks`);
  return { png: png(ihdr(w, h, 8, 2), ...parts), chunks: parts.length, raw: h * (w * 3 + 1) };
};

test('multi-IDAT: an honest PNG split over many IDAT chunks passes the guard and becomes a scan page', async () => {
  const { guardPng } = await import('../src/util/png-guard.js');
  const a = splitIdat(200, 200, 8192);
  const g = guardPng(a.png);
  assert.deepEqual([g.width, g.height, g.raw], [200, 200, a.raw]);
  const b = splitIdat(600, 600, 65536);
  assert.ok(b.chunks >= 3);
  assert.equal(guardPng(b.png).raw, b.raw);
  // tiny chunks too (every 100 bytes)
  assert.equal(guardPng(splitIdat(40, 30, 100).png).raw, 30 * 121);
  const pdf = await detail.scanToPdf([a.png, b.png], { at: new Date('2026-10-06T00:00:00Z') });
  assert.equal((pdf.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 2, 'two pages');
});

test('multi-IDAT: a PNG logo split over several IDATs still appears in the invoice PDF (image XObject count)', async () => {
  const { documentPdf } = await import('../src/crm/invoice-pdf.js');
  const { fallbackBrand } = await import('../src/crm/doc-brand.js');
  const view = { kind: 'invoice', id: 1, number: 'INV-0001', status: 'open', issue_date: '2026-10-06', title: 'Roof repair', lines: [], subtotal_cents: 0, discount_cents: 0, tax_cents: 0, total_cents: 0, paid_cents: 0, credited_cents: 0, balance_cents: 0, contact: { name: 'Lee Sample' } };
  const logo = splitIdat(200, 200, 8192).png;
  const images = (bytes) => (Buffer.from(bytes).toString('latin1').match(/\/Subtype \/Image\b/g) || []).length;
  const without = await documentPdf(view, fallbackBrand(view));
  const withLogo = await documentPdf(view, { ...fallbackBrand(view), logo: `data:image/png;base64,${logo.toString('base64')}` });
  assert.equal(images(without), 0);
  assert.equal(images(withLogo), 1, 'the multi-IDAT logo is embedded');
});

test('PLTE over 768 bytes and tRNS over 256 bytes are refused; at the limit they pass', async () => {
  const { guardPng } = await import('../src/util/png-guard.js');
  const idat = chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0, 1, 0, 1])));
  const palPng = (plte, trns) => png(ihdr(4, 1, 8, 3), chunk('PLTE', plte), ...(trns ? [chunk('tRNS', trns)] : []), idat);
  assert.equal(guardPng(palPng(Buffer.alloc(768, 9), Buffer.alloc(256, 255))).raw, 5, '256 entries + 256 alpha values pass');
  assert.throws(() => guardPng(palPng(Buffer.alloc(771, 9))), e => e.status === 400 && /PLTE/.test(e.message), 'PLTE 771 bytes');
  assert.throws(() => guardPng(palPng(Buffer.alloc(100 * 1024, 9))), e => e.status === 400 && /PLTE/.test(e.message), 'PLTE 100 KB');
  assert.throws(() => guardPng(palPng(Buffer.alloc(768, 9), Buffer.alloc(257, 1))), e => e.status === 400 && /tRNS/.test(e.message), 'tRNS 257 bytes');
  assert.throws(() => guardPng(palPng(Buffer.alloc(8, 9))), e => e.status === 400 && /PLTE/.test(e.message), 'PLTE not a multiple of 3');
});
