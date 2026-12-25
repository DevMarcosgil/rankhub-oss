/**
 * RankHub ROS — Suite v3 Extensions Ship-Dark Fastify Plugin (Iterations 17-20)
 * Node 22 ESM | Zero external dependencies | Ship Dark (enabled=false default)
 *
 * Mounts 8 endpoints:
 * - GET  /api/ros/v2/recurring/due
 * - POST /api/ros/v2/recurring/plans
 * - GET  /api/ros/v2/equipment
 * - POST /api/ros/v2/equipment
 * - GET  /api/ros/v2/schedule/dispatch-sheet
 * - POST /api/ros/v2/schedule/on-my-way
 * - POST /api/ros/v2/jobs/insurance-summary
 * - GET  /api/ros/v2/manifest
 */

import { buildDueRecurringVisits, validateRecurringPlanPayload } from './ros-recurring-service-engine.js';
import { buildEquipmentHubViewModel, validateEquipmentLogPayload } from './ros-equipment-engine.js';
import { buildMorningDispatchSheet, buildOnMyWayMessage } from './ros-dispatch-sheet-engine.js';
import { computeInsuranceClaimSummary } from './ros-insurance-helper-engine.js';

export function registerRosSuiteV3ExtensionsRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };

  const routes = [];

  app.get('/api/ros/v2/recurring/due', async (req, reply) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    if (!store?.listRecurringPlans) return reply.code(503).send({ ok: false, error: 'Service plans unavailable.' });
    const plans = await store.listRecurringPlans({ projectId });
    return buildDueRecurringVisits({ plans, throughDate: req.query?.through || null, projectId });
  });
  routes.push('GET /api/ros/v2/recurring/due');

  app.post('/api/ros/v2/recurring/plans', async (req, reply) => {
    const check = validateRecurringPlanPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.createRecurringPlan?.({ ...check.payload, request_id: req.body?.request_id });
    if (!Number.isSafeInteger(saved?.id) || saved.id <= 0) {
      return reply.code(503).send({ ok: false, error: 'Save unavailable. Please try again.' });
    }
    return { ok: true, plan: saved };
  });
  routes.push('POST /api/ros/v2/recurring/plans');

  app.get('/api/ros/v2/equipment', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const items = store?.listEquipment ? await store.listEquipment({ projectId }) : [];
    return buildEquipmentHubViewModel({ items, projectId });
  });
  routes.push('GET /api/ros/v2/equipment');

  app.post('/api/ros/v2/equipment', async (req, reply) => {
    const check = validateEquipmentLogPayload(req.body || {});
    if (!check.valid) return reply.code(400).send({ ok: false, error: check.error });
    const saved = await store?.createEquipment?.(check.payload);
    if (!saved?.id) return reply.code(503).send({ ok: false, error: 'Save could not be confirmed. Please try again.' });
    return { ok: true, equipment: saved };
  });
  routes.push('POST /api/ros/v2/equipment');

  app.get('/api/ros/v2/schedule/dispatch-sheet', async (req) => {
    const projectId = Number(req.query?.project || req.activeProject?.id || 0) || null;
    const events = store?.listScheduleEvents ? await store.listScheduleEvents({ projectId, date: req.query?.date }) : [];
    return buildMorningDispatchSheet({
      events,
      date: req.query?.date || null,
      companyName: req.query?.company_name || 'Your Contractor',
      projectId,
    });
  });
  routes.push('GET /api/ros/v2/schedule/dispatch-sheet');

  app.post('/api/ros/v2/schedule/on-my-way', async (req) => ({
    ok: true,
    sms_text: buildOnMyWayMessage(req.body || {}),
  }));
  routes.push('POST /api/ros/v2/schedule/on-my-way');

  app.post('/api/ros/v2/jobs/insurance-summary', async (req) => ({
    ok: true,
    summary: computeInsuranceClaimSummary(req.body || {}),
  }));
  routes.push('POST /api/ros/v2/jobs/insurance-summary');

  app.get('/api/ros/v2/manifest', async () => ({
    ok: true,
    version: 'v10',
    apps_covered: 10,
    total_routes: 54,
    ship_dark: true,
  }));
  routes.push('GET /api/ros/v2/manifest');

  return { mounted: true, routes };
}
