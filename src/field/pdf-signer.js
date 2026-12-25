// src/field/pdf-signer.js - PDF Signer (Roofr L6: RX-w3-42, 43, 44; migration 502).
// A signing template is a PDF already in Documents plus a list of fields placed at PDF coordinates (points from the
// page's bottom-left): signature, initials, date signed, checkbox, and merge (a job field such as the customer name or
// the job address). "Use on a job" copies the PDF to the job's documents with the merge fields printed, and keeps the
// signer fields as that document's layout. The existing signing flow (Request signature / Sign as me, doc-signing.js)
// then signs it; once signed, a signed copy is stamped with the signature image, the initials, the date and the ticks.
// Nothing is emailed or texted from here.
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { q, one } from '../db.js';
import { embedPngSafe, SMALL_PNG_PIXELS } from '../util/png-guard.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { writeLog, businessDay } from './store.js';
import * as docs from './documents.js';
import * as files from './files.js';
import * as team from './team.js';

export const FIELD_TYPES = ['signature', 'initials', 'date_signed', 'checkbox', 'merge'];
export const SIGNER_TYPES = new Set(['signature', 'initials', 'date_signed', 'checkbox']);
export const MAX_FIELDS = 60;
const MAX_COORD = 5000;
const MERGE_KEYS = new Set(docs.MERGE_FIELDS.map(([k]) => k));
const DEFAULT_SIZE = { signature: [180, 40], initials: [60, 24], date_signed: [110, 16], checkbox: [14, 14], merge: [220, 14] };

// Pure. One field per line: "<type> <page> <x> <y> [w h] [key or label]". merge needs a job field key; the rest take an
// optional label. Also accepts a JSON array of { type, page, x, y, w, h, key, label }.
export function parseFields(text, { pages = Infinity } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) fail(400, 'Add at least one field');
  let list;
  if (raw.startsWith('[')) {
    try { list = JSON.parse(raw); } catch { fail(400, 'The fields list is not valid JSON'); }
    if (!Array.isArray(list)) fail(400, 'The fields list must be a list');
  } else {
    list = raw.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')).map((line, i) => {
      const parts = line.split(/\s+/);
      const [type, page, x, y] = parts;
      let rest = parts.slice(4);
      let w; let h;
      if (rest.length >= 2 && /^\d+(\.\d+)?$/.test(rest[0]) && /^\d+(\.\d+)?$/.test(rest[1])) { [w, h] = rest; rest = rest.slice(2); }
      const tail = rest.join(' ');
      return { type, page, x, y, w, h, ...(type === 'merge' ? { key: tail } : { label: tail }), line: i + 1 };
    });
  }
  if (list.length > MAX_FIELDS) fail(400, `At most ${MAX_FIELDS} fields`);
  const num = (v, label, where, { min = 0, max = MAX_COORD } = {}) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) fail(400, `${where}: ${label} must be a number from ${min} to ${max}`);
    return Math.round(n * 100) / 100;
  };
  const out = list.map((f, i) => {
    const where = `Field ${f.line ?? i + 1}`;
    const type = String(f.type || '').toLowerCase();
    if (!FIELD_TYPES.includes(type)) fail(400, `${where}: type must be one of ${FIELD_TYPES.join(', ')}`);
    const page = num(f.page, 'page', where, { min: 1, max: 500 });
    if (!Number.isInteger(page)) fail(400, `${where}: page must be a whole number`);
    if (page > pages) fail(400, `${where}: the PDF has ${pages} page${pages === 1 ? '' : 's'}`);
    const [dw, dh] = DEFAULT_SIZE[type];
    const field = { type, page, x: num(f.x, 'x', where), y: num(f.y, 'y', where), w: f.w == null || f.w === '' ? dw : num(f.w, 'width', where, { min: 4 }), h: f.h == null || f.h === '' ? dh : num(f.h, 'height', where, { min: 4 }) };
    if (type === 'merge') {
      const key = String(f.key || '').trim();
      if (!MERGE_KEYS.has(key)) fail(400, `${where}: a merge field needs a job field: ${[...MERGE_KEYS].join(', ')}`);
      field.key = key;
    } else {
      const label = String(f.label || '').trim().slice(0, 60);
      if (label) field.label = label;
    }
    return field;
  });
  if (!out.some(f => SIGNER_TYPES.has(f.type))) fail(400, 'Add at least one signer field (signature, initials, date signed or checkbox)');
  return out;
}
// Pure: the fields as the one-per-line text the form shows.
export const fieldsText = fields => (fields || []).map(f => [f.type, f.page, f.x, f.y, f.w, f.h, f.type === 'merge' ? f.key : (f.label || '')].join(' ').trim()).join('\n');
// Pure: "Ada B. Lovelace" -> "ABL".
export const initialsOf = name => String(name || '').split(/\s+/).filter(Boolean).map(w => w[0].toUpperCase()).join('').slice(0, 4);
// Pure: the font size that fits a line of text in a box height.
const sizeFor = h => Math.max(6, Math.min(14, h * 0.75));

const parse = v => { if (Array.isArray(v)) return v; try { return JSON.parse(v || '[]'); } catch { return []; } };
const shape = r => ({ id: Number(r.id), name: r.name, source_document_id: Number(r.source_document_id), page_count: Number(r.page_count), fields: parse(r.fields), archived: !!r.archived_at, created_at: r.created_at });

async function pdfDoc(scope, documentId) {
  const d = await one('SELECT * FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(documentId, 'Document'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  if (d.job_id != null) await team.requireJobAccess(scope, d.job_id, 'Document not found'); // assigned-only roles
  if (!docs.canRead({ role: scope.role }, d)) fail(404, 'Document not found'); // owner-only PDFs are not a template source for others
  if (d.mime !== 'application/pdf') fail(400, 'Pick a PDF document');
  const bytes = await docs.documentBytes(d);
  if (!bytes) fail(409, 'The PDF file could not be read');
  let pdf;
  try { pdf = await PDFDocument.load(bytes, { ignoreEncryption: false }); } catch { fail(400, 'That PDF could not be opened (damaged or password protected)'); }
  return { d, bytes, pdf };
}

export async function listSignTemplates(scope, { archived = false } = {}) {
  return (await q(`SELECT * FROM field_pdf_sign_templates WHERE workspace_id=? AND project_id=? AND archived_at ${archived ? 'IS NOT NULL' : 'IS NULL'} ORDER BY name, id LIMIT 200`, [scope.workspaceId, scope.projectId])).map(shape);
}
export async function readSignTemplate(scope, id) {
  const r = await one('SELECT * FROM field_pdf_sign_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Signing template not found');
  return shape(r);
}
// Create (or update with template_id): a name, a PDF in Documents, and the fields.
export async function saveSignTemplate(scope, input = {}) {
  const name = str(input.name, { min: 1, max: 120, label: 'Template name' });
  const existing = input.template_id ? await readSignTemplate(scope, input.template_id) : null;
  const { d, pdf } = await pdfDoc(scope, input.document_id ?? existing?.source_document_id);
  const pages = pdf.getPageCount();
  const fields = parseFields(input.fields, { pages });
  if (existing) {
    await q('UPDATE field_pdf_sign_templates SET name=?, source_document_id=?, page_count=?, fields=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [name, d.id, pages, JSON.stringify(fields), existing.id, scope.workspaceId, scope.projectId]);
    return { id: existing.id, name, fields: fields.length, page_count: pages };
  }
  const r = await q('INSERT INTO field_pdf_sign_templates (workspace_id, project_id, name, source_document_id, page_count, fields, created_by) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, d.id, pages, JSON.stringify(fields), scope.userId ?? null]);
  return { id: Number(r.insertId), name, fields: fields.length, page_count: pages };
}
export async function archiveSignTemplate(scope, { template_id, restore = false } = {}) {
  const t = await readSignTemplate(scope, template_id);
  await q(`UPDATE field_pdf_sign_templates SET archived_at=${restore ? 'NULL' : 'NOW(3)'} WHERE id=? AND workspace_id=? AND project_id=?`, [t.id, scope.workspaceId, scope.projectId]);
  return { id: t.id, archived: !restore };
}

// Prints text into a box: one line, cut to fit the width.
function drawText(page, font, text, f) {
  const size = sizeFor(f.h);
  let s = String(text ?? '').replace(/[\r\n\t]+/g, ' ');
  try { font.widthOfTextAtSize(s, size); } catch { s = s.replace(/[^\x20-\x7e]/g, '?'); } // the standard fonts carry WinAnsi only
  while (s && font.widthOfTextAtSize(s, size) > f.w) s = s.slice(0, -1);
  if (s) page.drawText(s, { x: f.x + 1, y: f.y + Math.max(1, (f.h - size) / 2), size, font, color: rgb(0.05, 0.05, 0.1) });
}

// RX-w3-44: the template's PDF copied onto a job with the job fields printed. Returns the new document.
export async function useOnJob(scope, input = {}) {
  const t = await readSignTemplate(scope, input.template_id);
  if (t.archived) fail(409, 'This signing template is archived');
  const { pdf } = await pdfDoc(scope, t.source_document_id);
  if (pdf.getPageCount() < Math.max(...t.fields.map(f => f.page))) fail(409, 'The PDF behind this template has fewer pages now. Edit the template.');
  return tx(async db => {
    const job = await docs.jobOrNull(db, scope, idOf(input.job_id, 'Job'));
    const project = await db.get('SELECT id, name, domain FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
    const data = docs.mergeData({ job, project });
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const pages = pdf.getPages();
    for (const f of t.fields.filter(x => x.type === 'merge')) drawText(pages[f.page - 1], font, data[f.key] ?? '', f);
    const bytes = Buffer.from(await pdf.save());
    const stem = files.safeName(`${t.name} - ${job.job_code} - ${businessDay().date}`).replace(/\.[A-Za-z0-9]{1,5}$/, '');
    const doc = await docs.insertDocument(db, scope, job, { filename: `${stem}.pdf`, mimetype: 'application/pdf', buffer: bytes }, { folder: null, access: 'team', source: 'app' });
    const signerFields = t.fields.filter(f => SIGNER_TYPES.has(f.type));
    await db.run('INSERT INTO field_pdf_sign_layouts (document_id, workspace_id, project_id, template_id, fields) VALUES (?,?,?,?,?)', [doc.id, scope.workspaceId, scope.projectId, t.id, JSON.stringify(signerFields)]);
    await writeLog(db, scope, job.id, 'document', `PDF Signer: "${doc.name}" prepared from template "${t.name}" (${signerFields.length} signer field${signerFields.length === 1 ? '' : 's'})`, { source: 'app' });
    return { id: Number(doc.id), document_id: Number(doc.id), job_id: Number(job.id), name: doc.name, signer_fields: signerFields.length };
  });
}

export async function layoutOf(db, scope, documentId) {
  const r = await db.get('SELECT * FROM field_pdf_sign_layouts WHERE document_id=? AND workspace_id=? AND project_id=?', [Number(documentId), scope.workspaceId, scope.projectId]);
  return r ? { ...r, fields: parse(r.fields) } : null;
}
// Pure-ish: the signed PDF bytes. png is the signature PNG buffer.
export async function stampSigned(bytes, fields, { png, typedName, date, checked = true }) {
  const pdf = await PDFDocument.load(bytes);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const script = await pdf.embedFont(StandardFonts.TimesRomanItalic);
  const img = png ? await embedPngSafe(pdf, png, { maxPixels: SMALL_PNG_PIXELS }) : null; // bomb gate, as contracts.js
  const pages = pdf.getPages();
  for (const f of fields) {
    const page = pages[f.page - 1]; if (!page) continue;
    if (f.type === 'signature') {
      if (img) { const s = Math.min(f.w / img.width, f.h / img.height); page.drawImage(img, { x: f.x, y: f.y, width: img.width * s, height: img.height * s }); }
      else drawText(page, script, typedName, f);
    } else if (f.type === 'initials') drawText(page, script, initialsOf(typedName), f);
    else if (f.type === 'date_signed') drawText(page, font, date, f);
    else if (f.type === 'checkbox' && checked) drawText(page, font, 'X', { ...f, x: f.x + f.w * 0.15 });
  }
  return Buffer.from(await pdf.save());
}
// Called inside the signing transaction (doc-signing.js). A document with a layout gets a signed copy beside it.
export async function afterSigned(db, scope, d, { png, typedName }) {
  try { // fail open: a stamping problem must never stop a customer's signature from being saved
    const layout = await layoutOf(db, scope, d.id);
    if (!layout || layout.signed_document_id) return null;
    const bytes = await docs.documentBytes(d);
    if (!bytes) return null;
    const signed = await stampSigned(bytes, layout.fields, { png, typedName, date: businessDay().date });
    const job = d.job_id == null ? null : await db.get('SELECT * FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [d.job_id, scope.workspaceId, scope.projectId]);
    const name = String(d.name).replace(/\.pdf$/i, '');
    const copy = await docs.insertDocument(db, scope, job, { filename: `${name} (signed).pdf`, mimetype: 'application/pdf', buffer: signed }, { folder: null, access: d.access || 'team', source: 'app' });
    await db.run('UPDATE field_pdf_sign_layouts SET signed_document_id=? WHERE document_id=? AND workspace_id=? AND project_id=?', [copy.id, d.id, scope.workspaceId, scope.projectId]);
    return Number(copy.id);
  } catch (e) { console.error('pdf-signer: signed copy not stamped', e?.message); return null; }
}
