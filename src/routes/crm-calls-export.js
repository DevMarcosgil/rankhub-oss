// Download of the Call report list (GHL parity wave 2, lane 18; REA-027): GET /crm/export/calls.csv?project=&range=&direction=&outcome=&columns=
// Signed-in and scoped to the caller's own workspace and project; every cell is formula-safe.
import { one } from '../db.js';
import { callCsv } from '../crm/call-report.js';
import { can as fieldCan } from '../field/team.js';

export default async function callsExportRoutes(app) {
  app.get('/crm/export/calls.csv', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || 0;
    const project = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [projectId, req.auth.workspace.id]);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    try {
      const out = await callCsv(scope, { range: req.query.range, direction: req.query.direction, disposition_id: req.query.outcome }, req.query.columns);
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', `attachment; filename="${out.filename}"`).send(out.csv);
    } catch (e) { if (e.crm) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
  });
}
