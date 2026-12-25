// src/crm/deal-extras-w13.js — W1.3 a deal's extra contacts (D-A1-077) and attached files (D-A1-076).
// The first contact stays crm_opportunities.contact_id; the others are rows in crm_opportunity_contacts (up to 10, same project).
// Files are stored once by content in FILE_STORAGE_DIR (src/field/files.js) and listed in crm_opportunity_files (up to 20 per deal).
// A deal an assigned-only login may not see, or one in a pipeline it has no access to, is a 404 here as everywhere. Every query carries
// workspace and project.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity, dealVisibilitySql, touchDeal } from './store.js';
import * as files from '../field/files.js';

export const EXTRA_CONTACT_MAX = 10;
export const DEAL_FILE_MAX = 20;

async function dealOf(scope, id) {
  const vis = await dealVisibilitySql(scope, 'o');
  const d = await one(`SELECT o.id, o.title, o.contact_id FROM crm_opportunities o WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [idOf(id, 'Deal'), scope.workspaceId, scope.projectId, ...vis.args]);
  if (!d) fail(404, 'Deal not found');
  return d;
}

// ---------- extra contacts ----------
export async function listDealContacts(scope, dealId) {
  const d = await dealOf(scope, dealId);
  const rows = await q(`SELECT c.id, c.name, c.email, c.phone, oc.role FROM crm_opportunity_contacts oc JOIN crm_contacts c ON c.id=oc.contact_id AND c.workspace_id=oc.workspace_id
    WHERE oc.workspace_id=? AND oc.project_id=? AND oc.opportunity_id=? AND c.deleted_at IS NULL ORDER BY oc.created_at, c.id`, [scope.workspaceId, scope.projectId, d.id]);
  return rows.map(r => ({ id: Number(r.id), name: r.name, email: r.email || '', phone: r.phone || '', role: r.role || '' }));
}
export async function addDealContact(scope, input) {
  const d = await dealOf(scope, input.opportunity_id);
  const role = String(input.role ?? '').trim().slice(0, 40);
  return tx(async db => {
    const c = await db.get('SELECT id, name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    if (Number(c.id) === Number(d.contact_id)) fail(409, 'That is already the main contact of this opportunity');
    if (await db.get('SELECT 1 AS x FROM crm_opportunity_contacts WHERE opportunity_id=? AND contact_id=? AND workspace_id=?', [d.id, c.id, scope.workspaceId])) fail(409, 'That contact is already on this opportunity');
    if (Number((await db.get('SELECT COUNT(*) AS n FROM crm_opportunity_contacts WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId])).n) >= EXTRA_CONTACT_MAX) fail(409, `An opportunity takes up to ${EXTRA_CONTACT_MAX} more contacts`);
    await db.run('INSERT INTO crm_opportunity_contacts (opportunity_id, contact_id, workspace_id, project_id, role) VALUES (?,?,?,?,?)', [d.id, c.id, scope.workspaceId, scope.projectId, role]);
    await touchDeal(db, d.id);
    await activity(db, scope, 'opportunity.contact_added', d.id, `${d.title}: ${c.name}`);
    return { opportunity_id: d.id, contact_id: Number(c.id) };
  });
}
export async function removeDealContact(scope, input) {
  const d = await dealOf(scope, input.opportunity_id);
  return tx(async db => {
    const r = await db.run('DELETE FROM crm_opportunity_contacts WHERE opportunity_id=? AND contact_id=? AND workspace_id=? AND project_id=?', [d.id, idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'That contact is not on this opportunity');
    await activity(db, scope, 'opportunity.contact_removed', d.id, d.title);
    return { removed: true };
  });
}

// ---------- files ----------
const fileRow = (r) => ({ id: Number(r.id), filename: r.filename, mime: r.mime, bytes: Number(r.bytes), created_at: r.created_at });
export async function listDealFiles(scope, dealId) {
  const d = await dealOf(scope, dealId);
  return (await q('SELECT id, filename, mime, bytes, created_at FROM crm_opportunity_files WHERE workspace_id=? AND project_id=? AND opportunity_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId, d.id])).map(fileRow);
}
// input.file: a multipart upload ({ upload, filename, mimetype, buffer }) from the page; or filename + content_base64 from the API.
export async function addDealFile(scope, input) {
  const d = await dealOf(scope, input.opportunity_id);
  let name; let mimetype; let buffer;
  const up = [].concat(input.file ?? []).find(files.isUpload);
  if (up) { name = up.filename; mimetype = up.mimetype; buffer = up.buffer; }
  else if (input.content_base64) {
    name = input.filename; buffer = Buffer.from(String(input.content_base64), 'base64');
    if (!buffer.length) fail(400, 'The file is empty');
  } else fail(400, 'Choose a file to attach');
  const { ext, mime } = files.typeOf(name, mimetype);
  const safe = files.safeName(name, `file.${ext}`);
  if (Number((await one('SELECT COUNT(*) AS n FROM crm_opportunity_files WHERE opportunity_id=? AND workspace_id=?', [d.id, scope.workspaceId])).n) >= DEAL_FILE_MAX) fail(409, `An opportunity takes up to ${DEAL_FILE_MAX} files`);
  const put = await files.putBytes(scope, buffer);
  return tx(async db => {
    const r = await db.run('INSERT INTO crm_opportunity_files (workspace_id, project_id, opportunity_id, filename, mime, bytes, sha256, storage_key, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, d.id, safe, mime, put.size_bytes, put.sha256, put.storage_key, scope.userId ?? null]);
    await touchDeal(db, d.id);
    await activity(db, scope, 'opportunity.file_added', d.id, `${d.title}: ${safe}`);
    return { id: Number(r.insertId), filename: safe, bytes: put.size_bytes };
  });
}
export async function deleteDealFile(scope, input) {
  const d = await dealOf(scope, input.opportunity_id);
  return tx(async db => {
    const f = await db.get('SELECT id, filename FROM crm_opportunity_files WHERE id=? AND opportunity_id=? AND workspace_id=? AND project_id=?', [idOf(input.file_id, 'File'), d.id, scope.workspaceId, scope.projectId]);
    if (!f) fail(404, 'File not found');
    await db.run('DELETE FROM crm_opportunity_files WHERE id=? AND workspace_id=?', [f.id, scope.workspaceId]);
    await activity(db, scope, 'opportunity.file_removed', d.id, `${d.title}: ${f.filename}`);
    return { deleted: true };
  });
}
// For the download route: the file's bytes, name and type, or 404 (also for a deal the login may not see).
export async function readDealFile(scope, fileId) {
  const f = await one('SELECT id, opportunity_id, filename, mime, storage_key FROM crm_opportunity_files WHERE id=? AND workspace_id=? AND project_id=?', [idOf(fileId, 'File'), scope.workspaceId, scope.projectId]);
  if (!f) fail(404, 'File not found');
  await dealOf(scope, f.opportunity_id);
  const buffer = await files.readLocal(f.storage_key);
  if (!buffer) fail(404, 'The stored file is missing');
  return { buffer, filename: f.filename, mime: f.mime };
}
