// src/crm/field-files-w15.js — W1.5 file and signature custom fields (D-A1-005, GHL-095).
// One file (or one drawn signature) per field per record. The bytes go through the same store the deal files and job documents use
// (src/field/files.js: content-addressed under FILE_STORAGE_DIR, never a static URL); crm_field_files holds the name, type and size.
// The field's value is "<file id>|<file name>", written only here: the field engine refuses a typed value for these two types.
// What keeps an uploaded file from running as a page on our domain:
//   - only the types in FILE_TYPES (no html, md or svg), the type taken from the extension and checked against the first bytes;
//   - a size cap (10 MB for a file, 300 KB for a signature), and the account-wide upload limit still applies;
//   - served only through GET /crm/field-files/:id, as an attachment, with nosniff and a sandboxing Content-Security-Policy; only an image
//     may be shown inline (for the signature preview), never a document;
//   - a read is scoped to its workspace and project, to a record the person may see, and to a file the record's value still points at.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity, dealVisibilitySql } from './store.js';
import * as files from '../field/files.js';
import { recordExists } from './depth.js';
import { requireLevel } from './pipeline-access.js';
import { assertWriter, assertCustomerView } from './access-w15.js';
import { FILE_TYPES, FILE_FIELD_MAX_BYTES, SIGNATURE_MAX_BYTES, configOf } from './field-types-w15.js';

const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const startsWith = (b, hex) => b.length >= hex.length / 2 && b.subarray(0, hex.length / 2).equals(Buffer.from(hex, 'hex'));
// The first bytes must be what the extension says. Text files must hold no binary bytes.
export function looksLike(ext, buf) {
  switch (ext) {
    case 'png': return startsWith(buf, '89504e470d0a1a0a');
    case 'jpg': case 'jpeg': return startsWith(buf, 'ffd8ff');
    case 'gif': return startsWith(buf, '474946383761') || startsWith(buf, '474946383961');
    case 'webp': return startsWith(buf, '52494646') && buf.subarray(8, 12).toString('latin1') === 'WEBP';
    case 'pdf': return buf.subarray(0, 1024).includes(Buffer.from('%PDF-'));
    case 'docx': case 'xlsx': case 'pptx': return startsWith(buf, '504b0304');
    case 'doc': case 'xls': case 'ppt': return startsWith(buf, 'd0cf11e0a1b11ae1');
    case 'txt': case 'csv': return !buf.subarray(0, 8192).includes(0);
    default: return false;
  }
}

// The record a file belongs to, as the person may see it: this project's, and for a deal also its pipeline and the assigned-only rule.
async function accessRecord(db, scope, object, recordId) {
  await recordExists(db, scope, object, recordId);
  if (object === 'opportunity') {
    const vis = await dealVisibilitySql(scope, 'o');
    const d = await db.get(`SELECT s.pipeline_id FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [recordId, scope.workspaceId, scope.projectId, ...vis.args]);
    if (!d) fail(404, 'Deal not found');
    await requireLevel(db, scope, d.pipeline_id, 'view');
  }
}
const fieldOf = (db, scope, id) => db.get("SELECT * FROM crm_custom_fields WHERE id=? AND workspace_id=? AND project_id=? AND field_type IN ('file','signature') AND archived_at IS NULL", [idOf(id, 'Field'), scope.workspaceId, scope.projectId]);

// input: field_id, record_id, and the file as file (a multipart upload) or filename + content_base64; a signature may send data_url ("data:image/png;base64,…").
export async function attachFieldFile(scope, input) {
  await assertWriter(scope);
  const fieldId = idOf(input.field_id, 'Field'); const recordId = idOf(input.record_id, 'Record');
  const f0 = await fieldOf({ get: one }, scope, fieldId);
  if (!f0) fail(404, 'File field not found');
  const sig = f0.field_type === 'signature';
  let name; let mimetype = ''; let buffer;
  const up = [].concat(input.file ?? []).find(files.isUpload);
  if (up) { name = up.filename; mimetype = up.mimetype; buffer = up.buffer; }
  else if (sig && typeof input.data_url === 'string') {
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(input.data_url.trim());
    if (!m) fail(400, 'A signature is a PNG image');
    name = 'signature.png'; buffer = Buffer.from(m[1], 'base64');
  } else if (input.content_base64) { name = input.filename; buffer = Buffer.from(String(input.content_base64), 'base64'); }
  else fail(400, 'Choose a file to attach');
  if (!buffer?.length) fail(400, 'The file is empty');
  if (buffer.length > (sig ? SIGNATURE_MAX_BYTES : FILE_FIELD_MAX_BYTES)) fail(413, sig ? 'A signature is up to 300 KB' : 'A file is up to 10 MB');
  const ext0 = files.extOf(name);
  if (!FILE_TYPES.includes(ext0)) fail(400, `File type not allowed. Allowed: ${FILE_TYPES.join(', ')}`); // before anything else: no html, md, svg, script or program
  const { ext, mime } = files.typeOf(name, mimetype);
  const accept = sig ? ['png'] : (configOf(f0).accept || FILE_TYPES);
  if (!accept.includes(ext)) fail(400, `${f0.label} takes ${accept.join(', ')} files`);
  if (!looksLike(ext, buffer)) fail(400, `The file is not a real .${ext} file`);
  const safe = files.safeName(sig ? 'signature.png' : name, `file.${ext}`);
  const put = await files.putBytes(scope, buffer);
  return tx(async (db) => {
    await assertWriter(scope, db);
    const f = await fieldOf(db, scope, fieldId);
    if (!f) fail(404, 'File field not found');
    await accessRecord(db, scope, f.object_type, recordId);
    await db.run(`INSERT INTO crm_field_files (workspace_id, project_id, field_id, object_type, record_id, kind, filename, mime, bytes, sha256, storage_key, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE kind=VALUES(kind), filename=VALUES(filename), mime=VALUES(mime), bytes=VALUES(bytes), sha256=VALUES(sha256), storage_key=VALUES(storage_key), created_by=VALUES(created_by), created_at=CURRENT_TIMESTAMP(3)`,
    [scope.workspaceId, scope.projectId, f.id, f.object_type, recordId, f.field_type, safe, mime, put.size_bytes, put.sha256, put.storage_key, scope.userId ?? null]);
    const row = await db.get('SELECT id FROM crm_field_files WHERE field_id=? AND record_id=? AND workspace_id=?', [f.id, recordId, scope.workspaceId]);
    const value = `${row.id}|${safe}`;
    await db.run('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value_text=VALUES(value_text), updated_at=CURRENT_TIMESTAMP(3)', [f.id, recordId, scope.workspaceId, scope.projectId, value]);
    await activity(db, scope, sig ? 'field.signed' : 'field.file_added', recordId, `${f.object_type}: ${f.label}`);
    return { id: Number(row.id), field_id: Number(f.id), record_id: recordId, filename: safe, bytes: put.size_bytes, value };
  });
}

export async function removeFieldFile(scope, input) {
  await assertWriter(scope);
  return tx(async (db) => {
    await assertWriter(scope, db);
    const f = await fieldOf(db, scope, input.field_id);
    if (!f) fail(404, 'File field not found');
    const recordId = idOf(input.record_id, 'Record');
    await accessRecord(db, scope, f.object_type, recordId);
    if (Number(f.required)) fail(400, `${f.label} is required`);
    const gone = await db.run('DELETE FROM crm_field_files WHERE field_id=? AND record_id=? AND workspace_id=? AND project_id=?', [f.id, recordId, scope.workspaceId, scope.projectId]);
    await db.run('DELETE FROM crm_custom_field_values WHERE field_id=? AND record_id=? AND workspace_id=?', [f.id, recordId, scope.workspaceId]);
    await activity(db, scope, 'field.file_removed', recordId, `${f.object_type}: ${f.label}`);
    return { removed: Number(gone.affectedRows) > 0 };
  });
}

// For the download route: the bytes, or 404 (also for a record the person may not see, another project's file and a file the field no longer holds).
export async function readFieldFile(scope, fileId) {
  await assertCustomerView(scope);
  const db = { get: one, all: q };
  const r = await one('SELECT * FROM crm_field_files WHERE id=? AND workspace_id=? AND project_id=?', [idOf(fileId, 'File'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'File not found');
  await accessRecord(db, scope, r.object_type, Number(r.record_id));
  const held = await one('SELECT v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id WHERE v.field_id=? AND v.record_id=? AND v.workspace_id=? AND v.project_id=? AND f.archived_at IS NULL', [r.field_id, r.record_id, scope.workspaceId, scope.projectId]);
  if (!held || !String(held.value_text).startsWith(`${r.id}|`)) fail(404, 'File not found');
  const buffer = await files.readLocal(r.storage_key);
  if (!buffer) fail(404, 'The stored file is missing');
  return { buffer, filename: r.filename, mime: r.mime, image: IMAGE_MIME.has(r.mime) };
}
// The headers every download carries (the route sets them; a test pins them).
export function downloadHeaders(file, { inline = false } = {}) {
  const asImage = inline && file.image;
  return {
    'Content-Type': file.mime,
    'Content-Disposition': `${asImage ? 'inline' : 'attachment'}; filename="${String(file.filename).replace(/[^\x20-\x7e]|["\\]/g, '_')}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'private, no-store',
  };
}
