/**
 * RankHub ROS — Field Extensions Ship-Dark Fastify Plugin
 * Node 22 ESM | Zero external dependencies | Ship Dark (enabled=false default)
 *
 * Mounts Iteration 7 & 8 field endpoints:
 * - POST /api/ros/v2/jobs/:id/change-orders
 * - POST /api/ros/v2/jobs/:id/checklist
 * - POST /api/ros/v2/expenses/quick
 * - POST /api/ros/v2/mileage
 * - POST /api/ros/v2/reviews/message
 * - POST /api/ros/v2/proposals/share-message
 * - POST /api/ros/v2/invoices/reminder-message
 */

import { validateChangeOrderPayload } from './ros-change-order-engine.js';
import { validateChecklistTogglePayload } from './ros-job-checklist-engine.js';
import { validateExpenseQuickEntry } from './ros-job-costing-engine.js';
import { validateMileageEntryPayload } from './ros-mileage-engine.js';
import { jobReviewPreview } from './ros-review-request-engine.js';
import { buildShareableProposalMessage } from './ros-proposal-builder.js';
import { buildPaymentReminderMessage } from './ros-invoice-builder.js';

export function registerRosFieldExtensionsRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };

  const routes = [];

  app.post('/api/ros/v2/jobs/:id/change-orders', async (req, reply) => {
    const check = validateChangeOrderPayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.createChangeOrder?.({ ...check.payload, request_id: req.body?.request_id });
    if (!Number.isSafeInteger(saved?.id) || saved.id <= 0) {
      return reply.code(503).send({ ok: false, error: 'Save unavailable. Please try again.' });
    }
    return { ok: true, change_order: saved };
  });
  routes.push('POST /api/ros/v2/jobs/:id/change-orders');

  app.post('/api/ros/v2/jobs/:id/checklist', async (req, reply) => {
    const check = validateChecklistTogglePayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const result = await store?.setChecklistItem?.(check.payload);
    if (result?.item_id !== check.payload.item_id) return reply.code(503).send({ ok: false, error: 'Checklist change could not be confirmed.' });
    return { ok: true, ...check.payload };
  });
  routes.push('POST /api/ros/v2/jobs/:id/checklist');

  app.post('/api/ros/v2/expenses/quick', async (req, reply) => {
    const check = validateExpenseQuickEntry(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.createExpense?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, expense: saved };
  });
  routes.push('POST /api/ros/v2/expenses/quick');

  app.post('/api/ros/v2/mileage', async (req, reply) => {
    const check = validateMileageEntryPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.logMileage?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, mileage: saved };
  });
  routes.push('POST /api/ros/v2/mileage');

  app.post('/api/ros/v2/reviews/message', async (req, reply) => {
    const jobId = Number(req.body?.job_id);
    if (!Number.isSafeInteger(jobId) || jobId <= 0) return reply.code(400).send({ ok:false, error:'Choose a job first.' });
    const projectId = Number(req.query?.project || req.body?.project || req.activeProject?.id);
    const { review: msg } = await jobReviewPreview(store, projectId, jobId);
    reply.header('Cache-Control', 'private, no-store');
    if (!msg.ready) return reply.code(400).send({ ok: false, error: msg.error });
    return { ok: true, ...msg };
  });
  routes.push('POST /api/ros/v2/reviews/message');

  app.post('/api/ros/v2/proposals/share-message', async (req) => {
    return { ok: true, ...buildShareableProposalMessage(req.body || {}) };
  });
  routes.push('POST /api/ros/v2/proposals/share-message');

  app.post('/api/ros/v2/invoices/reminder-message', async (req) => {
    return { ok: true, ...buildPaymentReminderMessage(req.body || {}) };
  });
  routes.push('POST /api/ros/v2/invoices/reminder-message');

  return { mounted: true, routes };
}
