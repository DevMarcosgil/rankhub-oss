// src/tools/field-plan.js - tool field/plan: plan takeoff from a PDF (migration 335, src/field/plan.js). One page, `GET /field/plan?measure=<id>`
// (same convention as /field/measure?job=..&measure=..), and one action endpoint, `POST /field/plan?format=json` with
// { action, job_id, measure_id, ... } and CSRF like every tool page. Each action is one store function; every action first checks the
// measure belongs to the job_id sent (403 otherwise). Permissions: jobs.view reads (page, plan-status, plan-draft-read), jobs.edit writes.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import * as plan from '../field/plan.js';
import { readRow, jsonOf } from '../field/measure.js';
import { fail } from '../crm/store.js';
import { enqueue } from '../jobs.js';
import * as planAi from '../field/plan-ai.js';
import { showPrices } from '../simple/prices.js';
import { config } from '../config.js';
import '../jobs/plan-raster.js'; // registers job field/plan-raster in the web app and the worker (both load src/tools/index.js)
import '../jobs/plan-analyze.js'; // registers job field/plan-analyze (the AI reading of a plan's sheets)

// Injection seam: tests replace enqueue (same idea as measureDeps in src/field/measure.js).
export const planDeps = { enqueue };
export const RASTER_JOB_TYPE = 'field/plan-raster';

const scopeOf = ctx => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id, role: ctx.user.role });
const NO_PROJECT = { state: 'empty', message: 'Create a project first. Jobs and their plans belong to a project (one per brand or business).' };
const NO_MEASURE = { state: 'empty', message: "Open a plan from a job's Documents: pick a PDF there and choose Plan takeoff." };

// The measure must be a measure of the job the caller named. A missing or different job_id is a 403 and nothing is read further.
async function ownMeasure(s, b) {
  const row = await readRow(s, b.measure_id);
  if (b.job_id === undefined || b.job_id === null || b.job_id === '' || Number(row.job_id) !== Number(b.job_id)) fail(403, 'That plan does not belong to this job.');
  return row;
}
// Form posts send lists and objects as JSON text; accept both.
function jsonIn(v, label) {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return fail(400, `${label} is not valid JSON`); }
}
export async function rasterize(s, measureId) {
  const jobId = await planDeps.enqueue(RASTER_JOB_TYPE, { measure_id: measureId, workspace_id: s.workspaceId, project_id: s.projectId, key: `plan-raster:${measureId}` }, { workspaceId: s.workspaceId, dedupe: true });
  return jobId;
}

// Opens a document as a plan takeoff and queues its sheets for rasterising. The one place that does both: the plan-open button and
// the upload routes (src/field/plan-intake.js) call it, so a plan opened over the API is rasterised exactly like one opened on the page.
export async function openAndQueue(s, { job_id, document_id, pages }) {
  const o = await plan.openPlan(s, { job_id, document_id, pages });
  const st = await plan.planStatus(s, { measure_id: o.measure_id });
  const queued = o.created || st.pages.some(p => p.status === 'queued');
  const raster_job = queued ? await rasterize(s, o.measure_id) : null;
  return { ...o, queued, raster_job: raster_job ?? null };
}

const ACTIONS = {
  'plan-open': { perm: 'jobs.edit', run: async (b, s) => openAndQueue(s, { job_id: b.job_id, document_id: b.document_id }) },
  'plan-status': { perm: 'jobs.view', run: async (b, s) => { await ownMeasure(s, b); return plan.planStatus(s, { measure_id: b.measure_id }); } },
  'plan-export': { perm: 'jobs.view', run: async (b, s) => { await ownMeasure(s, b); return plan.exportPlanMarkups(s, b); } },
  'plan-scale': { perm: 'jobs.edit', run: async (b, s) => { await ownMeasure(s, b); return plan.setPageScale(s, { ...b, p1_pt: jsonIn(b.p1_pt, 'p1_pt'), p2_pt: jsonIn(b.p2_pt, 'p2_pt') }); } },
  'plan-save': { perm: 'jobs.edit', run: async (b, s) => { await ownMeasure(s, b); return plan.savePageMarkups(s, { measure_id: b.measure_id, page_id: b.page_id, revision: b.revision, markups: jsonIn(b.markups, 'Markups') }); } },
  'plan-draft': { perm: 'jobs.edit', run: async (b, s) => { await ownMeasure(s, b); return plan.savePlanDraft(s, { measure_id: b.measure_id, base_revision: b.base_revision, payload: jsonIn(b.payload, 'Draft') }); } },
  'plan-draft-read': { perm: 'jobs.view', run: async (b, s) => { await ownMeasure(s, b); return { draft: await plan.readPlanDraft(s, { measure_id: b.measure_id }) }; } },
  'plan-reraster': { perm: 'jobs.edit', run: async (b, s) => {
    await ownMeasure(s, b);
    const r = await plan.requeueFailedPages(s, { measure_id: b.measure_id });
    const raster_job = r.requeued > 0 ? await rasterize(s, Number(b.measure_id)) : null;
    return { ...r, raster_job: raster_job ?? null };
  } },
  // AI reading of the sheets (src/field/plan-ai.js). Starts one analysis; the raster job (or this call, when the sheets are already drawn)
  // queues it. 409 while one is running on the measure. The AI reports printed text only and never measures.
  'plan-analyze': { perm: 'jobs.edit', run: async (b, s) => {
    await ownMeasure(s, b);
    const r = await planAi.startAnalysis(s, { measure_id: b.measure_id, question: b.question, analysis_id: b.analysis_id, pages: b.pages === undefined ? undefined : jsonIn(b.pages, 'pages') });
    const st = await plan.planStatus(s, { measure_id: b.measure_id });
    if (st.pages.some(p => p.status === 'queued')) await rasterize(s, Number(b.measure_id)); // dedupe: no second job when one is already queued
    return r;
  } },
  'plan-analysis': { perm: 'jobs.view', run: async (b, s) => { await ownMeasure(s, b); return planAi.readAnalysis(s, { measure_id: b.measure_id, analysis_id: b.analysis_id }); } },
};
export const PLAN_READ_ACTIONS = ['plan-status', 'plan-draft-read', 'plan-analysis', 'plan-export'];
const WORDS = { 'plan-open': 'Plan opened. The sheets are being prepared.', 'plan-analyze': 'Analysis started. It reads the printed text on each sheet.', 'plan-scale': 'Scale saved.', 'plan-save': 'Saved.', 'plan-draft': 'Draft saved.', 'plan-reraster': 'Failed sheets queued again.' };

// AI dollar figures show only to a viewer with money.view under the Simple-mode price rule (same rule as Photo AI); tokens stay.
const costFor = (r, see) => (see || !r || typeof r !== 'object' || !('analysis' in r || 'analysis_id' in r) ? r : { ...r, ...(r.analysis ? { analysis: { ...r.analysis, cost_micro: null, cost_usd: null } } : {}) });
const errorVm = e => ({ state: 'error', message: e.message, statusCode: e.statusCode, ...(e.detail ? { detail: e.detail } : {}) });

registerTool('field/plan', async (ctx) => {
  if (!ctx.project) return NO_PROJECT;
  const s = scopeOf(ctx);
  const qy = ctx.req.query;
  const post = ctx.req.method === 'POST';
  const action = post ? String(qy.action || '') : String(qy.read_action || '');
  try {
    if (action) {
      const mine = ACTIONS[action];
      if (!mine || (!post && !PLAN_READ_ACTIONS.includes(action))) return { state: 'error', message: 'Unknown action', statusCode: 400 }; // a GET can only name a read action
      if (!(await team.can(s, mine.perm))) return team.denied(mine.perm, 'Plan takeoff');
      const result = costFor(await mine.run(qy, s), (await team.permFlags(s)).money_view && showPrices(ctx.req.auth));
      // A browser form post of plan-open lands on the plan page; the JSON caller keeps the result (src/app.js skips redirect for JSON).
      const redirect = action === 'plan-open' && result.measure_id ? `/field/plan?measure=${result.measure_id}&project=${ctx.project.id}` : undefined;
      return { state: 'ok', ok: true, action, ...result, flash: WORDS[action], ...(redirect ? { redirect } : {}) };
    }
    if (!(await team.can(s, 'jobs.view'))) return team.denied('jobs.view', 'Plan takeoff');
    if (!qy.measure && !qy.measure_id) return { ...NO_MEASURE, view: 'field-plan', extra: { measure: null, pages: [], markups: [], job_id: null, csrf: null } };
    const id = qy.measure || qy.measure_id;
    const row = await readRow(s, id);
    const st = await plan.planStatus(s, { measure_id: row.id }); // 400 when this is not a plan measure; 404 when the document is not visible
    const marks = await plan.listPlanMarkups(s, { measure_id: row.id });
    const wantsJson = String(qy.format || '') === 'json';
    return {
      view: 'field-plan', state: 'ok',
      kpis: [{ label: 'Sheets', value: st.pages.length }, { label: 'Revision', value: st.revision }],
      extra: {
        job_id: Number(row.job_id), project: ctx.project.id, chest_scope: [s.workspaceId, s.projectId, s.userId].join('.'),
        measure: { id: Number(row.id), job_id: Number(row.job_id), revision: st.revision, status: row.status, totals: jsonOf(row.totals, null) },
        pages: st.pages, markups: marks.markups, csrf: wantsJson ? null : (ctx.req.csrfToken || null),
        plan_fill: !!config.field?.planFill, // BB-A13 magic fill: the Fill tool renders only behind FIELD_PLAN_FILL
        job_url: `/field/job?project=${ctx.project.id}&job=${row.job_id}`,
      },
    };
  } catch (e) { if (e.crm) return errorVm(e); throw e; }
}, { cost: 'local', readActions: PLAN_READ_ACTIONS });
