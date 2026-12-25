// src/field/qr-png.js — a QR code as a PNG, with no dependency: node:zlib plus a small CRC-32. Black modules on a white plate,
// 1 byte per pixel (grayscale), scaled by whole pixels so it stays sharp. The matrix comes from src/field/qr.js.
import zlib from 'node:zlib';
import { qrMatrix } from './qr.js';

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(buf) { let c = 0xFFFFFFFF; for (const b of buf) c = CRC[(c ^ b) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

export function qrPng(text, { scale = 8, border = 4 } = {}) {
  const m = qrMatrix(text);
  const n = (m.length + border * 2) * scale;
  const row = Buffer.alloc(1 + n);
  const raw = Buffer.alloc((1 + n) * n, 0xFF);
  for (let y = 0; y < n; y++) {
    const my = Math.floor(y / scale) - border;
    row.fill(0xFF); row[0] = 0;
    if (my >= 0 && my < m.length) for (let x = 0; x < n; x++) { const mx = Math.floor(x / scale) - border; if (mx >= 0 && mx < m.length && m[my][mx]) row[1 + x] = 0; }
    row.copy(raw, y * (1 + n));
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(n, 0); ihdr.writeUInt32BE(n, 4); ihdr[8] = 8; ihdr[9] = 0; // 8-bit grayscale
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
