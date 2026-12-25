// Minimal zip writer (PKZIP 2.0 layout, no dependency): each entry is deflated with node:zlib (method 8) or
// stored (method 0) when deflate would not shrink it. Two shapes: zipBuffer(entries) returns the whole archive,
// zipStream(entries) returns a Readable that writes one local file at a time and the central directory last,
// so a big export never sits in memory twice. Entries are { name, data } with data a Buffer or string. Names
// are forward-slash paths; a name that is empty, absolute, or climbs with '..' is refused.
// zipRawStream(entries) is the download shape: each entry is a byte stream, stored (method 0) with a data
// descriptor, so the file is read once in chunks and neither the file nor the archive is buffered.
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

const CRC = new Uint32Array(256);
for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC[n] = c >>> 0; }
export function crc32Update(crc, buf) {
  let c = crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}
export function crc32(buf) {
  return (crc32Update(0xffffffff, buf) ^ 0xffffffff) >>> 0;
}
// MS-DOS date and time words (two-second resolution, local time of the writer).
function dosTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}
function nameOf(name) {
  const n = String(name || '').replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(n) || /^[A-Za-z]:/.test(n)) throw new Error(`Invalid zip entry name: ${name}`);
  return Buffer.from(n, 'utf8');
}
// No ZIP64: every size and offset in this layout is 32-bit, so an archive (or one entry) of 4 GB or more would write
// wrapped, corrupt numbers. It is refused with a clear error instead (PR #97 review). Nothing we export comes close:
// the project export is CSV text, and photos/documents are never zipped here.
export const ZIP32_LIMIT = 0xffffffff;
export const TOO_BIG = 'This export is 4 GB or larger, more than a standard zip can hold. Export fewer records or one table at a time.';
export function fits32(...n) { if (n.some(v => v >= ZIP32_LIMIT)) throw Object.assign(new Error(TOO_BIG), { code: 'ZIP_TOO_LARGE' }); }
const u16 = (b, off, v) => b.writeUInt16LE(v & 0xffff, off);
const u32 = (b, off, v) => b.writeUInt32LE(v >>> 0, off);

// One entry's local header + body, and the central-directory record for it (written at the end).
function pack(entry, offset, when) {
  const name = nameOf(entry.name);
  const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ''), 'utf8');
  let body = zlib.deflateRawSync(raw, { level: 6 });
  let method = 8;
  if (body.length >= raw.length) { body = raw; method = 0; }
  fits32(raw.length, body.length, offset, offset + 30 + name.length + body.length);
  const crc = crc32(raw);
  const { time, date } = dosTime(when);
  const local = Buffer.alloc(30 + name.length);
  u32(local, 0, 0x04034b50); u16(local, 4, 20); u16(local, 6, 0x0800); u16(local, 8, method); u16(local, 10, time); u16(local, 12, date);
  u32(local, 14, crc); u32(local, 18, body.length); u32(local, 22, raw.length); u16(local, 26, name.length); u16(local, 28, 0);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length);
  u32(central, 0, 0x02014b50); u16(central, 4, 20); u16(central, 6, 20); u16(central, 8, 0x0800); u16(central, 10, method); u16(central, 12, time); u16(central, 14, date);
  u32(central, 16, crc); u32(central, 20, body.length); u32(central, 24, raw.length); u16(central, 28, name.length); u16(central, 30, 0); u16(central, 32, 0);
  u16(central, 34, 0); u16(central, 36, 0); u32(central, 38, 0); u32(central, 42, offset);
  name.copy(central, 46);
  return { chunks: [local, body], central, size: local.length + body.length };
}
function endRecord(centrals, count, offset) {
  const size = centrals.reduce((a, c) => a + c.length, 0);
  fits32(offset, offset + size + 22);
  const eocd = Buffer.alloc(22);
  u32(eocd, 0, 0x06054b50); u16(eocd, 4, 0); u16(eocd, 6, 0); u16(eocd, 8, count); u16(eocd, 10, count); u32(eocd, 12, size); u32(eocd, 16, offset); u16(eocd, 20, 0);
  return [...centrals, eocd];
}

export function zipBuffer(entries, { when = new Date() } = {}) {
  const out = []; const centrals = []; let offset = 0; let count = 0;
  for (const e of entries) {
    const p = pack(e, offset, when);
    out.push(...p.chunks); centrals.push(p.central); offset += p.size; count++;
  }
  if (count > 0xffff) throw new Error('Too many zip entries');
  return Buffer.concat([...out, ...endRecord(centrals, count, offset)]);
}

// entries: an iterable or async iterable of { name, data }. Each entry is packed when the consumer asks for it.
export function zipStream(entries, { when = new Date() } = {}) {
  const centrals = []; let offset = 0; let count = 0;
  async function* gen() {
    for await (const e of entries) {
      const p = pack(e, offset, when);
      centrals.push(p.central); offset += p.size; count++;
      if (count > 0xffff) throw new Error('Too many zip entries');
      for (const c of p.chunks) yield c;
    }
    for (const c of endRecord(centrals, count, offset)) yield c;
  }
  return Readable.from(gen());
}

function eocdRecord(count, size, offset) {
  fits32(offset, offset + size + 22);
  const eocd = Buffer.alloc(22);
  u32(eocd, 0, 0x06054b50); u16(eocd, 4, 0); u16(eocd, 6, 0); u16(eocd, 8, count); u16(eocd, 10, count); u32(eocd, 12, size); u32(eocd, 16, offset); u16(eocd, 20, 0);
  return eocd;
}
function closeStream(stream) {
  if (!stream || typeof stream.destroy !== 'function' || stream.destroyed) return;
  stream.on('error', () => {});
  stream.destroy();
}
// entries: async iterable of { name, stream }. stream is a Readable (or any async iterable) of the raw bytes.
// Method 0 (stored) and a data descriptor: the size and CRC are known only after the bytes have passed, and they
// are never held. maxBytes is the running total of those raw bytes. Destroying the returned stream destroys the
// file stream it is currently reading.
export function zipRawStream(entries, { when = new Date(), maxBytes = ZIP32_LIMIT, tooBig = TOO_BIG } = {}) {
  let current = null;
  let stopped = false;
  const kill = () => { stopped = true; const s = current; current = null; closeStream(s); };
  async function* gen() {
    const centrals = [];
    let offset = 0;
    let total = 0;
    try {
      for await (const entry of entries) {
        if (stopped) return;
        const name = nameOf(entry.name);
        const stream = entry.stream;
        if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') throw new Error('Zip entry has no stream');
        current = stream;
        const { time, date } = dosTime(when);
        const local = Buffer.alloc(30 + name.length);
        u32(local, 0, 0x04034b50); u16(local, 4, 20); u16(local, 6, 0x0808); u16(local, 8, 0); u16(local, 10, time); u16(local, 12, date);
        u32(local, 14, 0); u32(local, 18, 0); u32(local, 22, 0); u16(local, 26, name.length); u16(local, 28, 0);
        name.copy(local, 30);
        yield local;
        if (stopped) return;
        let crc = 0xffffffff;
        let size = 0;
        const reader = stream[Symbol.asyncIterator]();
        try {
          for (;;) {
            let step;
            try { step = await reader.next(); }
            catch (e) { if (stopped) return; throw e; }
            if (step.done) break;
            const buf = Buffer.isBuffer(step.value) ? step.value : Buffer.from(step.value ?? '');
            if (!buf.length) continue;
            if (total + buf.length > maxBytes) throw Object.assign(new Error(tooBig), { code: 'ZIP_TOO_LARGE' });
            crc = crc32Update(crc, buf);
            size += buf.length;
            total += buf.length;
            fits32(size, offset + local.length + size);
            yield buf;
            if (stopped) return;
          }
        } finally {
          current = null;
          await reader.return?.().catch(() => {});
          closeStream(stream);
        }
        if (stopped) return;
        if (!size) throw Object.assign(new Error('A selected file could not be read.'), { code: 'ZIP_EMPTY' });
        crc = (crc ^ 0xffffffff) >>> 0;
        const desc = Buffer.alloc(16);
        u32(desc, 0, 0x08074b50); u32(desc, 4, crc); u32(desc, 8, size); u32(desc, 12, size);
        yield desc;
        const central = Buffer.alloc(46 + name.length);
        u32(central, 0, 0x02014b50); u16(central, 4, 20); u16(central, 6, 20); u16(central, 8, 0x0808); u16(central, 10, 0); u16(central, 12, time); u16(central, 14, date);
        u32(central, 16, crc); u32(central, 20, size); u32(central, 24, size); u16(central, 28, name.length); u16(central, 30, 0); u16(central, 32, 0);
        u16(central, 34, 0); u16(central, 36, 0); u32(central, 38, 0); u32(central, 42, offset);
        name.copy(central, 46);
        centrals.push(central);
        offset += local.length + size + desc.length;
        fits32(offset);
        if (centrals.length > 0xffff) throw new Error('Too many zip entries');
      }
      let cdSize = 0;
      for (const c of centrals) { cdSize += c.length; yield c; }
      yield eocdRecord(centrals.length, cdSize, offset);
    } finally {
      kill();
    }
  }
  const out = Readable.from(gen());
  out.on('close', kill);
  return out;
}

// Reads the central directory back: used by tests and by nothing at runtime. Returns [{ name, method, size, crc }].
export function zipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('No end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Bad central directory entry');
    const n = buf.readUInt16LE(p + 28); const extra = buf.readUInt16LE(p + 30); const comment = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    if (buf.readUInt32LE(localAt) !== 0x04034b50) throw new Error('Local header missing');
    const method = buf.readUInt16LE(p + 10); const compressed = buf.readUInt32LE(p + 20);
    const dataAt = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
    const body = buf.subarray(dataAt, dataAt + compressed);
    out.push({ name: buf.toString('utf8', p + 46, p + 46 + n), method, size: buf.readUInt32LE(p + 24), crc: buf.readUInt32LE(p + 16), data: method === 8 ? zlib.inflateRawSync(body) : Buffer.from(body) });
    p += 46 + n + extra + comment;
  }
  return out;
}
