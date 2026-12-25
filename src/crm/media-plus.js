// src/crm/media-plus.js - lane L (2026-11-13): extras for the media library, each behind its own flag (all default off, all need
// CRM_MEDIA_LIBRARY on because the page and routes only exist then).
//   CRM_MEDIA_PLUS           folders, move, restore a hidden file (GHL-231), name search, heic and zip types (GHL-233), previews (GHL-232/237)
//   CRM_MEDIA_CONTACT_FILES  link a library file to a contact; save a message attachment as a contact file; the contact's Documents list
//                            with search (D-A1-057, D-A1-044)
//   CRM_MEDIA_PRIVACY        view-only share links and the access history of a link (D-A1-042)
// Nothing here sends a message, calls an outside service, deletes bytes or uses AI. Every query names workspace_id and project_id.
import { q, one } from '../db.js';
import { tx, fail, activity } from './store.js';
import * as files from '../field/files.js';
import { assertWriter } from './access-w15.js';
import { config } from '../config.js';
import { typeOfMedia, looksMedia, messageGuard } from './media-library.js';
import { requireContactOwn } from '../field/job-access.js';

const positive = (v) => { const n = Number(v); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const need = (on, what) => { if (!on) fail(404, `${what} is not turned on`); };
const plusOn = () => need(config.crm.mediaPlus, 'Media library folders');
const contactOn = () => need(config.crm.mediaContactFiles, 'Contact files');
const idsOf = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(',')).map(positive).filter(Boolean))].slice(0, 100);
const folderName = (v) => {
  const n = String(v ?? '').replace(/[\x00-\x1f]/g, ' ').trim().replace(/\s+/g, ' ');
  if (!n) fail(400, 'Give the folder a name');
  if (n.length > 80) fail(400, 'A folder name is up to 80 characters');
  return n;
};

// ---- folders (GHL-231) ----
export async function listFolders(scope) {
  return q(`SELECT f.id, f.name, f.created_at, (SELECT COUNT(*) FROM crm_media m WHERE m.folder_id=f.id AND m.workspace_id=f.workspace_id AND m.project_id=f.project_id AND m.archived_at IS NULL AND m.source<>'client') AS files
    FROM crm_media_folders f WHERE f.workspace_id=? AND f.project_id=? AND f.archived_at IS NULL ORDER BY f.name, f.id LIMIT 200`, [scope.workspaceId, scope.projectId]);
}
export async function createFolder(scope, input) {
  plusOn(); await assertWriter(scope);
  const name = folderName(input.name);
  return tx(async (db) => {
    const dupe = await db.get('SELECT id FROM crm_media_folders WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND LOWER(name)=LOWER(?) FOR UPDATE', [scope.workspaceId, scope.projectId, name]);
    if (dupe) fail(409, 'A folder with that name already exists');
    const r = await db.run('INSERT INTO crm_media_folders (workspace_id, project_id, name, created_by) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, scope.userId ?? null]);
    await activity(db, scope, 'media.folder_created', Number(r.insertId), name);
    return { id: Number(r.insertId), name };
  });
}
export async function renameFolder(scope, input) {
  plusOn(); await assertWriter(scope);
  const id = positive(input.folder_id); const name = folderName(input.name);
  if (!id) fail(404, 'Folder not found');
  return tx(async (db) => {
    const cur = await db.get('SELECT id FROM crm_media_folders WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Folder not found');
    if (await db.get('SELECT id FROM crm_media_folders WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND LOWER(name)=LOWER(?) AND id<>?', [scope.workspaceId, scope.projectId, name, id])) fail(409, 'A folder with that name already exists');
    await db.run('UPDATE crm_media_folders SET name=? WHERE id=? AND workspace_id=? AND project_id=?', [name, id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'media.folder_renamed', id, name);
    return { id, name };
  });
}
// A folder is hidden, never deleted. Its files stay in the library under "No folder".
export async function archiveFolder(scope, input) {
  plusOn(); await assertWriter(scope);
  const id = positive(input.folder_id);
  if (!id) fail(404, 'Folder not found');
  return tx(async (db) => {
    const r = await db.run('UPDATE crm_media_folders SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Folder not found');
    const moved = await db.run('UPDATE crm_media SET folder_id=NULL WHERE folder_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'media.folder_hidden', id, `${moved.affectedRows} file(s) now in no folder`);
    return { archived: true, id, files_moved: Number(moved.affectedRows) };
  });
}
// Moves up to 100 files into a folder, or out of folders when folder_id is empty.
export async function moveMedia(scope, input) {
  plusOn(); await assertWriter(scope);
  const ids = idsOf(input.media_ids ?? input.media_id);
  if (!ids.length) fail(400, 'Choose at least one file');
  const raw = input.folder_id;
  const target = raw === '' || raw == null || raw === 'none' ? null : positive(raw);
  if (raw !== '' && raw != null && raw !== 'none' && !target) fail(404, 'Folder not found');
  const guard = await messageGuard(scope);
  return tx(async (db) => {
    if (target && !(await db.get('SELECT id FROM crm_media_folders WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [target, scope.workspaceId, scope.projectId]))) fail(404, 'Folder not found');
    const r = await db.run(`UPDATE crm_media SET folder_id=? WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND id IN (${ids.map(() => '?').join(',')})${guard.sql}`, [target, scope.workspaceId, scope.projectId, ...ids, ...guard.args]);
    if (!r.affectedRows && ids.length) fail(404, 'File not found');
    await activity(db, scope, 'media.moved', target, `${r.affectedRows} file(s)`);
    return { moved: Number(r.affectedRows), folder_id: target };
  });
}

// ---- recover (GHL-231): a hidden file comes back, with its folder if the folder is still there ----
export async function restoreMedia(scope, input) {
  plusOn(); await assertWriter(scope);
  const id = positive(input.media_id);
  if (!id) fail(404, 'File not found');
  const guard = await messageGuard(scope);
  return tx(async (db) => {
    const r = await db.run(`UPDATE crm_media SET archived_at=NULL WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NOT NULL${guard.sql}`, [id, scope.workspaceId, scope.projectId, ...guard.args]);
    if (!r.affectedRows) fail(404, 'Hidden file not found');
    // A restored file comes back to the library only: it leaves every share link it was on (the link membership goes, the file and its bytes stay).
    await db.run('DELETE FROM crm_media_share_items WHERE media_id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await db.run('UPDATE crm_media SET folder_id=NULL WHERE id=? AND workspace_id=? AND project_id=? AND folder_id IS NOT NULL AND folder_id NOT IN (SELECT id FROM crm_media_folders WHERE workspace_id=? AND project_id=? AND archived_at IS NULL)', [id, scope.workspaceId, scope.projectId, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'media.restored', id, 'library file restored');
    return { restored: true, id };
  });
}

// ---- contact files (D-A1-057, D-A1-044) ----
async function ownContact(db, scope, contactId) {
  const id = positive(contactId);
  const c = id ? await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]) : null;
  if (!c) fail(404, 'Contact not found');
  await requireContactOwn(scope, c.id, db); // "only my contacts" logins get the same 404 as for a contact that does not exist
  return c;
}
export async function linkContact(scope, input) {
  contactOn(); await assertWriter(scope);
  const guard = await messageGuard(scope); // the file must be one this login can already see, or linking would hand it over
  return tx(async (db) => {
    const c = await ownContact(db, scope, input.contact_id);
    const mid = positive(input.media_id);
    const m = mid ? await db.get(`SELECT id FROM crm_media WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL AND source<>'client'${guard.sql}`, [mid, scope.workspaceId, scope.projectId, ...guard.args]) : null;
    if (!m) fail(404, 'File not found');
    await db.run('INSERT IGNORE INTO crm_media_contacts (media_id, contact_id, workspace_id, project_id, linked_by) VALUES (?,?,?,?,?)', [m.id, c.id, scope.workspaceId, scope.projectId, scope.userId ?? null]);
    await activity(db, scope, 'media.contact_linked', m.id, `file linked to contact ${c.id}`);
    return { linked: true, media_id: m.id, contact_id: c.id };
  });
}
export async function unlinkContact(scope, input) {
  contactOn(); await assertWriter(scope);
  return tx(async (db) => {
    const c = await ownContact(db, scope, input.contact_id); // only the contact's owner can remove a link
    const r = await db.run('DELETE FROM crm_media_contacts WHERE media_id=? AND contact_id=? AND workspace_id=? AND project_id=?', [positive(input.media_id) || 0, c.id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'That file is not linked to this contact');
    return { unlinked: true }; // the library file itself stays
  });
}
// A file from a message in this contact's conversations becomes a library file linked to the contact. The bytes are already stored under the
// same content key, so nothing is copied; the same attachment saved twice gives the same library row.
export async function saveAttachment(scope, input) {
  contactOn(); await assertWriter(scope);
  const c = await ownContact({ get: one }, scope, input.contact_id);
  const fid = positive(input.file_id);
  const f = fid ? await one(`SELECT f.id, f.name, f.storage_key, f.size_bytes FROM crm_message_files f
    JOIN crm_messages m ON m.id=f.message_id AND m.workspace_id=f.workspace_id AND m.project_id=f.project_id
    JOIN crm_conversations c ON c.id=m.conversation_id AND c.workspace_id=m.workspace_id AND c.project_id=m.project_id
    WHERE f.id=? AND f.workspace_id=? AND f.project_id=? AND f.status='ready' AND c.contact_id=?`, [fid, scope.workspaceId, scope.projectId, c.id]) : null;
  if (!f) fail(404, 'Attachment not found on this contact');
  const { ext, mime, kind } = typeOfMedia(f.name, 'staff');
  const buffer = await files.readLocal(f.storage_key);
  if (!buffer) fail(404, 'The stored attachment is missing');
  if (!looksMedia(ext, buffer)) fail(400, `The attachment is not a real .${ext} file`);
  const hash = String(f.storage_key).split('/').pop();
  return tx(async (db) => {
    let m = await db.get('SELECT id FROM crm_media WHERE workspace_id=? AND project_id=? AND sha256=? AND storage_key=? AND source=\'message\' AND archived_at IS NULL LIMIT 1', [scope.workspaceId, scope.projectId, hash, f.storage_key]);
    if (!m) {
      const r = await db.run("INSERT INTO crm_media (workspace_id, project_id, kind, filename, mime, bytes, sha256, storage_key, source, created_by) VALUES (?,?,?,?,?,?,?,?,'message',?)",
        [scope.workspaceId, scope.projectId, kind, files.safeName(f.name, `file.${ext}`), mime, buffer.length, hash, f.storage_key, scope.userId ?? null]);
      m = { id: Number(r.insertId) };
    }
    await db.run('INSERT IGNORE INTO crm_media_contacts (media_id, contact_id, workspace_id, project_id, linked_by) VALUES (?,?,?,?,?)', [m.id, c.id, scope.workspaceId, scope.projectId, scope.userId ?? null]);
    await activity(db, scope, 'media.attachment_saved', m.id, `message attachment saved to contact ${c.id}`);
    return { saved: true, media_id: m.id, contact_id: c.id };
  });
}
// The Documents list of one contact: linked library files and the attachments of the contact's conversations, both filtered by a name search.
export async function contactFiles(scope, contactId, { search = '' } = {}) {
  contactOn();
  const c = await ownContact({ get: one }, scope, contactId);
  const term = String(search || '').trim().slice(0, 80);
  const like = term ? `%${term.replace(/[|%_]/g, '|$&')}%` : null;
  const library = await q(`SELECT m.id, m.filename, m.kind, m.mime, m.bytes, m.created_at, l.created_at AS linked_at FROM crm_media_contacts l
    JOIN crm_media m ON m.id=l.media_id AND m.workspace_id=l.workspace_id AND m.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.contact_id=? AND m.archived_at IS NULL AND m.source<>'client'${like ? " AND m.filename LIKE ? ESCAPE '|'" : ''} ORDER BY l.created_at DESC, m.id DESC LIMIT 200`,
  [scope.workspaceId, scope.projectId, c.id, ...(like ? [like] : [])]);
  const attachments = await q(`SELECT f.id, f.name, f.mime, f.size_bytes, f.created_at, m.direction FROM crm_message_files f
    JOIN crm_messages m ON m.id=f.message_id AND m.workspace_id=f.workspace_id AND m.project_id=f.project_id
    JOIN crm_conversations c ON c.id=m.conversation_id AND c.workspace_id=m.workspace_id AND c.project_id=m.project_id
    WHERE f.workspace_id=? AND f.project_id=? AND c.contact_id=? AND f.status='ready'${like ? " AND f.name LIKE ? ESCAPE '|'" : ''} ORDER BY f.id DESC LIMIT 200`,
  [scope.workspaceId, scope.projectId, c.id, ...(like ? [like] : [])]);
  return { contact: c, library, attachments };
}

// ---- share link privacy (D-A1-042) ----
export async function markViewOnly(db, scope, shareId, on) {
  if (!config.crm.mediaPrivacy || !on) return false;
  await db.run('UPDATE crm_media_shares SET view_only=1 WHERE id=? AND workspace_id=? AND project_id=?', [shareId, scope.workspaceId, scope.projectId]);
  return true;
}
// One row per page view or file open/download of a link. Never stores an address, a token or a browser string. A failed write never breaks the page.
export async function recordAccess(share, mediaId, event) {
  if (!config.crm.mediaPrivacy) return;
  try { await q('INSERT INTO crm_media_access (workspace_id, project_id, share_id, media_id, event) VALUES (?,?,?,?,?)', [share.workspace_id, share.project_id, share.id, mediaId ?? null, event]); } catch { /* history is best effort */ }
}
// Per link: views, downloads, last access. Owners and admins only (the caller checks canShare).
export async function accessSummary(scope) {
  const rows = await q(`SELECT s.id AS share_id, s.view_only,
      (SELECT COUNT(*) FROM crm_media_access a WHERE a.share_id=s.id AND a.workspace_id=s.workspace_id AND a.project_id=s.project_id AND a.event='view') AS views,
      (SELECT COUNT(*) FROM crm_media_access a WHERE a.share_id=s.id AND a.workspace_id=s.workspace_id AND a.project_id=s.project_id AND a.event='download') AS downloads,
      (SELECT MAX(a.created_at) FROM crm_media_access a WHERE a.share_id=s.id AND a.workspace_id=s.workspace_id AND a.project_id=s.project_id) AS last_access
    FROM crm_media_shares s WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
  return new Map(rows.map((r) => [Number(r.share_id), { view_only: !!Number(r.view_only), views: Number(r.views), downloads: Number(r.downloads), last_access: r.last_access }]));
}
export async function accessHistory(scope, shareId, limit = 50) {
  const sid = positive(shareId);
  if (!sid) fail(404, 'Link not found');
  if (!(await one('SELECT id FROM crm_media_shares WHERE id=? AND workspace_id=? AND project_id=?', [sid, scope.workspaceId, scope.projectId]))) fail(404, 'Link not found');
  return q(`SELECT a.id, a.event, a.created_at, m.filename FROM crm_media_access a LEFT JOIN crm_media m ON m.id=a.media_id AND m.workspace_id=a.workspace_id AND m.project_id=a.project_id
    WHERE a.share_id=? AND a.workspace_id=? AND a.project_id=? ORDER BY a.id DESC LIMIT ${Math.min(200, Math.max(1, Number(limit) || 50))}`, [sid, scope.workspaceId, scope.projectId]);
}
