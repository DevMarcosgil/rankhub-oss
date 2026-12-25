// W6.1: files on invoices and estimates (GHL-142), a picture per product shown under estimate lines and in a customer gallery
// (GHLD-15), and several recipients on one estimate or invoice, each with their own link, view and answer (D-A6-020).
//
// Files and pictures use the same store the deal files and the file custom fields use (src/field/files.js: content-addressed under
// FILE_STORAGE_DIR, never a static URL). What keeps an upload from running as a page on our domain:
//   - only the types in FILE_TYPES (no html, md or svg), the type taken from the extension and checked against the first bytes;
//   - a size cap (10 MB per file, 5 MB per picture, 10 files per document) on top of the account-wide upload limit;
//   - served only through a route that checks the workspace, the project and the document, as an attachment, with nosniff and a sandboxing
//     Content-Security-Policy; only a picture may be shown inline.
// A recipient's link is a random token shown once; only its SHA-256 is stored. A malformed or unknown token answers like every other
// public document link: "Document unavailable", never which part was wrong.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, emailOf, activity } from './store.js';
import * as files from '../field/files.js';
import { FILE_TYPES } from './field-types-w15.js';
import { looksLike } from './field-files-w15.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { TOKEN } from './public-links.js';

export const DOC_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const DOC_FILE_MAX_COUNT = 10;
export const IMAGE_TYPES = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const RECIPIENT_MAX = 10;
const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

// ---------- pure ----------
// The upload as { name, mimetype, buffer }: a multipart file (input.file) or filename + content_base64 (API callers).
export function uploadOf(input) {
  const up = [].concat(input.file ?? []).find(files.isUpload);
  if (up) return { name: up.filename, mimetype: up.mimetype, buffer: up.buffer };
  if (input.content_base64) {
    const b64 = String(input.content_base64);
    if (!/^[A-Za-z0-9+/=\s]+$/.test(b64)) fail(400, 'content_base64 is not base64');
    return { name: String(input.filename || ''), mimetype: String(input.mimetype || ''), buffer: Buffer.from(b64, 'base64') };
  }
  return fail(400, 'Choose a file to attach');
}
// Checks one upload. Returns { ext, mime, safe }. A refusal is a 400/413 with a plain message and nothing is stored.
export function checkUpload({ name, mimetype, buffer }, { types = FILE_TYPES, max = DOC_FILE_MAX_BYTES, what = 'file' } = {}) {
  if (!buffer?.length) fail(400, 'The file is empty');
  if (buffer.length > max) fail(413, `A ${what} is up to ${Math.round(max / 1048576)} MB`);
  const ext0 = files.extOf(name);
  if (!types.includes(ext0)) fail(400, `File type not allowed. Allowed: ${types.join(', ')}`); // before anything else: no html, md, svg, script or program
  const { ext, mime } = files.typeOf(name, mimetype);
  if (!types.includes(ext)) fail(400, `File type not allowed. Allowed: ${types.join(', ')}`);
  if (!looksLike(ext, buffer)) fail(400, `The file is not a real .${ext} file`);
  return { ext, mime, safe: files.safeName(name, `file.${ext}`) };
}
export function downloadHeaders(file, { inline = false } = {}) {
  const asImage = inline && IMAGE_MIME.has(file.mime);
  return {
    'Content-Type': file.mime,
    'Content-Disposition': `${asImage ? 'inline' : 'attachment'}; filename="${String(file.filename).replace(/[^\x20-\x7e]|["\\]/g, '_')}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
  };
}

async function docOf(db, scope, id, { lock = false } = {}) {
  const d = await db.get(`SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  return d;
}

// ---------- files on a document ----------
export async function addDocFile(scope, input) {
  const up = uploadOf(input);
  const { mime, safe } = checkUpload(up);
  const put = await files.putBytes(scope, up.buffer);
  return tx(async (db) => {
    const d = await docOf(db, scope, input.document_id, { lock: true });
    if (!['invoice', 'estimate'].includes(d.kind)) fail(400, 'Files attach to invoices and estimates');
    if (d.status === 'void') fail(409, 'A voided document keeps the files it has');
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_doc_files WHERE document_id=? AND workspace_id=?', [d.id, scope.workspaceId])).n);
    if (n >= DOC_FILE_MAX_COUNT) fail(409, `Use up to ${DOC_FILE_MAX_COUNT} files on one document`);
    const r = await db.run('INSERT INTO crm_doc_files (workspace_id, project_id, document_id, filename, mime, bytes, sha256, storage_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, d.id, safe, mime, put.size_bytes, put.sha256, put.storage_key, scope.userId ?? null]);
    await activity(db, scope, `${d.kind}.file_added`, d.id, `${d.number || `draft #${d.id}`}: ${safe}`);
    return { id: Number(r.insertId), document_id: Number(d.id), filename: safe, bytes: put.size_bytes };
  });
}
export async function listDocFiles(scope, documentId) {
  return q('SELECT id, filename, mime, bytes, created_at FROM crm_doc_files WHERE document_id=? AND workspace_id=? AND project_id=? ORDER BY id', [idOf(documentId, 'Document'), scope.workspaceId, scope.projectId]);
}
export async function removeDocFile(scope, input) {
  return tx(async (db) => {
    const f = await db.get('SELECT * FROM crm_doc_files WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.file_id, 'File'), scope.workspaceId, scope.projectId]);
    if (!f) fail(404, 'File not found');
    const d = await docOf(db, scope, f.document_id, { lock: true });
    if (d.status === 'void') fail(409, 'A voided document keeps the files it has');
    await db.run('DELETE FROM crm_doc_files WHERE id=? AND workspace_id=?', [f.id, scope.workspaceId]);
    await activity(db, scope, `${d.kind}.file_removed`, d.id, `${d.number || `draft #${d.id}`}: ${f.filename}`);
    return { removed: true, id: Number(f.id) };
  });
}
async function bytesOf(row) {
  const buffer = await files.readLocal(row.storage_key);
  if (!buffer) fail(404, 'The stored file is missing');
  return { buffer, filename: row.filename, mime: row.mime };
}
// Staff download: the file must belong to this workspace and project.
export async function readDocFile(scope, fileId) {
  const f = await one('SELECT * FROM crm_doc_files WHERE id=? AND workspace_id=? AND project_id=?', [idOf(fileId, 'File'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'File not found');
  return bytesOf(f);
}
// Customer download: `doc` is the document the link resolved to (never a draft); the file must belong to exactly that document.
export async function publicDocFile(doc, fileId) {
  const id = Number(fileId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const f = await one('SELECT * FROM crm_doc_files WHERE id=? AND document_id=? AND workspace_id=? AND project_id=?', [id, doc.id, doc.workspace_id, doc.project_id]);
  return f ? bytesOf(f) : null;
}

// ---------- product pictures ----------
export async function saveProductImage(scope, input) {
  const up = uploadOf(input);
  const { mime, safe } = checkUpload(up, { types: IMAGE_TYPES, max: IMAGE_MAX_BYTES, what: 'picture' });
  const put = await files.putBytes(scope, up.buffer);
  return tx(async (db) => {
    const p = await db.get('SELECT id FROM crm_products WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.product_id, 'Product'), scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'Product not found');
    await db.run(`INSERT INTO crm_product_images (product_id, workspace_id, project_id, filename, mime, bytes, sha256, storage_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE filename=VALUES(filename), mime=VALUES(mime), bytes=VALUES(bytes), sha256=VALUES(sha256), storage_key=VALUES(storage_key), created_by=VALUES(created_by), updated_at=CURRENT_TIMESTAMP(3)`,
    [p.id, scope.workspaceId, scope.projectId, safe, mime, put.size_bytes, put.sha256, put.storage_key, scope.userId ?? null]);
    await activity(db, scope, 'product.image_saved', p.id, safe);
    return { product_id: Number(p.id), filename: safe, bytes: put.size_bytes };
  });
}
export async function removeProductImage(scope, input) {
  return tx(async (db) => {
    const pid = idOf(input.product_id, 'Product');
    const r = await db.run('DELETE FROM crm_product_images WHERE product_id=? AND workspace_id=? AND project_id=?', [pid, scope.workspaceId, scope.projectId]);
    if (r.affectedRows) await activity(db, scope, 'product.image_removed', pid, '');
    return { removed: Number(r.affectedRows) > 0 };
  });
}
export async function readProductImage(scope, productId) {
  const r = await one('SELECT * FROM crm_product_images WHERE product_id=? AND workspace_id=? AND project_id=?', [idOf(productId, 'Product'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Picture not found');
  return bytesOf(r);
}
// Customer view: the picture of a product that is a line on THIS document, nothing else.
export async function publicProductImage(doc, productId) {
  const id = Number(productId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const r = await one(`SELECT i.* FROM crm_product_images i JOIN crm_document_lines l ON l.product_id=i.product_id AND l.workspace_id=i.workspace_id
    WHERE i.product_id=? AND l.document_id=? AND i.workspace_id=? AND i.project_id=? AND l.project_id=i.project_id AND l.visible=1 LIMIT 1`, [id, doc.id, doc.workspace_id, doc.project_id]);
  return r ? bytesOf(r) : null;
}

// What documentView adds: the lines with the id of their product's picture, the attachments, a gallery of the distinct pictures and
// the client's tax ID. Reads only; every query is scoped to the document's own workspace and project.
export async function docExtras(d, lines) {
  const ws = d.workspace_id; const pid = d.project_id;
  const attachments = await q('SELECT id, filename, mime, bytes, created_at FROM crm_doc_files WHERE document_id=? AND workspace_id=? AND project_id=? ORDER BY id', [d.id, ws, pid]);
  const productIds = [...new Set(lines.map((l) => (l.product_id == null ? null : Number(l.product_id))).filter((x) => x))];
  let have = new Set();
  if (productIds.length) {
    const rows = await q(`SELECT product_id FROM crm_product_images WHERE workspace_id=? AND project_id=? AND product_id IN (${productIds.map(() => '?').join(',')})`, [ws, pid, ...productIds]);
    have = new Set(rows.map((r) => Number(r.product_id)));
  }
  const withImage = lines.map((l) => (l.product_id != null && have.has(Number(l.product_id)) ? { ...l, image_product_id: Number(l.product_id) } : l));
  const seen = new Set();
  const gallery = [];
  for (const l of withImage) if (l.image_product_id && !seen.has(l.image_product_id)) { seen.add(l.image_product_id); gallery.push({ product_id: l.image_product_id, caption: l.description }); }
  const tax = await one('SELECT tax_id FROM crm_contact_tax_ids WHERE contact_id=? AND workspace_id=? AND project_id=?', [d.contact_id, ws, pid]);
  return { lines: withImage, attachments, gallery, contact_tax_id: tax?.tax_id || '' };
}

// ---------- several recipients ----------
export async function listRecipients(scope, documentId) {
  return q('SELECT id, name, email, token_hint, viewed_at, view_count, answer, answered_at, created_at FROM crm_doc_recipients WHERE document_id=? AND workspace_id=? AND project_id=? ORDER BY id', [idOf(documentId, 'Document'), scope.workspaceId, scope.projectId]);
}
// Adds one person and makes their own link. The address is returned once; it cannot be read again (only its hash is kept).
export async function addRecipient(scope, input) {
  const email = emailOf(input.email) || fail(400, 'Email is required');
  const name = str(input.name, { max: 160, label: 'Name' });
  return tx(async (db) => {
    const d = await docOf(db, scope, input.document_id, { lock: true });
    if (!['invoice', 'estimate', 'credit'].includes(d.kind)) fail(400, 'Recipients belong to estimates and invoices');
    if (d.status === 'draft') fail(409, 'A draft has no customer link yet. Send or issue it first.');
    if (d.status === 'void') fail(409, 'A voided document is not shared');
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM crm_doc_recipients WHERE document_id=? AND workspace_id=?', [d.id, scope.workspaceId])).n);
    if (n >= RECIPIENT_MAX) fail(409, `Use up to ${RECIPIENT_MAX} recipients on one document`);
    if (await db.get('SELECT id FROM crm_doc_recipients WHERE document_id=? AND email=? AND workspace_id=?', [d.id, email, scope.workspaceId])) fail(409, 'That person is already a recipient of this document');
    const token = newHexToken();
    const r = await db.run('INSERT INTO crm_doc_recipients (workspace_id, project_id, document_id, name, email, token_hash, token_hint, created_by) VALUES (?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, d.id, name, email, hashToken(token), tokenHint(token), scope.userId ?? null]);
    await activity(db, scope, `${d.kind}.recipient_added`, d.id, `${d.number}: ${email}`);
    return { id: Number(r.insertId), document_id: Number(d.id), email, public_path: `/d/${token}` };
  });
}
export async function removeRecipient(scope, input) {
  return tx(async (db) => {
    const r = await db.get('SELECT * FROM crm_doc_recipients WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.recipient_id, 'Recipient'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Recipient not found');
    await db.run('DELETE FROM crm_doc_recipients WHERE id=? AND workspace_id=?', [r.id, scope.workspaceId]);
    await activity(db, scope, 'document.recipient_removed', r.document_id, r.email);
    return { removed: true, id: Number(r.id) };
  });
}
// The recipient behind a public token, or null (malformed, unknown or removed: the same "unavailable" as any bad link).
// The recipient's address is the credential and names its own workspace, so this one lookup cannot be scoped by the request.
const RECIPIENT_LOOKUP = 'SELECT * FROM crm_doc_recipients WHERE token_hash=?';
export async function recipientByToken(token) {
  if (!TOKEN.test(String(token))) return null;
  return one(RECIPIENT_LOOKUP, [hashToken(token)]);
}
// One resolver for every public document address: the document's own link, or a recipient's link (W6.1). Returns { doc, recipient } or
// null; a draft, a void-less unknown token and a malformed one all answer the same way, so a visitor learns nothing from the difference.
export async function resolvePublic(token) {
  const pay = await import('./payments.js');
  const doc = await pay.publicDocument(token);
  if (doc) return { doc, recipient: null };
  const r = await recipientByToken(token);
  if (!r) return null;
  const d = await one("SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? AND status<>'draft'", [r.document_id, r.workspace_id, r.project_id]);
  if (!d) return null;
  return { doc: await pay.documentView({ ...d, public_token: String(token) }), recipient: r };
}
export async function recordView(recipient) {
  await q('UPDATE crm_doc_recipients SET view_count=view_count+1, viewed_at=COALESCE(viewed_at, CURRENT_TIMESTAMP(3)) WHERE id=? AND workspace_id=?', [recipient.id, recipient.workspace_id]);
}
// The first answer of each person is kept; a second click by the same person changes nothing.
export async function recordAnswer(recipient, answer) {
  if (!['accepted', 'declined'].includes(answer)) return false;
  const r = await q('UPDATE crm_doc_recipients SET answer=?, answered_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND answer IS NULL', [answer, recipient.id, recipient.workspace_id]);
  return r.affectedRows > 0;
}
