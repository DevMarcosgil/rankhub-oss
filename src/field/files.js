// File storage for the Jobs lane (documents, migration 094). Bytes are content-addressed: a file lives at
// <FILE_STORAGE_DIR>/<workspace_id>/<project_id>/<sha256[:2]>/<sha256>, never under public_html, never under its
// original name (the name is a database column). Identical bytes uploaded twice share one file. Local storage is a
// cache (a Hostinger deploy publishes a new version directory): every document is also mirrored to Google Drive by
// src/field/documents.js, and a missing local file is fetched back from Drive by id. Serving goes only through the
// authenticated download route; nothing here is ever reachable as a static URL.
//
// Env (src/config.js): FILE_STORAGE_DIR (absolute when set; default ./storage for local/test), FILE_MAX_MB (25),
// FILE_DRIVE_PARENT_ID (optional Drive folder holding the <JobID>/Documents mirrors).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { config } from '../config.js';
import { fail } from '../crm/store.js';

// Allowed upload types: pdf, images, office documents, text/CSV, plus the markdown/HTML a template generates.
// The stored mime is always derived from the extension here; the browser's declared type is only checked for
// consistency, never trusted on its own.
export const ALLOWED_TYPES = {
  pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', csv: 'text/csv', md: 'text/markdown', html: 'text/html',
};
// Types a browser may render inline (?inline=1). Everything else is always an attachment; HTML is never inline.
const INLINE_OK = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'text/csv', 'text/markdown']);

export const maxBytes = () => config.files.maxMb * 1024 * 1024;
export const storageDir = () => config.files.dir;

export function extOf(filename) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(String(filename || '').trim());
  return m ? m[1].toLowerCase() : '';
}
// { ext, mime } for an upload, or 400. A declared mime that names a different allowed type is refused too.
export function typeOf(filename, declaredMime = '') {
  const ext = extOf(filename);
  const mime = ALLOWED_TYPES[ext];
  if (!mime) fail(400, `File type not allowed. Allowed: ${Object.keys(ALLOWED_TYPES).join(', ')}`);
  const declared = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  if (declared && declared !== 'application/octet-stream' && declared !== mime) {
    const alsoAllowed = Object.values(ALLOWED_TYPES).includes(declared);
    if (alsoAllowed && !(ext === 'csv' && declared === 'text/plain') && !(ext === 'jpg' && declared === 'image/jpg')) fail(400, `The file says it is ${declared} but is named .${ext}`);
  }
  return { ext, mime };
}
export const canInline = mime => INLINE_OK.has(mime);

// A safe file name for the Content-Disposition header and for Drive: no path parts, no quotes, ASCII only.
export function safeName(name, fallback = 'document') {
  const base = String(name || '').replace(/^.*[\\/]/, '').replace(/[\x00-\x1f"\\]/g, '').replace(/[^\x20-\x7e]/g, '_').trim().slice(0, 200);
  return base || fallback;
}

export const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');
const KEY = /^\d+\/\d+\/[0-9a-f]{2}\/[0-9a-f]{64}$/;
export function storageKeyFor(scope, hash) {
  return `${Number(scope.workspaceId)}/${Number(scope.projectId)}/${hash.slice(0, 2)}/${hash}`;
}
// Absolute path for a key; a key that is not exactly ws/project/xx/sha never touches the disk.
export function localPath(key) {
  if (!KEY.test(String(key))) fail(400, 'Bad storage key');
  return path.join(storageDir(), ...String(key).split('/'));
}

// Writes bytes once per (workspace, project, sha256). Returns { sha256, storage_key, size_bytes, existed }.
export async function putBytes(scope, buffer) {
  if (!Buffer.isBuffer(buffer)) fail(400, 'No file received');
  if (!buffer.length) fail(400, 'The file is empty');
  if (buffer.length > maxBytes()) fail(413, `The file is larger than ${config.files.maxMb} MB`);
  const hash = sha256(buffer);
  const key = storageKeyFor(scope, hash);
  const file = localPath(key);
  let existed = false;
  try { const st = await fsp.stat(file); existed = st.size === buffer.length; } catch { existed = false; }
  if (!existed) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fsp.writeFile(tmp, buffer);
    await fsp.rename(tmp, file); // atomic on the same filesystem; a reader never sees a half-written file
  }
  return { sha256: hash, storage_key: key, size_bytes: buffer.length, existed };
}
export async function hasLocal(key) {
  try { await fsp.access(localPath(key), fs.constants.R_OK); return true; } catch { return false; }
}
// Buffer, or null when the local cache does not hold the file (deploy wiped it, or it was never written here).
export async function readLocal(key) {
  try { return await fsp.readFile(localPath(key)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
// Re-fills the cache after a Drive fetch. Never throws over a cache miss.
export async function writeLocal(key, buffer) {
  try { const file = localPath(key); await fsp.mkdir(path.dirname(file), { recursive: true }); await fsp.writeFile(file, buffer); return true; } catch { return false; }
}

// @fastify/multipart options for app.js: fields become plain strings on req.body (so the CSRF field and the
// tool-page body merge keep working) and each file becomes { upload: true, filename, mimetype, buffer }.
// limits.fileSize is FILE_MAX_MB, so a bigger upload is refused with 413 before any byte is stored.
export function multipartOptions() {
  return {
    attachFieldsToBody: 'keyValues',
    limits: { fileSize: maxBytes(), files: 10, parts: 300, fields: 200 },
    async onFile(part) {
      const buffer = await part.toBuffer();
      part.value = { upload: true, filename: part.filename, mimetype: part.mimetype, buffer };
    },
  };
}
export const isUpload = v => !!(v && typeof v === 'object' && v.upload === true && Buffer.isBuffer(v.buffer));

// ---- one root @fastify/multipart registration (integration 2026-10-04, photos + documents) ----
// @fastify/multipart decorates the ROOT instance (fastify-plugin), so it can be registered exactly once: a second
// registration in a child scope throws FST_ERR_DEC_ALREADY_PRESENT. The root therefore registers the plain parser
// (no attachFieldsToBody, so streaming routes can still read req.parts()), and bufferMultipart() below rebuilds the
// documents-era req.body for every other route: the SAME keyValues shape and the SAME limits multipartOptions() gives.
// A route that streams its own parts (the photo upload) opts out with `config: { rawMultipart: true }` and passes its
// own per-call limits to req.parts({ limits }).
export function multipartRootOptions() {
  const { limits } = multipartOptions();
  return { limits };
}
// Files are buffered only on the Jobs routes (/field/... pages and /api/v1/tools/field/...); anywhere else a file part
// is a clean 415, never a 500 from a handler that did not expect a Buffer. Plain fields are accepted everywhere.
// plan-api-access: also the REST plan upload and the signed upload link (/api/v1/field/jobs/:id/documents, /api/v1/field/upload/<token>). W1.3 D-A1-076: also a file attached to a deal. W1.5 D-A1-005: the file custom field upload (/crm/field-files).
const FILE_ROUTES = /^\/(api\/v1\/tools\/)?(field|crm\/opportunities|crm\/conversations)(\/|$)|^\/crm\/field-files(\/remove)?$|^\/crm\/doc-files(\/product)?$|^\/crm\/payments$|^\/api\/v1\/field\/(jobs\/\d+\/documents|upload\/[A-Za-z0-9_.-]+)$/;
// GHL parity W5.6 (CRM_MEDIA_LIBRARY only): the media library page, the REST upload and a client's upload through a share link.
const MEDIA_FILE_ROUTES = /^\/crm\/media-library$|^\/api\/v1\/crm\/media$|^\/m\/[a-f0-9]{32}\/upload$/;
// Lane K (CRM_MOBILE_CONTACT_FILES only): the phone files tab on a contact.
const MOBILE_FILE_ROUTES = /^\/crm\/mobile\/contacts\/\d+\/files$/;
function uploadError(statusCode, code, message) { const e = new Error(message); e.statusCode = statusCode; e.code = code; return e; }
// Every early throw drains what is still unread (the current file stream, then the raw request) so a rejected large
// upload never leaves the socket waiting on a consumer that is gone.
function drain(part, req) {
  try { if (part?.file && !part.file.destroyed) part.file.resume(); } catch { /* already closed */ }
  try { if (req?.raw && !req.raw.readableEnded && !req.raw.destroyed) req.raw.resume(); } catch { /* already closed */ }
}
// repair-11: an anonymous multipart request is drained (never buffered) before the 401; exported for the app hook.
export function drainRequest(req) { drain(null, req); }
export async function bufferMultipart(req) {
  if (typeof req.isMultipart !== 'function' || !req.isMultipart() || req.routeOptions?.config?.rawMultipart) return;
  const { limits: baseLimits, onFile } = multipartOptions();
  const limits = { ...baseLimits, ...(req.multipartLimits || {}) }; // plan-api-access: the upload link asks for tighter limits (one file, few fields)
  const reqPath = String(req.url || '').split('?')[0];
  // Private staff comparison only. Enforce the same session before buffering
  // as the global login hook and limit this exception to the two CSV fields.
  const watchList=req.method==='POST' && reqPath==='/pm/sanctions' &&
    req.routeOptions?.url==='/pm/sanctions' && req.auth?.kind==='session';
  if(watchList) Object.assign(limits,{files:2,parts:14,fields:12,fieldSize:2048,fileSize:Math.min(limits.fileSize,16000000)});
  const filesAllowed = FILE_ROUTES.test(reqPath) || (config.crm?.mediaLibrary === true && MEDIA_FILE_ROUTES.test(reqPath)) || (config.crm?.mobileContactFiles === true && MOBILE_FILE_ROUTES.test(reqPath));
  const body = Object.create(null);
  const put = (k, v) => { if (k in body) body[k] = [].concat(body[k], v); else body[k] = v; }; // keyValues: repeats -> array
  let current = null;
  try {
    for await (const part of req.parts({ limits })) {
      current = part;
      if (part.type === 'file') {
        if(watchList){
          if(!['sdn','alt'].includes(part.fieldname)||part.fieldname in body||
             (part.filename&&!/\.csv$/i.test(part.filename)))
            throw uploadError(415,'unsupported_media_type','Select one SDN.csv file and optionally one ALT.csv file.');
        }else if (!filesAllowed) throw uploadError(415, 'unsupported_media_type', 'File uploads are accepted on the Jobs pages only.');
        await onFile(part);
        put(part.fieldname, part.value);
      } else put(part.fieldname, part.value);
      current = null;
    }
  } catch (e) {
    drain(current, req); // size, count, type and malformed errors alike
    current = null;
    if (e.statusCode && e.statusCode < 500) throw e; // 413 file too large, 413 parts/files/fields limits, 406/415, 400
    throw uploadError(400, 'bad_multipart', 'The upload could not be read. Send multipart/form-data.');
  }
  req.body = { ...body };
}
// ---- end one root multipart ----

// ---- Google Drive mirror (REST v3, the workspace's connector token from src/integrations/google.js) ----
const DRIVE = 'https://www.googleapis.com/drive/v3';
// supportsAllDrives (2026-10-04): job folders live in a shared drive ("02 Project Bids and Completed Work"); without it
// Drive answers 404 for anything inside a shared drive.
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id&supportsAllDrives=true';
const FOLDER = 'application/vnd.google-apps.folder';

async function driveJson(http, token, url, init = {}) {
  const res = await http(url, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`Drive ${res.status}: ${json.error?.message || 'error'}`), { status: res.status });
  return json;
}
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
// Finds a live folder of that name under parentId (or My Drive root), else creates it. Returns its id.
export async function driveFolder({ http = fetch, token, name, parentId = '' }) {
  const q = `name = '${esc(name)}' and mimeType = '${FOLDER}' and trashed = false and '${esc(parentId || 'root')}' in parents`;
  const found = await driveJson(http, token, `${DRIVE}/files?${new URLSearchParams({ q, fields: 'files(id,name)', pageSize: '1', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true', corpora: 'allDrives' })}`);
  if (found.files?.length) return found.files[0].id;
  const made = await driveJson(http, token, `${DRIVE}/files?fields=id&supportsAllDrives=true`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId || 'root'] }),
  });
  return made.id;
}
// Reserve a Drive ID before uploading, so a retry after a lost upload response creates the same file.
export async function driveFileId({ http = fetch, token }) {
  const result = await driveJson(http, token, DRIVE + '/files/generateIds?count=1&space=drive&type=files');
  if (!result.ids?.[0]) throw new Error('Drive did not return a file ID');
  return result.ids[0];
}
// Multipart upload (metadata + bytes in one request). Returns the new file id.
export async function driveUpload({ http = fetch, token, name, mime, buffer, parentId, id }) {
  const boundary = `rh${crypto.randomBytes(12).toString('hex')}`;
  const meta = Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ id, name, parents: parentId ? [parentId] : undefined })}\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`);
  const body = Buffer.concat([meta, buffer, Buffer.from(`\r\n--${boundary}--`)]);
  const made = await driveJson(http, token, UPLOAD, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
  return made.id;
}
// The bytes of a Drive file, or null when Drive no longer has it (404).
export async function driveDownload({ http = fetch, token, fileId }) {
  const res = await http(`${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error(`Drive ${res.status}`), { status: res.status });
  return Buffer.from(await res.arrayBuffer());
}
// The same download as a stream. The body is not buffered. null when Drive no longer has the file (404).
export async function driveDownloadStream({ http = fetch, token, fileId }) {
  const res = await http(`${DRIVE}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw Object.assign(new Error(`Drive ${res.status}`), { status: res.status });
  if (!res.body) return null;
  return Readable.fromWeb(res.body);
}
