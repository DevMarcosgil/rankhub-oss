// src/field/exif-strip.js — removes camera metadata from images served on public links (gallery downloads, public thumbs).
// Phone originals carry EXIF GPS, i.e. the customer's street address; public pages must never hand that out.
// Written here (no dependency) so nothing LGPL ships: JPEG, PNG and WebP are rewritten container-level, pixels untouched.
//   JPEG  drops APP1 (EXIF, XMP), APP3..APP13, APP15 and COM; keeps APP0 (JFIF), APP2 (ICC), APP14 (Adobe colour transform)
//         and re-adds a 34-byte EXIF block holding only the Orientation tag when the original had one other than 1.
//   PNG   drops eXIf, tEXt, zTXt and iTXt chunks.
//   WebP  drops EXIF and XMP chunks and clears their VP8X flags; bytes past the RIFF size go.
//   GIF   drops Comment, Plain Text and Application extensions (XMP) except the animation loop block; bytes past the
//         trailer go.
//   JPEG  copies only the primary image up to its EOI: MPF secondary images (their own EXIF/GPS) and Motion Photo
//         MP4 trailers after it are cut. APP2 stays only when it is an ICC profile (MPF also lives in APP2).
//   PNG   bytes after IEND go.
// Anything else (HEIC/HEIF, video, a malformed file) returns null: the caller serves the preview instead of the original.

const isJpeg = (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (b) => b.length > 8 && b.subarray(0, 8).equals(PNG_SIG);
const isWebp = (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP';
const isGif = (b) => b.length > 6 && /^GIF8[79]a$/.test(b.toString('latin1', 0, 6));

// Orientation (tag 0x0112) from an APP1 EXIF payload (starting at "Exif\0\0"), or null.
export function exifOrientation(app1) {
  try {
    if (app1.length < 14 || app1.toString('latin1', 0, 6) !== 'Exif\0\0') return null;
    const t = app1.subarray(6);
    const order = t.toString('latin1', 0, 2);
    if (order !== 'II' && order !== 'MM') return null;
    const le = order === 'II';
    const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
    const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
    if (u16(2) !== 42) return null;
    const ifd = u32(4);
    if (ifd + 2 > t.length) return null;
    const n = u16(ifd);
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12;
      if (e + 12 > t.length) return null;
      if (u16(e) === 0x0112) { const v = u16(e + 8); return v >= 1 && v <= 8 ? v : null; }
    }
    return null;
  } catch { return null; }
}

// APP1 segment (marker + length + payload) holding only Orientation, big-endian TIFF.
function orientationSegment(v) {
  const p = Buffer.alloc(32);
  p.write('Exif\0\0', 0, 'latin1');
  p.write('MM', 6, 'latin1'); p.writeUInt16BE(42, 8); p.writeUInt32BE(8, 10); // TIFF header, IFD0 at offset 8
  p.writeUInt16BE(1, 14); // one entry
  p.writeUInt16BE(0x0112, 16); p.writeUInt16BE(3, 18); p.writeUInt32BE(1, 20); p.writeUInt16BE(v, 24); // SHORT x1, value, pad
  p.writeUInt32BE(0, 28); // no next IFD
  const head = Buffer.from([0xff, 0xe1, 0, 0]); head.writeUInt16BE(p.length + 2, 2);
  return Buffer.concat([head, p]);
}

const KEEP_APP = new Set([0xe0, 0xe2, 0xee]); // APP0 JFIF, APP2 ICC, APP14 Adobe

// Byte offset just past the entropy-coded data that starts at `i` (right after an SOS header): the position of the
// next real marker. Inside a scan 0xFF00 is a stuffed data byte, 0xFFD0..D7 are restart markers (still scan data) and
// 0xFF fill bytes may precede a marker. Returns -1 when the file ends inside the scan.
function scanEnd(buf, i) {
  while (i < buf.length - 1) {
    if (buf[i] !== 0xff) { i++; continue; }
    const n = buf[i + 1];
    if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { i += 2; continue; }
    if (n === 0xff) { i++; continue; } // fill byte before a marker
    return i;
  }
  return -1;
}

// Walks the primary image only and stops at its EOI: whatever follows (MPF secondary images with their own EXIF and
// GPS, a Samsung/Google Motion Photo MP4, any appended trailer) is dropped. Progressive and multi-scan files are
// followed scan by scan (each SOS's entropy data, then the DHT/SOS/DRI segments between scans) until EOI.
export function stripJpeg(buf) {
  if (!isJpeg(buf)) return null;
  const out = [buf.subarray(0, 2)];
  let orientation = null; let i = 2; let wroteExif = false; let sawScan = false; let ended = false;
  const addExif = () => { if (!wroteExif && orientation && orientation !== 1) out.push(orientationSegment(orientation)); wroteExif = true; };
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null; // lost sync: malformed
    let m = buf[i + 1];
    while (m === 0xff && i + 2 < buf.length) { i++; m = buf[i + 1]; } // fill bytes
    if (m === undefined) return null;
    if (m === 0xd9) { addExif(); out.push(Buffer.from([0xff, 0xd9])); ended = true; break; } // EOI: the primary image ends here
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { out.push(buf.subarray(i, i + 2)); i += 2; continue; } // standalone
    if (i + 4 > buf.length) return null;
    const len = buf.readUInt16BE(i + 2);
    if (len < 2 || i + 2 + len > buf.length) return null;
    const seg = buf.subarray(i, i + 2 + len);
    if (m === 0xda) { // SOS: header, then entropy-coded data up to the next marker
      addExif();
      const e = scanEnd(buf, i + 2 + len);
      if (e < 0) return null; // no EOI: truncated, never served as is
      out.push(buf.subarray(i, e));
      sawScan = true; i = e; continue;
    }
    const isApp = m >= 0xe0 && m <= 0xef;
    if (m === 0xe1 && orientation == null) orientation = exifOrientation(seg.subarray(4));
    const icc = m === 0xe2 && seg.toString('latin1', 4, 16) === 'ICC_PROFILE\0'; // APP2 also carries MPF (secondary-image index): only ICC stays
    if ((isApp && (!KEEP_APP.has(m) || (m === 0xe2 && !icc))) || m === 0xfe) { i += 2 + len; continue; } // metadata (EXIF, XMP, IPTC, MPF, comments): dropped
    if (isApp && sawScan) { i += 2 + len; continue; } // an APP segment between scans carries nothing the decoder needs
    if (!isApp) addExif(); // first non-APP segment (DQT, SOF, DHT…): the APP block is done; put Orientation there
    out.push(seg);
    i += 2 + len;
  }
  if (!ended) return null;
  return Buffer.concat(out);
}

const PNG_DROP = new Set(['eXIf', 'tEXt', 'zTXt', 'iTXt']);
export function stripPng(buf) {
  if (!isPng(buf)) return null;
  const out = [buf.subarray(0, 8)];
  let i = 8;
  while (i < buf.length) {
    if (i + 12 > buf.length) return null;
    const len = buf.readUInt32BE(i); const type = buf.toString('latin1', i + 4, i + 8);
    const end = i + 12 + len;
    if (end > buf.length) return null;
    if (!PNG_DROP.has(type)) out.push(buf.subarray(i, end));
    i = end;
    if (type === 'IEND') return Buffer.concat(out); // bytes after IEND (an appended trailer) are dropped
  }
  return null; // no IEND: truncated
}

export function stripWebp(buf) {
  if (!isWebp(buf)) return null;
  const chunks = []; let i = 12;
  const stop = Math.min(buf.length, 8 + buf.readUInt32LE(4)); // bytes past the RIFF size (an appended trailer) are dropped
  while (i < stop) {
    if (i + 8 > stop) return null;
    const type = buf.toString('latin1', i, i + 4); const len = buf.readUInt32LE(i + 4);
    const end = i + 8 + len + (len & 1);
    if (i + 8 + len > stop) return null;
    if (type !== 'EXIF' && type !== 'XMP ') {
      let c = buf.subarray(i, Math.min(end, buf.length));
      if (type === 'VP8X' && len >= 1) { c = Buffer.from(c); c[8] &= ~(0x08 | 0x04); } // clear EXIF + XMP flags
      chunks.push(c);
    }
    i = end;
  }
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12); head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(body.length + 4, 4); head.write('WEBP', 8, 'latin1');
  return Buffer.concat([head, body]);
}

// GIF: header, screen descriptor and colour tables are copied; image descriptors and their LZW data are copied;
// extensions keep only Graphic Control (frame timing/transparency) and the NETSCAPE2.0 / ANIMEXTS1.0 loop block.
// Comment, Plain Text and every other Application extension (XMP "XMP DataXMP", ICC, vendor blocks) are dropped,
// and so is anything after the trailer.
const GIF_KEEP_APP = new Set(['NETSCAPE2.0', 'ANIMEXTS1.0']);
export function stripGif(buf) {
  if (!isGif(buf) || buf.length < 13) return null;
  const subBlocksEnd = (i) => { while (i < buf.length) { const n = buf[i]; if (n === 0) return i + 1; i += 1 + n; } return -1; };
  const out = [];
  let i = 13;
  if (buf[10] & 0x80) i += 3 * (1 << ((buf[10] & 0x07) + 1)); // global colour table
  if (i > buf.length) return null;
  out.push(buf.subarray(0, i));
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x3b) { out.push(Buffer.from([0x3b])); return Buffer.concat(out); } // trailer
    if (b === 0x2c) { // image descriptor (+ local colour table) + LZW min code size + data sub-blocks
      if (i + 10 > buf.length) return null;
      let j = i + 10;
      if (buf[i + 9] & 0x80) j += 3 * (1 << ((buf[i + 9] & 0x07) + 1));
      if (j + 1 > buf.length) return null;
      const e = subBlocksEnd(j + 1);
      if (e < 0) return null;
      out.push(buf.subarray(i, e)); i = e; continue;
    }
    if (b === 0x21) {
      if (i + 2 > buf.length) return null;
      const label = buf[i + 1];
      const e = subBlocksEnd(i + 2);
      if (e < 0) return null;
      const keep = label === 0xf9 || (label === 0xff && buf[i + 2] === 11 && GIF_KEEP_APP.has(buf.toString('latin1', i + 3, i + 14)));
      if (keep) out.push(buf.subarray(i, e));
      i = e; continue;
    }
    return null; // unknown block: malformed
  }
  return null; // no trailer: truncated
}

// Sniffs the bytes (never trusts the stored mime). Returns the cleaned buffer, or null when the type cannot be cleaned.
export function stripMetadata(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  if (isJpeg(buf)) return stripJpeg(buf);
  if (isPng(buf)) return stripPng(buf);
  if (isWebp(buf)) return stripWebp(buf);
  if (isGif(buf)) return stripGif(buf);
  return null;
}

// ---- r12-photos-inbox ----
// BUG-020 (round 12): a server-made thumbnail for uploads that arrive without one (REST, MCP, integrations, imports).
// No dependency: the decoders below read only what a thumb needs and the encoder writes a plain baseline JPEG.
//   JPEG  baseline (SOF0/SOF1, Huffman, 8-bit, 1 or 3 components): every 8x8 block's DC term is its mean, so the
//         decoder walks the entropy data (AC terms are decoded and dropped, no IDCT) and gets the picture at 1/8
//         scale. Progressive, arithmetic, 12-bit and CMYK files return null (the caller falls back).
//   PNG   non-interlaced, 1/2/4/8/16-bit, every colour type; alpha is laid on white. Interlaced returns null.
//   EXIF  the IFD1 preview JPEG a camera embeds, used when the main image cannot be decoded.
// makeThumb(buf) -> { buffer, width, height, source } | null. The result is a fresh JPEG (no EXIF at all, the
// Orientation already applied to the pixels) of at most THUMB_SIDE px on the long side and THUMB_MAX_BYTES.
export const THUMB_SIDE = 400;
export const THUMB_MAX_BYTES = 150 * 1024;
const MAX_PIXELS = 80e6; // refuse absurd dimensions before allocating
// PNG is a decompression format: a few hundred KB of IDAT can claim gigabytes of pixels (a "bomb"), and the decode
// runs on the request's event loop, reachable by a logged-out guest upload. Both limits are checked from IHDR BEFORE
// anything is inflated, and inflate itself is capped at the exact size the header promises. Over either: no server
// thumb (the stripped original is kept and shows the "no preview" placeholder).
export const PNG_MAX_PIXELS = 16e6; // e.g. 4000 x 4000
export const PNG_MAX_RAW = 64 * 1024 * 1024; // decompressed bytes (filter bytes included)

export const ZIGZAG = [0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63];

// Orientation of a whole JPEG file (first APP1 EXIF), or 1.
export function jpegOrientation(buf) {
  if (!isJpeg(buf)) return 1;
  let i = 2;
  while (i + 4 <= buf.length && buf[i] === 0xff) {
    const m = buf[i + 1];
    if (m === 0xda || m === 0xd9) break;
    const len = buf.readUInt16BE(i + 2);
    if (m === 0xe1) { const o = exifOrientation(buf.subarray(i + 4, i + 2 + len)); if (o) return o; }
    i += 2 + len;
  }
  return 1;
}

// The IFD1 preview JPEG inside the first EXIF block, or null.
export function exifThumbnail(buf) {
  try {
    if (!isJpeg(buf)) return null;
    let i = 2;
    while (i + 4 <= buf.length && buf[i] === 0xff) {
      const m = buf[i + 1];
      if (m === 0xda || m === 0xd9) return null;
      const len = buf.readUInt16BE(i + 2);
      const seg = buf.subarray(i + 4, i + 2 + len);
      if (m === 0xe1 && seg.toString('latin1', 0, 6) === 'Exif\0\0') {
        const t = seg.subarray(6);
        const le = t.toString('latin1', 0, 2) === 'II';
        const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
        const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
        const ifd0 = u32(4);
        const n0 = u16(ifd0);
        const ifd1 = u32(ifd0 + 2 + n0 * 12);
        if (!ifd1 || ifd1 + 2 > t.length) return null;
        let off = 0; let size = 0;
        const n1 = u16(ifd1);
        for (let k = 0; k < n1; k++) {
          const e = ifd1 + 2 + k * 12;
          const tag = u16(e);
          const val = u16(e + 2) === 3 ? u16(e + 8) : u32(e + 8);
          if (tag === 0x0201) off = val; else if (tag === 0x0202) size = val;
        }
        if (!off || !size || off + size > t.length) return null;
        const thumb = Buffer.from(t.subarray(off, off + size));
        return isJpeg(thumb) ? thumb : null;
      }
      i += 2 + len;
    }
    return null;
  } catch { return null; }
}

// ---------- JPEG (baseline) at 1/8 scale ----------
// Canonical Huffman codes per JPEG F.2.2.3 (maxcode/valptr/mincode) plus a 9-bit fast lookup.
function huffTable(counts, symbols) {
  const maxcode = new Int32Array(18).fill(-1); const valptr = new Int32Array(17); const mincode = new Int32Array(17);
  const fast = new Int32Array(512).fill(-1);
  let code = 0; let k = 0;
  for (let len = 1; len <= 16; len++) {
    valptr[len] = k; mincode[len] = code;
    for (let j = 0; j < counts[len - 1]; j++) {
      if (len <= 9) { const shift = 9 - len; for (let f = code << shift, end = (code + 1) << shift; f < end; f++) fast[f] = (len << 8) | symbols[k]; }
      code++; k++;
    }
    maxcode[len] = counts[len - 1] ? code - 1 : -1;
    code <<= 1;
  }
  return { maxcode, valptr, mincode, symbols, fast };
}

// Box-average weights for a reduced IDCT: A[n][i*8+u] = mean over output cell i (8/n samples) of C(u)/2 cos((2x+1)u pi/16).
// pixel(i,j) = 128 + sum_v sum_u A[i][v] A[j][u] F(v,u) is exactly the n x n box average of the full 8x8 IDCT.
const IDCT_AVG = Object.fromEntries([1, 2, 4, 8].map((n) => {
  const a = new Float64Array(n * 8); const span = 8 / n;
  for (let i = 0; i < n; i++) for (let u = 0; u < 8; u++) { let sum = 0; for (let x = i * span; x < (i + 1) * span; x++) sum += ((u ? 1 : Math.SQRT1_2) / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16); a[i * 8 + u] = sum / span; }
  return [n, a];
}));
// The 1/8 picture (each block's mean): kept for callers that want the cheapest read.
export const decodeJpegDc = (buf) => decodeJpegSmall(buf, { scale: 1 });
// Baseline JPEG at n/8 scale, n in 1, 2, 4, 8. Default: the smallest n whose long side reaches `side`.
export function decodeJpegSmall(buf, { side = THUMB_SIDE, scale = null } = {}) {
  if (!isJpeg(buf)) return null;
  const qt = []; const dc = []; const ac = []; let frame = null; let restart = 0; let adobe = null; let scans = 0;
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) return null;
    let m = buf[i + 1];
    while (m === 0xff && i + 2 < buf.length) { i++; m = buf[i + 1]; }
    if (m === 0xd9) break;
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { i += 2; continue; }
    if (i + 4 > buf.length) return null;
    const len = buf.readUInt16BE(i + 2);
    const s = i + 4; const e = i + 2 + len;
    if (len < 2 || e > buf.length) return null;
    if (m === 0xdb) { // DQT: only the DC step of each table is needed
      let p = s;
      while (p < e) {
        const pq = buf[p] >> 4; const tq = buf[p] & 15; const t = new Float64Array(64); // zigzag order
        for (let k = 0; k < 64; k++) t[k] = pq ? buf.readUInt16BE(p + 1 + k * 2) : buf[p + 1 + k];
        qt[tq] = t; p += 1 + (pq ? 128 : 64);
      }
    } else if (m === 0xc4) {
      let p = s;
      while (p + 17 <= e) {
        const tc = buf[p] >> 4; const th = buf[p] & 15;
        const counts = Array.from(buf.subarray(p + 1, p + 17)); const total = counts.reduce((a, b) => a + b, 0);
        if (p + 17 + total > e) return null;
        (tc ? ac : dc)[th] = huffTable(counts, Uint8Array.from(buf.subarray(p + 17, p + 17 + total)));
        p += 17 + total;
      }
    } else if (m === 0xdd) restart = buf.readUInt16BE(s);
    else if (m === 0xee && buf.toString('latin1', s, s + 5) === 'Adobe') adobe = buf[s + 11];
    else if (m === 0xc0 || m === 0xc1) {
      if (buf[s] !== 8) return null;
      const height = buf.readUInt16BE(s + 1); const width = buf.readUInt16BE(s + 3); const n = buf[s + 5];
      if (!width || !height || width * height > MAX_PIXELS || (n !== 1 && n !== 3)) return null;
      const comps = [];
      for (let c = 0; c < n; c++) comps.push({ id: buf[s + 6 + c * 3], h: buf[s + 7 + c * 3] >> 4, v: buf[s + 7 + c * 3] & 15, tq: buf[s + 8 + c * 3] });
      if (comps.some(c => c.h < 1 || c.v < 1 || c.h > 4 || c.v > 4)) return null;
      const hmax = Math.max(...comps.map(c => c.h)); const vmax = Math.max(...comps.map(c => c.v));
      const mcux = Math.ceil(width / (8 * hmax)); const mcuy = Math.ceil(height / (8 * vmax));
      const long = Math.max(width, height);
      const k8 = scale || [1, 2, 4, 8].find(k => (long * k) / 8 >= Math.min(long, side)) || 8;
      for (const c of comps) { c.bw = mcux * c.h; c.bh = mcuy * c.v; c.pw = c.bw * k8; c.plane = new Float32Array(c.pw * c.bh * k8); c.pred = 0; }
      frame = { width, height, comps, hmax, vmax, mcux, mcuy, n: k8, qt };
    } else if (m >= 0xc2 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return null; // progressive / lossless / arithmetic
    else if (m === 0xda) {
      if (!frame) return null;
      const ns = buf[s]; const sc = [];
      for (let k = 0; k < ns; k++) {
        const comp = frame.comps.find(c => c.id === buf[s + 1 + k * 2]);
        if (!comp) return null;
        comp.dct = dc[buf[s + 2 + k * 2] >> 4]; comp.act = ac[buf[s + 2 + k * 2] & 15];
        if (!comp.dct || !comp.act) return null;
        comp.pred = 0; sc.push(comp);
      }
      const end = scanData(buf, e, frame, sc, restart);
      if (end < 0) return null;
      scans++; i = end; continue;
    }
    i = e;
  }
  if (!frame || !scans) return null;
  // Block averages -> pixels at n/8 scale (luma grid); chroma is read at its own resolution.
  const { n } = frame;
  const w = Math.ceil((frame.width * n) / 8); const h = Math.ceil((frame.height * n) / 8);
  const rgb = new Uint8Array(w * h * 3);
  const val = (c, x, y) => {
    const px = Math.min(c.pw - 1, Math.floor((x * c.h) / frame.hmax)); const py = Math.min(c.bh * n - 1, Math.floor((y * c.v) / frame.vmax));
    return c.plane[py * c.pw + px];
  };
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  const asRgb = frame.comps.length === 3 && adobe === 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      if (frame.comps.length === 1) { const g = clamp(val(frame.comps[0], x, y)); rgb[o] = rgb[o + 1] = rgb[o + 2] = g; continue; }
      const a = val(frame.comps[0], x, y); const b = val(frame.comps[1], x, y); const c = val(frame.comps[2], x, y);
      if (asRgb) { rgb[o] = clamp(a); rgb[o + 1] = clamp(b); rgb[o + 2] = clamp(c); continue; }
      rgb[o] = clamp(a + 1.402 * (c - 128)); rgb[o + 1] = clamp(a - 0.344136 * (b - 128) - 0.714136 * (c - 128)); rgb[o + 2] = clamp(a + 1.772 * (b - 128));
    }
  }
  return { width: w, height: h, rgb, fullWidth: frame.width, fullHeight: frame.height, scale: n };
}

// Walks one scan's entropy-coded data from `pos`, keeping each block's DC. Returns the offset of the marker that
// ends the scan, or -1 on damage.
function scanData(buf, pos, frame, comps, restart) {
  let bitbuf = 0; let bitcnt = 0; let marker = false; let p = pos;
  const fill = () => {
    while (bitcnt <= 24) {
      let byte = 0;
      if (!marker && p < buf.length) {
        byte = buf[p];
        if (byte === 0xff) {
          const nx = buf[p + 1];
          if (nx === 0x00) p += 2;
          else if (nx === 0xff) { p++; continue; }
          else { marker = true; byte = 0; }
        } else p++;
      }
      bitbuf = ((bitbuf << 8) | byte) >>> 0; bitcnt += 8;
    }
  };
  const bits = (n) => { if (!n) return 0; if (bitcnt < n) fill(); bitcnt -= n; return (bitbuf >>> bitcnt) & ((1 << n) - 1); };
  const decode = (t) => {
    if (bitcnt < 16) fill();
    const f = t.fast[(bitbuf >>> (bitcnt - 9)) & 511];
    if (f >= 0) { bitcnt -= f >> 8; return f & 255; }
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | ((bitbuf >>> (bitcnt - len)) & 1);
      if (t.maxcode[len] >= 0 && code <= t.maxcode[len]) { bitcnt -= len; return t.symbols[t.valptr[len] + code - t.mincode[len]]; }
    }
    throw new Error('bad huffman code');
  };
  const extend = (v, t) => (v < (1 << (t - 1)) ? v - (1 << t) + 1 : v);
  const { n } = frame; const A = IDCT_AVG[n];
  const F = new Float64Array(64); const nz = new Int32Array(64); const tmp = new Float64Array(64);
  const block = (c, bx, by) => {
    const q = frame.qt[c.tq];
    if (!q) throw new Error('no quant table');
    const t = decode(c.dct);
    if (t > 15) throw new Error('bad dc');
    c.pred += t ? extend(bits(t), t) : 0;
    F.fill(0); let cnt = 0;
    F[0] = c.pred * q[0]; nz[cnt++] = 0;
    for (let k = 1; k < 64;) {
      const rs = decode(c.act); const r = rs >> 4; const sz = rs & 15;
      if (!sz) { if (r === 15) { k += 16; continue; } break; }
      k += r;
      if (k > 63) throw new Error('bad ac');
      const v = extend(bits(sz), sz);
      if (n > 1) { const z = ZIGZAG[k]; F[z] = v * q[k]; nz[cnt++] = z; }
      k++;
    }
    if (bx >= c.bw || by >= c.bh) return;
    // separable box-averaged IDCT over the nonzero coefficients only
    tmp.fill(0, 0, 8 * n);
    for (let m = 0; m < cnt; m++) { const z = nz[m]; const v = z >> 3; const u = z & 7; const f = F[z]; for (let j = 0; j < n; j++) tmp[v * n + j] += f * A[j * 8 + u]; }
    for (let i = 0; i < n; i++) {
      const row = (by * n + i) * c.pw + bx * n;
      for (let j = 0; j < n; j++) { let s = 128; for (let v = 0; v < 8; v++) s += A[i * 8 + v] * tmp[v * n + j]; c.plane[row + j] = s; }
    }
  };
  const single = comps.length === 1;
  const c0 = comps[0];
  const cols = single ? Math.ceil(Math.ceil((frame.width * c0.h) / frame.hmax) / 8) : frame.mcux;
  const rows = single ? Math.ceil(Math.ceil((frame.height * c0.v) / frame.vmax) / 8) : frame.mcuy;
  const total = cols * rows;
  const resync = () => { // drop the bit buffer, step over RSTn, reset the DC predictors
    bitbuf = 0; bitcnt = 0; marker = false;
    while (p + 1 < buf.length && !(buf[p] === 0xff && buf[p + 1] >= 0xd0 && buf[p + 1] <= 0xd7)) {
      if (buf[p] === 0xff && buf[p + 1] !== 0 && buf[p + 1] !== 0xff) return false; // another marker: damaged
      p++;
    }
    p += 2;
    for (const c of comps) c.pred = 0;
    return true;
  };
  try {
    for (let n = 0; n < total; n++) {
      if (restart && n && n % restart === 0 && !resync()) return -1;
      const mx = n % cols; const my = Math.floor(n / cols);
      if (single) block(c0, mx, my);
      else for (const c of comps) for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) block(c, mx * c.h + h, my * c.v + v);
    }
  } catch { return -1; }
  while (p + 1 < buf.length) { // the marker that ends this scan (EOI, DHT, the next SOS...)
    if (buf[p] === 0xff && buf[p + 1] !== 0x00 && buf[p + 1] !== 0xff && !(buf[p + 1] >= 0xd0 && buf[p + 1] <= 0xd7)) return p;
    p++;
  }
  return buf.length;
}

// ---------- PNG ----------
// inflate: zlib.inflateSync (passed in; this file has no imports), called as inflate(data, { maxOutputLength }).
// Downscaled to THUMB_SIDE row by row.
export function decodePng(buf, inflate) {
  if (!isPng(buf) || typeof inflate !== 'function') return null;
  let i = 8; let ihdr = null; const idat = []; let palette = null; let trns = null;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i); const type = buf.toString('latin1', i + 4, i + 8);
    const d = buf.subarray(i + 8, i + 8 + len);
    if (type === 'IHDR') ihdr = { w: d.readUInt32BE(0), h: d.readUInt32BE(4), depth: d[8], color: d[9], interlace: d[12] };
    else if (type === 'PLTE') palette = d;
    else if (type === 'tRNS') trns = d;
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
    i += 12 + len;
  }
  if (!ihdr || ihdr.interlace || !ihdr.w || !ihdr.h || ihdr.w * ihdr.h > Math.min(MAX_PIXELS, PNG_MAX_PIXELS)) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ihdr.color];
  if (!channels || ![1, 2, 4, 8, 16].includes(ihdr.depth) || (ihdr.color === 3 && !palette)) return null;
  const { w, h, depth } = ihdr;
  const bpp = Math.max(1, (channels * depth) >> 3);
  const stride = Math.ceil((w * channels * depth) / 8);
  const need = h * (stride + 1);
  if (need > PNG_MAX_RAW) return null;
  let raw;
  // maxOutputLength: a stream that inflates past what IHDR promised throws here instead of filling memory.
  try { raw = inflate(Buffer.concat(idat), { maxOutputLength: need }); } catch { return null; }
  if (!raw || raw.length < need) return null;
  const k = Math.min(1, THUMB_SIDE / Math.max(w, h));
  const tw = Math.max(1, Math.round(w * k)); const th = Math.max(1, Math.round(h * k));
  const acc = new Float64Array(tw * th * 4);
  let prev = Buffer.alloc(stride); let cur = Buffer.alloc(stride);
  const max = (1 << Math.min(depth, 8)) - 1;
  const scale = depth < 8 ? 255 / max : 1;
  const sample = (row, x, ch) => {
    const idx = x * channels + ch;
    if (depth === 8) return row[idx];
    if (depth === 16) return row[idx * 2];
    const bit = idx * depth; return (row[bit >> 3] >> (8 - depth - (bit & 7))) & max;
  };
  for (let y = 0; y < h; y++) {
    const off = y * (stride + 1); const f = raw[off];
    for (let x = 0; x < stride; x++) {
      const v = raw[off + 1 + x]; const a = x >= bpp ? cur[x - bpp] : 0; const b = prev[x]; const c = x >= bpp ? prev[x - bpp] : 0;
      let r;
      if (f === 0) r = v; else if (f === 1) r = v + a; else if (f === 2) r = v + b; else if (f === 3) r = v + ((a + b) >> 1);
      else if (f === 4) { const pp = a + b - c; const pa = Math.abs(pp - a); const pb = Math.abs(pp - b); const pc = Math.abs(pp - c); r = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); } else return null;
      cur[x] = r & 255;
    }
    const ty = Math.min(th - 1, Math.floor((y * th) / h));
    for (let x = 0; x < w; x++) {
      let R; let G; let B; let A = 255;
      if (ihdr.color === 3) {
        const idx = sample(cur, x, 0); R = palette[idx * 3] ?? 0; G = palette[idx * 3 + 1] ?? 0; B = palette[idx * 3 + 2] ?? 0; if (trns && idx < trns.length) A = trns[idx];
      } else {
        const g0 = sample(cur, x, 0) * scale;
        if (ihdr.color === 0 || ihdr.color === 4) { R = G = B = g0; if (ihdr.color === 4) A = sample(cur, x, 1) * scale; }
        else { R = g0; G = sample(cur, x, 1) * scale; B = sample(cur, x, 2) * scale; if (ihdr.color === 6) A = sample(cur, x, 3) * scale; }
      }
      const al = A / 255; // alpha laid on white
      const o = (ty * tw + Math.min(tw - 1, Math.floor((x * tw) / w))) * 4;
      acc[o] += R * al + 255 * (1 - al); acc[o + 1] += G * al + 255 * (1 - al); acc[o + 2] += B * al + 255 * (1 - al); acc[o + 3]++;
    }
    [prev, cur] = [cur, prev];
  }
  return { width: tw, height: th, rgb: fromAcc(acc, tw * th), fullWidth: w, fullHeight: h };
}
function fromAcc(acc, n) {
  const rgb = new Uint8Array(n * 3);
  for (let k = 0; k < n; k++) { const c = acc[k * 4 + 3] || 1; rgb[k * 3] = Math.round(acc[k * 4] / c); rgb[k * 3 + 1] = Math.round(acc[k * 4 + 1] / c); rgb[k * 3 + 2] = Math.round(acc[k * 4 + 2] / c); }
  return rgb;
}

// Box-average an RGB image down so its long side is at most `side`.
export function shrinkRgb(img, side = THUMB_SIDE) {
  const { width: w, height: h, rgb } = img;
  const k = Math.min(1, side / Math.max(w, h));
  if (k >= 1) return img;
  const tw = Math.max(1, Math.round(w * k)); const th = Math.max(1, Math.round(h * k));
  const acc = new Float64Array(tw * th * 4);
  for (let y = 0; y < h; y++) {
    const ty = Math.min(th - 1, Math.floor((y * th) / h));
    for (let x = 0; x < w; x++) {
      const o = (ty * tw + Math.min(tw - 1, Math.floor((x * tw) / w))) * 4; const s = (y * w + x) * 3;
      acc[o] += rgb[s]; acc[o + 1] += rgb[s + 1]; acc[o + 2] += rgb[s + 2]; acc[o + 3]++;
    }
  }
  return { ...img, width: tw, height: th, rgb: fromAcc(acc, tw * th) };
}

// Turns the pixels so the EXIF Orientation (1-8) is applied; the result needs no Orientation tag.
export function orientRgb(img, o) {
  if (!o || o === 1 || o > 8) return img;
  const { width: w, height: h, rgb } = img;
  const swap = o >= 5; const ow = swap ? h : w; const oh = swap ? w : h;
  const out = new Uint8Array(rgb.length);
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      let sx; let sy;
      switch (o) {
        case 2: sx = w - 1 - x; sy = y; break;
        case 3: sx = w - 1 - x; sy = h - 1 - y; break;
        case 4: sx = x; sy = h - 1 - y; break;
        case 5: sx = y; sy = x; break;
        case 6: sx = y; sy = h - 1 - x; break;
        case 7: sx = w - 1 - y; sy = h - 1 - x; break;
        default: sx = w - 1 - y; sy = x; // 8
      }
      const d = (y * ow + x) * 3; const s = (sy * w + sx) * 3;
      out[d] = rgb[s]; out[d + 1] = rgb[s + 1]; out[d + 2] = rgb[s + 2];
    }
  }
  return { ...img, width: ow, height: oh, rgb: out };
}

// ---------- baseline JPEG encoder (4:4:4, ITU T.81 Annex K tables) ----------
const STD_LUMA_Q = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99];
const STD_CHROMA_Q = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  ...new Array(32).fill(99)];
export const STD_HUFF = {
  dcL: { counts: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], symbols: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  dcC: { counts: [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], symbols: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
  acL: { counts: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d], symbols: [
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
    0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
    0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
    0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
    0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
    0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa] },
  acC: { counts: [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77], symbols: [
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
    0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
    0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
    0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
    0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
    0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
    0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa] },
};
function encTable({ counts, symbols }) { // symbol -> { code, len }
  const map = new Map(); let code = 0; let k = 0;
  for (let len = 1; len <= 16; len++) { for (let j = 0; j < counts[len - 1]; j++) map.set(symbols[k++], { code: code++, len }); code <<= 1; }
  return map;
}
const COS = (() => { const t = new Float64Array(64); for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) t[x * 8 + u] = Math.cos(((2 * x + 1) * u * Math.PI) / 16); return t; })();
const scaleQ = (base, quality) => { // IJG quality scaling
  const qf = quality < 50 ? 5000 / quality : 200 - quality * 2;
  return base.map(v => Math.min(255, Math.max(1, Math.floor((v * qf + 50) / 100))));
};
let ENC_TABS = null;

export function encodeJpeg({ width, height, rgb }, quality = 80) {
  const qL = scaleQ(STD_LUMA_Q, quality); const qC = scaleQ(STD_CHROMA_Q, quality);
  ENC_TABS ||= { dcL: encTable(STD_HUFF.dcL), dcC: encTable(STD_HUFF.dcC), acL: encTable(STD_HUFF.acL), acC: encTable(STD_HUFF.acC) };
  const tabs = ENC_TABS;
  const out = [];
  const seg = (marker, body) => { const h = Buffer.alloc(4); h[0] = 0xff; h[1] = marker; h.writeUInt16BE(body.length + 2, 2); out.push(h, body); };
  out.push(Buffer.from([0xff, 0xd8]));
  seg(0xe0, Buffer.from([0x4a, 0x46, 0x49, 0x46, 0x00, 1, 1, 0, 0, 1, 0, 1, 0, 0])); // JFIF 1.1, no density, no thumbnail
  seg(0xdb, Buffer.from([0, ...ZIGZAG.map(z => qL[z]), 1, ...ZIGZAG.map(z => qC[z])]));
  seg(0xc0, Buffer.from([8, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]));
  const dht = (cls, id, t) => [(cls << 4) | id, ...t.counts, ...t.symbols];
  seg(0xc4, Buffer.from([...dht(0, 0, STD_HUFF.dcL), ...dht(1, 0, STD_HUFF.acL), ...dht(0, 1, STD_HUFF.dcC), ...dht(1, 1, STD_HUFF.acC)]));
  seg(0xda, Buffer.from([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]));
  const bytes = []; let acc = 0; let n = 0;
  const put = (code, len) => {
    for (let b = len - 1; b >= 0; b--) {
      acc = (acc << 1) | ((code >> b) & 1); n++;
      if (n === 8) { bytes.push(acc); if (acc === 0xff) bytes.push(0); acc = 0; n = 0; } // byte stuffing
    }
  };
  const cat = (v) => { let a = Math.abs(v); let s = 0; while (a) { s++; a >>= 1; } return s; };
  const bitsOf = (v, s) => (v < 0 ? v + (1 << s) - 1 : v);
  const blk = new Float64Array(64); const tmp = new Float64Array(64); const coef = new Int32Array(64);
  const preds = [0, 0, 0];
  const bw = Math.ceil(width / 8); const bh = Math.ceil(height / 8);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      for (let c = 0; c < 3; c++) {
        for (let y = 0; y < 8; y++) {
          const py = Math.min(height - 1, by * 8 + y);
          for (let x = 0; x < 8; x++) {
            const s = (py * width + Math.min(width - 1, bx * 8 + x)) * 3;
            const R = rgb[s]; const G = rgb[s + 1]; const B = rgb[s + 2];
            blk[y * 8 + x] = (c === 0 ? 0.299 * R + 0.587 * G + 0.114 * B : c === 1 ? -0.168736 * R - 0.331264 * G + 0.5 * B + 128 : 0.5 * R - 0.418688 * G - 0.081312 * B + 128) - 128;
          }
        }
        // F(u,v) = 1/4 C(u) C(v) sum f(x,y) cos((2x+1)u pi/16) cos((2y+1)v pi/16): rows, then columns
        for (let y = 0; y < 8; y++) for (let u = 0; u < 8; u++) { let s = 0; for (let x = 0; x < 8; x++) s += blk[y * 8 + x] * COS[x * 8 + u]; tmp[y * 8 + u] = s * (u ? 0.5 : Math.SQRT1_2 * 0.5); }
        const qt = c ? qC : qL;
        for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) { let s = 0; for (let y = 0; y < 8; y++) s += tmp[y * 8 + u] * COS[y * 8 + v]; coef[v * 8 + u] = Math.round((s * (v ? 0.5 : Math.SQRT1_2 * 0.5)) / qt[v * 8 + u]); }
        const dcT = c ? tabs.dcC : tabs.dcL; const acT = c ? tabs.acC : tabs.acL;
        const diff = coef[0] - preds[c]; preds[c] = coef[0];
        const ds = cat(diff); const dcode = dcT.get(ds); put(dcode.code, dcode.len); if (ds) put(bitsOf(diff, ds), ds);
        let run = 0;
        for (let k = 1; k < 64; k++) {
          const v = coef[ZIGZAG[k]];
          if (!v) { run++; continue; }
          while (run > 15) { const z = acT.get(0xf0); put(z.code, z.len); run -= 16; }
          const s = cat(v); const e = acT.get((run << 4) | s); put(e.code, e.len); put(bitsOf(v, s), s); run = 0;
        }
        if (run) { const e = acT.get(0x00); put(e.code, e.len); }
      }
    }
  }
  if (n) put((1 << (8 - n)) - 1, 8 - n); // pad the last byte with 1 bits
  out.push(Buffer.from(bytes), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(out);
}

// RGB pixels -> a JPEG thumb under THUMB_MAX_BYTES (quality stepped down if needed), or null.
export function rgbToThumb(img, orientation = 1) {
  const sized = orientRgb(shrinkRgb(img), orientation);
  for (const quality of [82, 70, 55, 40]) {
    const jpg = encodeJpeg(sized, quality);
    if (jpg.length <= THUMB_MAX_BYTES) return { buffer: jpg, width: sized.width, height: sized.height };
  }
  return null;
}

// The whole server-thumb rule for one image's bytes (no file or process access here).
//   1. decode (baseline JPEG at 1/8, or PNG), shrink, apply Orientation, encode;
//   2. a JPEG that cannot be decoded (progressive...): its EXIF preview, re-encoded when it needs turning;
//   3. a small upright JPEG (<= 150 KB) with its metadata stripped.
export function makeThumb(buf, { inflate } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  try {
    if (isJpeg(buf)) {
      const o = jpegOrientation(buf);
      const img = decodeJpegSmall(buf);
      if (img) { const t = rgbToThumb(img, o); if (t) return { ...t, source: 'decoded' }; }
      const ex = exifThumbnail(buf);
      const exClean = ex && stripJpeg(ex);
      if (exClean) {
        if (o !== 1) { const exImg = decodeJpegDc(exClean); const t = exImg && rgbToThumb({ ...exImg }, o); if (t) return { ...t, source: 'exif-preview' }; }
        else if (exClean.length <= THUMB_MAX_BYTES) return { buffer: exClean, source: 'exif-preview' };
      }
      const clean = stripJpeg(buf);
      if (clean && o === 1 && clean.length <= THUMB_MAX_BYTES) return { buffer: clean, source: 'original' };
      return null;
    }
    if (isPng(buf)) {
      const img = decodePng(buf, inflate);
      if (img) { const t = rgbToThumb(img, 1); if (t) return { ...t, source: 'decoded' }; }
    }
    return null;
  } catch { return null; }
}
