// Measure resource routes under /api/v1/field (registered inside v1Routes, so key auth, scopes and the per-key rate limit
// apply). They wrap the field/measure and field/plan tools (src/tools/field-roofr.js, field-plan.js) through runTool and add the
// two file exports. A row is looked up by id + workspace_id; a foreign id answers 404, never 403 and never the row.
import fs from 'node:fs';
import { one } from '../db.js';
import { runTool } from './tools.js';
import * as team from '../field/team.js';
import { measureCsv, measurePdfFile } from '../field/measure.js';
import { hasApp, APP_LABELS } from '../entitlements.js';

// The result keys each create source returns (nothing else of the page's view model is passed on).
const PLAN_KEYS = ['measure_id', 'created', 'pages', 'queued', 'raster_job']; // field/plan, action plan-open
const ROOF_KEYS = ['id', 'job_id', 'revision', 'source', 'status']; // field/measure, action create (createMeasure's row)
const positive = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

export function fieldMeasureRoutes(app, { sendError }) {
  const measureRow = async (req) => {
    const id = positive(req.params.id);
    if (!id) return null;
    return one('SELECT id, job_id, project_id, workspace_id, source FROM field_measures WHERE id=? AND workspace_id=?', [id, req.auth.workspace.id]);
  };
  const scopeOf = (req, row) => ({ workspaceId: req.auth.workspace.id, projectId: row.project_id, userId: req.auth.user.id, role: req.auth.user.role });
  const run = (req, toolkit, slug, args) => runTool({ auth: req.auth, toolkit, slug, args, log: req.log });
  const NOT_FOUND = (reply) => sendError(reply, 404, 'not_found', 'No such measure in this workspace.');
  // A tool can refuse with an HTTP error or a page-level statusCode.
  // Treat a crash without a code as a server error.
  const pageError = (r) => {
    const code = r.status >= 400 ? r.status : r.body?.statusCode >= 400 ? r.body.statusCode : r.body?.state === 'error' ? 500 : 0;
    return code ? { status: code, body: r.body || {} } : null;
  };
  // The tool's own code (runTool refusals such as unknown_project, app_not_enabled) wins; a page refusal carries a sentence in
  // body.error, which is not a code, so the HTTP status picks one.
  const BY_STATUS = { 403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'too_large' };
  const codeFor = (e) => (typeof e.body?.error === 'string' && /^[a-z][a-z0-9_]*$/.test(e.body.error) ? e.body.error : BY_STATUS[e.status] || (e.status >= 500 ? 'tool_error' : 'bad_request'));
  // A 5xx never repeats the tool's crash text ("This tool hit an error: <message>"); it goes to the log.
  const fail = (req, reply, e) => {
    if (e.status >= 500) {
      req.log.error({ body: e.body }, 'measure tool failed');
      return sendError(reply, e.status, codeFor(e), 'The measure tool failed');
    }
    return sendError(reply, e.status, codeFor(e), e.body.message || (typeof e.body.error === 'string' ? e.body.error : '') || 'The request failed.');
  };

  // docs/API.md: these five resources return forbidden for a missing grant.
  // Check visibility first. The generic tool runner still conceals hidden pages.
  const fieldOn = async (req, reply) => {
    if (await hasApp(req.auth, 'field')) return true;
    sendError(reply, 403, 'app_not_enabled', `${APP_LABELS.field} is not enabled for this workspace. Settings › Apps lists what is on.`);
    return false;
  };
  const access = async (req, reply, row, write = false) => {
    const scope = scopeOf(req, row);
    if (row.job_id != null && !(await team.canSeeJob(scope, row.job_id))) {
      if (write) sendError(reply, 404, 'not_found', 'No such job in this workspace.');
      else NOT_FOUND(reply);
      return null;
    }
    const grants = await team.permissionsFor(scope);
    if (!grants.has('jobs.view') || (write && !grants.has('jobs.edit'))) {
      sendError(reply, 403, 'forbidden', 'You do not have permission to perform this measure request.');
      return null;
    }
    return scope;
  };
  const readGate = async (req, reply) => {
    if (!(await fieldOn(req, reply))) return null;
    const row = await measureRow(req);
    if (!row) { NOT_FOUND(reply); return null; }
    const scope = await access(req, reply, row);
    return scope ? { row, scope } : null;
  };

  app.get('/api/v1/field/measures', async (req, reply) => {
    if (!(await fieldOn(req, reply))) return reply;
    const q = req.query || {};
    const args = {};
    for (const k of ['project', 'status', 'type', 'q']) if (q[k] != null && q[k] !== '') args[k] = q[k];
    if (!(await access(req, reply, { project_id: args.project }))) return reply;
    const r = await run(req, 'field', 'measure', args);
    const err = pageError(r);
    if (err) return fail(req, reply, err);
    const x = r.body.extra || {};
    return { measures: x.all_measures || [], groups: x.groups || [], plan_summary: x.plan_summary ?? null, kpis: r.body.kpis || [], limit: x.all_limit ?? null };
  });

  app.get('/api/v1/field/measures/:id', async (req, reply) => {
    const g = await readGate(req, reply);
    if (!g) return reply;
    const { row } = g;
    const plan = row.source === 'plan';
    const r = plan
      ? await run(req, 'field', 'plan', { project: row.project_id, measure: row.id })
      : await run(req, 'field', 'measure', { project: row.project_id, job: row.job_id, measure: row.id });
    const err = pageError(r);
    if (err) return fail(req, reply, err);
    return { kind: plan ? 'plan' : 'roof', ...(r.body.extra || {}) };
  });

  app.get('/api/v1/field/measures/:id/export.csv', async (req, reply) => {
    const g = await readGate(req, reply);
    if (!g) return reply;
    let csv;
    try { csv = await measureCsv(g.scope, Number(g.row.id)); } catch (e) { if (e.crm || e.statusCode) return sendError(reply, e.statusCode || 500, 'measure_error', e.message); throw e; }
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="Measure-${g.row.id}.csv"`).header('Cache-Control', 'private, no-store').send(csv);
  });

  app.get('/api/v1/field/measures/:id/export.pdf', async (req, reply) => {
    const g = await readGate(req, reply);
    if (!g) return reply;
    if (g.row.source === 'plan') return sendError(reply, 400, 'plan_takeoff', 'A plan takeoff has no roof report; export its CSV.');
    let f;
    try { f = await measurePdfFile(g.scope, Number(g.row.id)); } catch (e) { if (e.crm || e.statusCode) return sendError(reply, e.statusCode || 500, 'measure_error', e.message); throw e; }
    reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="Measure-${g.row.id}.pdf"`).header('Cache-Control', 'private, no-store').header('X-Cache', f.cached ? 'hit' : 'miss');
    return reply.send(fs.createReadStream(f.abs));
  });

  app.post('/api/v1/field/jobs/:id/measures', async (req, reply) => {
    const id = positive(req.params.id);
    if (!(await fieldOn(req, reply))) return reply;
    const job = id ? await one('SELECT id, project_id FROM field_jobs WHERE id=? AND workspace_id=?', [id, req.auth.workspace.id]) : null;
    if (!job) return sendError(reply, 404, 'not_found', 'No such job in this workspace.');
    if (!(await access(req, reply, { project_id: job.project_id, job_id: job.id }, true))) return reply;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const source = b.source == null || b.source === '' ? 'draw' : String(b.source);
    if (!['draw', 'manual', 'plan'].includes(source)) return sendError(reply, 400, 'bad_request', 'source must be draw, manual or plan.');
    const params = { job_id: job.id };
    if (source === 'plan') params.document_id = b.document_id;
    else params.source = source;
    const r = source === 'plan'
      ? await run(req, 'field', 'plan', { project: job.project_id, run: true, confirm: true, action: 'plan-open', params })
      : await run(req, 'field', 'measure', { project: job.project_id, run: true, confirm: true, action: 'create', params });
    const err = pageError(r);
    if (err) return fail(req, reply, err);
    const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
    if (source === 'plan') {
      const out = pick(r.body, PLAN_KEYS);
      if (!out.measure_id) return sendError(reply, 500, 'not_created', 'The plan page answered without a measure.');
      return reply.code(out.created === false ? 200 : 201).send(out); // created false = this document was already open
    }
    const res = r.body.result || {};
    if (!res.id) return sendError(reply, 500, 'not_created', 'The measure page answered without creating a measure.');
    return reply.code(201).send({ measure_id: res.id, ...pick(res, ROOF_KEYS) });
  });
}
