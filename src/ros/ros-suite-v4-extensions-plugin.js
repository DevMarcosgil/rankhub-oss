/**
 * RankHub ROS — Suite v4 Extensions Ship-Dark Fastify Plugin
 * Node 22 ESM (Node 18+ compatible) | Zero external dependencies | Ship Dark (enabled=false default)
 *
 * Mounts 4 endpoints when enabled === true:
 * - GET  /api/ros/v1/money/tax-pack
 * - GET  /api/ros/v1/money/tax-pack.csv
 * - GET  /api/ros/v1/jobs/:id/completion-record
 * - POST /api/ros/v1/audit/markup
 */

import { buildTaxPackSummary, formatTaxPackCsv } from './ros-tax-pack-engine.js';
import { buildCompletionRecord } from './ros-completion-cert-engine.js';
import { auditMarkupFor55yoContractor } from './ros-a11y-readability-guard.js';

export function registerRosSuiteV4ExtensionsRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled || !app) return { mounted: false, routes: [] };

  const routes = [
    'GET /api/ros/v1/money/tax-pack',
    'GET /api/ros/v1/money/tax-pack.csv',
    'GET /api/ros/v1/jobs/:id/completion-record',
    'POST /api/ros/v1/audit/markup',
  ];

  const getPid = (req) => Number(req?.activeProject?.id ?? req?.query?.project ?? req?.body?.project ?? 0);

  app.get('/api/ros/v1/money/tax-pack', async (req, reply) => {
    const projectId = getPid(req);
    const taxYear = Number(req?.query?.year) || new Date().getFullYear();
    const data = store?.getTaxPackData ? await store.getTaxPackData(projectId, taxYear) : {};
    const summary = buildTaxPackSummary({ projectId, taxYear, ...data });
    if (!summary.ok) return reply.code(400).send(summary);
    return reply.send(summary);
  });

  app.get('/api/ros/v1/money/tax-pack.csv', async (req, reply) => {
    const projectId = getPid(req);
    const taxYear = Number(req?.query?.year) || new Date().getFullYear();
    const data = store?.getTaxPackData ? await store.getTaxPackData(projectId, taxYear) : {};
    const summary = buildTaxPackSummary({ projectId, taxYear, ...data });
    if (!summary.ok) return reply.code(400).send(summary);
    const ledger = await store?.yearReport?.({ projectId, year: String(taxYear), vendors: false });
    const csv = formatTaxPackCsv(summary, ledger);
    if (typeof reply.header === 'function') {
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="rankhub-cpa-summary-${taxYear}.csv"`);
    }
    return reply.send(csv);
  });

  app.get('/api/ros/v1/jobs/:id/completion-record', async (req, reply) => {
    const projectId = getPid(req);
    const jobId = req?.params?.id;
    const data = store?.getCompletionData ? await store.getCompletionData(projectId, jobId) : {};
    const rec = buildCompletionRecord({ projectId, ...data });
    if (!rec.ok) return reply.code(400).send(rec);
    return reply.send(rec);
  });

  app.post('/api/ros/v1/audit/markup', async (req, reply) => {
    const markup = req?.body?.markup ?? '';
    const filename = req?.body?.filename ?? 'screen';
    const res = auditMarkupFor55yoContractor(markup, { filename });
    return reply.send(res);
  });

  return { mounted: true, routes };
}
