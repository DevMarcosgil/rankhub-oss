// Documents for the Jobs lane (migration 094): the CompanyCam "File uploads, Document folders, File access control,
// Documents report, Document templates" rows. A document is one file on a job (job_id) or on the project (job_id
// NULL); its bytes live in src/field/files.js storage by sha256 and are mirrored to Google Drive
// (<JobID>/Documents/) by the field_document_mirror job below. Folders nest through parent_id and belong to the
// same job (or project level) as the documents in them. access: team = every member of the workspace, owner =
// owner/admin only (hidden from lists and refused on download for anyone else), customer = team now and the customer
// portal later. Templates are markdown with merge fields; Generate renders one for a job into a stored .md/.html
// document. Every write lands in field_log (kind 'document'), with job_id NULL for project-level documents.
//
// Signatures: migration 094 reserves field_document_sign_requests (one-time public link per document and signer) for
// "Request signature". The request/sign-page code lives in src/field/doc-signing.js (doc-signing, 2026-10-04); the
// signature itself is the e-sign lane's signDocument() (migration 093). Links are never emailed (sending is off).
import fs from 'node:fs';
import { q, one } from '../db.js';
import { documentThumbnail } from './document-thumbnail.js';
import { config } from '../config.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { writeLog, businessTime, weekOf, businessDay } from './store.js';
import { registerJob, enqueue } from '../jobs.js';
import { accessToken } from '../integrations/google.js';
import * as files from './files.js';
import * as fr from './files-rules.js'; // lane F: sort, kind filter, bulk ids, preview list
import * as team from './team.js'; // field-permissions-enforce (2026-10-04): documents.view / documents.edit
import { documentQuestions, questionAnswers } from './job-forms.js';
import { features } from './settings.js';
import { mintDownloadToken, verifyDownloadToken } from './document-link.js'; // RX-w2-44: expiring download link
import * as gate from './drive-gate.js'; // r10 drive (BUG-001): per-project Drive opt-in + Job ID folder rule

export const KIND = 'document';
export const ACCESS = ['team', 'owner', 'customer'];
export const MIRROR_JOB = 'field_document_mirror';
// Test seam: Drive and Google token calls go through deps.http (fetch-compatible). Production leaves it undefined.
export const deps = { http: undefined };
const http = () => deps.http || globalThis.fetch;

export const MERGE_FIELDS = [
  ['job.code', 'Job ID'], ['job.address', 'Job address'], ['job.status', 'Job status'], ['job.type', 'Job type'], ['job.price', 'Repair price'],
  ['job.description', 'Repair description'], ['customer.name', 'Customer name'], ['customer.phone', 'Customer phone'], ['customer.email', 'Customer email'],
  ['today', "Today's date (Eastern)"], ['project.name', 'Project name'], ['project.domain', 'Project domain'],
];
export const DONE = {
  'upload-document': 'File uploaded.', 'rename-document': 'Renamed.', 'move-document': 'Moved.', 'set-access': 'Access updated.',
  'archive-document': 'Document archived.', 'restore-document': 'Document restored.', 'generate-document': 'Document generated.', 'retry-drive': 'Drive sync queued.',
  'bulk-move-documents': 'Files moved.', 'bulk-archive-documents': 'Files removed.',
  'create-folder': 'Folder created.', 'rename-folder': 'Folder renamed.', 'remove-folder': 'Folder removed.',
  'create-doc-template': 'Template created.', 'update-doc-template': 'Template saved.', 'archive-doc-template': 'Template archived.', 'restore-doc-template': 'Template restored.',
  'retry-drive-all': 'Drive sync queued for every unsynced document.',
  'request-signature': 'Signature link created. Copy it from the list below.', 'cancel-signature': 'Signature request canceled.',
};

const isOwner = role => role === 'owner' || role === 'admin';
const SOURCES = ['app', 'import', 'chat', 'sheet'];
function sourceOf(input) { const s = input.source ?? 'app'; if (!SOURCES.includes(s)) fail(400, `Source must be one of: ${SOURCES.join(', ')}`); return s; }
const nullableId = (v, label) => (v == null || v === '' ? null : idOf(v, label));
export function sizeLabel(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} MB`;
}

// ---- ownership ----
async function ownedJob(db, scope, jobId, { forUpdate = true } = {}) {
  const row = await db.get(`SELECT j.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id
    WHERE j.id=? AND j.workspace_id=? AND j.project_id=?${forUpdate ? ' FOR UPDATE' : ''}`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found');
  await team.requireJobAccess(scope, row.id, 'Job not found', db); // BUG-002: assigned-only roles; read in this transaction (6-connection pool)
  if (forUpdate && row.archived_at) fail(409, 'This job is archived.');
  return row;
}
// The job for a write (locked, live) or null for a project-level record.
export const jobOrNull = async (db, scope, jobId) => (jobId == null || jobId === '' ? null : ownedJob(db, scope, jobId));
async function ownedFolder(db, scope, id, { lock = false } = {}) {
  const row = await db.get(`SELECT * FROM field_document_folders WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Folder'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Folder not found');
  return row;
}
async function ownedDocument(db, scope, id) {
  const row = await db.get('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Document not found');
  if (row.job_id != null) await team.requireJobAccess(scope, row.job_id, 'Document not found', db); // BUG-002; read in this transaction
  if (row.access === 'owner' && !isOwner(scope.role)) fail(403, 'Only the owner can change an owner-only document');
  return row;
}
const sameLevel = (a, b) => (a == null ? null : Number(a)) === (b == null ? null : Number(b));
// 0 for a top-level folder, 1 for its child, 2 for a grandchild (the deepest allowed parent).
async function folderDepth(db, folder) {
  let depth = 0; let cur = folder; const seen = new Set([Number(folder.id)]);
  while (cur.parent_id != null && depth < 10) {
    cur = await db.get('SELECT id, parent_id FROM field_document_folders WHERE id=?', [cur.parent_id]);
    if (!cur || seen.has(Number(cur.id))) break;
    seen.add(Number(cur.id)); depth++;
  }
  return depth;
}
// A folder a document may sit in: same project and the same job (or both project-level).
async function folderFor(db, scope, folderId, jobId) {
  if (folderId == null) return null;
  const f = await ownedFolder(db, scope, folderId);
  if (!sameLevel(f.job_id, jobId)) fail(400, 'That folder belongs to a different job');
  return f;
}
// Who may read a document: owner-only rows need the owner or an admin; team and customer rows any member.
export const canRead = (user, doc) => doc.access !== 'owner' || isOwner(user?.role);
const visibleWhere = scope => (isOwner(scope.role) ? '' : " AND d.access <> 'owner'");

// ---- folders ----
export async function listFolders(scope, input = {}) {
  const level = input.job_id == null || input.job_id === '' ? null : idOf(input.job_id, 'Job');
  if (level != null) await team.requireJobAccess(scope, level); // r11: assigned-only roles
  const rows = await q(`SELECT f.*, (SELECT COUNT(*) FROM field_documents d WHERE d.folder_id=f.id AND d.archived_at IS NULL${visibleWhere(scope)}) AS files
    FROM field_document_folders f WHERE f.workspace_id=? AND f.project_id=? AND f.job_id ${level == null ? 'IS NULL' : '=?'} ORDER BY f.name, f.id LIMIT 500`,
  level == null ? [scope.workspaceId, scope.projectId] : [scope.workspaceId, scope.projectId, level]);
  return withPaths(rows);
}
// Adds path ("Permits / 2026") and depth to each folder row; a cycle or a missing parent stops at the folder itself.
export function withPaths(rows) {
  const by = new Map(rows.map(r => [Number(r.id), r]));
  for (const r of rows) {
    const parts = [r.name]; let cur = r; let depth = 0; const seen = new Set([Number(r.id)]);
    while (cur.parent_id != null && by.has(Number(cur.parent_id)) && !seen.has(Number(cur.parent_id)) && depth < 10) { cur = by.get(Number(cur.parent_id)); seen.add(Number(cur.id)); parts.unshift(cur.name); depth++; }
    r.path = parts.join(' / '); r.depth = depth; r.files = Number(r.files || 0);
  }
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}
export async function createFolder(scope, input) {
  const source = sourceOf(input);
  const name = str(input.name, { max: 120, min: 1, label: 'Folder name' });
  return tx(async db => {
    const job = await jobOrNull(db, scope, input.job_id);
    const parent = await folderFor(db, scope, nullableId(input.parent_id, 'Parent folder'), job?.id ?? null);
    if (parent && (await folderDepth(db, parent)) >= 2) fail(400, 'Folders nest three deep at most');
    const r = await db.run('INSERT INTO field_document_folders (workspace_id, project_id, job_id, name, parent_id) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, job?.id ?? null, name, parent?.id ?? null]);
    await writeLog(db, scope, job?.id ?? null, KIND, `Folder "${parent ? `${parent.name} / ` : ''}${name}" created`, { source });
    return { id: r.insertId, name, job_id: job?.id ?? null, parent_id: parent?.id ?? null };
  });
}
export async function renameFolder(scope, input) {
  const source = sourceOf(input);
  const name = str(input.name, { max: 120, min: 1, label: 'Folder name' });
  return tx(async db => {
    const f = await ownedFolder(db, scope, input.folder_id, { lock: true });
    if (f.job_id != null) await ownedJob(db, scope, f.job_id);
    await db.run('UPDATE field_document_folders SET name=? WHERE id=?', [name, f.id]);
    await writeLog(db, scope, f.job_id, KIND, `Folder "${f.name}" renamed to "${name}"`, { source });
    return { id: f.id, name };
  });
}
// Only an empty folder goes (no live documents, no subfolders); archived documents inside move to its parent.
export async function removeFolder(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const f = await ownedFolder(db, scope, input.folder_id, { lock: true });
    if (f.job_id != null) await ownedJob(db, scope, f.job_id);
    const live = await db.get('SELECT COUNT(*) AS n FROM field_documents WHERE folder_id=? AND archived_at IS NULL', [f.id]);
    if (Number(live.n)) fail(409, 'Move or archive the documents in this folder first');
    const kids = await db.get('SELECT COUNT(*) AS n FROM field_document_folders WHERE parent_id=?', [f.id]);
    if (Number(kids.n)) fail(409, 'Remove the folders inside it first');
    await db.run('UPDATE field_documents SET folder_id=? WHERE folder_id=?', [f.parent_id, f.id]);
    await db.run('DELETE FROM field_document_folders WHERE id=?', [f.id]);
    await writeLog(db, scope, f.job_id, KIND, `Folder "${f.name}" removed`, { source });
    return { id: f.id };
  });
}

// ---- documents ----
export function enqueueMirror(doc) {
  return enqueue(MIRROR_JOB, { key: `field-doc:${doc.id}`, documentId: doc.id, projectId: doc.project_id, workspaceId: doc.workspace_id }, { workspaceId: doc.workspace_id, dedupe: true });
}
// RX-w2-37: the check a PDF goes through after upload (it loads, and how many pages it has). Runs as a job so the upload answers at once.
export const PROCESS_JOB = 'field_document_process';
export const needsProcessing = mime => mime === 'application/pdf';
export function enqueueProcess(doc) {
  return enqueue(PROCESS_JOB, { key: `field-doc-process:${doc.id}`, documentId: doc.id, projectId: doc.project_id, workspaceId: doc.workspace_id }, { workspaceId: doc.workspace_id, dedupe: true });
}
// processing -> ready (page_count filled) or failed (status_error says why). Only a row still 'processing' changes, so a repeat run is harmless.
export async function processDocument(id, workspaceId, projectId) {
  const doc = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), Number(workspaceId), Number(projectId)]);
  if (!doc) return { skipped: 'no such document' };
  if (doc.status !== 'processing') return { skipped: `already ${doc.status}` };
  const settle = (status, note, pages) => q("UPDATE field_documents SET status=?, status_error=?, page_count=? WHERE id=? AND workspace_id=? AND project_id=? AND status='processing'", [status, note, pages, doc.id, doc.workspace_id, doc.project_id]);
  let bytes = null;
  try { bytes = await documentBytes(doc); } catch { bytes = null; }
  if (!bytes) { await settle('failed', 'The file is not in local storage and Drive did not return it.', null); return { failed: 'missing' }; }
  try {
    const { PDFDocument } = await import('@cantoo/pdf-lib');
    const pages = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
    await settle('ready', null, pages);
    return { ready: true, pages };
  } catch {
    await settle('failed', 'This PDF could not be read (damaged or password-protected). It can still be downloaded.', null);
    return { failed: 'unreadable' };
  }
}
registerJob(PROCESS_JOB, async (job) => ({ done: true, result: await processDocument(Number(job.payload?.documentId || 0), job.payload?.workspaceId, job.payload?.projectId) }));
// The statuses of a few files, for the list's light poll. Same visibility as the list: this workspace and project, owner-only files for the owner,
// assigned-only roles see their own jobs.
export async function documentStatuses(scope, rawIds) {
  const ids = fr.parseIds(rawIds).slice(0, 100);
  if (!ids.length) return [];
  let where = `d.workspace_id=? AND d.project_id=? AND d.id IN (${ids.map(() => '?').join(',')})${visibleWhere(scope)}`;
  const args = [scope.workspaceId, scope.projectId, ...ids];
  const only = await team.jobFilterSql(scope, 'd.job_id', { nullable: true }); where += only.sql; args.push(...only.args);
  const rows = await q(`SELECT d.id, d.status, d.status_error, d.page_count, d.created_at FROM field_documents d WHERE ${where}`, args);
  return rows.map(r => ({ id: Number(r.id), ...fr.statusView(r), pages: r.page_count == null ? null : Number(r.page_count) }));
}
export async function insertDocument(db, scope, job, file, { folder, access, template_id = null, source }) {
  const { mime } = files.typeOf(file.filename, file.mimetype);
  const name = files.safeName(file.filename);
  const stored = await files.putBytes(scope, file.buffer);
  const status = needsProcessing(mime) ? 'processing' : 'ready'; // RX-w2-37: a PDF waits for its page-count check; everything else is usable at once
  const r = await db.run(`INSERT INTO field_documents (workspace_id, project_id, job_id, folder_id, name, mime, size_bytes, sha256, storage_key, uploaded_by, access, template_id, status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, job?.id ?? null, folder?.id ?? null, name, mime, stored.size_bytes, stored.sha256, stored.storage_key, scope.userId ?? null, access, template_id, status]);
  await writeLog(db, scope, job?.id ?? null, KIND, `${template_id ? 'Generated' : 'Uploaded'} "${name}" (${sizeLabel(stored.size_bytes)}${folder ? `, in ${folder.name}` : ''}${access !== 'team' ? `, ${access} access` : ''}${stored.existed ? ', same bytes already stored' : ''})`, { source });
  const doc = { id: r.insertId, workspace_id: scope.workspaceId, project_id: scope.projectId, job_id: job?.id ?? null, name, mime, size_bytes: stored.size_bytes, sha256: stored.sha256, storage_key: stored.storage_key, access, deduped: stored.existed };
  db.after(() => enqueueMirror(doc));
  if (status === 'processing') db.after(() => enqueueProcess(doc));
  return doc;
}
// Multipart upload: input.file is one { upload, filename, mimetype, buffer } or an array of them (files.isUpload).
export async function uploadDocument(scope, input) {
  const source = sourceOf(input);
  const list = [].concat(input.file ?? input.files ?? []).filter(files.isUpload);
  if (!list.length) fail(400, 'Choose a file to upload');
  if (list.length > 10) fail(400, 'Upload at most 10 files at a time');
  const access = input.access == null || input.access === '' ? 'team' : (ACCESS.includes(input.access) ? input.access : fail(400, `Access must be one of: ${ACCESS.join(', ')}`));
  if (access === 'owner' && !isOwner(scope.role)) fail(403, 'Only the owner can make a document owner-only');
  for (const f of list) files.typeOf(f.filename, f.mimetype); // refuse the whole batch before storing any of it
  return tx(async db => {
    const job = await jobOrNull(db, scope, input.job_id);
    const folder = await folderFor(db, scope, nullableId(input.folder_id, 'Folder'), job?.id ?? null);
    const docs = [];
    for (const f of list) docs.push(await insertDocument(db, scope, job, f, { folder, access, source }));
    return { ids: docs.map(d => d.id), count: docs.length, deduped: docs.filter(d => d.deduped).length, job_id: job?.id ?? null, documents: docs };
  });
}
export async function listDocuments(scope, input = {}) {
  let where = `d.workspace_id=? AND d.project_id=? AND d.archived_at ${input.archived ? 'IS NOT NULL' : 'IS NULL'}${visibleWhere(scope)}`;
  const args = [scope.workspaceId, scope.projectId];
  if (input.job_id !== undefined) {
    if (input.job_id == null || input.job_id === '') where += ' AND d.job_id IS NULL';
    else { where += ' AND d.job_id=?'; args.push(idOf(input.job_id, 'Job')); }
  }
  if (input.folder_id) { where += ' AND d.folder_id=?'; args.push(idOf(input.folder_id, 'Folder')); }
  if (input.search) { where += ' AND (d.name LIKE ? OR j.job_code LIKE ? OR f.name LIKE ?)'; const s = `%${String(input.search).slice(0, 160)}%`; args.push(s, s, s); }
  const only = await team.jobFilterSql(scope, 'd.job_id', { nullable: true }); where += only.sql; args.push(...only.args); // BUG-002: project-level documents stay
  const rows = await q(`SELECT d.*, j.job_code, j.status AS job_status, f.name AS folder_name, u.name AS uploaded_by_name, t.name AS template_name
    FROM field_documents d LEFT JOIN field_jobs j ON j.id=d.job_id LEFT JOIN field_document_folders f ON f.id=d.folder_id LEFT JOIN users u ON u.id=d.uploaded_by LEFT JOIN field_document_templates t ON t.id=d.template_id
    WHERE ${where} ORDER BY d.created_at DESC, d.id DESC LIMIT 500`, args);
  for (const r of rows) decorate(r);
  return rows;
}
function decorate(r) {
  r.size_label = sizeLabel(r.size_bytes);
  r.created_et = r.created_at ? businessTime(r.created_at) : null;
  r.drive = r.drive_file_id ? 'synced' : r.drive_error ? 'failed' : 'pending';
  r.download_url = `/field/documents/${r.id}/download`;
  r.inline = files.canInline(r.mime);
  const st = fr.statusView(r); r.status_view = st.status; r.status_note = st.note; // RX-w2-37
  return r;
}
export async function countForJob(scope, jobId) {
  await team.requireJobAccess(scope, idOf(jobId, 'Job')); // r11: assigned-only roles
  const r = await one(`SELECT COUNT(*) AS n FROM field_documents d WHERE d.job_id=? AND d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL${visibleWhere(scope)}`, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  return Number(r?.n || 0);
}
export async function renameDocument(scope, input) {
  const source = sourceOf(input);
  const raw = str(input.name, { max: 255, min: 1, label: 'File name' });
  return tx(async db => {
    const d = await ownedDocument(db, scope, input.document_id);
    if (d.job_id != null) await ownedJob(db, scope, d.job_id);
    let name = files.safeName(raw);
    if (files.extOf(name) !== files.extOf(d.name)) name = `${name.replace(/\.[A-Za-z0-9]{1,5}$/, '')}.${files.extOf(d.name)}`; // the type never changes with a rename
    await db.run('UPDATE field_documents SET name=? WHERE id=?', [name, d.id]);
    await writeLog(db, scope, d.job_id, KIND, `Renamed "${d.name}" to "${name}"`, { source });
    return { id: d.id, name, job_id: d.job_id };
  });
}
export async function moveDocument(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const d = await ownedDocument(db, scope, input.document_id);
    if (d.job_id != null) await ownedJob(db, scope, d.job_id);
    const folder = await folderFor(db, scope, nullableId(input.folder_id, 'Folder'), d.job_id);
    await db.run('UPDATE field_documents SET folder_id=? WHERE id=?', [folder?.id ?? null, d.id]);
    await writeLog(db, scope, d.job_id, KIND, `Moved "${d.name}" to ${folder ? `"${folder.name}"` : 'the top level'}`, { source });
    return { id: d.id, folder_id: folder?.id ?? null, job_id: d.job_id };
  });
}
export async function setAccess(scope, input) {
  const source = sourceOf(input);
  if (!ACCESS.includes(input.access)) fail(400, `Access must be one of: ${ACCESS.join(', ')}`);
  if (input.access === 'owner' && !isOwner(scope.role)) fail(403, 'Only the owner can make a document owner-only');
  return tx(async db => {
    const d = await ownedDocument(db, scope, input.document_id);
    if (d.job_id != null) await ownedJob(db, scope, d.job_id);
    if (d.access !== input.access) {
      await db.run('UPDATE field_documents SET access=? WHERE id=?', [input.access, d.id]);
      await writeLog(db, scope, d.job_id, KIND, `Access on "${d.name}": ${d.access} → ${input.access}`, { source });
    }
    return { id: d.id, access: input.access, job_id: d.job_id };
  });
}
// Archive hides a document from every list and report; the bytes stay (another row may share them) and the
// download link keeps working for whoever may read it. restore: true brings it back.
export async function archiveDocument(scope, input) {
  const source = sourceOf(input);
  return tx(async db => {
    const d = await ownedDocument(db, scope, input.document_id);
    if (d.job_id != null) await ownedJob(db, scope, d.job_id);
    await db.run(`UPDATE field_documents SET archived_at=${input.restore ? 'NULL' : 'NOW(3)'} WHERE id=?`, [d.id]);
    await writeLog(db, scope, d.job_id, KIND, `${input.restore ? 'Restored' : 'Archived'} "${d.name}"`, { source });
    return { id: d.id, archived: !input.restore, job_id: d.job_id };
  });
}
// Lane F (RX-w2-40/41): move or remove several files in one go. Each file goes through the single-file function, so every
// access, job and folder rule applies per file; one file that fails (for example a job file moved to a project folder)
// does not stop the others. `new_folder` creates a project-level folder first and moves the files into it.
export async function bulkMoveDocuments(scope, input) {
  const ids = fr.parseIds(input.document_ids);
  if (!ids.length) fail(400, 'Select at least one file');
  let folderId = nullableId(input.folder_id, 'Folder');
  if (String(input.new_folder || '').trim()) folderId = (await createFolder(scope, { name: input.new_folder, job_id: null, source: input.source })).id;
  const done = []; const failed = [];
  for (const id of ids) {
    try { await moveDocument(scope, { document_id: id, folder_id: folderId, source: input.source }); done.push(id); }
    catch (e) { if (!e.crm) throw e; failed.push({ id, reason: e.message }); }
  }
  return { moved: done, failed, folder_id: folderId, summary: fr.bulkSummary('Moved', done, failed) };
}
export async function bulkArchiveDocuments(scope, input) {
  const ids = fr.parseIds(input.document_ids);
  if (!ids.length) fail(400, 'Select at least one file');
  const done = []; const failed = [];
  for (const id of ids) {
    try { await archiveDocument(scope, { document_id: id, restore: input.restore, source: input.source }); done.push(id); }
    catch (e) { if (!e.crm) throw e; failed.push({ id, reason: e.message }); }
  }
  return { archived: done, failed, summary: fr.bulkSummary(input.restore ? 'Restored' : 'Removed', done, failed) };
}
export async function retryDrive(scope, input) {
  return tx(async db => {
    const d = await ownedDocument(db, scope, input.document_id);
    if (d.drive_file_id) return { id: d.id, queued: false, job_id: d.job_id };
    await db.run('UPDATE field_documents SET drive_error=NULL WHERE id=?', [d.id]);
    db.after(() => enqueueMirror(d));
    return { id: d.id, queued: true, job_id: d.job_id };
  });
}
export async function retryDriveAll(scope) {
  const rows = await q(`SELECT * FROM field_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND d.drive_file_id IS NULL${visibleWhere(scope)} LIMIT 500`, [scope.workspaceId, scope.projectId]);
  for (const d of rows) await enqueueMirror(d);
  return { queued: rows.length };
}
// A stream of a document's bytes: the local cache first, else Drive by id. null = nowhere yet.
// The Drive body is not copied into a Buffer and the local cache is not refilled from this path.
export async function openDocumentStream(doc) {
  if (doc?.storage_key && await files.hasLocal(doc.storage_key)) return fs.createReadStream(files.localPath(doc.storage_key));
  if (!doc?.drive_file_id) return null;
  const token = await accessToken(doc.workspace_id, { http: http() });
  if (!token) return null;
  return files.driveDownloadStream({ http: http(), token, fileId: doc.drive_file_id });
}
// Bytes for a download: the local cache first, else Drive by id (and the cache is refilled). null = nowhere yet.
export async function documentBytes(doc) {
  const local = await files.readLocal(doc.storage_key);
  if (local) return local;
  if (!doc.drive_file_id) return null;
  const token = await accessToken(doc.workspace_id, { http: http() });
  if (!token) return null;
  const bytes = await files.driveDownload({ http: http(), token, fileId: doc.drive_file_id });
  if (bytes && files.sha256(bytes) === doc.sha256) await files.writeLocal(doc.storage_key, bytes);
  return bytes;
}
// The Documents report numbers for the project page.
export async function projectStats(scope) {
  const wk = weekOf(businessDay().date);
  const r = await one(`SELECT COUNT(*) AS files, COALESCE(SUM(d.size_bytes),0) AS bytes, SUM(d.created_at >= ?) AS this_week, SUM(d.drive_file_id IS NOT NULL) AS synced, SUM(d.drive_error IS NOT NULL AND d.drive_file_id IS NULL) AS failed, SUM(d.job_id IS NULL) AS project_level
    FROM field_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL${visibleWhere(scope)}`, [wk.from, scope.workspaceId, scope.projectId]);
  return { files: Number(r.files || 0), bytes: Number(r.bytes || 0), size_label: sizeLabel(r.bytes), this_week: Number(r.this_week || 0), synced: Number(r.synced || 0), drive_failed: Number(r.failed || 0), project_level: Number(r.project_level || 0), week: { start: wk.start, end: wk.end } };
}

// ---- templates ----
export async function listDocTemplates(scope, input = {}) {
  const templates = await q(`SELECT t.*, (SELECT COUNT(*) FROM field_documents d WHERE d.template_id=t.id) AS used FROM field_document_templates t
    WHERE t.workspace_id=? AND t.project_id=? AND t.archived_at ${input.archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY t.name, t.id LIMIT 200`, [scope.workspaceId, scope.projectId]);
  if (templates.some(t => /\{\{\s*question\./.test(t.body_markdown)) && await team.can(scope, 'jobs.view') && (await features(scope.workspaceId))['jobs.document_questions']) {
    const questions = await documentQuestions(scope, templates);
    for (const t of templates) t.questions = questions.get(t.id) || [];
  }
  return templates;
}
export async function readDocTemplate(scope, id) {
  const row = await one('SELECT t.*, (SELECT COUNT(*) FROM field_documents d WHERE d.template_id=t.id) AS used FROM field_document_templates t WHERE t.id=? AND t.workspace_id=? AND t.project_id=?', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Template not found');
  return row;
}
const bodyOf = input => str(input.body_markdown ?? input.body, { max: 200000, min: 1, label: 'Template body' });
export async function createDocTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const body = bodyOf(input);
  return tx(async db => {
    const r = await db.run('INSERT INTO field_document_templates (workspace_id, project_id, name, body_markdown) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, body]);
    await writeLog(db, scope, null, KIND, `Document template "${name}" created`, { source: sourceOf(input) });
    return { id: r.insertId, name };
  });
}
export async function updateDocTemplate(scope, input) {
  const name = str(input.name, { max: 120, min: 1, label: 'Template name' });
  const body = bodyOf(input);
  return tx(async db => {
    const t = await db.get('SELECT * FROM field_document_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Template not found');
    if (t.archived_at) fail(409, 'This template is archived. Restore it first.');
    await db.run('UPDATE field_document_templates SET name=?, body_markdown=? WHERE id=?', [name, body, t.id]);
    await writeLog(db, scope, null, KIND, `Document template "${name}" saved`, { source: sourceOf(input) });
    return { id: t.id, name };
  });
}
export async function archiveDocTemplate(scope, input) {
  return tx(async db => {
    const t = await db.get('SELECT * FROM field_document_templates WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Template not found');
    await db.run(`UPDATE field_document_templates SET archived_at=${input.restore ? 'NULL' : 'NOW(3)'} WHERE id=?`, [t.id]);
    await writeLog(db, scope, null, KIND, `Document template "${t.name}" ${input.restore ? 'restored' : 'archived'}`, { source: sourceOf(input) });
    return { id: t.id, archived: !input.restore };
  });
}
// {{field}} substitution. Unknown fields render empty and are reported in `missing` so the page can say so.
export function renderTemplate(body, data) {
  const missing = new Set();
  const text = String(body || '').replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (_, key) => {
    if (Object.prototype.hasOwnProperty.call(data, key)) return data[key] == null ? '' : String(data[key]);
    missing.add(key); return '';
  });
  return { text, missing: [...missing] };
}
export function mergeData({ job = null, project = null } = {}) {
  const price = job?.price_cents == null ? '' : `$${(Number(job.price_cents) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 })}`;
  return {
    'job.code': job?.job_code || '', 'job.address': job?.address || '', 'job.status': job?.status || '', 'job.type': job?.type || '', 'job.price': price, 'job.description': job?.description || '',
    'customer.name': job?.customer_name || '', 'customer.phone': job?.customer_phone || '', 'customer.email': job?.customer_email || '',
    today: businessDay().date, 'project.name': project?.name || '', 'project.domain': project?.domain || '',
  };
}
// A submitted inspection belongs to one job. Read fields from that submission's own template so
// a field id from another form cannot resolve, even when the two questions have the same label.
async function formMergeData(db, scope, job, fillId, body) {
  const keys = [...body.matchAll(/\{\{\s*(form\.(?:answers|name|field\.\d+))\s*\}\}/g)].map(m => m[1]);
  if (!keys.length) return {};
  if (!job || !fillId) fail(400, 'Choose a submitted form on the job to generate this document.');
  if (!await team.can(scope, 'jobs.view', db)) fail(403, 'Reading a submitted form needs jobs.view.');
  const fill = await db.get(`SELECT f.template_id, f.answers, t.name FROM field_form_fills f
    JOIN field_form_templates t ON t.id=f.template_id AND t.workspace_id=f.workspace_id AND t.project_id=f.project_id
    WHERE f.id=? AND f.job_id=? AND f.workspace_id=? AND f.project_id=?`,
    [idOf(fillId, 'Submitted form'), job.id, scope.workspaceId, scope.projectId]);
  if (!fill) fail(404, 'Submitted form not found on this job.');
  const fields = await db.all('SELECT id, label FROM field_form_fields WHERE template_id=? AND workspace_id=? AND project_id=? ORDER BY sort_order, id', [fill.template_id, scope.workspaceId, scope.projectId]);
  const answers = typeof fill.answers === 'string' ? JSON.parse(fill.answers) : fill.answers;
  const data = { 'form.name': fill.name };
  data['form.answers'] = fields.map(field => {
    const answer = answers?.[field.id] ?? '';
    data[`form.field.${field.id}`] = answer;
    return `${field.label}: ${answer}`;
  }).join('\n');
  if (keys.some(key => !Object.hasOwn(data, key))) fail(400, 'The submitted form does not contain every field used in this template.');
  return data;
}
const escapeHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Small, dependency-free markdown: headings, bullet lists, paragraphs, **bold**, *italic*. Everything is escaped first.
export function mdToHtml(md) {
  const inline = s => escapeHtml(s).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*]+)\*/g, '<em>$1</em>');
  const out = []; let list = null; let para = [];
  const flush = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } if (list) { out.push(`</${list}>`); list = null; } };
  for (const raw of String(md || '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    const h = /^(#{1,3})\s+(.*)$/.exec(line); const li = /^[-*]\s+(.*)$/.exec(line); const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    if (!line.trim()) { flush(); continue; }
    if (h) { flush(); out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); continue; }
    if (li || ol) { const tag = li ? 'ul' : 'ol'; if (para.length || (list && list !== tag)) flush(); if (!list) { list = tag; out.push(`<${tag}>`); } out.push(`<li>${inline((li || ol)[1])}</li>`); continue; }
    if (list) flush();
    para.push(line);
  }
  flush();
  return out.join('\n');
}
// Renders a template for a job (or the project when job_id is empty) and stores the result as a .md or .html document.
// The field is `output` (md|html): `format` is the tool page's own response switch (?format=json) and must not be reused.
export async function generateDocument(scope, input) {
  const source = sourceOf(input);
  const format = input.output === 'html' ? 'html' : 'md';
  const access = input.access == null || input.access === '' ? 'team' : (ACCESS.includes(input.access) ? input.access : fail(400, `Access must be one of: ${ACCESS.join(', ')}`));
  if (access === 'owner' && !isOwner(scope.role)) fail(403, 'Only the owner can make a document owner-only');
  return tx(async db => {
    const tpl = await db.get('SELECT * FROM field_document_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
    if (!tpl) fail(404, 'Template not found');
    if (tpl.archived_at) fail(409, 'This template is archived. Restore it first.');
    const job = await jobOrNull(db, scope, input.job_id);
    const project = await db.get('SELECT id, name, domain FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    const folder = await folderFor(db, scope, nullableId(input.folder_id, 'Folder'), job?.id ?? null);
    const formData = await formMergeData(db, scope, job, input.form_fill_id, tpl.body_markdown);
    let answers = {};
    if (/\{\{\s*question\./.test(tpl.body_markdown)) {
      if (!(await features(scope.workspaceId, db))['jobs.document_questions']) fail(409, 'Questions in document templates are turned off in Company Settings.');
      if (!await team.can(scope, 'jobs.view', db)) fail(403, 'Reading form questions needs jobs.view.');
      answers = questionAnswers(tpl, (await documentQuestions(scope, [tpl], db)).get(tpl.id) || [], input);
    }
    const { text, missing } = renderTemplate(tpl.body_markdown, { ...mergeData({ job, project }), ...formData, ...answers });
    const stem = files.safeName(`${tpl.name}${job ? ` - ${job.job_code}` : ''} - ${businessDay().date}`).replace(/\.[A-Za-z0-9]{1,5}$/, '');
    const body = format === 'html'
      ? `<!doctype html>\n<html><head><meta charset="utf-8"><title>${escapeHtml(tpl.name)}</title></head><body>\n${mdToHtml(text)}\n</body></html>\n`
      : text.endsWith('\n') ? text : `${text}\n`;
    const doc = await insertDocument(db, scope, job, { filename: `${stem}.${format}`, mimetype: files.ALLOWED_TYPES[format], buffer: Buffer.from(body, 'utf8') }, { folder, access, template_id: tpl.id, source });
    return { id: doc.id, name: doc.name, format, missing, job_id: job?.id ?? null };
  });
}

// ---- the Drive mirror job: one document per job row, idempotent through drive_file_id ----
// r10 drive (BUG-001): the copy goes only to <JobID>/Documents of a project that opted in (Company settings > Drive,
// default off, src/field/drive-gate.js). A project-level document (no job) or a missing or generic Job ID never makes
// a folder (no more project-name folders in the shared root). Each stop is written to drive_error before any Drive
// call, so the row says why; Retry re-checks.
async function mirrorBlock(doc) {
  if (!await gate.driveMirrorOn(doc.workspace_id, doc.project_id)) return { message: gate.OFF_MESSAGE };
  if (doc.job_id == null) return { message: gate.NO_JOB_MESSAGE };
  const j = await one('SELECT job_code FROM field_jobs WHERE id=?', [doc.job_id]);
  const name = gate.driveFolderName(j?.job_code);
  return name ? { name } : { message: gate.GENERIC_MESSAGE(j?.job_code) };
}
const transient = e => (e.status && e.status >= 500) || /ECONN|ETIMEDOUT|EAI_AGAIN|fetch failed|network/i.test(String(e.message));
registerJob(MIRROR_JOB, async (job) => {
  const id = Number(job.payload?.documentId || 0);
  const doc = id ? await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [id, Number(job.payload?.workspaceId || 0), Number(job.payload?.projectId || 0)]) : null;
  if (!doc) return { done: true, result: { skipped: 'no such document' } };
  if (doc.drive_file_id) return { done: true, result: { skipped: 'already synced', drive_file_id: doc.drive_file_id } };
  const target = await mirrorBlock(doc);
  if (target.message) {
    await q('UPDATE field_documents SET drive_error=? WHERE id=? AND drive_file_id IS NULL', [target.message.slice(0, 255), doc.id]);
    return { done: true, result: { skipped: target.message } };
  }
  try {
    const token = await accessToken(doc.workspace_id, { http: http() });
    if (!token) throw Object.assign(new Error('Google is not connected for this workspace (Settings → Connectors)'), { status: 401 });
    const bytes = await files.readLocal(doc.storage_key);
    if (!bytes) throw Object.assign(new Error('Local file is missing; re-upload it'), { status: 410 });
    const top = await files.driveFolder({ http: http(), token, name: target.name, parentId: config.files.driveParentId });
    const folder = await files.driveFolder({ http: http(), token, name: 'Documents', parentId: top });
    const fileId = await files.driveUpload({ http: http(), token, name: doc.name, mime: doc.mime, buffer: bytes, parentId: folder });
    await q('UPDATE field_documents SET drive_file_id=?, drive_synced_at=NOW(3), drive_error=NULL WHERE id=? AND drive_file_id IS NULL', [fileId, doc.id]);
    return { done: true, result: { drive_file_id: fileId } };
  } catch (e) {
    const message = String(e.message || e).slice(0, 255);
    await q('UPDATE field_documents SET drive_error=? WHERE id=?', [message, doc.id]);
    if (transient(e) && Number(job.attempts || 1) < 3) return { done: false, next: new Date(Date.now() + 10 * 60000) };
    return { done: true, result: { error: message } }; // the row carries the reason; Retry re-queues it
  }
});

// ---- tool-page plumbing (same shape as src/tools/field.js, kept here so that file only gains glue) ----
export const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role });
// field-permissions-enforce (2026-10-04): every documents write needs documents.edit (team.requirePerm first).
const edit = fn => team.guard('documents.edit', fn, 'Changing documents');
// The job-page actions for src/tools/field.js's perform(): the role rides along so owner-only rules apply.
export function jobActions(ctx) {
  const role = ctx.user.role;
  const bind = fn => edit((b, s) => fn({ ...s, role }, b)); // field-permissions-enforce: documents.edit
  return {
    'upload-document': bind(uploadDocument), 'rename-document': bind(renameDocument), 'move-document': bind(moveDocument), 'set-access': bind(setAccess),
    'archive-document': bind(archiveDocument), 'restore-document': bind((s, b) => archiveDocument(s, { ...b, restore: true })), 'generate-document': bind(generateDocument), 'retry-drive': bind(retryDrive),
    'create-folder': bind(createFolder), 'rename-folder': bind(renameFolder), 'remove-folder': bind(removeFolder),
  };
}
// What the Job page's Documents tab needs. `full` false returns only the count (for the tab label on other tabs).
export async function jobTabData(ctx, jobId, full) {
  const s = scopeOf(ctx);
  const count = await countForJob(s, jobId);
  if (!full) return { count };
  const archived = ctx.req.query.archived === '1';
  const [folders, documents, templates] = await Promise.all([listFolders(s, { job_id: jobId }), listDocuments(s, { job_id: jobId, folder_id: ctx.req.query.folder || '', archived }), listDocTemplates(s)]);
  const usesForm = templates.some(t => /\{\{\s*form\./.test(t.body_markdown));
  let submittedForms = [];
  if (usesForm && await team.can(s, 'jobs.view') && await team.can(s, 'documents.edit')) {
    await team.requireJobAccess(s, jobId);
    submittedForms = await q(`SELECT f.id, t.name FROM field_form_fills f JOIN field_form_templates t
      ON t.id=f.template_id AND t.workspace_id=f.workspace_id AND t.project_id=f.project_id
      WHERE f.job_id=? AND f.workspace_id=? AND f.project_id=? ORDER BY f.id DESC`, [jobId, s.workspaceId, s.projectId]);
  }
  return { count, folders, documents, templates, usesForm, submittedForms, archived, folder: ctx.req.query.folder || '', access: ACCESS, max_mb: config.files.maxMb, types: Object.keys(files.ALLOWED_TYPES), merge_fields: MERGE_FIELDS, is_owner: isOwner(ctx.user.role) };
}

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
const noProject = { state: 'empty', message: 'Create a project first. Documents belong to a project (one per brand or business).' };
// The /field/documents page: every document in the project (all jobs plus project-level), folders at the project
// level, search, the Documents report KPIs, and the template editor. Writes are the project-level forms; a job's
// own documents are managed on its Job page. Read-only over REST/MCP (runTool strips action without run:true).
export async function documentsPage(ctx) {
  if (!ctx.project) return noProject;
  // field-permissions-enforce (2026-10-04): the page needs documents.view; its forms render only with documents.edit.
  const perms = await team.permFlags(scopeOf(ctx));
  if (!perms.documents_view) return team.denied('documents.view', 'Documents');
  const done = await perform(ctx, {
    'upload-document': edit((b, s) => uploadDocument(s, { ...b, job_id: b.job_id || null })),
    'create-folder': edit((b, s) => createFolder(s, { ...b, job_id: b.job_id || null })),
    'rename-folder': edit((b, s) => renameFolder(s, b)), 'remove-folder': edit((b, s) => removeFolder(s, b)),
    'rename-document': edit((b, s) => renameDocument(s, b)), 'move-document': edit((b, s) => moveDocument(s, b)), 'set-access': edit((b, s) => setAccess(s, b)),
    'bulk-move-documents': edit((b, s) => bulkMoveDocuments(s, b)), 'bulk-archive-documents': edit((b, s) => bulkArchiveDocuments(s, b)),
    'archive-document': edit((b, s) => archiveDocument(s, b)), 'restore-document': edit((b, s) => archiveDocument(s, { ...b, restore: true })),
    'generate-document': edit((b, s) => generateDocument(s, { ...b, job_id: b.job_id || null })), 'retry-drive': edit((b, s) => retryDrive(s, b)), 'retry-drive-all': edit((b, s) => retryDriveAll(s)),
    'create-doc-template': edit((b, s) => createDocTemplate(s, b)), 'update-doc-template': edit((b, s) => updateDocTemplate(s, b)),
    'archive-doc-template': edit((b, s) => archiveDocTemplate(s, b)), 'restore-doc-template': edit((b, s) => archiveDocTemplate(s, { ...b, restore: true })),
  });
  const s = scopeOf(ctx); const qy = ctx.req.query;
  const filters = { search: qy.search || '', folder: qy.folder || '', archived: qy.archived === '1', job: qy.job || '' };
  const view = { sort: fr.SORTS.includes(qy.sort) ? qy.sort : 'date', dir: qy.dir === 'asc' ? 'asc' : 'desc', kind: fr.KINDS.includes(qy.kind) ? qy.kind : '' };
  let editing = null;
  if (qy.template && !done.action) {
    try { editing = await readDocTemplate(s, qy.template); }
    catch (e) { if (!e.crm) throw e; return { state: 'error', message: e.message, statusCode: e.statusCode }; }
  }
  const listInput = { search: filters.search, folder_id: filters.folder, archived: filters.archived };
  if (filters.job === 'project') listInput.job_id = null; else if (filters.job) listInput.job_id = filters.job;
  const [stats, documentsAll, folders, templates, jobs] = await Promise.all([
    projectStats(s), listDocuments(s, listInput), listFolders(s, {}), listDocTemplates(s, { archived: qy.templates === 'archived' }),
    q('SELECT id, job_code, status FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY updated_at DESC, id DESC LIMIT 500', [s.workspaceId, s.projectId]),
  ]);
  const documents = fr.sortDocs(fr.filterKind(documentsAll, view.kind), view.sort, view.dir);
  const vm = {
    state: 'ok', view: 'field-documents',
    kpis: [
      { label: 'Files', value: stats.files, sub: stats.project_level ? `${stats.project_level} at project level` : undefined },
      { label: 'Size', value: stats.size_label },
      { label: 'This week', value: stats.this_week, sub: `${stats.week.start} to ${stats.week.end}` },
      { label: 'On Drive', value: `${stats.synced}/${stats.files}`, sub: stats.drive_failed ? `${stats.drive_failed} failed` : undefined },
    ],
    source: { name: 'RankHub documents (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    tables: [{ title: 'Documents', columns: [{ key: 'job_code', label: 'Job' }, { key: 'folder_name', label: 'Folder' }, { key: 'name', label: 'File' }, { key: 'mime', label: 'Type' }, { key: 'size_bytes', label: 'Bytes', kind: 'int' }, { key: 'access', label: 'Access' }, { key: 'drive', label: 'Drive' }, { key: 'created_et', label: 'Added (ET)' }],
      rows: documents.map(d => ({ job_code: d.job_code || '', folder_name: d.folder_name || '', name: d.name, mime: d.mime, size_bytes: Number(d.size_bytes), access: d.access, drive: d.drive, created_et: d.created_et })), rowActions: false }],
    extra: { ...filters, ...{ sort: view.sort, dir: view.dir, kind: view.kind }, previews: fr.previewItems(documents), stats, documents, folders, templates, templates_archived: qy.templates === 'archived', editing, jobs, access: ACCESS, max_mb: config.files.maxMb, types: Object.keys(files.ALLOWED_TYPES), merge_fields: MERGE_FIELDS, is_owner: isOwner(ctx.user.role), perms /* field-permissions-enforce */ },
  };
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) {
    vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.';
    const back = { project: String(ctx.project.id), saved: done.action };
    if (filters.search) back.search = filters.search; if (filters.folder) back.folder = filters.folder; if (filters.archived) back.archived = '1'; if (filters.job) back.job = filters.job;
    vm.redirect = `/field/documents?${new URLSearchParams(back)}`;
  }
  return vm;
}

// GET /field/documents/:id/download (?inline=1 for types a browser may render). Authenticated, same workspace,
// owner-only rows need the owner or an admin. Bytes come from the local cache, else from Drive by id.
export async function documentRoutes(app) {
  // RX-w2-37: GET /field/documents/status?project=<id>&ids=1,2 -> { items: [{ id, status, note, pages }] }; the list polls it only while a file is processing.
  app.get('/field/documents/status', { config: { permission: 'read' } }, async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const project = await (await import('../connections.js')).ownedProject(req.auth.workspace.id, Number(req.query.project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    if (!(await team.can(scope, 'documents.view'))) return reply.code(403).send({ error: 'forbidden', message: team.denied('documents.view', 'Checking documents').message });
    reply.header('Cache-Control', 'private, no-store');
    return reply.send({ items: await documentStatuses(scope, req.query.ids) });
  });
  app.get('/field/documents/:id/download', { config: { permission: 'read' } }, async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const id = Number(req.params.id);
    const doc = Number.isInteger(id) && id > 0 ? await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=?', [id, req.auth.workspace.id]) : null;
    if (!doc) return reply.code(404).send({ error: 'not_found', message: 'Document not found' });
    if (!canRead(req.auth.user, doc)) return reply.code(403).send({ error: 'owner_only', message: 'Only the owner can open this document' });
    if (doc.job_id != null && !(await team.canSeeJob({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id }, doc.job_id))) return reply.code(404).send({ error: 'not_found', message: 'Document not found' }); // BUG-002
    // field-permissions-enforce (2026-10-04): a field role without documents.view cannot download either.
    if (!(await team.can({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id }, 'documents.view'))) return reply.code(403).send({ error: 'forbidden', message: team.denied('documents.view', 'Downloading documents').message });
    if (req.query.thumb === '1') {
      if (doc.mime !== 'application/pdf' || (req.query.project && Number(req.query.project) !== Number(doc.project_id))) {
        return reply.code(404).send({ error: 'preview_unavailable' });
      }
      reply.header('Cache-Control', 'private, no-store');
      const image = await documentThumbnail(doc, documentBytes).catch(() => null);
      if (!image) return reply.code(404).send({ error: 'preview_unavailable' });
      return reply.header('X-Content-Type-Options', 'nosniff').type('image/jpeg').send(image);
    }
    let bytes;
    try { bytes = await documentBytes(doc); }
    catch (e) { req.log?.warn?.({ err: e, document: doc.id }, 'document fetch failed'); return reply.code(502).send({ error: 'drive_unavailable', message: `The file is not in local storage and Drive did not answer: ${e.message}` }); }
    if (!bytes) return reply.code(404).send({ error: 'file_unavailable', message: doc.drive_file_id ? 'Drive no longer has this file.' : 'The file is not in local storage and has not reached Drive yet.' });
    const inline = req.query.inline === '1' && files.canInline(doc.mime);
    reply.header('Content-Type', doc.mime);
    reply.header('Content-Length', String(bytes.length));
    reply.header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${files.safeName(doc.name)}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(bytes);
  });

  // RX-w2-44: GET /field/documents/:id/link?project=<id> (signed in) -> a /dl/<token> link that opens this one file for 10 minutes without a
  // session. Same rules as the download above (workspace, project, owner-only, assigned-only job, documents.view); an archived file has no link.
  // JSON { url, expires_at } when the caller asks for JSON, else a small page with the link in a box.
  app.get('/field/documents/:id/link', { config: { permission: 'read' } }, async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const scope = { workspaceId: req.auth.workspace.id, userId: req.auth.user.id, role: req.auth.user.role };
    const id = Number(req.params.id); const projectId = Number(req.query.project);
    const doc = Number.isInteger(id) && id > 0 && Number.isInteger(projectId) && projectId > 0
      ? await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [id, scope.workspaceId, projectId]) : null;
    if (!doc) return reply.code(404).send({ error: 'not_found', message: 'Document not found' });
    if (!canRead(req.auth.user, doc)) return reply.code(403).send({ error: 'owner_only', message: 'Only the owner can open this document' });
    if (doc.job_id != null && !(await team.canSeeJob(scope, doc.job_id))) return reply.code(404).send({ error: 'not_found', message: 'Document not found' });
    if (!(await team.can(scope, 'documents.view'))) return reply.code(403).send({ error: 'forbidden', message: team.denied('documents.view', 'Making a download link').message });
    const link = mintDownloadToken({ workspaceId: doc.workspace_id, projectId: doc.project_id, jobId: doc.job_id, documentId: doc.id });
    const url = `${String(config.appUrl || '').replace(/\/+$/, '')}${link.path}`;
    reply.header('Cache-Control', 'private, no-store');
    if (req.query.format === 'json' || String(req.headers.accept || '').includes('application/json')) return reply.send({ url, path: link.path, expires_at: link.expires_at, expires_in_seconds: link.expires_in_seconds, name: doc.name });
    const esc = v => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return reply.type('text/html; charset=utf-8').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Download link</title></head><body style="font-family:system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem"><h1>Download link</h1><p>${esc(doc.name)}</p><p><input readonly value="${esc(url)}" aria-label="Download link" style="width:100%;font-family:monospace" onfocus="this.select()"></p><p>Anyone with this link can download this one file without signing in, for ${Math.round(link.expires_in_seconds / 60)} minutes (until ${esc(link.expires_at)}). It stops working after that. Make a new one when you need it.</p><p><a href="/field/documents?project=${projectId}">Back to the files</a></p></body></html>`);
  });

  // RX-w2-44: GET /dl/<token>, public. The token names the file, workspace and project; it is checked (signature in constant time, expiry) before the
  // database is touched, and the file must still be live and sit exactly where the token says. Every way of failing is the same 404 a missing file gives.
  app.get('/dl/:token', async (req, reply) => {
    const miss = () => reply.code(404).header('Cache-Control', 'no-store').send({ error: 'not_found', message: 'Document not found' });
    const { consumeRateLimit } = await import('../security.js');
    if (!(await consumeRateLimit(`doc-dl:${req.ip}`, { limit: 60, seconds: 60 }))) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited' });
    const c = verifyDownloadToken(req.params.token);
    if (!c) return miss();
    const doc = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [c.d, c.w, c.pr]);
    if (!doc || Number(doc.job_id || 0) !== c.j) return miss();
    let bytes = null;
    try { bytes = await documentBytes(doc); } catch (e) { req.log?.warn?.({ err: e, document: doc.id }, 'document link fetch failed'); }
    if (!bytes) return miss();
    reply.header('Content-Type', doc.mime);
    reply.header('Content-Length', String(bytes.length));
    reply.header('Content-Disposition', `attachment; filename="${files.safeName(doc.name)}"`);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Robots-Tag', 'noindex');
    reply.header('Cache-Control', 'private, no-store');
    return reply.send(bytes);
  });
}
