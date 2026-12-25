/**
 * RankHub ROS — Suite v2 Extensions Ship-Dark Fastify Plugin (Passes 1-4)
 * Node 22 ESM | Zero external dependencies | Ship Dark (enabled=false default)
 *
 * Mounts 10 endpoints:
 * - POST /api/ros/v2/timecards/clock
 * - GET  /api/ros/v2/timecards/summary
 * - GET  /api/ros/v2/money/eod-summary
 * - POST /api/ros/v2/approvals/sign
 * - GET  /api/ros/v2/jobs/:id/photo-report
 * - GET  /api/ros/v2/pm/properties
 * - POST /api/ros/v2/pm/work-orders/quick
 * - POST /api/ros/v2/leads/quick
 * - GET  /api/ros/v2/jobs/follow-ups
 * - GET  /api/ros/v2/health
 */

import { computeTimecardSummary, validateClockEventPayload } from './ros-timecard-engine.js';
import { buildEndOfDaySummary } from './ros-eod-deposit-engine.js';
import { validateApprovalSignaturePayload } from './ros-signature-engine.js';
import { buildBeforeAfterReportViewModel } from './ros-photo-report-engine.js';
import { buildPropertyListViewModel, validateWorkOrderQuickPayload } from './ros-pm-properties-engine.js';
import { validateQuickLeadPayload } from './ros-quick-lead-engine.js';
import { buildBidFollowUpQueue } from './ros-followup-engine.js';

export function registerRosSuiteV2ExtensionsRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };

  const routes = [];

  app.post('/api/ros/v2/timecards/clock', async (req, reply) => {
    const check = validateClockEventPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.recordClockEvent?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, entry: saved };
  });
  routes.push('POST /api/ros/v2/timecards/clock');

  app.get('/api/ros/v2/timecards/summary', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const entries = store?.listTimecardEntries ? await store.listTimecardEntries({ projectId }) : [];
    return computeTimecardSummary({ entries, projectId });
  });
  routes.push('GET /api/ros/v2/timecards/summary');

  app.get('/api/ros/v2/money/eod-summary', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const payments = store?.listPayments ? await store.listPayments({ projectId }) : [];
    return buildEndOfDaySummary({ payments, date: req.query?.date || null, projectId });
  });
  routes.push('GET /api/ros/v2/money/eod-summary');

  app.post('/api/ros/v2/approvals/sign', async (req, reply) => {
    const check = validateApprovalSignaturePayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const review = await store?.approvalReview?.(check.payload);
    if (!review) return reply.code(503).send({ ok: false, error: 'Proposal review is unavailable.' });
    return reply.code(409).send({ ok: false, review_url: review,
      error: 'No signature was saved. Review the proposal and choose Sign now.' });
  });
  routes.push('POST /api/ros/v2/approvals/sign');

  app.get('/api/ros/v2/jobs/:id/photo-report', async (req) => {
    const jobId = Number(req.params?.id);
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getJobPhotoReportData ? await store.getJobPhotoReportData({ jobId, projectId }) : { job: { id: jobId } };
    return buildBeforeAfterReportViewModel(data);
  });
  routes.push('GET /api/ros/v2/jobs/:id/photo-report');

  app.get('/api/ros/v2/pm/properties', async (req, reply) => {
    reply?.header?.('Cache-Control', 'private, no-store');
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getPmPropertiesData ? await store.getPmPropertiesData({ projectId }) : {};
    return buildPropertyListViewModel({
      ...data, searchQuery: req.query?.q || '', projectId,
      canViewJobs: req.canOpenRelated?.('/ros/jobs/:id') ?? true,
    });
  });
  routes.push('GET /api/ros/v2/pm/properties');

  app.post('/api/ros/v2/pm/work-orders/quick', async (req, reply) => {
    const check = validateWorkOrderQuickPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    try {
      const saved = await store?.createQuickWorkOrder?.(check.payload);
      if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Check the order list before trying again.' });
      return { ok: true, work_order: saved };
    } catch (err) {
      if (!err.crm) throw err;
      return reply.code(err.statusCode).send({ ok:false, error:err.message });
    }
  });
  routes.push('POST /api/ros/v2/pm/work-orders/quick');

  app.post('/api/ros/v2/leads/quick', async (req, reply) => {
    const check = validateQuickLeadPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.createQuickLead?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, lead: saved };
  });
  routes.push('POST /api/ros/v2/leads/quick');

  app.get('/api/ros/v2/jobs/follow-ups', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.getFollowUpJobsData ? await store.getFollowUpJobsData({ projectId }) : {};
    return buildBidFollowUpQueue({
      ...data,
      staleDays: Number(req.query?.stale_days || 3),
      projectId,
    });
  });
  routes.push('GET /api/ros/v2/jobs/follow-ups');

  app.get('/api/ros/v2/health', async () => ({
    ok: true,
    suite: 'ros-ui-overhaul-v9',
    ship_dark: true,
  }));
  routes.push('GET /api/ros/v2/health');

  return { mounted: true, routes };
}
