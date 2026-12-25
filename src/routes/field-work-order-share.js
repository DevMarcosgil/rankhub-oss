// src/routes/field-work-order-share.js — Roofr lane C (RF-10): the crew lead's work order page and the staff PDF.
// Public (no login): /share/work-order/<token>. The token is the credential and only its SHA-256 is stored
// (src/field/work-orders.js sendWorkOrder / readByShareToken); a re-send makes a new token and the old link stops.
//   GET  /share/work-order/:token                 the work order as the crew lead sees it (JSON on ?format=json)
//   POST /share/work-order/:token/respond         response=accepted | declined (+ note), when the work order asks for one
//   GET  /share/work-order/:token/photo/:id       an attached photo thumb (EXIF stripped by readThumb)
//   GET  /share/work-order/:token/report/:id.pdf  an attached measurement report
//   GET  /share/work-order/:token/work-order.pdf  the same page as a PDF
// Staff (session required by the security hook): GET /field/work-order/:id/work-order.pdf?project= needs jobs.view and
// the work order's own visibility; it renders the crew copy (costs follow show_costs, same as the crew lead sees) and
// only with money.view: a login without it gets the copy with show_costs false and no cost values at all.
import { consumeRateLimit, wantsJson } from '../security.js';
import { ownedProject } from '../connections.js';
import { can } from '../field/team.js';
import { shouldTransitionToViewed } from '../field/roofr-work-order-lifecycle.js';
import * as wo from '../field/work-orders.js';
import { publicCopy } from '../field/work-order-translate.js';
import { workOrderPdf } from '../field/pdf.js';
import { readThumb } from '../field/photos.js';
import { contentDisposition } from './proposals.js';

const NOSTORE = { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex', 'Referrer-Policy': 'no-referrer' };
const pdfReply = (reply, bytes, name) => reply.headers(NOSTORE).header('Content-Type', 'application/pdf').header('Content-Disposition', contentDisposition('inline', name)).send(Buffer.from(bytes));
const view = (reply, vm) => reply.view('public/work-order.ejs', { customerDoc: true, title: vm.w ? `Work order #${vm.w.id}` : 'Not available', ...vm }, { layout: 'layout-public.ejs' });

async function crewPage(w, lang) {
  const scope = wo.publicScope(w);
  const items = await wo.listItems(scope, w.id);
  const { one } = await import('../db.js');
  const job = await one('SELECT j.id, c.name AS customer_name, c.phone AS customer_phone FROM field_jobs j LEFT JOIN crm_contacts c ON c.id=j.contact_id AND c.workspace_id=j.workspace_id WHERE j.id=? AND j.workspace_id=?', [w.job_id, scope.workspaceId]);
  const copy = await publicCopy(scope, w, lang);
  const brand = await one('SELECT business_name, business_phone FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]).catch(() => null);
  const v = wo.publicView(w, { items, job: job || {}, copy, business: brand?.business_name || '' });
  return { ...v, business_phone: brand?.business_phone || '', has_spanish: !!(await publicCopy(scope, w, 'es')) };
}

export default async function fieldWorkOrderSharePages(app) {
  const limited = async (req, reply, key, limit) => {
    if (await consumeRateLimit(`${key}:${req.ip}`, { limit, seconds: 900 })) return false;
    reply.code(429).headers(NOSTORE).send({ error: 'rate_limited', message: 'Too many requests. Try again in a few minutes.' });
    return true;
  };
  const gone = (req, reply) => {
    reply.code(404).headers(NOSTORE);
    if (wantsJson(req)) return { error: 'not_found', message: 'This link is not available.' };
    return view(reply, { w: null, missing: true, notice: '', error: '', token: '' });
  };
  const page = async (req, reply, w, { notice = '', error = '', status = 200 } = {}) => {
    const v = await crewPage(w, req.query?.lang || null);
    reply.code(status).headers(NOSTORE);
    if (wantsJson(req)) return { ...v, notice, error };
    return view(reply, { w: v, notice, error, token: req.params.token, missing: false, lang: v.lang });
  };

  app.get('/share/work-order/:token', async (req, reply) => {
    if (await limited(req, reply, 'wo-share', 300)) return reply;
    const token = req.params.token;
    let w = await wo.readByShareToken(token);
    if (!w) return gone(req, reply);
    if (shouldTransitionToViewed(w)) {
      await wo.markViewed(w, token).catch(() => false);
      w = await wo.readByShareToken(token);
      if (!w) return gone(req, reply);
    }
    return page(req, reply, w, { notice: req.query?.done === 'respond' ? 'Thanks. The office has your answer.' : '' });
  });
  app.post('/share/work-order/:token/respond', async (req, reply) => {
    if (await limited(req, reply, 'wo-share-post', 60)) return reply;
    const w = await wo.readByShareToken(req.params.token);
    if (!w) return gone(req, reply);
    try { await wo.respondApproval(req.params.token, req.body || {}); }
    catch (e) {
      if (!e.crm) throw e;
      if (e.statusCode === 404) return gone(req, reply);
      return page(req, reply, w, { error: e.message, status: e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 400 });
    }
    if (wantsJson(req)) return { ok: true, message: 'Thanks. The office has your answer.' };
    return reply.headers(NOSTORE).redirect(`/share/work-order/${req.params.token}?done=respond`, 303);
  });
  app.get('/share/work-order/:token/photo/:id', async (req, reply) => {
    if (await limited(req, reply, 'wo-share-file', 1500)) return reply;
    const w = await wo.readByShareToken(req.params.token);
    const id = w && wo.sharedPhotoId(w, req.params.id);
    if (!id) return reply.code(404).headers(NOSTORE).send({ error: 'not_found' });
    const t = await readThumb(wo.publicScope(w), id).catch(() => null);
    if (!t) return reply.code(404).headers(NOSTORE).send({ error: 'not_found' });
    return reply.type(t.mime).headers({ ...NOSTORE, 'Cache-Control': 'private, max-age=60', 'X-Content-Type-Options': 'nosniff' }).send(t.buffer);
  });
  app.get('/share/work-order/:token/report/:id.pdf', async (req, reply) => {
    if (await limited(req, reply, 'wo-share-file', 1500)) return reply;
    const w = await wo.readByShareToken(req.params.token);
    const id = w && wo.sharedReportId(w, req.params.id);
    if (!id) return reply.code(404).headers(NOSTORE).send({ error: 'not_found' });
    const { measurePdfFile } = await import('../field/measure.js');
    let file;
    try { file = await measurePdfFile(wo.publicScope(w), id); } catch (e) { if (!e.crm) throw e; return reply.code(404).headers(NOSTORE).send({ error: 'not_found' }); }
    const fs = await import('node:fs');
    return pdfReply(reply, fs.readFileSync(file.abs), `Measure-${id}.pdf`);
  });
  app.get('/share/work-order/:token/work-order.pdf', async (req, reply) => {
    if (await limited(req, reply, 'wo-share-file', 300)) return reply;
    const w = await wo.readByShareToken(req.params.token);
    if (!w) return reply.code(404).headers(NOSTORE).send({ error: 'not_found' });
    const v = await crewPage(w, req.query?.lang || null);
    return pdfReply(reply, await workOrderPdf(v, { at: w.sent_at || w.updated_at || new Date(), photos: w.photo_ids.length, reports: w.report_ids.length }), `WorkOrder-${w.id}.pdf`);
  });

  // Staff PDF (the crew copy). jobs.view + the work order's own visibility (a 404 for one this login may not see).
  app.get('/field/work-order/:id/work-order.pdf', async (req, reply) => {
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await can(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Work orders need the "jobs.view" permission.' });
    try {
      const w = await wo.readWorkOrder(scope, req.params.id);
      let v = await wo.crewCopy(scope, w, { lang: req.query.lang || null });
      if (!(await can(scope, 'money.view'))) v = { ...v, show_costs: false, total_cents: null, items: (v.items || []).map(i => ({ ...i, unit_cost_cents: null, total_cents: null })) };
      return pdfReply(reply, await workOrderPdf(v, { at: w.sent_at || w.updated_at || new Date(), photos: w.photo_ids.length, reports: w.report_ids.length }), `WorkOrder-${w.id}.pdf`);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode).send({ error: e.message }); }
  });
}
