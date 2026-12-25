// src/util/png-guard.js — r13 T6 review (2026-10-06): the one gate every untrusted PNG passes before pdf-lib sees it.
//
// Why: PNG is a compression format. pdf-lib's embedPng (its bundled UPNG decoder, fflate unzlibSync with no size
// limit) inflates the WHOLE IDAT stream whatever size IHDR claims, and it also inflates zTXt / iTXt text chunks and
// APNG fdAT frames. So a 1 MB file whose header says 100 x 100 can inflate to gigabytes on the request's event loop
// (a decompression bomb). Checking only the IHDR-claimed size is not enough.
//
// guardPng(buf, opts) -> { png, width, height, raw } or throws PngGuardError (status 413 = too big, 400 = malformed).
//   1. walks the chunk list with bounds checks (IHDR first, 13 bytes; valid depth/colour/interlace; chunk count cap);
//   2. refuses dimensions over maxPixels and a decoded size (filter bytes included, Adam7 aware) over maxRaw;
//   3. inflates the concatenated IDAT ITSELF with zlib's maxOutputLength set to exactly the size IHDR promises, so a
//      stream that inflates further throws instead of filling memory; a stream that inflates to any other size is
//      refused (mismatch);
//   4. returns a rebuilt PNG: the original IHDR, PLTE and tRNS chunks, ONE new IDAT that re-deflates the exact bytes
//      step 3 produced, and IEND. No text, ICC, APNG or CgBI chunk ever reaches the decoder, and the stream pdf-lib
//      inflates is one we wrote, so no difference between two inflaters can reopen the bomb.
import zlib from 'node:zlib';
import { crc32 as jsCrc32 } from './zip.js';
const crc32 = typeof zlib.crc32 === 'function' ? (b) => zlib.crc32(b) : jsCrc32; // node >= 22.2 has a native one

export const PNG_GUARD_MAX_PIXELS = 16e6; // same cap as src/field/exif-strip.js PNG_MAX_PIXELS (4000 x 4000)
export const PNG_GUARD_MAX_RAW = 64 * 1024 * 1024; // decoded bytes, filter bytes included
const MAX_CHUNKS = 10000;
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const KEEP = new Set(['IHDR', 'PLTE', 'tRNS']); // IDAT is rebuilt, IEND is appended
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
// Adam7 passes: [x0, y0, dx, dy]
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];

export class PngGuardError extends Error {
  constructor(status, message) { super(message); this.name = 'PngGuardError'; this.status = status; this.statusCode = status; }
}
const bad = (m) => { throw new PngGuardError(400, m); };
const big = (m) => { throw new PngGuardError(413, m); };

export const isPngBytes = (b) => Buffer.isBuffer(b) && b.length >= 8 && b.subarray(0, 8).equals(SIG);

// Bytes the decoder will inflate to: per row one filter byte + ceil(w * bits / 8); Adam7 sums its seven sub-images.
export function pngRawSize(w, h, depth, color, interlace) {
  const bits = CHANNELS[color] * depth;
  const rowBytes = (pw) => Math.ceil((pw * bits) / 8) + 1;
  if (!interlace) return h * rowBytes(w);
  let n = 0;
  for (const [x0, y0, dx, dy] of ADAM7) {
    const pw = Math.ceil((w - x0) / dx); const ph = Math.ceil((h - y0) / dy);
    if (pw > 0 && ph > 0) n += ph * rowBytes(pw);
  }
  return n;
}

export function guardPng(buf, { maxPixels = PNG_GUARD_MAX_PIXELS, maxRaw = PNG_GUARD_MAX_RAW, inflate = zlib.inflateSync } = {}) {
  if (!isPngBytes(buf)) bad('not a PNG image');
  let i = 8; let ihdr = null; let ended = false; let chunks = 0;
  const keep = [SIG]; const idat = [];
  while (i < buf.length) {
    if (++chunks > MAX_CHUNKS) bad('too many PNG chunks');
    if (i + 12 > buf.length) bad('truncated PNG chunk');
    const len = buf.readUInt32BE(i); const type = buf.toString('latin1', i + 4, i + 8);
    const end = i + 12 + len;
    if (len > 0x7fffffff || end > buf.length) bad('PNG chunk runs past the end of the file');
    if (!/^[A-Za-z]{4}$/.test(type)) bad('bad PNG chunk type');
    if (!ihdr && type !== 'IHDR') bad('PNG must start with IHDR');
    if (type === 'IHDR') {
      if (ihdr) bad('PNG has two IHDR chunks');
      if (len !== 13) bad('bad PNG IHDR');
      const d = buf.subarray(i + 8, i + 8 + len);
      ihdr = { w: d.readUInt32BE(0), h: d.readUInt32BE(4), depth: d[8], color: d[9], comp: d[10], filter: d[11], interlace: d[12] };
    } else if (type === 'IDAT') idat.push(buf.subarray(i + 8, i + 8 + len)); // data only: the 4-byte CRC is not stream bytes
    else if (type === 'PLTE' && (len > 768 || len % 3 || !len)) bad('bad PLTE (at most 256 colours of 3 bytes)');
    else if (type === 'tRNS' && len > 256) bad('bad tRNS (at most 256 bytes)');
    if (KEEP.has(type)) keep.push(buf.subarray(i, end));
    else if (type === 'IDAT' || type === 'IEND') { /* rebuilt below */ }
    else if (type === 'CgBI') bad('Apple CgBI PNGs are not supported'); // raw deflate IDAT, refused outright
    else if (type[0] >= 'A' && type[0] <= 'Z') bad(`unknown critical PNG chunk ${type}`);
    i = end;
    if (type === 'IEND') { ended = true; break; } // anything appended after IEND is dropped
  }
  if (!ihdr) bad('PNG has no IHDR');
  if (!ended) bad('truncated PNG (no IEND)');
  const { w, h, depth, color, comp, filter, interlace } = ihdr;
  if (!w || !h || w > 0x7fffffff || h > 0x7fffffff) bad('PNG has zero or invalid dimensions');
  if (!CHANNELS[color] || !DEPTHS[color].includes(depth) || comp !== 0 || filter !== 0 || interlace > 1) bad('unsupported PNG format');
  if (w * h > maxPixels) big(`image is too large (${w} x ${h} pixels; at most ${maxPixels / 1e6} million)`);
  const need = pngRawSize(w, h, depth, color, interlace);
  if (need > maxRaw) big(`image is too large to decode (${Math.round(need / 1048576)} MB; at most ${Math.round(maxRaw / 1048576)} MB)`);
  if (!idat.length) bad('PNG has no image data');
  let raw;
  try { raw = inflate(Buffer.concat(idat), { maxOutputLength: need }); }
  catch (e) {
    if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError)) big('image data inflates past the size its header declares');
    bad('PNG image data is corrupt');
  }
  if (!raw || raw.length !== need) bad('PNG image data does not match its header');
  if (color === 3 && !keep.some(c => c.toString('latin1', 4, 8) === 'PLTE')) bad('palette PNG has no PLTE');
  keep.push(chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0)));
  return { png: Buffer.concat(keep), width: w, height: h, raw: need };
}

function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

// pdf-lib doc.embedPng through the guard. Throws PngGuardError on a refused image; every caller already wraps the
// embed in try/catch and skips an unreadable image, so a bomb becomes a missing picture, never a stalled server.
export const SMALL_PNG_PIXELS = 4e6; // logos and drawn signatures
export async function embedPngSafe(doc, bytes, opts) {
  return doc.embedPng(guardPng(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []), opts).png);
}
