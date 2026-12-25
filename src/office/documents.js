// src/office/documents.js — Office v1 (2026-12-18): the document library + templates store.
// One store, two surfaces: the Classic tool pages (src/tools/office.js, /office/documents) and the
// ROS native pages (src/ros/office-routes.js, /ros/office) both call only this file, so the two
// shells cannot drift. A document body is the safe rich/markdown subset of the proposal text pages
// (src/field/rich-text.js): stored as plain text, parsed and rebuilt on every render — never raw
// HTML. The content cap is the renderer's own RICH_MAX, so what saves is exactly what renders.
// Templates are documents with is_template = 1; starting from a template copies its body and keeps
// the link in template_id. Deletes are soft (archived_at), like field_documents. Every query is
// scoped by workspace_id + project_id; a job/contact link must belong to the same project.
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { RICH_MAX } from '../field/rich-text.js';

export const CONTENT_MAX = RICH_MAX;
export const STATUSES = ['draft'];
export const TITLE_MAX = 191;

const COLS = 'id, workspace_id, project_id, title, content, is_template, template_id, job_id, contact_id, status, created_by, updated_by, created_at, updated_at, archived_at';
const dt = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') : '');

export function documentRow(r) {
  if (!r) return null;
  return {
    ...r,
    is_template: !!r.is_template,
    created_label: dt(r.created_at),
    updated_label: dt(r.updated_at),
    job_label: r.job_id ? [r.job_code, r.job_customer].filter(Boolean).join(' · ') : '',
    contact_label: r.contact_name || '',
  };
}

// ---------- pure builders / validators (unit-tested without a database) ----------

// Validate and normalize a document write. Throws a plain Error; callers turn it into fail(400).
export function buildDocumentRow(input = {}) {
  const title = input.title == null || String(input.title).trim() === '' ? 'Untitled document' : String(input.title).trim();
  if (title.length > TITLE_MAX) throw new Error(`Title is too long (max ${TITLE_MAX})`);
  const content = input.content == null ? '' : String(input.content);
  if (content.length > CONTENT_MAX) throw new Error(`Document is too long (max ${CONTENT_MAX} characters)`);
  const optId = (v, label) => {
    if (v == null || v === '' || v === 0 || v === '0') return null;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} is invalid`);
    return n;
  };
  return {
    title,
    content,
    job_id: optId(input.job_id, 'Job'),
    contact_id: optId(input.contact_id, 'Contact'),
  };
}

export function escapeLike(s) {
  return String(s || '').replace(/[\\%_]/g, (c) => `\\${c}`);
}

// ---------- reads ----------

// The job label follows the app-wide convention (src/field/store.js): a job's customer name is
// its linked contact's name (field_jobs.contact_id -> crm_contacts.name) — there is no
// customer_name column on field_jobs.
const READ_SQL = (where) => `SELECT d.${COLS.split(', ').join(', d.')}, j.job_code AS job_code, jc.name AS job_customer, c.name AS contact_name
       FROM office_documents d
       LEFT JOIN field_jobs j ON j.id = d.job_id AND j.workspace_id = d.workspace_id AND j.project_id = d.project_id
       LEFT JOIN crm_contacts jc ON jc.id = j.contact_id AND jc.workspace_id = d.workspace_id AND jc.project_id = d.project_id
       LEFT JOIN crm_contacts c ON c.id = d.contact_id AND c.workspace_id = d.workspace_id AND c.project_id = d.project_id
      WHERE ${where}`;

export async function listDocuments(scope, { search = '', templates = false } = {}) {
  const where = ['d.workspace_id = ?', 'd.project_id = ?', 'd.archived_at IS NULL', 'd.is_template = ?'];
  const args = [scope.workspaceId, scope.projectId, templates ? 1 : 0];
  const term = String(search || '').trim();
  if (term) { where.push('d.title LIKE ?'); args.push(`%${escapeLike(term)}%`); }
  const rows = await q(`${READ_SQL(where.join(' AND '))} ORDER BY d.updated_at DESC, d.id DESC LIMIT 200`, args);
  return rows.map(documentRow);
}

export async function readDocument(scope, id) {
  const docId = idOf(id, 'Document');
  const r = await one(READ_SQL('d.id = ? AND d.workspace_id = ? AND d.project_id = ? AND d.archived_at IS NULL'),
    [docId, scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Document not found');
  return documentRow(r);
}

// Jobs and contacts a document may link to — same project only, newest jobs first.
export async function listLinkOptions(scope) {
  const jobs = await q(
    `SELECT j.id, j.job_code, jc.name AS customer_name FROM field_jobs j
       LEFT JOIN crm_contacts jc ON jc.id = j.contact_id AND jc.workspace_id = j.workspace_id AND jc.project_id = j.project_id
      WHERE j.workspace_id = ? AND j.project_id = ? AND j.archived_at IS NULL ORDER BY j.id DESC LIMIT 200`,
    [scope.workspaceId, scope.projectId]);
  const contacts = await q(
    'SELECT id, name FROM crm_contacts WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL ORDER BY name ASC LIMIT 200',
    [scope.workspaceId, scope.projectId]);
  return {
    jobs: jobs.map((j) => ({ id: j.id, label: [j.job_code, j.customer_name].filter(Boolean).join(' · ') || `Job ${j.id}` })),
    contacts: contacts.map((c) => ({ id: c.id, label: c.name || `Contact ${c.id}` })),
  };
}

async function assertLinks(scope, { job_id, contact_id }) {
  if (job_id) {
    const j = await one('SELECT id FROM field_jobs WHERE id = ? AND workspace_id = ? AND project_id = ?', [job_id, scope.workspaceId, scope.projectId]);
    if (!j) fail(400, 'That job is not in this project');
  }
  if (contact_id) {
    const c = await one('SELECT id FROM crm_contacts WHERE id = ? AND workspace_id = ? AND project_id = ? AND archived_at IS NULL', [contact_id, scope.workspaceId, scope.projectId]);
    if (!c) fail(400, 'That contact is not in this project');
  }
}

// ---------- writes ----------

export async function createDocument(scope, input = {}) {
  let built;
  try { built = buildDocumentRow(input); } catch (e) { fail(400, e.message); }
  let templateId = null;
  if (input.template_id) {
    const tpl = await readDocument(scope, input.template_id);
    if (!tpl.is_template) fail(400, 'That template is not a template');
    templateId = tpl.id;
    if (input.content == null || String(input.content) === '') built.content = tpl.content || '';
    if (!input.title && tpl.title) built.title = tpl.title;
    built.job_id = null; built.contact_id = null; // a fresh document starts unlinked; link it in the editor
  }
  await assertLinks(scope, built);
  const res = await q(
    `INSERT INTO office_documents (workspace_id, project_id, title, content, is_template, template_id, job_id, contact_id, status, created_by, updated_by)
     VALUES (?, ?, ?, ?, 0, ?, ?, ?, 'draft', ?, ?)`,
    [scope.workspaceId, scope.projectId, built.title, built.content, templateId, built.job_id, built.contact_id, scope.userId ?? null, scope.userId ?? null]);
  return readDocument(scope, res.insertId);
}

export async function updateDocument(scope, id, input = {}) {
  const doc = await readDocument(scope, id);
  let built;
  try { built = buildDocumentRow({ title: input.title ?? doc.title, content: input.content ?? doc.content, job_id: input.job_id !== undefined ? input.job_id : doc.job_id, contact_id: input.contact_id !== undefined ? input.contact_id : doc.contact_id }); }
  catch (e) { fail(400, e.message); }
  await assertLinks(scope, built);
  await q('UPDATE office_documents SET title = ?, content = ?, job_id = ?, contact_id = ?, updated_by = ? WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [built.title, built.content, built.job_id, built.contact_id, scope.userId ?? null, doc.id, scope.workspaceId, scope.projectId]);
  return readDocument(scope, doc.id);
}

export async function archiveDocument(scope, id) {
  const doc = await readDocument(scope, id);
  await q('UPDATE office_documents SET archived_at = NOW(3) WHERE id = ? AND workspace_id = ? AND project_id = ?',
    [doc.id, scope.workspaceId, scope.projectId]);
  return { id: doc.id, archived: true };
}

// Save-as-template copies the document onto the template shelf (links cleared — a template is
// project-level, not tied to one job or customer). The original document is untouched.
export async function saveAsTemplate(scope, id) {
  const doc = await readDocument(scope, id);
  if (doc.is_template) fail(400, 'This is already a template');
  const res = await q(
    `INSERT INTO office_documents (workspace_id, project_id, title, content, is_template, template_id, job_id, contact_id, status, created_by, updated_by)
     VALUES (?, ?, ?, ?, 1, NULL, NULL, NULL, 'draft', ?, ?)`,
    [scope.workspaceId, scope.projectId, doc.title, doc.content || '', scope.userId ?? null, scope.userId ?? null]);
  return readDocument(scope, res.insertId);
}
