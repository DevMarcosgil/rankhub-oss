#!/usr/bin/env node
// Renders public/favicon.svg full-bleed (square corners; iOS rounds them) as the 1024x1024 App Store icon (no alpha: App Store Connect refuses an icon with an alpha
// channel). The background colour is read from the SVG itself. Usage: node scripts/mobile-icon.mjs
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { launchPhone } from './lib/cdp-phone.mjs';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png');
const svg = fs.readFileSync(path.join(root, 'public/favicon.svg'), 'utf8');
// Full-bleed: the rounded <rect> is dropped and its fill becomes the page background (iOS rounds the corners itself).
const bg = /<rect[^>]*fill="([^"]+)"/.exec(svg)?.[1] || 'white';
const html = `<!doctype html><html><body style="margin:0;background:${bg};display:grid;place-items:center;width:1024px;height:1024px">${svg.replace(/<rect[^>]*>/, '').replace('<svg', '<svg width="1024" height="1024"')}</body></html>`;
const tmp = path.join(root, 'mobile', '.icon.html');
fs.writeFileSync(tmp, html);

function pngRGB(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h); // filter byte 0 per row
  for (let y = 0; y < h; y++) rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3);
  const chunk = (type, data) => {
    const td = Buffer.concat([Buffer.from(type), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB, no alpha
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const phone = await launchPhone({ width: 1024, height: 1024, mobile: false, scale: 1 });
if (!phone) { console.error('Chrome not found (set CHROME).'); process.exit(2); }
try {
  await phone.open(`file:///${tmp.replace(/\\/g, '/')}`, 300);
  // A Chrome screenshot PNG is RGBA. Decode it in the page (canvas), send back RGB only, and write an 8-bit RGB PNG.
  const shot = (await phone.screenshot()).toString('base64');
  const rgb = Buffer.from(await phone.evaluate(`(async () => { const img = new Image(); img.src = 'data:image/png;base64,${shot}'; await img.decode();
    const c = document.createElement('canvas'); c.width = c.height = 1024; const g = c.getContext('2d'); g.drawImage(img, 0, 0);
    const d = g.getImageData(0, 0, 1024, 1024).data; const o = new Uint8Array(1024 * 1024 * 3);
    for (let i = 0, j = 0; i < d.length; i += 4) { o[j++] = d[i]; o[j++] = d[i + 1]; o[j++] = d[i + 2]; }
    let s = ''; for (let i = 0; i < o.length; i += 0x8000) s += String.fromCharCode.apply(null, o.subarray(i, i + 0x8000)); return btoa(s); })()`), 'base64');
  fs.writeFileSync(out, pngRGB(1024, 1024, rgb));
  console.log(`wrote ${path.relative(root, out)}`);
} finally { await phone.close(); fs.rmSync(tmp, { force: true }); }
