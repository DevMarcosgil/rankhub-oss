// src/util/zip-store.js - a tiny ZIP writer (stored, no compression) for bulk downloads of small generated files (lane L, QR codes).
// zipStore([{ name, data: Buffer }]) -> Buffer. Names are cleaned to a flat safe file name and made unique. At most 65535 files, 4 GB total.
const TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
export function zipName(name, taken) {
  const m = /^(.*?)(\.[A-Za-z0-9]{1,5})?$/.exec(String(name || 'file').replace(/^.*[\\/]/, '').replace(/[^\x20-\x7e]|["*:<>?|\\/]/g, '_').trim().slice(0, 100) || 'file');
  const stem = m[1] || 'file'; const ext = m[2] || '';
  let out = `${stem}${ext}`; let i = 2;
  while (taken.has(out.toLowerCase())) out = `${stem} (${i++})${ext}`;
  taken.add(out.toLowerCase());
  return out;
}
export function zipStore(entries) {
  const taken = new Set(); const locals = []; const centrals = []; let offset = 0;
  const when = new Date(); const dosTime = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1); const dosDate = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  for (const e of entries) {
    const name = Buffer.from(zipName(e.name, taken), 'latin1'); const data = Buffer.from(e.data); const crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0, 6); lh.writeUInt16LE(0, 8); lh.writeUInt16LE(dosTime, 10); lh.writeUInt16LE(dosDate, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(dosTime, 12); ch.writeUInt16LE(dosDate, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, data); centrals.push(ch, name); offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
