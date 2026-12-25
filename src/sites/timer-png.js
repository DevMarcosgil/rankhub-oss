// A countdown as a PNG for email (GHL parity wave 2, lane 11, GHL-742): mail apps do not run scripts, so the clock in an email
// is an image that the server draws at the moment it is fetched. Digits come from a 5x7 bitmap font, no dependency.
import zlib from 'node:zlib';
import { crc32 } from '../field/qr-png.js';

const GLYPHS = {
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'], 1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'], 3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'], 5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'], 7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'], 9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  ':': ['00000', '00100', '00100', '00000', '00100', '00100', '00000'],
};
function chunk(type, data) {
  const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}
const rgb = (hex, def) => { const m = /^#([0-9a-f]{6})$/i.exec(String(hex || '')); const v = m ? m[1] : def; return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)]; };

// parts = { d, h, m, s } -> "DD:HH:MM:SS"
export function clockText(parts) {
  const two = (n) => String(Math.min(99, Math.max(0, Number(n) || 0))).padStart(2, '0');
  return `${two(parts.d)}:${two(parts.h)}:${two(parts.m)}:${two(parts.s)}`;
}
export function timerPng(parts, { scale = 6, fg = '#1a1a1a', bg = '#ffffff' } = {}) {
  const txt = clockText(parts);
  const pad = 2 * scale; const gap = scale;
  const w = txt.length * (5 * scale + gap) - gap + pad * 2; const h = 7 * scale + pad * 2;
  const [fr, fg2, fb] = rgb(fg, '1a1a1a'); const [br, bg2, bb] = rgb(bg, 'ffffff');
  const raw = Buffer.alloc((1 + w * 3) * h);
  for (let y = 0; y < h; y++) {
    const o = y * (1 + w * 3); raw[o] = 0;
    for (let x = 0; x < w; x++) {
      let on = false;
      const gy = Math.floor((y - pad) / scale);
      if (gy >= 0 && gy < 7) {
        const cx = x - pad; const cell = Math.floor(cx / (5 * scale + gap));
        if (cx >= 0 && cell < txt.length) {
          const inCell = cx - cell * (5 * scale + gap); const gx = Math.floor(inCell / scale);
          if (gx >= 0 && gx < 5 && inCell < 5 * scale) on = GLYPHS[txt[cell]][gy][gx] === '1';
        }
      }
      const i = o + 1 + x * 3; raw[i] = on ? fr : br; raw[i + 1] = on ? fg2 : bg2; raw[i + 2] = on ? fb : bb;
    }
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
