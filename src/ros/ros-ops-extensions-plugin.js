/**
 * RankHub ROS — Operations Extensions Ship-Dark Fastify Plugin
 * Node 22 ESM | Zero external dependencies | Ship Dark (enabled=false default)
 *
 * Mounts Iteration 10 & 11 operational endpoints:
 * - POST /api/ros/v2/schedule/weather-delay
 * - GET  /api/ros/v2/books/1099
 * - POST /api/ros/v2/books/1099/payout
 * - GET  /api/ros/v2/portal/job/:id
 * - POST /api/ros/v2/jobs/:id/materials
 * - POST /api/ros/v2/jobs/:id/materials/order-text
 * - POST /api/ros/v2/customers/maintenance-reminder
 */

import {
  buildWeatherDelayBatch,
  validateWeatherDelayPayload,
} from './ros-weather-reschedule-engine.js';
import {
  buildSubcontractor1099ViewModel,
  validateSubcontractorPayoutPayload,
} from './ros-subcontractor-engine.js';
import { buildCustomerPortalViewModel } from './ros-customer-portal-engine.js';
import {
  buildSupplyOrderText,
  validateMaterialLinePayload,
} from './ros-materials-list-engine.js';
import { validateMaintenanceReminderPayload } from './ros-maintenance-reminder-engine.js';

export function registerRosOpsExtensionsRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };

  const routes = [];

  app.post('/api/ros/v2/schedule/weather-delay', async (req, reply) => {
    const check = validateWeatherDelayPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const events = store?.listScheduleEvents ? await store.listScheduleEvents({ projectId: check.payload.project, date: check.payload.from_date }) : [];
    const batch = buildWeatherDelayBatch({
      events,
      fromDate: check.payload.from_date,
      toDate: check.payload.to_date,
      reason: check.payload.reason,
      companyName: req.body?.company_name || 'Your Contractor',
      projectId: check.payload.project,
    });
    if (store?.applyWeatherDelay) await store.applyWeatherDelay(check.payload);
    return { ok: true, batch };
  });
  routes.push('POST /api/ros/v2/schedule/weather-delay');

  app.get('/api/ros/v2/books/1099', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const data = store?.get1099Data ? await store.get1099Data({ projectId }) : {};
    return buildSubcontractor1099ViewModel({ ...data, projectId });
  });
  routes.push('GET /api/ros/v2/books/1099');

  app.post('/api/ros/v2/books/1099/payout', async (req, reply) => {
    const check = validateSubcontractorPayoutPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.recordSubPayout?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, payout: saved };
  });
  routes.push('POST /api/ros/v2/books/1099/payout');

  app.get('/api/ros/v2/portal/job/:id', async (req) => {
    const jobId = Number(req.params?.id);
    const projectId = Number(req.query?.project || 0) || null;
    const data = store?.getPortalJobData ? await store.getPortalJobData({ jobId, projectId }) : { job: { id: jobId } };
    return buildCustomerPortalViewModel(data);
  });
  routes.push('GET /api/ros/v2/portal/job/:id');

  app.post('/api/ros/v2/jobs/:id/materials', async (req, reply) => {
    const check = validateMaterialLinePayload({ ...(req.body || {}), job_id: req.params?.id });
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.addMaterialLine?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, material: saved };
  });
  routes.push('POST /api/ros/v2/jobs/:id/materials');

  app.post('/api/ros/v2/jobs/:id/materials/order-text', async (req) => {
    return { ok: true, ...buildSupplyOrderText(req.body || {}) };
  });
  routes.push('POST /api/ros/v2/jobs/:id/materials/order-text');

  app.post('/api/ros/v2/customers/maintenance-reminder', async (req, reply) => {
    const check = validateMaintenanceReminderPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.createMaintenanceReminder?.({ ...check.payload, request_id: req.body?.request_id });
    if (!Number.isSafeInteger(saved?.id) || saved.id <= 0) {
      return reply.code(503).send({ ok: false, error: 'Save unavailable. Please try again.' });
    }
    return { ok: true, reminder: saved };
  });
  routes.push('POST /api/ros/v2/customers/maintenance-reminder');

  return { mounted: true, routes };
}
