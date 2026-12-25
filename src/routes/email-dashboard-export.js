// Download of the email dashboard (GHL parity W2.4, GHL-302): GET /crm/export/email-dashboard.csv?project=&days=&from=&to=&source=
// Signed-in and scoped to the caller's own workspace and project; a login limited to its own contacts gets only those. Every cell is formula-safe.
import { one } from '../db.js';
import { dashboard, dashboardCsv } from '../crm/email-dash-w24.js';
import { can as fieldCan } from '../field/team.js';

export default async function emailDashboardExportRoutes(app) {
  app.get('/crm/export/email-dashboard.csv', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || 0;
    const project = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [projectId, req.auth.workspace.id]);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    try {
      const d = await dashboard(scope, { days: req.query.days, from: req.query.from, to: req.query.to, source: req.query.source });
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', `attachment; filename="email-dashboard-${d.range.from}-to-${d.range.to}.csv"`).send(dashboardCsv(d));
    } catch (e) { if (e.crm) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
  });
}
