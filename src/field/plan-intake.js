// src/field/plan-intake.js - one PDF into a job, optionally opened as a plan takeoff. The REST upload
// (POST /api/v1/field/jobs/:id/documents) and the plan upload link both call addPlanPdf, so the two paths check the same things:
// PDF content type, %PDF magic bytes, the size limit, documents.edit and jobs.edit, and the job rules of uploadDocument/openPlan.
// Opening runs the same function as the plan-open button (openAndQueue), so the sheets are queued for rasterising either way.
import * as documents from './documents.js';
import * as files from './files.js';
import * as team from './team.js';
import { openAndQueue } from '../tools/field-plan.js';
import { fail } from '../crm/store.js';
import { one } from '../db.js';
import { MAX_PLAN_PAGES } from './plan.js';
import { readPdfPages } from './plan-pdf.js';

const typeOnly = (t) => String(t || '').split(';')[0].trim().toLowerCase();

// Throws CrmError (400 / 413 / 415) unless the part is a PDF: declared type application/pdf, a .pdf name, bytes start with %PDF-.
export function requirePdf(part) {
  if (!files.isUpload(part)) fail(400, 'Send the PDF as a multipart file field named "file".');
  if (typeOnly(part.mimetype) !== 'application/pdf') fail(415, 'Only a PDF is accepted (content type application/pdf).');
  if (files.extOf(part.filename) !== 'pdf') fail(415, 'Only a PDF is accepted (the file name must end in .pdf).');
  if (!part.buffer.length) fail(400, 'The file is empty.');
  if (part.buffer.length > files.maxBytes()) fail(413, `The file is larger than ${files.maxBytes() / 1048576} MB.`);
  if (part.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') fail(415, 'Only a PDF is accepted (the file does not start with %PDF-).');
  return part;
}

// scope = { workspaceId, projectId, userId, role }. -> { document_id, deduped, job_id, name, measure_id?, created?, pages?, queued?, raster_job? }
export async function addPlanPdf(scope, { job_id, part, open_plan = false }) {
  requirePdf(part);
  if (!(await team.can(scope, 'documents.edit'))) fail(403, team.denied('documents.edit', 'Uploading documents').message);
  if (!(await team.can(scope, 'jobs.edit'))) fail(403, team.denied('jobs.edit', 'Adding a plan to a job').message);
  // The same bytes already on this job (and visible to this user) are not stored twice: the existing document is reused, so a
  // second upload of one plan opens the same takeoff instead of a duplicate.
  const sha = files.sha256(part.buffer);
  const same = await one('SELECT id, name, access FROM field_documents WHERE workspace_id=? AND project_id=? AND job_id=? AND sha256=? AND archived_at IS NULL ORDER BY id', [scope.workspaceId, scope.projectId, job_id, sha]);
  let out, pages;
  if (same && documents.canRead({ role: scope.role }, same)) out = { document_id: Number(same.id), deduped: true, job_id: Number(job_id), name: same.name };
  else {
    // A new file that is going to be opened as a plan must open before it is stored: an unreadable PDF or one over the page cap
    // would otherwise leave a document row, its bytes and a Drive mirror job behind with a 400/413 answer (same checks as openPlan).
    if (open_plan) {
      try { pages = await readPdfPages(part.buffer); } catch { fail(400, 'This PDF could not be read'); }
      if (!pages.length) fail(400, 'This PDF has no pages');
      if (pages.length > MAX_PLAN_PAGES) fail(413, `This PDF has ${pages.length} pages. A plan takeoff opens at most ${MAX_PLAN_PAGES}; split the file and open the sheets you need.`);
    }
    const up = await documents.uploadDocument(scope, { job_id, access: 'team', file: part });
    out = { document_id: Number(up.ids[0]), deduped: false, job_id: Number(up.job_id), name: up.documents[0].name };
  }
  if (!open_plan) return out;
  const o = await openAndQueue(scope, { job_id: out.job_id, document_id: out.document_id, pages }); // pages: parsed above for a new file, so openPlan does not parse it again
  return { ...out, measure_id: o.measure_id, created: o.created, pages: o.pages, queued: o.queued, raster_job: o.raster_job };
}
