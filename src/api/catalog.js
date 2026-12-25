// REST routes for the report catalog (src/api/reports.js). Registered from inside apiV1Routes so the
// /api/v1 auth + per-key rate-limit hook applies. Discovery and schema are free reads; execute is a
// tool run: without "run": true it never spends (security.permissionFor classifies it as read, or run).
// Report names may contain a slash (native names are toolkit/slug), so the routes are wildcards:
//   GET  /api/v1/catalog                      discovery (?catalog=semrush&toolkit=seo)
//   GET  /api/v1/catalog/<report>/schema      get_report_schema
//   POST /api/v1/catalog/<report>/execute     execute_report
import { listReports, reportSchema, executeReport, REPORT_STATUSES } from './reports.js';

const nameOf = (raw, suffix) => {
  const s = decodeURIComponent(String(raw || '')).replace(/^\/+/, '');
  return s.endsWith(suffix) ? s.slice(0, -suffix.length) : null;
};

export function catalogRoutes(app, { sendError }) {
  app.get('/api/v1/catalog', async (req, reply) => {
    const { catalog, toolkit, status } = req.query;
    if (status !== undefined && !REPORT_STATUSES.includes(status)) {
      return sendError(reply, 400, 'bad_request', `status must be one of ${REPORT_STATUSES.join(', ')}.`);
    }
    return listReports({ catalog: catalog ? String(catalog) : undefined, toolkit: toolkit ? String(toolkit) : undefined, status });
  });
  app.get('/api/v1/catalog/*', async (req, reply) => {
    const name = nameOf(req.params['*'], '/schema');
    const s = name ? reportSchema(name) : null;
    return s || sendError(reply, 404, 'unknown_report', 'GET /api/v1/catalog lists every report; schema is GET /api/v1/catalog/<report>/schema.');
  });
  app.post('/api/v1/catalog/*', async (req, reply) => {
    const name = nameOf(req.params['*'], '/execute');
    if (!name) return sendError(reply, 404, 'unknown_report', 'POST /api/v1/catalog/<report>/execute runs a report.');
    const params = req.body && typeof req.body === 'object' ? req.body : {};
    const r = await executeReport({ auth: req.auth, name, params, log: req.log });
    return reply.code(r.status).send(r.body);
  });
}
