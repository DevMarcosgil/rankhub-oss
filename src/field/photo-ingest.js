// src/field/photo-ingest.js
// One place for every photo upload rule, shared by the signed-in upload (POST /api/v1/field/photos/upload) and the
// guest upload on a share link (lane 5, POST /g/:token/upload):
//   - `original`: only the allowlisted types in SNIFF, checked by declared mime AND magic bytes (415 otherwise);
//     25 MB for an image, 120 MB for a video (413 { limit }). Streamed to a temp file while hashing, never buffered.
//   - `thumb`: image/jpeg made on the phone, read chunk by chunk with a running 150 KB cap (413 { limit }).
//   - the original lands at FILE_STORAGE_DIR/<workspace>/<project>/<sha256>.<ext>, the row is inserted (idempotent on
//     client_uuid; a duplicate never removes a file another row uses) and the Drive mirror is queued.
// Errors are thrown as { statusCode, crm: true, message, limit? } like fail() from src/crm/store.js; the caller maps
// them to JSON. Temp files are always removed on any refusal.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { q } from '../db.js';
import { config } from '../config.js';
import * as photos from './photos.js';
// ---- r12-photos-inbox ----
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { makeThumb, stripMetadata, THUMB_MAX_BYTES } from './exif-strip.js';

export const MAX_FILE = 25 * 1024 * 1024; // image/*
export const MAX_VIDEO = 120 * 1024 * 1024; // video/*
export const MAX_FILES = 20;
export const MAX_THUMB = 150 * 1024;
export const limitFor = (mime) => (String(mime || '').toLowerCase().startsWith('video/') ? MAX_VIDEO : MAX_FILE);
// Options for @fastify/multipart: busboy stops at the largest allowed file; the per-type cap is enforced while streaming.
export const MULTIPART_LIMITS = { fileSize: MAX_VIDEO, files: MAX_FILES, fields: 40, fieldSize: 64 * 1024, parts: 70 };

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/3gpp': '3gp' };
// The only `original` types accepted (never SVG or any other scriptable format), each with its magic-byte check.
const ftyp = h => h.length >= 12 && h.toString('latin1', 4, 8) === 'ftyp';
export const SNIFF = {
  'image/jpeg': h => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff,
  'image/png': h => h[0] === 0x89 && h[1] === 0x50 && h[2] === 0x4e && h[3] === 0x47,
  'image/webp': h => h.toString('latin1', 0, 4) === 'RIFF' && h.toString('latin1', 8, 12) === 'WEBP',
  'image/gif': h => h.toString('latin1', 0, 4) === 'GIF8',
  'image/heic': ftyp, 'image/heif': ftyp, 'video/mp4': ftyp, 'video/quicktime': ftyp, 'video/3gpp': ftyp,
  'video/webm': h => h[0] === 0x1a && h[1] === 0x45 && h[2] === 0xdf && h[3] === 0xa3,
};

export const httpError = (statusCode, message, extra = {}) => Object.assign(new Error(message), { statusCode, crm: true, ...extra });
const bad = (m) => httpError(400, m);
const unsupported = (m) => httpError(415, m);
const tooLarge = (m, limit) => httpError(413, m, { limit });

export function storageDir() {
  return path.resolve(config.root, process.env.FILE_STORAGE_DIR || 'storage');
}
async function unlinkQuiet(p) { if (p) { try { await fs.promises.unlink(p); } catch { /* gone */ } } }
async function drain(stream) { for await (const chunk of stream) void chunk; } // eslint-disable-line no-unused-vars
async function removeIfUnused(p) {
  const [used] = await q('SELECT COUNT(*) AS n FROM field_photos WHERE storage_path=?', [p]);
  if (!Number(used.n)) await unlinkQuiet(p);
}

// Streams one file part to a temp file under <dir>/tmp while hashing it.
//   sniff(head16) -> bool: checked as soon as the first 16 bytes arrive, BEFORE anything is written; a mismatch stops
//   writing at once (the rest of the part is drained, unwritten, so busboy reaches the end of the request) and throws
//   415 with `written` = bytes written to disk (0). Past `limit` it likewise stops writing and throws 413 { limit }.
export async function saveTemp(part, dir = storageDir(), { limit = limitFor(part.mimetype), sniff = null } = {}) {
  await fs.promises.mkdir(path.join(dir, 'tmp'), { recursive: true });
  const tmp = path.join(dir, 'tmp', `${crypto.randomUUID()}.part`);
  const hash = crypto.createHash('sha256');
  let bytes = 0; let written = 0; let over = false; let rejected = false; let checked = !sniff;
  let pending = []; let pendingLen = 0; let head = Buffer.alloc(0);
  const mime = String(part.mimetype || '').toLowerCase();
  const check = () => { checked = true; if (!sniff(head)) rejected = true; };
  const tap = new Transform({
    transform(chunk, enc, cb) {
      bytes += chunk.length;
      if (rejected || over) return cb();
      if (bytes > limit) { over = true; pending = []; return cb(); }
      if (!checked) {
        pending.push(chunk); pendingLen += chunk.length;
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
        if (pendingLen < 16) return cb();
        check();
        if (rejected) { pending = []; return cb(); }
        for (const c of pending) { hash.update(c); written += c.length; this.push(c); }
        pending = [];
        return cb();
      }
      hash.update(chunk); written += chunk.length; cb(null, chunk);
    },
    flush(cb) {
      if (!checked && !rejected && !over) { check(); if (!rejected) for (const c of pending) { hash.update(c); written += c.length; this.push(c); } }
      cb();
    },
  });
  try { await pipeline(part.file, tap, fs.createWriteStream(tmp)); }
  catch (e) { await unlinkQuiet(tmp); if (e.code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge(e.message, limit); throw e; }
  if (rejected) { await unlinkQuiet(tmp); throw httpError(415, `The file is not a real ${mime}.`, { written }); }
  const msg = `A ${limit === MAX_VIDEO ? 'video' : 'photo'} must be ${limit / 1024 / 1024} MB or less.`;
  if (over || part.file.truncated) { await unlinkQuiet(tmp); throw tooLarge(msg, limit); }
  return { tmp, head, sha256: hash.digest('hex'), bytes, written, mime, filename: part.filename };
}

// Reads the thumb part chunk by chunk with a running MAX_THUMB cap; never buffers a large file.
export async function readThumbPart(part) {
  const chunks = []; let size = 0; let over = false;
  for await (const chunk of part.file) {
    size += chunk.length;
    if (size > MAX_THUMB) { over = true; chunks.length = 0; continue; }
    chunks.push(chunk);
  }
  if (over || part.file.truncated) throw tooLarge(`The thumb must be ${MAX_THUMB / 1024} KB or less.`, MAX_THUMB);
  return { buffer: Buffer.concat(chunks), mime: String(part.mimetype || '').toLowerCase() };
}

// ---------- server-side EXIF fill (CompanyCam recheck, 2026-11-29) ----------
// Browser uploads parse EXIF on the phone (public/photo-exif.js) and send taken_at / lat / lng / width / height as
// form fields. Uploads that never touch the browser (REST, MCP, integrations, imports) sent none of it, so their
// rows landed with taken_at = upload time and no place or size — the Nov 28 McKinney before-photos arrived exactly
// that way. storeOriginal now fills ONLY the missing fields from the stored original's head for non-guest JPEG/PNG
// uploads: EXIF DateTimeOriginal (OffsetTimeOriginal when present; a naive stamp is read as UTC), EXIF GPS, and
// the SOF / IHDR pixel size. Client-sent values always win. Guests are exempt on purpose (see ingestUpload: a
// guest's taken_at is server time and GPS stays null). Parsing never throws into the upload.
const META_HEAD_BYTES = 512 * 1024;
const blank = (v) => v == null || v === '';

function parseExifBlock(t, out) {
  if (t.length < 8) return;
  const le = t.toString('latin1', 0, 2) === 'II';
  if (!le && t.toString('latin1', 0, 2) !== 'MM') return;
  const u16 = (o) => (le ? t.readUInt16LE(o) : t.readUInt16BE(o));
  const u32 = (o) => (le ? t.readUInt32LE(o) : t.readUInt32BE(o));
  if (u16(2) !== 42) return;
  const readIfd = (off) => {
    const map = new Map();
    if (off < 0 || off + 2 > t.length) return map;
    const n = u16(off);
    for (let k = 0; k < n; k++) {
      const e = off + 2 + k * 12;
      if (e + 12 > t.length) break;
      map.set(u16(e), { count: u32(e + 4), valOff: e + 8 });
    }
    return map;
  };
  const ascii = (ent) => {
    if (!ent || !ent.count) return null;
    const at = ent.count <= 4 ? ent.valOff : u32(ent.valOff);
    if (at < 0 || at >= t.length) return null;
    return t.subarray(at, Math.min(t.length, at + ent.count)).toString('latin1').replace(/\0.*$/s, '').trim() || null;
  };
  const rationals = (ent, n) => {
    if (!ent || ent.count < n) return null;
    const at = u32(ent.valOff);
    const vals = [];
    for (let k = 0; k < n; k++) {
      if (at + k * 8 + 8 > t.length) return null;
      const num = u32(at + k * 8); const den = u32(at + k * 8 + 4);
      vals.push(den ? num / den : 0);
    }
    return vals;
  };
  const ifd0 = readIfd(u32(4));
  out.make = ascii(ifd0.get(0x010f)); // Make
  out.model = ascii(ifd0.get(0x0110)); // Model
  let taken = null; let offset = null;
  const exifPtr = ifd0.get(0x8769);
  if (exifPtr) {
    const ex = readIfd(u32(exifPtr.valOff));
    taken = ascii(ex.get(0x9003)); // DateTimeOriginal
    offset = ascii(ex.get(0x9011)); // OffsetTimeOriginal
  }
  if (!taken) taken = ascii(ifd0.get(0x0132)); // IFD0 DateTime
  if (taken) {
    const m = taken.match(/^(\d{4}):(\d{2}):(\d{2})[ ](\d{2}):(\d{2}):(\d{2})$/);
    if (m) {
      const zone = offset && /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : 'Z';
      const d = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`);
      if (!Number.isNaN(d.getTime())) out.taken_at = d;
    }
  }
  const gpsPtr = ifd0.get(0x8825);
  if (gpsPtr) {
    const g = readIfd(u32(gpsPtr.valOff));
    const latR = rationals(g.get(0x0002), 3); const lngR = rationals(g.get(0x0004), 3);
    if (latR && lngR) {
      let lat = latR[0] + latR[1] / 60 + latR[2] / 3600;
      let lng = lngR[0] + lngR[1] / 60 + lngR[2] / 3600;
      if (ascii(g.get(0x0001)) === 'S') lat = -lat;
      if (ascii(g.get(0x0003)) === 'W') lng = -lng;
      if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
        out.lat = Math.round(lat * 1e6) / 1e6;
        out.lng = Math.round(lng * 1e6) / 1e6;
      }
    }
  }
}

// 360 cameras whose stills carry no GPano XMP on some firmware: matched on EXIF Make/Model, and only
// believed at an exact 2:1 frame (the equirectangular shape). A 2:1 crop from a normal camera is not 360.
const KNOWN_360 = /theta|insta360|gear\s?360|gopro.*(max|fusion)|fusion|kandao|qoocam|vuze|madventure|360fly/i;

export function imageMetaFromHead(buf, mime) {
  const out = { taken_at: null, lat: null, lng: null, width: null, height: null, projection: null, make: null, model: null };
  try {
    if (mime === 'image/png') {
      // IHDR: width / height are big-endian uint32 at bytes 16 / 20.
      if (buf.length >= 24 && buf.toString('latin1', 12, 16) === 'IHDR') {
        out.width = buf.readUInt32BE(16) || null;
        out.height = buf.readUInt32BE(20) || null;
      }
      return out;
    }
    if (mime !== 'image/jpeg' || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return out;
    let i = 2;
    while (i + 4 <= buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      if (marker === 0xda || marker === 0xd9) break; // SOS / EOI: metadata is over
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; } // standalone markers carry no length
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      const segStart = i + 4; const segEnd = Math.min(buf.length, i + 2 + len);
      if ((marker === 0xc0 || marker === 0xc2) && segEnd - segStart >= 5) { // SOF0 / SOF2: precision, height, width
        out.height = buf.readUInt16BE(segStart + 1) || null;
        out.width = buf.readUInt16BE(segStart + 3) || null;
      }
      if (marker === 0xe1 && segEnd - segStart >= 6 && buf.toString('latin1', segStart, segStart + 6) === 'Exif\0\0') {
        parseExifBlock(buf.subarray(segStart + 6, segEnd), out);
      }
      if (i + 2 + len > buf.length) break; // the head cut a segment short; what was parsed stands
      i += 2 + len;
    }
    // 360 detection (CompanyCam completion part 2, 2026-11-29): the spherical flag lives in GPano XMP
    // (an APP1 segment, or a packet the head still holds), not in EXIF. Cameras that write no GPano are
    // believed only on a known 360 Make/Model at an exact 2:1 frame.
    const headText = buf.toString('latin1');
    if (/ProjectionType/i.test(headText) && /equirectangular/i.test(headText)) out.projection = 'equirect';
    else if (out.width && out.height && out.width === 2 * out.height && KNOWN_360.test(`${out.make || ''} ${out.model || ''}`)) out.projection = 'equirect';
  } catch { /* a malformed file leaves every field empty */ }
  return out;
}

async function readStoredMeta(filePath, mime) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.alloc(META_HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, META_HEAD_BYTES, 0);
    return imageMetaFromHead(buf.subarray(0, bytesRead), mime);
  } finally { await fh.close(); }
}

// Parses, validates and stores one multipart upload, then inserts the photo and queues the Drive mirror.
//   resolve(fields) -> scope { workspaceId, projectId, userId } | null (null: the caller already answered; the temp
//                      file is removed and ingestUpload returns null). May throw an httpError.
//   guest: true     -> a share-link guest: images only (25 MB), no checklist_item_id, caption_source null,
//                      taken_at = server time, lat/lng/gps null, created_by null. fields.job_id and fields.project
//                      are ignored (resolve never sees project); extra.job_id is required (400 otherwise).
//   extra           -> insertPhoto fields that override the form (e.g. { job_id } of the share link). Applied last.
// Returns { id, duplicate, upload_status, photo }.
export async function ingestUpload(req, { resolve, guest = false, extra = {}, limits = MULTIPART_LIMITS } = {}) {
  if (typeof req.isMultipart === 'function' && !req.isMultipart()) throw bad('Send multipart/form-data with client_uuid and the files original and thumb.');
  // A guest never picks the job or the project: both come from the share link (extra.job_id + resolve).
  if (guest && !extra?.job_id) throw bad('A guest upload needs the share link\'s job.');
  const dir = storageDir();
  const fields = Object.create(null);
  let original = null; let thumb = null;
  try {
    for await (const part of req.parts({ limits })) { // per-call caps (photo route / guest route); the root parser's are the documents' 25 MB
      if (part.type !== 'file') { fields[part.fieldname] = part.value; continue; }
      if (part.fieldname === 'original' && !original) {
        const mime = String(part.mimetype || '').toLowerCase();
        if (!SNIFF[mime] || (guest && !mime.startsWith('image/'))) { await drain(part.file); throw unsupported(`original must be one of: ${Object.keys(SNIFF).filter(m => !guest || m.startsWith('image/')).join(', ')}.`); }
        original = await saveTemp(part, dir, { limit: guest ? MAX_FILE : limitFor(mime), sniff: SNIFF[mime] });
      } else if (part.fieldname === 'thumb' && !thumb) thumb = await readThumbPart(part);
      else await drain(part.file);
    }
    if (!String(fields.client_uuid || '').trim()) throw bad('client_uuid is required.');
    if (!original) throw bad('The file `original` is required.');
    if (thumb && (!/^image\/jpe?g$/.test(thumb.mime) || !SNIFF['image/jpeg'](thumb.buffer))) throw bad('thumb must be image/jpeg.'); // declared mime AND magic bytes (thumbs are served on public links)
  } catch (e) { await unlinkQuiet(original?.tmp); throw e; }

  let scope;
  if (guest) { delete fields.job_id; delete fields.project; }
  try { scope = await resolve(guest ? { ...fields } : fields); } catch (e) { await unlinkQuiet(original.tmp); throw e; }
  if (!scope) { await unlinkQuiet(original.tmp); return null; }
  return storeOriginal(scope, original, {
    client_uuid: fields.client_uuid, job_id: fields.job_id || null, stage: fields.stage, caption: fields.caption,
    device: fields.device, width: fields.width, height: fields.height, thumb: thumb?.buffer || null,
    ...(guest
      ? { taken_at: new Date(), lat: null, lng: null, gps_accuracy_m: null, caption_source: null, checklist_item_id: null, created_by: null, projection: null, pair_id: null, pair_role: null, distance_m: null }
      : { taken_at: fields.taken_at, lat: fields.lat, lng: fields.lng, gps_accuracy_m: fields.gps_accuracy_m, caption_source: fields.caption_source, checklist_item_id: fields.checklist_item_id, folder_id: fields.folder_id || null, projection: fields.projection || null, pair_id: fields.pair_id || null, pair_role: fields.pair_role || null, distance_m: fields.distance_m || null }),
    ...extra,
  }, { guest });
}

// Moves a checked temp original (saveTemp's result) to its content-addressed place, inserts the row (idempotent on
// client_uuid and on the same bytes on the same job), makes a server thumb when none came with it and queues the
// Drive mirror. Shared by the multipart upload above and the Google Photos import (src/field/gphotos.js).
// input: insertPhoto fields (thumb: Buffer|null). Returns { id, duplicate, match, upload_status, photo }.
export async function storeOriginal(scope, original, input, { guest = false } = {}) {
  const dir = storageDir();
  const finalDir = path.join(dir, String(scope.workspaceId), String(scope.projectId));
  const finalPath = path.join(finalDir, `${original.sha256}.${EXT[original.mime] || 'bin'}`);
  try {
    await fs.promises.mkdir(finalDir, { recursive: true });
    await fs.promises.rename(original.tmp, finalPath);
  } catch (e) { await unlinkQuiet(original.tmp); throw e; }

  const thumbBuf = input.thumb || null;
  input = {
    kind: original.mime.startsWith('video/') ? 'video' : 'photo', mime: original.mime, bytes: original.bytes,
    original_name: String(original.filename || '').slice(0, 255) || null, sha256: original.sha256, storage_path: finalPath,
    upload_status: 'stored', ...input,
  };
  // EXIF fill (2026-11-29): a non-guest JPEG/PNG that arrived without capture metadata (REST / MCP / integration
  // uploads) takes taken_at / GPS / size from its own EXIF. Fields the client sent always win; a parse or read
  // failure just leaves them empty, exactly as before.
  if (!guest && (original.mime === 'image/jpeg' || original.mime === 'image/png')
      && (blank(input.taken_at) || blank(input.lat) || blank(input.lng) || blank(input.width) || blank(input.height) || blank(input.projection))) {
    const meta = await readStoredMeta(finalPath, original.mime).catch(() => null);
    if (meta) {
      if (blank(input.taken_at) && meta.taken_at) input.taken_at = meta.taken_at;
      if (blank(input.lat) && meta.lat != null) input.lat = meta.lat;
      if (blank(input.lng) && meta.lng != null) input.lng = meta.lng;
      if (blank(input.width) && meta.width) input.width = meta.width;
      if (blank(input.height) && meta.height) input.height = meta.height;
      if (blank(input.projection) && meta.projection) input.projection = meta.projection;
    }
  }
  let row;
  try {
    if (input.job_id) await backfillJobHashes(scope, input.job_id); // BUG-044: older rows on this job get their sha256 first
    // BUG-044: idempotent on client_uuid AND on the same bytes filed on the same job (sha256).
    row = guest ? await photos.insertPhoto({ ...scope, userId: null }, input, { dedupeSha: true }) : await photos.insertPhoto(scope, input, { dedupeSha: true });
  } catch (e) { await removeIfUnused(finalPath); throw e; }
  if (row.duplicate) await removeIfUnused(finalPath); // same bytes stay if the first upload holds them
  else {
    // r12 BUG-020: an upload without a `thumb` part (REST, MCP, integrations, imports) gets one made here, before the
    // Drive mirror can move the original away. Never fails the upload: no thumb is the old behaviour.
    if (thumbBuf) await q("UPDATE field_photos SET thumb_source='client' WHERE id=? AND thumb_source IS NULL", [row.id]).catch(() => {});
    else if (await attachServerThumb(row.id, finalPath, original.mime)) row = { ...row, has_thumb: true };
    if (row.job_id) await photos.enqueueMirror(scope, row.id); // an unfiled (inbox) photo is queued when it is filed (movePhotos)
  }
  return { id: row.id, duplicate: row.duplicate, match: row.match || null, upload_status: row.upload_status, photo: row };
}

// r11 photos (BUG-044), lazy backfill: photos on this job stored without a sha256 (rows written before the hash was
// kept, or by an integration) are hashed from their local original, a few at a time, so the same-bytes check sees
// them. A file already moved to Drive is skipped (no download). Never throws into the upload.
export async function backfillJobHashes(scope, jobId, { limit = 20 } = {}) {
  try {
    const rows = await q('SELECT id, storage_path FROM field_photos WHERE project_id=? AND job_id=? AND sha256 IS NULL AND workspace_id=? AND storage_path IS NOT NULL AND deleted_at IS NULL ORDER BY id LIMIT ?',
      [scope.projectId, Number(jobId) || 0, scope.workspaceId, limit]);
    let n = 0;
    for (const r of rows) {
      const hash = crypto.createHash('sha256');
      try { for await (const chunk of fs.createReadStream(r.storage_path)) hash.update(chunk); } catch { continue; } // file gone: leave it
      await q('UPDATE field_photos SET sha256=? WHERE id=? AND sha256 IS NULL', [hash.digest('hex'), r.id]);
      n++;
    }
    return n;
  } catch { return 0; }
}

// ---- r12-photos-inbox ----
// BUG-020: the server-made thumbnail. Images go through makeThumb (src/field/exif-strip.js: baseline JPEG and PNG
// decoded in-process, Orientation applied, a fresh JPEG of at most 150 KB with no EXIF). What it cannot read
// (progressive JPEG, WebP, GIF, HEIC) and videos (a poster frame) use ffmpeg ONLY when the host already has it on
// PATH (checked once, never installed); otherwise the photo keeps the existing "no preview" placeholder.
// thumb_source records the outcome ('server' or 'none') so a photo that cannot have a thumb is not retried.
const FFMPEG_TIMEOUT_MS = 20000;
let tools = { ffmpeg: undefined }; // undefined = not checked yet; false = absent; 'ffmpeg' = the command
// Tests turn ffmpeg off (or point it at a stub runner) so nothing depends on the machine.
export function setThumbTools({ ffmpeg } = {}) { tools = { ffmpeg }; }
async function ffmpegCommand() {
  if (tools.ffmpeg !== undefined) return tools.ffmpeg;
  tools.ffmpeg = await new Promise((resolve) => {
    try { execFile('ffmpeg', ['-hide_banner', '-version'], { timeout: 3000, windowsHide: true }, (err) => resolve(err ? false : 'ffmpeg')); } catch { resolve(false); }
  });
  return tools.ffmpeg;
}
// One frame as a JPEG (auto-rotated by ffmpeg), at most 400 px on the long side; null on any failure.
function ffmpegFrame(cmd, file, seek) {
  if (typeof cmd === 'function') return cmd(file, seek); // test stub
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', ...(seek ? ['-ss', String(seek)] : []), '-i', file, '-frames:v', '1',
      '-vf', 'scale=w=400:h=400:force_original_aspect_ratio=decrease', '-q:v', '5', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1'];
    try {
      execFile(cmd, args, { timeout: FFMPEG_TIMEOUT_MS, encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(!err && stdout?.length ? stdout : null));
    } catch { resolve(null); }
  });
}

// The thumb bytes for a stored original, or null. Pure apart from reading the file (and ffmpeg when present).
export async function serverThumb(file, mime) {
  const m = String(mime || '').toLowerCase();
  if (!file) return null;
  if (m.startsWith('image/')) {
    let buf = null;
    try { const st = await fs.promises.stat(file); if (st.size <= MAX_FILE) buf = await fs.promises.readFile(file); } catch { buf = null; }
    const made = buf && makeThumb(buf, { inflate: zlib.inflateSync });
    if (made) return made.buffer;
    // HEIC/HEIF is not a JPEG or PNG. makeThumb cannot read it, and ffmpeg is optional.
    // heicJpeg decodes it in a short-lived process (heic-decode) and returns a JPEG with no EXIF.
    if (buf && (m === 'image/heic' || m === 'image/heif')) {
      const { heicJpeg } = await import('./heic-photo.js');
      const jpeg = await heicJpeg(buf);
      if (jpeg && SNIFF['image/jpeg'](jpeg) && jpeg.length <= THUMB_MAX_BYTES) return jpeg;
    }
  } else if (!m.startsWith('video/')) return null;
  const cmd = await ffmpegCommand();
  if (!cmd) return null;
  for (const seek of m.startsWith('video/') ? [1, 0] : [0]) {
    const frame = await ffmpegFrame(cmd, file, seek);
    const clean = frame && stripMetadata(frame);
    if (clean && SNIFF['image/jpeg'](clean) && clean.length <= THUMB_MAX_BYTES) return clean;
  }
  return null;
}

// Makes and stores the thumb for photo `id` when it has none. Returns true when a thumb was stored.
export async function attachServerThumb(id, file, mime) {
  try {
    const buf = await serverThumb(file, mime);
    if (!buf) { await q("UPDATE field_photos SET thumb_source='none' WHERE id=? AND thumb IS NULL", [id]); return false; }
    const r = await q("UPDATE field_photos SET thumb=?, thumb_source='server' WHERE id=? AND thumb IS NULL", [buf, id]);
    return r.affectedRows > 0;
  } catch { return false; }
}

// The lazy path for rows stored before round 12 (src/field/photos.js readThumb): a photo with no thumb, never tried,
// whose original is still on local disk, gets one on first view. Returns the bytes or null.
export async function ensureServerThumb(id) {
  const row = (await q('SELECT id, thumb IS NOT NULL AS has_thumb, thumb_source, storage_path, mime FROM field_photos WHERE id=?', [Number(id) || 0]))[0];
  if (!row || Number(row.has_thumb) || row.thumb_source || !row.storage_path) return null;
  const root = path.resolve(storageDir()); const abs = path.resolve(row.storage_path);
  if (!(abs === root || abs.startsWith(root + path.sep)) || !fs.existsSync(abs)) return null; // only files we stored
  if (!await attachServerThumb(row.id, abs, row.mime)) return null;
  const again = (await q('SELECT thumb FROM field_photos WHERE id=?', [row.id]))[0];
  return again?.thumb ? Buffer.from(again.thumb) : null;
}
