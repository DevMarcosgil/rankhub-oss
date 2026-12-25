// src/crm/media-library.js - GHL parity W5.6: the media library (GHL-744), the upload used by the page, the REST route and MCP
// (GHL-238), and share links for files with a client upload inbox (D-A1-056). Behind CRM_MEDIA_LIBRARY (default off).
//
// Storage: the bytes go through the shared content-addressed store (src/field/files.js): one file per (workspace, project, sha256),
// under FILE_STORAGE_DIR, never under a static URL. crm_media holds the name, type, size and key. The uploaded name is display text
// only; it never makes a path, because the storage key is built from the hash.
// Types: an allow-list by extension. The stored type comes from the extension and the first bytes must match it (looksMedia). No html,
// svg, md, script or program file. The browser's declared type is ignored.
// Serving: always an attachment with nosniff and a sandboxing Content-Security-Policy. Only png, jpeg, gif and webp may show inline.
// Share links: a 32-hex token shown once; only its SHA-256 is stored. A wrong token and a revoked one both resolve to null, so the
// caller answers them the same way. A client upload through a link stores a file (source client) and an inbox row. It never creates a
// contact, deal, conversation, message or workflow run: nothing in this module calls those.
import { q, one } from '../db.js';
import { tx, fail, activity, CrmError } from './store.js';
import * as files from '../field/files.js';
import { looksLike } from './field-files-w15.js';
import { assertWriter } from './access-w15.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { config } from '../config.js';
import { contactOwnSql } from '../field/job-access.js';

// extension -> [mime, kind]. The mime is ours, never the browser's.
export const MEDIA_TYPES = {
  png: ['image/png', 'image'], jpg: ['image/jpeg', 'image'], jpeg: ['image/jpeg', 'image'], gif: ['image/gif', 'image'], webp: ['image/webp', 'image'],
  mp4: ['video/mp4', 'video'], mov: ['video/quicktime', 'video'], webm: ['video/webm', 'video'],
  mp3: ['audio/mpeg', 'audio'], m4a: ['audio/mp4', 'audio'], wav: ['audio/wav', 'audio'], ogg: ['audio/ogg', 'audio'],
  pdf: ['application/pdf', 'document'], doc: ['application/msword', 'document'], docx: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'document'],
  xls: ['application/vnd.ms-excel', 'document'], xlsx: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'document'],
  ppt: ['application/vnd.ms-powerpoint', 'document'], pptx: ['application/vnd.openxmlformats-officedocument.presentationml.presentation', 'document'],
  csv: ['text/csv', 'document'], txt: ['text/plain', 'document'],
  woff: ['font/woff', 'font'], woff2: ['font/woff2', 'font'], ttf: ['font/ttf', 'font'], otf: ['font/otf', 'font'],
};
export const MEDIA_EXTS = Object.keys(MEDIA_TYPES);
export const MEDIA_KINDS = ['image', 'video', 'audio', 'document', 'font'];
// Lane L (CRM_MEDIA_PLUS, GHL-233): iPhone photos (heic) and zip bundles, for staff uploads only. Never on the list for a client upload.
export const PLUS_TYPES = { heic: ['image/heic', 'image'], zip: ['application/zip', 'archive'] };
export const kindsList = () => (config.crm.mediaPlus ? [...MEDIA_KINDS, 'archive'] : MEDIA_KINDS);
export const staffExts = () => (config.crm.mediaPlus ? [...MEDIA_EXTS, ...Object.keys(PLUS_TYPES)] : MEDIA_EXTS);
const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const SHARE_MAX_FILES = 50;      // files one link shows
export const SHARE_DEFAULT_DAYS = 30;   // a new link expires after this unless the owner picks a date or "none"
// Client uploads never take the old office formats or csv: they are the usual carriers of macros and hidden content.
export const CLIENT_EXTS = MEDIA_EXTS.filter((e) => !['csv', 'doc', 'xls', 'ppt'].includes(e));
// Quotas. Generous defaults; the tests lower them. Checked BEFORE any byte is written, and again inside the transaction for a client upload.
export const QUOTA = {
  workspaceBytes: 10 * 1024 ** 3,  // all library bytes of one workspace, every project
  linkBytes: 200 * 1024 ** 2,      // client bytes one link may receive
  linkFiles: 200,                  // client files one link may receive
};
const TOKEN = /^[a-f0-9]{32}$/;

const starts = (b, hex) => b.length >= hex.length / 2 && b.subarray(0, hex.length / 2).equals(Buffer.from(hex, 'hex'));
const at = (b, off, text) => b.length >= off + text.length && b.subarray(off, off + text.length).toString('latin1') === text;
// The first bytes must be what the extension says. Text must hold no binary bytes.
export function looksMedia(ext, b) {
  switch (ext) {
    case 'mp4': case 'mov': case 'm4a': return at(b, 4, 'ftyp');
    case 'webm': return starts(b, '1a45dfa3');
    case 'mp3': return at(b, 0, 'ID3') || (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0);
    case 'wav': return at(b, 0, 'RIFF') && at(b, 8, 'WAVE');
    case 'ogg': return at(b, 0, 'OggS');
    case 'woff': return at(b, 0, 'wOFF');
    case 'woff2': return at(b, 0, 'wOF2');
    case 'ttf': return starts(b, '00010000') || at(b, 0, 'true');
    case 'otf': return at(b, 0, 'OTTO');
    case 'doc': case 'xls': case 'ppt': return starts(b, 'd0cf11e0a1b11ae1');
    case 'docx': case 'xlsx': case 'pptx': return starts(b, '504b0304') && b.includes(Buffer.from('[Content_Types].xml'));
    case 'heic': return at(b, 4, 'ftyp');
    case 'zip': return starts(b, '504b0304') || starts(b, '504b0506');
    case 'csv': case 'txt': return b.length > 0 && !b.subarray(0, 8192).includes(0);
    default: return looksLike(ext, b); // png, jpg, jpeg, gif, webp, pdf
  }
}

// { ext, mime, kind } for a file name, or 400. Refuses anything not on the list before a byte is stored.
export function typeOfMedia(filename, source = 'staff') {
  const ext = files.extOf(filename);
  const allowed = source === 'client' ? CLIENT_EXTS : staffExts();
  const t = allowed.includes(ext) ? (MEDIA_TYPES[ext] || PLUS_TYPES[ext]) : null;
  if (!t) fail(400, `File type not allowed. Allowed: ${allowed.join(', ')}`);
  return { ext, mime: t[0], kind: t[1] };
}

export const isInlineMime = (mime) => INLINE.has(mime);

// Headers for every file this module serves (the staff route and the share links).
const PREVIEW = new Set(['video/mp4', 'video/webm', 'video/quicktime', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/ogg']);
export const canPreview = (mime) => config.crm.mediaPlus && PREVIEW.has(mime);
export function mediaHeaders(file, { inline = false, preview = false } = {}) {
  const shown = inline && (INLINE.has(file.mime) || (preview && canPreview(file.mime)));
  return {
    'Content-Type': file.mime,
    'Content-Disposition': `${shown ? 'inline' : 'attachment'}; filename="${String(file.filename).replace(/[^\x20-\x7e]|["\\]/g, '_')}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
  };
}

const positive = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const flag = (v) => v === true || ['1', 'true', 'yes', 'on'].includes(String(v ?? '').toLowerCase());

const pool = { get: one, all: q };

// Bytes the workspace already holds (every project, archived files included: their bytes stay on disk).
async function workspaceUsed(db, scope, exceptId = 0) {
  const r = await db.get('SELECT COALESCE(SUM(bytes),0) AS n FROM crm_media WHERE workspace_id=? AND id<>?', [scope.workspaceId, exceptId]);
  return Number(r?.n || 0);
}
// Files and bytes a link already received from clients.
async function linkUsed(db, share) {
  const r = await db.get(`SELECT COUNT(*) AS n, COALESCE(SUM(m.bytes),0) AS b FROM crm_media_uploads u
    JOIN crm_media m ON m.id=u.media_id AND m.workspace_id=u.workspace_id AND m.project_id=u.project_id
    WHERE u.share_id=? AND u.workspace_id=? AND u.project_id=?`, [share.id, share.workspace_id, share.project_id]);
  return { files: Number(r?.n || 0), bytes: Number(r?.b || 0) };
}
function quotaFail(status, message, code) { return Object.assign(new CrmError(status, message), { code }); }
async function checkWorkspaceRoom(db, scope, incoming, exceptId = 0) {
  if ((await workspaceUsed(db, scope, exceptId)) + incoming > QUOTA.workspaceBytes) throw quotaFail(413, 'The media library is full for this workspace. Hide files you no longer need, or ask for more room.', 'library_full');
}
async function checkLinkRoom(db, share, incoming) {
  const used = await linkUsed(db, share);
  if (used.files >= QUOTA.linkFiles) throw quotaFail(429, 'This link has reached its upload limit.', 'link_full');
  if (used.bytes + incoming > QUOTA.linkBytes) throw quotaFail(413, 'This link has no room left for that file.', 'link_full');
}

// Writes one file to the library. The caller has already checked who may write (staff) or is a share link (client).
// Quotas are checked before the bytes are written. A client upload's link caps are checked here too, then again in its transaction.
export async function saveUpload(scope, { filename, buffer, source = 'staff', share = null, folderId = null }) {
  const { ext, mime, kind } = typeOfMedia(filename, source);
  if (!Buffer.isBuffer(buffer) || !buffer.length) fail(400, 'The file is empty');
  if (buffer.length > files.maxBytes()) fail(413, `The file is larger than ${Math.floor(files.maxBytes() / 1048576)} MB`);
  if (!looksMedia(ext, buffer)) fail(400, `The file is not a real .${ext} file`);
  await checkWorkspaceRoom(pool, scope, buffer.length);
  if (share) await checkLinkRoom(pool, share, buffer.length);
  const name = files.safeName(filename, `file.${ext}`);
  let folder = null;
  if (folderId != null && folderId !== '' && config.crm.mediaPlus) { // lane L: a folder of this project, or 404 before any byte is written
    folder = await one('SELECT id FROM crm_media_folders WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [positive(folderId) || 0, scope.workspaceId, scope.projectId]);
    if (!folder) fail(404, 'Folder not found');
  }
  const put = await files.putBytes(scope, buffer);
  const r = await q('INSERT INTO crm_media (workspace_id, project_id, kind, filename, mime, bytes, sha256, storage_key, source, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, kind, name, mime, put.size_bytes, put.sha256, put.storage_key, String(source).slice(0, 16), scope.userId ?? null]);
  if (folder) await q('UPDATE crm_media SET folder_id=? WHERE id=? AND workspace_id=? AND project_id=?', [folder.id, Number(r.insertId), scope.workspaceId, scope.projectId]);
  return { id: Number(r.insertId), kind, filename: name, mime, bytes: put.size_bytes, sha256: put.sha256, source, storage_key: put.storage_key, existed: put.existed };
}

// A refused client upload: its own row goes. The bytes are NEVER unlinked here. The store keys files by workspace, project and hash, so
// the same bytes may belong to a Field document, a deal file, a contract or a chat attachment, and a concurrent writer may be
// referencing them right now. An unreferenced copy is left as an orphan for a later, locked sweep (noted in the PR).
export async function discardStored(saved, share) {
  await q('DELETE FROM crm_media WHERE id=? AND workspace_id=? AND project_id=?', [saved.id, share.workspace_id, share.project_id]).catch(() => {});
}

// Staff may write (owner, admin, member). Viewers cannot.
export async function canWrite(scope) {
  try { await assertWriter(scope); return true; } catch (e) { if (e.crm) return false; throw e; }
}
// Share links are an owner or admin decision made in a signed-in session. An API key never makes or turns off a link.
export const canShare = (scope) => scope.session === true && ['owner', 'admin'].includes(scope.role);
function requireShareRight(scope) {
  if (!canShare(scope)) fail(403, 'Only a signed-in owner or admin can make or turn off a share link. API keys and devices cannot.');
}

// The page, the REST route and MCP all upload through here. A signed-in writer only.
export async function uploadToLibrary(scope, input) {
  await assertWriter(scope);
  return saveUpload(scope, { filename: input.filename, buffer: input.buffer, source: input.source || (scope.viaApiKey ? 'api' : 'staff'), folderId: input.folderId });
}

// "Only my contacts" logins (crm.assigned_only): a file saved from a message is theirs to see only when it is linked to a contact they own.
export async function messageGuard(scope) {
  const own = await contactOwnSql(scope, 'oc');
  if (!own.sql) return { sql: '', args: [] };
  return { sql: ` AND (source<>'message' OR EXISTS (SELECT 1 FROM crm_media_contacts ml JOIN crm_contacts oc ON oc.id=ml.contact_id AND oc.workspace_id=ml.workspace_id WHERE ml.media_id=crm_media.id AND ml.workspace_id=crm_media.workspace_id AND ml.project_id=crm_media.project_id${own.sql}))`, args: own.args };
}

// Client files are listed only to staff who can open the inbox (includeClient).
// Lane L (CRM_MEDIA_PLUS): search = part of the name (LIKE, wildcards escaped), folder = a folder id or 'none', limit up to 200.
export async function listMedia(scope, { kind = '', archived = false, includeClient = false, search = '', folder = '' } = {}) {
  const k = kindsList().includes(kind) ? kind : '';
  const plus = config.crm.mediaPlus === true;
  const term = plus ? String(search || '').trim().slice(0, 80) : '';
  const fid = plus && folder !== '' && folder !== 'none' ? positive(folder) : null;
  const guard = await messageGuard(scope);
  return q(`SELECT id, kind, filename, mime, bytes, source, created_at, archived_at${plus ? ', folder_id' : ''} FROM crm_media WHERE workspace_id=? AND project_id=? AND ${archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL'}${k ? ' AND kind=?' : ''}${includeClient ? '' : " AND source<>'client'"}${term ? " AND filename LIKE ? ESCAPE '|'" : ''}${plus && folder === 'none' ? ' AND folder_id IS NULL' : ''}${fid ? ' AND folder_id=?' : ''}${guard.sql} ORDER BY created_at DESC, id DESC LIMIT 200`,
    [scope.workspaceId, scope.projectId, ...(k ? [k] : []), ...(term ? [`%${term.replace(/[|%_]/g, '|$&')}%`] : []), ...(fid ? [fid] : []), ...guard.args]);
}

// The bytes of one live file of this project, for the staff download route. A client file needs includeClient. 404 otherwise.
export async function readMedia(scope, id, { includeClient = false } = {}) {
  const guard = await messageGuard(scope);
  const row = await one(`SELECT id, filename, mime, source, storage_key FROM crm_media WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL${guard.sql}`, [positive(id) || 0, scope.workspaceId, scope.projectId, ...guard.args]);
  if (!row || (row.source === 'client' && !includeClient)) fail(404, 'File not found');
  const buffer = await files.readLocal(row.storage_key);
  if (!buffer) fail(404, 'The stored file is missing');
  return { buffer, filename: row.filename, mime: row.mime };
}

// Hides a file from the library and from every link. The bytes stay (other rows may point at them).
export async function archiveMedia(scope, id) {
  await assertWriter(scope);
  const mid = positive(id);
  if (!mid) fail(404, 'File not found');
  const guard = await messageGuard(scope); // an "only my contacts" login cannot hide a message file it cannot see
  return tx(async (db) => {
    const r = await db.run(`UPDATE crm_media SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL${guard.sql}`, [mid, scope.workspaceId, scope.projectId, ...guard.args]);
    if (!r.affectedRows) fail(404, 'File not found or already archived');
    await activity(db, scope, 'media.archived', mid, 'library file hidden');
    return { archived: true, id: mid };
  });
}

function idList(v) {
  const list = Array.isArray(v) ? v : String(v ?? '').split(',');
  return [...new Set(list.filter((x) => x !== '' && x != null).map((x) => { const n = positive(x); if (!n) fail(400, 'File ids are numbers'); return n; }))];
}

// The expiry the owner chose: '' or missing = 30 days, 'none' = no expiry, 'YYYY-MM-DD' = the end of that day (UTC).
// Returns the SQL value and its argument. A date is written as a string MySQL reads in the same zone NOW() uses.
export function expiryOf(v) {
  if (v == null || v === '') return { sql: 'DATE_ADD(NOW(3), INTERVAL ? DAY)', args: [SHARE_DEFAULT_DAYS] };
  if (v === 'none') return { sql: 'NULL', args: [] };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
  if (!m) fail(400, 'Expiry is a date (YYYY-MM-DD) or "none"');
  const end = Date.UTC(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999);
  if (!Number.isFinite(end) || end <= Date.now()) fail(400, 'Pick a date after today, or "none"');
  return { sql: '?', args: [new Date(end).toISOString().replace('T', ' ').slice(0, 23)] };
}

// A share link. The token is returned once; the database keeps only its hash and last 6 characters.
export async function createShare(scope, input = {}) {
  requireShareRight(scope);
  const label = String(input.label ?? '').trim().slice(0, 120);
  const allowUpload = flag(input.allow_upload);
  const ids = idList(input.media_ids);
  if (ids.length > SHARE_MAX_FILES) fail(400, `A link shows up to ${SHARE_MAX_FILES} files`);
  if (!ids.length && !allowUpload) fail(400, 'Choose at least one file, or allow uploads');
  const expiry = expiryOf(input.expires);
  const token = newHexToken();
  return tx(async (db) => {
    if (ids.length) {
      const found = await db.all(`SELECT id FROM crm_media WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
      if (found.length !== ids.length) fail(404, 'A file was not found in this project');
    }
    const r = await db.run(`INSERT INTO crm_media_shares (workspace_id, project_id, label, token_hash, token_hint, allow_upload, created_by, expires_at) VALUES (?,?,?,?,?,?,?,${expiry.sql})`,
      [scope.workspaceId, scope.projectId, label, hashToken(token), tokenHint(token), allowUpload ? 1 : 0, scope.userId ?? null, ...expiry.args]);
    const id = Number(r.insertId);
    const viewOnly = config.crm.mediaPrivacy === true && flag(input.view_only); // lane L (CRM_MEDIA_PRIVACY, D-A1-042)
    if (viewOnly) await db.run('UPDATE crm_media_shares SET view_only=1 WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    for (const m of ids) await db.run('INSERT INTO crm_media_share_items (share_id, media_id, workspace_id, project_id) VALUES (?,?,?,?)', [id, m, scope.workspaceId, scope.projectId]);
    const row = await db.get('SELECT expires_at FROM crm_media_shares WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'media.share_created', id, `${ids.length} file(s)${allowUpload ? ', uploads on' : ''}${row?.expires_at ? '' : ', no expiry'}`);
    return { id, label, allow_upload: allowUpload, view_only: viewOnly, files: ids.length, token, token_hint: tokenHint(token), expires_at: row?.expires_at ?? null, path: `/m/${token}` };
  });
}

export async function listShares(scope) {
  return q(`SELECT s.id, s.label, s.token_hint, s.allow_upload, s.created_at, s.expires_at, s.revoked_at,
      (SELECT COUNT(*) FROM crm_media_share_items i WHERE i.share_id=s.id) AS files,
      (SELECT COUNT(*) FROM crm_media_uploads u WHERE u.share_id=s.id) AS uploads
    FROM crm_media_shares s WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.created_at DESC, s.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
}

// One click turns a link off. Its files stop answering at once; the token stops resolving.
export async function revokeShare(scope, id) {
  requireShareRight(scope);
  const sid = positive(id);
  if (!sid) fail(404, 'Link not found');
  return tx(async (db) => {
    const row = await db.get('SELECT id, revoked_at FROM crm_media_shares WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [sid, scope.workspaceId, scope.projectId]);
    if (!row) fail(404, 'Link not found');
    if (row.revoked_at) return { revoked: true, id: sid, already: true };
    await db.run('UPDATE crm_media_shares SET revoked_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [sid, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'media.share_revoked', sid, 'link turned off');
    return { revoked: true, id: sid, already: false };
  });
}

// ---- the public side: a link as a visitor uses it ----
// The live link for this token, or null. A wrong token, a revoked link, an expired link and a malformed token all give null.
export async function resolveShare(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  // A visitor has no workspace yet: the token hash is the key, and the row names its own workspace and project (the email-w23 convention).
  return one('SELECT id, workspace_id, project_id, label, allow_upload, view_only FROM crm_media_shares WHERE token_hash=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW(3)) AND workspace_id>0', [hashToken(token)]);
}

const SHARED_FILE_SQL = `FROM crm_media_share_items i JOIN crm_media m ON m.id=i.media_id AND m.workspace_id=i.workspace_id AND m.project_id=i.project_id
  WHERE i.share_id=? AND i.workspace_id=? AND i.project_id=? AND m.archived_at IS NULL`;

export async function sharedFiles(share) {
  return q(`SELECT m.id, m.kind, m.filename, m.bytes, m.mime ${SHARED_FILE_SQL} ORDER BY m.filename, m.id`, [share.id, share.workspace_id, share.project_id]);
}

export async function sharedFile(share, mediaId) {
  const mid = positive(mediaId);
  if (!mid) return null;
  const row = await one(`SELECT m.filename, m.mime, m.storage_key ${SHARED_FILE_SQL} AND m.id=?`, [share.id, share.workspace_id, share.project_id, mid]);
  if (!row) return null;
  const buffer = await files.readLocal(row.storage_key);
  return buffer ? { buffer, filename: row.filename, mime: row.mime } : null;
}

// A client's file through a link that allows uploads. Stores the file and an inbox row; nothing else is created or started.
// Throws 403 (not an upload link), 429 or 413 (link full), 404 (revoked or expired meanwhile).
export async function clientUpload(share, { filename, buffer, uploader_name = '', note = '' }) {
  if (!share.allow_upload) fail(403, 'Uploads are not turned on for this link.');
  const scope = { workspaceId: share.workspace_id, projectId: share.project_id, userId: null };
  const saved = await saveUpload(scope, { filename, buffer, source: 'client', share });
  try {
    return await tx(async (db) => {
      const live = await db.get('SELECT id FROM crm_media_shares WHERE id=? AND workspace_id=? AND project_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW(3)) FOR UPDATE', [share.id, share.workspace_id, share.project_id]);
      if (!live) fail(404, 'Link not available');
      await checkWorkspaceRoom(db, scope, saved.bytes, saved.id); // both quotas, rechecked under the link's row lock (this upload's own row excluded)
      await checkLinkRoom(db, share, saved.bytes);
      const r = await db.run('INSERT INTO crm_media_uploads (workspace_id, project_id, share_id, media_id, uploader_name, note) VALUES (?,?,?,?,?,?)',
        [share.workspace_id, share.project_id, share.id, saved.id, String(uploader_name).trim().slice(0, 120), String(note).trim().slice(0, 500)]);
      await activity(db, scope, 'media.client_upload', saved.id, `file sent through link ${share.id}`);
      return { id: Number(r.insertId), media_id: saved.id, filename: saved.filename };
    });
  } catch (e) {
    await discardStored(saved, share);
    throw e;
  }
}

// ---- the inbox ----
export async function listUploads(scope) {
  return q(`SELECT u.id, u.share_id, u.media_id, u.uploader_name, u.note, u.created_at, u.reviewed_at, m.filename, m.bytes, m.kind, s.label AS share_label
    FROM crm_media_uploads u
    JOIN crm_media m ON m.id=u.media_id AND m.workspace_id=u.workspace_id AND m.project_id=u.project_id
    JOIN crm_media_shares s ON s.id=u.share_id AND s.workspace_id=u.workspace_id AND s.project_id=u.project_id
    WHERE u.workspace_id=? AND u.project_id=? ORDER BY u.created_at DESC, u.id DESC LIMIT 200`, [scope.workspaceId, scope.projectId]);
}

export async function markReviewed(scope, id) {
  await assertWriter(scope);
  const uid = positive(id);
  if (!uid) fail(404, 'Upload not found');
  const r = await q('UPDATE crm_media_uploads SET reviewed_at=COALESCE(reviewed_at, CURRENT_TIMESTAMP(3)) WHERE id=? AND workspace_id=? AND project_id=?', [uid, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Upload not found');
  return { reviewed: true, id: uid };
}
