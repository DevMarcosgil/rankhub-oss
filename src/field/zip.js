// src/field/zip.js — r13 photos (CC #45/#46): bulk photo download as one ZIP.
//   Writer: our own store-only ZIP (method 0, no compression: photos are already compressed), CRC32 per entry, written
//   entry by entry into a Readable so 500 photos never sit in memory at once. Sizes and CRC go in the local header
//   (each entry's bytes are read before its header is written), UTF-8 names (flag bit 11). No ZIP64: the 1 GB cap below
//   keeps every size and offset far under 4 GB. readZip() is the matching reader the tests use to check every CRC.
//   Photos: zipPlan() picks the photos (ids, or a job / stage / tag filter) through the same access rules as every photo
//   list (assigned-only roles see only their jobs; a photo or job they may not see is a 404 like a missing one; trashed
//   photos never leave). photoEntries() yields one metadata-stripped copy per photo: the original when it is a JPEG,
//   PNG, WebP or GIF kept on this server and stripMetadata() can clean it, else the (already stripped) thumbnail. GPS
//   and EXIF never leave inside a file. Names follow NAME_TEMPLATE: <job id>_<tags>_<date>_<photo id>.<ext>.
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { crc32 } from '../util/zip.js';
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { businessDay } from './store.js';
import { stripMetadata } from './exif-strip.js';
import { requireJobAccess, requirePhotoAccess, photoFilterSql } from './job-access.js';

export { crc32 };
export const ZIP_MAX_PHOTOS = 500;
export const ZIP_MAX_BYTES = 1024 * 1024 * 1024; // 1 GB
export const NAME_TEMPLATE = '<job id>_<tags>_<YYYY-MM-DD>_<photo id>.<ext>';

const u16 = (b, off, v) => b.writeUInt16LE(v & 0xffff, off);
const u32 = (b, off, v) => b.writeUInt32LE(v >>> 0, off);
function dos(d) {
  const t = d instanceof Date && !Number.isNaN(d.getTime()) ? d : new Date(Date.UTC(1980, 0, 1));
  return { time: (t.getUTCHours() << 11) | (t.getUTCMinutes() << 5) | (t.getUTCSeconds() >> 1), date: ((Math.max(1980, t.getUTCFullYear()) - 1980) << 9) | ((t.getUTCMonth() + 1) << 5) | t.getUTCDate() };
}
function entryName(name) {
  const n = String(name || '').replace(/\\/g, '/');
  if (!n || n.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(n) || /^[A-Za-z]:/.test(n) || n.length > 255) throw new Error(`Invalid zip entry name: ${name}`);
  return Buffer.from(n, 'utf8');
}
// One stored entry: [local header, data] and its central directory record.
export function storedEntry({ name, data, when }, offset) {
  const nm = entryName(name);
  const body = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
  const crc = crc32(body);
  const { time, date } = dos(when);
  const local = Buffer.alloc(30 + nm.length);
  u32(local, 0, 0x04034b50); u16(local, 4, 10); u16(local, 6, 0x0800); u16(local, 8, 0); u16(local, 10, time); u16(local, 12, date);
  u32(local, 14, crc); u32(local, 18, body.length); u32(local, 22, body.length); u16(local, 26, nm.length); u16(local, 28, 0);
  nm.copy(local, 30);
  const central = Buffer.alloc(46 + nm.length);
  u32(central, 0, 0x02014b50); u16(central, 4, 20); u16(central, 6, 10); u16(central, 8, 0x0800); u16(central, 10, 0); u16(central, 12, time); u16(central, 14, date);
  u32(central, 16, crc); u32(central, 20, body.length); u32(central, 24, body.length); u16(central, 28, nm.length);
  u32(central, 42, offset);
  nm.copy(central, 46);
  return { local, body, central, size: local.length + body.length, crc };
}
function endOfCentral(centrals, offset) {
  const size = centrals.reduce((a, c) => a + c.length, 0);
  const e = Buffer.alloc(22);
  u32(e, 0, 0x06054b50); u16(e, 8, centrals.length); u16(e, 10, centrals.length); u32(e, 12, size); u32(e, 16, offset);
  return e;
}

// entries: (async) iterable of { name, data, when }. maxBytes: the stream errors (and stops) past this many bytes.
export function zipStoreStream(entries, { maxBytes = ZIP_MAX_BYTES } = {}) {
  async function* gen() {
    const centrals = []; let offset = 0;
    for await (const e of entries) {
      const p = storedEntry(e, offset);
      if (offset + p.size > maxBytes) throw Object.assign(new Error(`The ZIP would pass ${Math.round(maxBytes / 1048576)} MB; pick fewer photos.`), { code: 'ZIP_TOO_LARGE' });
      if (centrals.length >= 0xffff) throw new Error('Too many zip entries');
      yield p.local; yield p.body;
      centrals.push(p.central); offset += p.size;
    }
    for (const c of centrals) yield c;
    yield endOfCentral(centrals, offset);
  }
  return Readable.from(gen(), { objectMode: false });
}
export async function zipStoreBuffer(entries, opts) {
  const chunks = [];
  for await (const c of zipStoreStream(entries, opts)) chunks.push(c);
  return Buffer.concat(chunks);
}

// Reader for stored (method 0) and checked archives: walks the central directory, re-reads each local entry and
// verifies its CRC32. Returns [{ name, data, crc, crcOk }]. Throws on a malformed archive.
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('No end of central directory record');
  const count = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
  const out = [];
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Bad central directory record');
    const method = buf.readUInt16LE(p + 10); const crc = buf.readUInt32LE(p + 16); const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28); const xlen = buf.readUInt16LE(p + 30); const clen = buf.readUInt16LE(p + 32); const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error(`Bad local header for ${name}`);
    const lstart = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    if (method !== 0) throw new Error(`Entry ${name} is not stored (method ${method})`);
    const data = buf.subarray(lstart, lstart + csize);
    out.push({ name, data, crc, crcOk: crc32(data) === crc && buf.readUInt32LE(off + 14) === crc });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

// ---------- photos ----------
const slug = (s, max = 40) => String(s ?? '').normalize('NFKD').replace(/[^\x20-\x7e]/g, '').replace(/[^A-Za-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, max);
const EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
// <job id>_<tags>_<YYYY-MM-DD>_<photo id>.<ext>: tags joined by '-' (the stage when a photo has none), the Eastern day it
// was taken, 'no-job' for an unfiled photo. Only [A-Za-z0-9._-] survive, so the name is safe on every OS.
export function photoFileName(p, ext = 'jpg', { preview = false } = {}) {
  const job = slug(p.job_code, 30) || 'no-job';
  const tags = (p.tags || []).map(t => slug(t, 20)).filter(Boolean).join('-').slice(0, 60) || slug(p.stage, 20) || 'photo';
  const at = p.taken_at || p.created_at;
  const day = at ? businessDay(at instanceof Date ? at : new Date(at)).date : 'undated';
  return `${job}_${tags}_${day}_${Number(p.id)}${preview ? '_preview' : ''}.${ext}`;
}

const idsOf = v => [...new Set([].concat(v ?? []).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean))];
async function tagsFor(ids) {
  if (!ids.length) return new Map();
  const rows = await q(`SELECT pt.photo_id, t.name FROM field_photo_tags pt JOIN field_tags t ON t.id=pt.tag_id WHERE pt.photo_id IN (${ids.map(() => '?').join(',')}) ORDER BY t.name`, ids);
  const by = new Map();
  for (const r of rows) { if (!by.has(Number(r.photo_id))) by.set(Number(r.photo_id), []); by.get(Number(r.photo_id)).push(r.name); }
  return by;
}
const COLS = 'p.id, p.job_id, p.kind, p.deleted_at, p.stage, p.taken_at, p.created_at, p.mime, p.bytes, p.storage_path, p.upload_status, (p.thumb IS NOT NULL) AS has_thumb, j.job_code';

// Which photos go in the ZIP. ids: explicit photo ids (each must be visible, else 404); otherwise job_id ('none' = the
// Needs job bucket) / stage / tag. Trashed photos are left out. More than ZIP_MAX_PHOTOS, or originals adding up to
// more than ZIP_MAX_BYTES, is a 413 before a byte is sent.
export async function zipPlan(scope, { ids, job_id, stage, tag } = {}) {
  const want = idsOf(ids).map(x => idOf(x, 'Photo'));
  let rows;
  if (want.length) {
    if (want.length > ZIP_MAX_PHOTOS) fail(413, `At most ${ZIP_MAX_PHOTOS} photos per ZIP (you picked ${want.length}).`);
    rows = await q(`SELECT ${COLS} FROM field_photos p LEFT JOIN field_jobs j ON j.id=p.job_id WHERE p.workspace_id=? AND p.project_id=? AND p.id IN (${want.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...want]);
    if (rows.length !== want.length) fail(404, 'Photo not found');
    for (const r of rows) await requirePhotoAccess(scope, r.id);
    rows = rows.filter(r => r.deleted_at == null);
    const order = new Map(want.map((id, i) => [id, i]));
    rows.sort((a, b) => order.get(Number(a.id)) - order.get(Number(b.id)));
  } else {
    let where = 'p.workspace_id=? AND p.project_id=? AND p.deleted_at IS NULL'; const args = [scope.workspaceId, scope.projectId];
    if (job_id === 'none') where += ' AND p.job_id IS NULL';
    else if (job_id != null && job_id !== '') {
      const job = await one('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(job_id, 'Job'), scope.workspaceId, scope.projectId]);
      if (!job) fail(404, 'Job not found');
      await requireJobAccess(scope, job.id);
      where += ' AND p.job_id=?'; args.push(job.id);
    }
    if (stage) { where += ' AND p.stage=?'; args.push(String(stage).slice(0, 20)); }
    if (tag) {
      if (/^\d+$/.test(String(tag))) { where += ' AND EXISTS (SELECT 1 FROM field_photo_tags x WHERE x.photo_id=p.id AND x.tag_id=?)'; args.push(Number(tag)); }
      else { where += ' AND EXISTS (SELECT 1 FROM field_photo_tags x JOIN field_tags xt ON xt.id=x.tag_id WHERE x.photo_id=p.id AND xt.name=?)'; args.push(String(tag).slice(0, 60)); }
    }
    const only = await photoFilterSql(scope, 'p'); where += only.sql; args.push(...only.args);
    rows = await q(`SELECT ${COLS} FROM field_photos p LEFT JOIN field_jobs j ON j.id=p.job_id WHERE ${where} ORDER BY p.id LIMIT ${ZIP_MAX_PHOTOS + 1}`, args);
    if (rows.length > ZIP_MAX_PHOTOS) fail(413, `More than ${ZIP_MAX_PHOTOS} photos match; narrow the filter (job, stage or tag).`);
  }
  if (!rows.length) fail(404, 'No photos to download.');
  const total = rows.reduce((a, r) => a + Number(r.bytes || 0), 0);
  if (total > ZIP_MAX_BYTES) fail(413, `These photos add up to more than ${Math.round(ZIP_MAX_BYTES / 1048576)} MB; pick fewer.`);
  const tags = await tagsFor(rows.map(r => Number(r.id)));
  return { items: rows.map(r => ({ ...r, id: Number(r.id), has_thumb: !!Number(r.has_thumb), tags: tags.get(Number(r.id)) || [] })), total_bytes: total };
}

// One stripped copy per photo, read when the stream asks for it.
export async function* photoEntries(scope, items, { readThumb } = {}) {
  const thumbOf = readThumb || (async (s, id) => (await import('./photos.js')).readThumb(s, id));
  for (const p of items) {
    const mime = String(p.mime || '').toLowerCase();
    let data = null; let ext = 'jpg'; let preview = false;
    if (p.kind === 'photo' && p.storage_path && EXT[mime] && fs.existsSync(p.storage_path)) {
      const raw = await fs.promises.readFile(p.storage_path).catch(() => null);
      data = raw ? stripMetadata(raw) : null;
      if (data) ext = EXT[mime];
    }
    if (!data) {
      const t = await thumbOf(scope, p.id).catch(() => null);
      if (t?.buffer) { data = stripMetadata(Buffer.from(t.buffer)); preview = true; }
    }
    if (!data) continue; // nothing we can send without its metadata (e.g. a Drive-only HEIC with no thumb)
    yield { name: photoFileName(p, ext, { preview }), data, when: p.taken_at ? new Date(p.taken_at) : new Date(Date.UTC(1980, 0, 1)) };
  }
}

export function zipFileName(items, now = new Date()) {
  const jobs = [...new Set(items.map(i => i.job_code).filter(Boolean))];
  return `photos_${jobs.length === 1 ? slug(jobs[0], 30) : jobs.length ? 'jobs' : 'no-job'}_${businessDay(now).date}.zip`;
}
