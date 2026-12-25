// Plan access for AI apps, under /api/v1/field (registered inside v1Routes, so key auth, scopes and the per-key rate limit apply):
//   POST /api/v1/field/jobs/:id/documents        multipart PDF upload; open_plan=true also opens the takeoff
//   POST /api/v1/field/jobs/:id/upload-link      a 30 minute link another client can POST a PDF to (public routes: src/routes/plan-upload-link.js)
//   GET  /api/v1/field/plan/pages/:id/image      a sheet (or a crop of it) as a JPEG, so the AI can look at it
// Rows are found by id + workspace_id; a foreign id answers 404, never 403 and never the row. A 5xx never repeats the error text.
import fs from 'node:fs';
import { one } from '../db.js';
import * as team from '../field/team.js';
import { jsonOf } from '../field/measure.js';
import { pageFile } from '../field/plan.js';
import * as documents from '../field/documents.js';
import { hasApp, APP_LABELS } from '../entitlements.js';
import { addPlanPdf } from '../field/plan-intake.js';
import { mintUploadToken, uploadUrlFor, UPLOAD_LINK_TTL_MS } from '../field/plan-upload-link.js';
import { cutSheet, parseRegion, parseMaxEdge, SheetImageError } from '../field/plan-sheet-image.js';

const positive = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };
const truthy = (v) => v === true || ['1', 'true', 'yes', 'on'].includes(String(v ?? '').toLowerCase());
const BY_STATUS = { 400: 'bad_request', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'too_large', 415: 'unsupported_media_type' };
export const SHEET_META_HEADER = 'x-plan-sheet';

export function fieldPlanAccessRoutes(app, { sendError }) {
  // CrmError (store.js fail) and SheetImageError carry a user-facing message and a status; anything else is a crash and gets a fixed sentence.
  const fail = (req, reply, e, what) => {
    const status = Number(e?.statusCode);
    if ((e?.crm || e instanceof SheetImageError) && status >= 400 && status < 500) return sendError(reply, status, e.code && /^[a-z][a-z0-9_]*$/.test(e.code) ? e.code : BY_STATUS[status] || 'bad_request', e.message);
    req.log.error({ err: e }, `${what} failed`);
    return sendError(reply, 500, 'internal_error', `${what} failed. Try again.`);
  };
  const fieldOn = async (req, reply) => {
    if (await hasApp(req.auth, 'field')) return true;
    sendError(reply, 403, 'app_not_enabled', `${APP_LABELS.field} is not enabled for this workspace. Settings › Apps lists what is on.`);
    return false;
  };
  // The job of this workspace the caller may see: { job, scope } or null (404 sent).
  const jobGate = async (req, reply) => {
    const id = positive(req.params.id);
    const job = id ? await one('SELECT id, project_id, job_code, archived_at FROM field_jobs WHERE id=? AND workspace_id=?', [id, req.auth.workspace.id]) : null;
    const scope = job ? { workspaceId: req.auth.workspace.id, projectId: job.project_id, userId: req.auth.user.id, role: req.auth.user.role } : null;
    if (!job || !(await team.canSeeJob(scope, job.id))) { sendError(reply, 404, 'not_found', 'No such job in this workspace.'); return null; }
    return { job, scope };
  };

  app.post('/api/v1/field/jobs/:id/documents', async (req, reply) => {
    if (!(await fieldOn(req, reply))) return reply;
    const g = await jobGate(req, reply);
    if (!g) return reply;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const part = Array.isArray(b.file) ? null : b.file;
    if (!part) return sendError(reply, 400, 'bad_request', 'Send the PDF as a multipart/form-data file field named "file" (curl -F file=@plan.pdf;type=application/pdf).');
    try {
      const out = await addPlanPdf(g.scope, { job_id: g.job.id, part, open_plan: truthy(b.open_plan ?? req.query?.open_plan) });
      return reply.code(out.deduped ? 200 : 201).send(out);
    } catch (e) { return fail(req, reply, e, 'The plan upload'); }
  });

  app.post('/api/v1/field/jobs/:id/upload-link', async (req, reply) => {
    if (!(await fieldOn(req, reply))) return reply;
    const g = await jobGate(req, reply);
    if (!g) return reply;
    if (!(await team.can(g.scope, 'jobs.edit')) || !(await team.can(g.scope, 'documents.edit'))) return sendError(reply, 403, 'forbidden', team.denied('jobs.edit', 'Adding a plan to a job').message);
    if (g.job.archived_at) return sendError(reply, 409, 'conflict', 'This job is archived.');
    const minted = mintUploadToken({ workspaceId: req.auth.workspace.id, projectId: g.job.project_id, jobId: g.job.id, userId: req.auth.user.id, sessionVersion: req.auth.user.session_version, keyId: req.auth.apiKey?.id ?? null });
    const upload_url = uploadUrlFor(minted.token);
    return reply.header('Cache-Control', 'private, no-store').send({
      job_id: Number(g.job.id), job_code: g.job.job_code || null, upload_url, expires_at: minted.expires_at, expires_in_seconds: Math.round(UPLOAD_LINK_TTL_MS / 1000),
      post: `curl -F "file=@plan.pdf;type=application/pdf" "${upload_url}"`,
      note: 'POST a PDF to upload_url (multipart field "file"), or give the person the link: opening it in a browser shows a one-file form. Either way the plan is opened and the answer carries measure_id. Poll field_plan with that measure until every page is ready, then read sheets with field_plan_sheet.',
    });
  });

  app.get('/api/v1/field/plan/pages/:id/image', async (req, reply) => {
    if (!(await fieldOn(req, reply))) return reply;
    const id = positive(req.params.id);
    const page = id ? await one('SELECT p.*, m.job_id AS m_job_id FROM field_plan_pages p JOIN field_measures m ON m.id=p.measure_id WHERE p.id=? AND p.workspace_id=?', [id, req.auth.workspace.id]) : null;
    const scope = page ? { workspaceId: page.workspace_id, projectId: page.project_id, userId: req.auth.user.id, role: req.auth.user.role } : null;
    if (!page || !(await team.canSeeJob(scope, page.m_job_id))) return sendError(reply, 404, 'not_found', 'No such sheet in this workspace.');
    if (!(await team.can(scope, 'jobs.view'))) return sendError(reply, 403, 'forbidden', team.denied('jobs.view', 'Plan takeoff').message);
    // Who may read the sheet comes first, so the answers below (failed, not ready) are never given about a sheet this login cannot see.
    const doc = await one('SELECT id, access FROM field_documents WHERE id=? AND workspace_id=? AND project_id=?', [page.document_id, page.workspace_id, page.project_id]);
    if (!doc || !documents.canRead({ role: scope.role }, doc)) return sendError(reply, 404, 'not_found', 'No such sheet in this workspace.');
    if (page.status === 'failed') return sendError(reply, 409, 'page_failed', 'This sheet failed to render, so it has no image and will not get one by waiting. Do not keep polling: ask the person to press Try the failed sheets again on the plan page in RankHub, then check field_plan again.');
    try {
      const q = req.query || {};
      const region = parseRegion(q.region);
      const maxEdge = parseMaxEdge(q.max_edge);
      const f = await pageFile(scope, { page_id: page.id, kind: 'raster' });
      const cropBox = jsonOf(page.crop_box, null);
      const pxPerPt = Number(page.raster_px_per_pt);
      if (!f || !Array.isArray(cropBox) || cropBox.length !== 4 || !(pxPerPt > 0)) {
        const state = page.status === 'ready' ? 'its image is missing' : `its status is ${page.status}`;
        return sendError(reply, 404, 'not_ready', `This sheet has no image yet (${state}). Poll field_plan until the page status is ready.`);
      }
      const geom = { crop_box: cropBox.map(Number), rotation: Number(page.rotation || 0), raster_px_per_pt: pxPerPt };
      const cut = await cutSheet(await fs.promises.readFile(f.abs), geom, { region, maxEdge });
      const count = Number((await one('SELECT COUNT(*) AS n FROM field_plan_pages WHERE measure_id=? AND workspace_id=?', [page.measure_id, page.workspace_id])).n);
      const scale = jsonOf(page.scale, null);
      const printed = (jsonOf(page.pdf_viewports, []) || []).map((v) => v?.ratio_text).filter(Boolean).slice(0, 3);
      const meta = {
        page_id: Number(page.id), page_no: Number(page.page_no), page_count: count, measure_id: Number(page.measure_id), job_id: Number(page.m_job_id),
        image_px: [cut.width, cut.height], region_pt: cut.region_pt, sheet_size_pt: cut.sheet_size_pt,
        rotation: geom.rotation, raster_px_per_pt: pxPerPt, max_edge: maxEdge, scale: scale?.ratio_text || null, pdf_scales: printed,
      };
      return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'private, no-store').header(SHEET_META_HEADER, encodeURIComponent(JSON.stringify(meta))).send(cut.jpeg);
    } catch (e) { return fail(req, reply, e, 'The sheet image'); }
  });
}

