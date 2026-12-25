// src/tools/field-plan-ai.js - tool field/plan-ai: "Read a plan with AI". One page, one job: pick a job, choose a plan PDF, optionally ask a
// question, press "Upload and analyze". The PDF is stored as a job document (documents.uploadDocument), opened as a plan takeoff
// (plan.openPlan), its sheets are drawn by the raster job, and the AI analysis (src/field/plan-ai.js) is queued by that job when the sheets
// are ready. Reloading the page shows the latest analysis of the plan (?measure=<id>). The AI reports printed text only; it never measures.
// Permissions: jobs.view opens the page; the upload needs jobs.edit and documents.edit. Dollar figures need money.view (Photo AI's rule).
// GET ?format=json returns the same view model; the upload itself is a multipart POST (a browser form).
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as field from '../field/store.js';
import * as plan from '../field/plan.js';
import * as planAi from '../field/plan-ai.js';
import * as documents from '../field/documents.js';
import * as files from '../field/files.js';
import { readRow } from '../field/measure.js';
import { one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { showPrices } from '../simple/prices.js';
import { rasterize } from './field-plan.js';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role });
const NO_PROJECT = { state: 'empty', message: 'Create a project first. Jobs and their plans belong to a project (one per brand or business).' };

// Upload -> job document -> plan takeoff -> raster job -> analysis row. Everything is checked before the file is stored.
export async function uploadAndAnalyze(s, input) {
  const file = [].concat(input.file ?? []).find(files.isUpload);
  if (!file) fail(400, 'Choose a PDF file to upload.');
  if (!/\.pdf$/i.test(file.filename || '') && !/pdf/i.test(file.mimetype || '')) fail(400, 'Choose a PDF file. Other file types are not read here.');
  if (file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') fail(400, 'That file is not a readable PDF.');
  const jobId = idOf(input.job_id, 'Job');
  planAi.assertAiReady(); // before anything is stored
  const up = await documents.uploadDocument(s, { job_id: jobId, source: 'app', file });
  const o = await plan.openPlan(s, { job_id: jobId, document_id: up.ids[0] });
  const st = await plan.planStatus(s, { measure_id: o.measure_id });
  if (o.created || st.pages.some(p => p.status === 'queued')) await rasterize(s, o.measure_id);
  let a;
  try { a = await planAi.startAnalysis(s, { measure_id: o.measure_id, question: input.question }); } catch (e) { if (e.crm) e.measureId = o.measure_id; throw e; }
  return { measure_id: o.measure_id, analysis_id: a.analysis_id, sheets: a.sheets, job_id: jobId };
}

registerTool('field/plan-ai', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  const qy = ctx.req.query;
  const perms = await team.permFlags(s);
  if (!perms.jobs_view) return team.denied('jobs.view', 'Reading a plan with AI');
  const see = !!(perms.money_view && showPrices(ctx.req.auth));
  const pid = ctx.project.id;
  let error = null, statusCode = null, runningMeasure = null;
  if (ctx.req.method === 'POST') {
    const action = String(qy.action || '');
    if (!['upload-analyze', 'continue-analysis'].includes(action)) return { state: 'error', message: 'Unknown action', statusCode: 400 };
    if (!perms.jobs_edit) return team.denied('jobs.edit', 'Reading a plan with AI');
    if (action === 'upload-analyze' && !perms.documents_edit) return team.denied('documents.edit', 'Reading a plan with AI');
    try {
      if (action === 'continue-analysis') {
        const row = await readRow(s, qy.measure_id);
        const r = await planAi.startAnalysis(s, { measure_id: row.id, analysis_id: qy.analysis_id });
        return { state: 'ok', ok: true, action, ...r, flash: 'Making the summary again from the sheets already read.', redirect: `/field/plan-ai?measure=${r.measure_id}&project=${pid}` };
      }
      const r = await uploadAndAnalyze(s, qy);
      return { state: 'ok', ok: true, action, ...r, flash: 'Plan uploaded. The sheets are being prepared, then the AI reads them.', redirect: `/field/plan-ai?measure=${r.measure_id}&project=${pid}` };
    } catch (e) { if (!e.crm) throw e; error = e.message; statusCode = e.statusCode; if (e.statusCode === 409) runningMeasure = e.measureId || (action === 'continue-analysis' ? Number(qy.measure_id) || null : null); }
  }
  const jobs = (await field.listJobs(s, {})).map(j => ({ id: Number(j.id), job_code: j.job_code, customer_name: j.customer_name || '' }));
  let analysis = null, measureId = null, jobId = Number(qy.job_id || 0) || null;
  let asked = qy.measure || qy.measure_id;
  let implicit = false;
  if (!asked && !error) { // no plan named: show the latest analysis of this project
    const last = await one('SELECT measure_id FROM field_plan_analyses WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [s.workspaceId, s.projectId]);
    if (last) { asked = last.measure_id; implicit = true; }
  }
  if (asked && !error) {
    try {
      const row = await readRow(s, asked);
      measureId = Number(row.id); jobId = Number(row.job_id);
      analysis = (await planAi.readAnalysis(s, { measure_id: row.id, analysis_id: qy.analysis_id })).analysis;
      if (analysis && !see) { analysis.cost_micro = null; analysis.cost_usd = null; }
    } catch (e) { if (!e.crm) throw e; measureId = null; if (!implicit) { error = e.message; statusCode = e.statusCode; } }
  }
  const active = !!analysis && ['queued', 'running'].includes(analysis.status);
  return {
    view: 'field-plan-ai', state: 'ok', ...(statusCode ? { statusCode } : {}),
    extra: {
      pid, jobs, job_id: jobId, measure_id: measureId, analysis, active, error, running_href: runningMeasure ? `/field/plan-ai?measure=${runningMeasure}&project=${pid}` : null,
      can_edit: !!(perms.jobs_edit && perms.documents_edit), ai_ready: planAi.aiReady(), see_cost: see,
      max_mb: files.maxBytes() / 1048576,
      plan_href: measureId ? `/field/plan?measure=${measureId}&project=${pid}` : null,
    },
  };
}, { cost: 'local' });
