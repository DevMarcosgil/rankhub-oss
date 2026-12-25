// src/field/photos-detail.js — lane 4 (photo detail, 2026-10-04). Helpers the photo detail page and its REST routes
// need on top of the lane 1 store (src/field/photos.js, which lanes do not edit):
//   validateAnnotations   the vector JSON the editor saves (array of ops, image-relative 0..1 coordinates)
//   workspaceUsers        id + display name for @mention autocomplete
//   addCommentWithMentions  addComment + one notification per mentioned user (a customer_actions row, which the
//                       top-bar menu /x/notifications already lists; href = source_url)
//   removeOwnComment      only the author (or a workspace owner/admin) deletes a comment
//   duplicatePhoto        a new row (new client_uuid) with a copy of the original file and thumb; the original is untouched
//   originalFile          where the original bytes are: the local file, or the Drive URL once mirrored
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import * as photos from './photos.js';
import { requirePhotoAccess } from './job-access.js'; // r11: assigned-only roles
import { PNG_MAX_PIXELS } from './exif-strip.js'; // r13 review: scan pages share the r12 pixel cap
import { guardPng, PNG_GUARD_MAX_RAW } from '../util/png-guard.js'; // r13 v3: bounded IDAT inflate before pdf-lib

export const ANNOTATION_TYPES = ['draw', 'polyline', 'arrow', 'circle', 'rect', 'text', 'stamp', 'logo'];
export const MAX_ANNOTATED_THUMB = 150 * 1024;
const MAX_OPS = 2000;

// null/'' clears the annotations; anything else must be an array of { type, ... } ops. A JSON string is parsed first.
export function validateAnnotations(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  let a = v;
  if (typeof v === 'string') { try { a = JSON.parse(v); } catch { fail(400, 'Annotations must be JSON'); } }
  if (!Array.isArray(a)) fail(400, 'Annotations must be a list of shapes');
  if (a.length > MAX_OPS) fail(400, `Annotations: at most ${MAX_OPS} shapes`);
  for (const op of a) {
    if (!op || typeof op !== 'object' || Array.isArray(op)) fail(400, 'Each annotation must be an object');
    if (!ANNOTATION_TYPES.includes(op.type)) fail(400, `Annotation type must be one of: ${ANNOTATION_TYPES.join(', ')}`);
    for (const k of Object.keys(op)) if (typeof op[k] === 'string' && op[k].length > 200) op[k] = op[k].slice(0, 200);
    if (op.points != null && (!Array.isArray(op.points) || op.points.some(p => !Array.isArray(p) || p.length !== 2 || p.some(n => typeof n !== 'number' || !Number.isFinite(n))))) fail(400, 'Annotation points must be [x, y] number pairs');
  }
  return a;
}
// The rendered annotated thumb: a JPEG (data URL or base64 string, or a Buffer), 150 KB at most.
export function validateAnnotatedThumb(v) {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (!Buffer.isBuffer(v) && String(v).length > MAX_ANNOTATED_THUMB * 1.4 + 100) fail(413, `The annotated image must be ${MAX_ANNOTATED_THUMB / 1024} KB or less`);
  const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v).replace(/^data:[^,]*,/, ''), 'base64');
  if (b.length > MAX_ANNOTATED_THUMB) fail(413, `The annotated image must be ${MAX_ANNOTATED_THUMB / 1024} KB or less`);
  if (b.length < 3 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) fail(400, 'The annotated image must be a JPEG');
  return b;
}
// updatePhoto with the lane 4 checks in front (annotations array, JPEG thumb ≤ 150 KB).
export async function savePhoto(scope, input = {}) {
  const out = { ...input };
  if (input.id != null) {
    const r = await one('SELECT deleted_at FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.id, 'Photo'), scope.workspaceId, scope.projectId]);
    if (r) await requirePhotoAccess(scope, input.id); // r11: assigned-only roles
    if (r?.deleted_at) fail(409, 'This photo is in the trash. Restore it first.');
  }
  if ('annotations' in input) out.annotations = validateAnnotations(input.annotations);
  if ('annotated_thumb' in input) out.annotated_thumb = validateAnnotatedThumb(input.annotated_thumb);
  return photos.updatePhoto(scope, out);
}

export async function workspaceUsers(scope) {
  const rows = await q('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY name, id', [scope.workspaceId]);
  return rows.map(r => ({ id: r.id, name: (r.name && String(r.name).trim()) || String(r.email || '').split('@')[0] || `User ${r.id}` }));
}
const userName = (users, id) => users.find(u => String(u.id) === String(id))?.name || (id == null ? 'Someone' : /^\d+$/.test(String(id)) ? `User ${id}` : String(id));

// Mentions: the ids the autocomplete sent, plus any "@Full Name" typed in the body, kept only when the user is in this
// workspace. Each mentioned user (other than the author) gets one notification row.
export async function addCommentWithMentions(scope, input = {}) {
  const users = await workspaceUsers(scope);
  const sent = [].concat(typeof input.mentions === 'string' ? (() => { try { return JSON.parse(input.mentions); } catch { return input.mentions.split(','); } })() : (input.mentions ?? []))
    .map(x => String(x).trim()).filter(x => /^\d+$/.test(x)).map(Number);
  const body = String(input.body ?? '');
  const lower = body.toLowerCase();
  const typed = users.filter(u => lower.includes(`@${u.name.toLowerCase()}`)).map(u => u.id);
  const valid = new Set(users.map(u => u.id));
  const mentions = [...new Set([...sent, ...typed])].filter(id => valid.has(id));
  const comment = await photos.addComment(scope, { ...input, author: String(scope.userId ?? ''), mentions });
  const author = userName(users, comment.author);
  const notified = [];
  for (const uid of mentions) {
    if (String(uid) === String(scope.userId)) continue;
    await q('INSERT INTO customer_actions (workspace_id, project_id, title, details, source_url, observed_at, status, priority, assigned_user_id, created_by) VALUES (?,?,?,?,?,NOW(),?,?,?,?)',
      [scope.workspaceId, scope.projectId, `${author} mentioned you on photo ${comment.photo_id}`.slice(0, 191), `mentioned you on photo #${comment.photo_id}`,
        `/field/photo?project=${scope.projectId}&id=${comment.photo_id}`, 'open', 'medium', uid, scope.userId ?? uid]);
    notified.push(uid);
  }
  return { ...comment, notified };
}

export async function removeOwnComment(scope, { id, role } = {}) {
  const row = await one('SELECT id, author FROM field_photo_comments WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Comment'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Comment not found');
  if (String(row.author) !== String(scope.userId ?? '') && !['owner', 'admin'].includes(String(role || ''))) fail(403, 'Only the author can delete this comment');
  return photos.removeComment(scope, { id: row.id });
}

// Where the original lives: { path } while it is on this server, { url } once only Drive has it, else 404.
export async function originalFile(scope, id) {
  const row = await one('SELECT id, storage_path, drive_url, mime, original_name FROM field_photos WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Photo'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Photo not found');
  await requirePhotoAccess(scope, row.id); // r11: assigned-only roles
  if (row.storage_path && fs.existsSync(row.storage_path)) return { path: row.storage_path, mime: row.mime || 'application/octet-stream', name: row.original_name || `photo-${row.id}${path.extname(row.storage_path)}` };
  if (row.drive_url) return { url: row.drive_url };
  fail(404, 'The original file is not available');
}

// A copy as a new photo: same job, stage, place and time; caption "Duplicate of #id"; the original file is copied
// (never shared, so purging one never deletes the other's bytes) and the plain thumb carried over.
export async function duplicatePhoto(scope, { id, caption } = {}) {
  const src = await photos.readPhoto(scope, id);
  src.storage_path = await photos.storagePathOf(scope, src.id); // photoOut hides the path; the copy needs it
  if (src.deleted_at) fail(409, 'This photo is in the trash. Restore it first.');
  if (!(src.storage_path && fs.existsSync(src.storage_path)) && src.drive_url) fail(409, 'The original is only on Drive now, so it cannot be duplicated here.');
  let storagePath = null;
  if (src.storage_path && fs.existsSync(src.storage_path)) {
    const ext = path.extname(src.storage_path);
    storagePath = path.join(path.dirname(src.storage_path), `${path.basename(src.storage_path, ext)}-copy-${crypto.randomUUID()}${ext}`);
    await fs.promises.copyFile(src.storage_path, storagePath);
  }
  const thumb = src.has_thumb ? (await photos.readThumb(scope, src.id)).buffer : null;
  try {
    return await photos.insertPhoto(scope, {
      client_uuid: crypto.randomUUID(), job_id: src.job_id, kind: src.kind, stage: src.stage, taken_at: src.taken_at,
      lat: src.lat, lng: src.lng, gps_accuracy_m: src.gps_accuracy_m, device: src.device, width: src.width, height: src.height,
      bytes: src.bytes, mime: src.mime, original_name: src.original_name, sha256: src.sha256, storage_path: storagePath,
      thumb, caption: caption || `Duplicate of #${src.id}`, upload_status: 'stored',
    });
  } catch (e) { if (storagePath) await fs.promises.unlink(storagePath).catch(() => {}); throw e; }
}

// ---- r13-photos: document scan (JN #44) ----
// The Camera's Scan mode finds the page edges and flattens each page on the phone (public/camera-core.js detectDocQuad
// + warpQuad, our own canvas code), then sends the flat JPEG/PNG pages here. scanToPdf() puts them in one PDF with
// @cantoo/pdf-lib (already a dependency), one page per image, fitted to US Letter. The output is deterministic: the
// same pages and the same `at` give the same bytes (no random id, fixed dates). fileScan() stamps each scan with the
// current time unless the caller passes `at`, so two separate sends are two documents. fileScan() files it on the job's Documents tab through documents.uploadDocument (its own access,
// folder and Drive-mirror rules); nothing is sent to anyone.
export const SCAN_MAX_PAGES = 10; // one multipart request carries at most 10 files (src/field/files.js)
export const SCAN_MAX_PAGE_BYTES = 8 * 1024 * 1024;
const isJpeg = b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
const isPng = b => b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a;
// Per request, on top of the per-page caps: the Camera sends JPEG pages of at most 1700 px on the long edge
// (public/camera-core.js SCAN_MAX_EDGE, ~3.7 MP each), so 40 MP covers ten real pages with room to spare.
export const SCAN_MAX_TOTAL_PIXELS = 40e6;
export const SCAN_MAX_TOTAL_PNG_RAW = 96 * 1024 * 1024; // decoded PNG bytes across all pages of one request
// pages: Buffers, base64 strings / data URLs, or multipart uploads ({ upload: true, buffer }).
export function scanPages(input) {
  const list = [].concat(input ?? []).filter(v => v != null && v !== '');
  if (!list.length) fail(400, 'Scan at least one page.');
  if (list.length > SCAN_MAX_PAGES) fail(400, `A scan holds at most ${SCAN_MAX_PAGES} pages.`);
  let pixels = 0; let pngRaw = 0;
  return list.map((v, i) => {
    let b = Buffer.isBuffer(v) ? v : v && typeof v === 'object' && Buffer.isBuffer(v.buffer) ? v.buffer : typeof v === 'string' ? Buffer.from(v.replace(/^data:[^,]*,/, ''), 'base64') : null;
    if (!b || !b.length) fail(400, `Page ${i + 1} is empty.`);
    if (b.length > SCAN_MAX_PAGE_BYTES) fail(413, `Page ${i + 1} is over ${SCAN_MAX_PAGE_BYTES / 1048576} MB.`);
    if (!isJpeg(b) && !isPng(b)) fail(400, `Page ${i + 1} must be a JPEG or PNG image.`);
    // r13 review: pdf-lib's embedPng fully decodes the image on the event loop, so a PNG is a decompression bomb risk
    // two ways: a header claiming 10000 x 10000 pixels, and (v3) an honest small header over an IDAT stream that
    // inflates to gigabytes (pdf-lib inflates the whole stream whatever IHDR says, and its zTXt/iTXt chunks too).
    // guardPng inflates the IDAT itself, capped at exactly the size IHDR promises, refuses any mismatch, and hands
    // pdf-lib a rebuilt PNG (critical chunks + one IDAT we deflated). JPEG pages get the pixel cap from their SOF
    // header; pdf-lib embeds JPEG bytes as they are (no decode).
    let dim;
    if (isPng(b)) {
      if (pngRaw >= SCAN_MAX_TOTAL_PNG_RAW) fail(413, `The scan is too large to process (at most ${SCAN_MAX_TOTAL_PNG_RAW / 1048576} MB of decoded PNG per scan).`);
      let g;
      try { g = guardPng(b, { maxPixels: PNG_MAX_PIXELS, maxRaw: Math.min(PNG_GUARD_MAX_RAW, SCAN_MAX_TOTAL_PNG_RAW - pngRaw) }); }
      catch (e) { if (e && e.name === 'PngGuardError') fail(e.status, `Page ${i + 1}: ${e.message}.`); throw e; }
      pngRaw += g.raw; b = g.png; dim = { w: g.width, h: g.height };
    } else {
      dim = jpegSize(b);
      if (!dim || !dim.w || !dim.h) fail(400, `Page ${i + 1} has an unreadable image header.`);
      if (dim.w * dim.h > PNG_MAX_PIXELS) fail(413, `Page ${i + 1} is too large (${dim.w} x ${dim.h} pixels; at most ${PNG_MAX_PIXELS / 1e6} million).`);
    }
    pixels += dim.w * dim.h;
    if (pixels > SCAN_MAX_TOTAL_PIXELS) fail(413, `The scan is too large (at most ${SCAN_MAX_TOTAL_PIXELS / 1e6} million pixels across all pages).`);
    return b;
  });
}
// JPEG: walk the marker segments to the first SOFn (C0-CF except C4 DHT, C8 JPG, CC DAC).
function jpegSize(b) {
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const m = b[i + 1];
    if (m === 0xff) { i += 1; continue; } // fill byte
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd8)) { i += 2; continue; } // markers without a length
    if (m === 0xd9 || m === 0xda) return null; // end of image / start of scan before any frame header
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (i + 9 > b.length) return null;
      return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}
export async function scanToPdf(pages, { title = 'Scan', at = new Date(Date.UTC(2026, 0, 1)) } = {}) {
  const bufs = scanPages(pages);
  const { PDFDocument } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.create({ updateMetadata: false });
  const when = at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date(Date.UTC(2026, 0, 1));
  doc.setTitle(String(title || 'Scan').slice(0, 120)); doc.setProducer('RankHub'); doc.setCreator('RankHub Camera scan');
  doc.setCreationDate(when); doc.setModificationDate(when);
  const W = 612; const H = 792; const M = 18;
  for (const b of bufs) {
    const img = isJpeg(b) ? await doc.embedJpg(b) : await doc.embedPng(b);
    const s = Math.min((W - 2 * M) / img.width, (H - 2 * M) / img.height);
    const w = img.width * s; const h = img.height * s;
    const page = doc.addPage([W, H]);
    page.drawImage(img, { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h });
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
// Files the PDF on a job (or the project when job_id is empty). Caller checks documents.edit.
export async function fileScan(scope, { job_id, pages, title, at } = {}) {
  const when = at ? new Date(at) : new Date();
  const name = String(title || '').replace(/[^\w .-]+/g, ' ').trim().slice(0, 80) || `Scan ${when.toISOString().slice(0, 10)}`;
  const pdf = await scanToPdf(pages, { title: name, at: when });
  const documents = await import('./documents.js');
  const out = await documents.uploadDocument(scope, { job_id: job_id || null, source: 'app', file: { upload: true, buffer: pdf, filename: `${name}.pdf`, mimetype: 'application/pdf' } });
  return { document_id: out.ids[0], job_id: out.job_id, pages: [].concat(pages).length, bytes: pdf.length, name: `${name}.pdf`, deduped: !!out.deduped };
}
// ---- end r13-photos ----
