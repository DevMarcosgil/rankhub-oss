// Download of a Dashboard's data (GHL parity W7.1, D-A1-099): GET /crm/export/dashboard.csv?project=&d=&widget=&range=&pipeline=
// Signed-in, scoped to the caller's own workspace and project. The rows come from the same Dashboard tool that draws the page,
// so the assigned-only rules, the money lock and every filter apply exactly as they do on screen. A named dashboard needs its
// export permission (crm_dashboard_perms.can_export); owner and admin always may. Every cell is formula-safe.
import { one } from '../db.js';
import { getTool } from '../tools/registry.js';
import * as D from '../crm/dashboards.js';
import { sectionsCsv } from '../crm/dashboard-rules.js';

export default async function dashboardExportRoutes(app) {
  app.get('/crm/export/dashboard.csv', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || 0;
    const project = await one('SELECT * FROM projects WHERE id=? AND workspace_id=?', [projectId, req.auth.workspace.id]);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    try {
      const me = await D.userRow(scope, req.auth.user.id);
      const dash = await D.openDashboard(scope, me, req.query.d || 0);
      if (!D.mayExport(dash, me?.role)) return reply.code(403).send({ error: 'You do not have export access to this dashboard.' });
      const tool = getTool('crm/dashboard');
      const query = { ...req.query }; delete query.widget;
      const vm = await tool.handler({ req: { query, method: 'GET', auth: req.auth }, user: req.auth.user, workspace: req.auth.workspace, project, input: { range: String(req.query.range || '') } });
      if (vm.statusCode || vm.state !== 'ok') return reply.code(vm.statusCode || 404).send({ error: vm.message || vm.error || 'Dashboard not found' });
      const only = String(req.query.widget || '');
      const sections = (vm.extra?.sections || []).filter((s) => !s.element && (!only || s.key === only));
      if (only && !sections.length) return reply.code(404).send({ error: 'Widget not found on this dashboard' });
      const name = `${(dash.name || 'dashboard').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'dashboard'}${only ? `-${only}` : ''}.csv`;
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${name}"`).header('Cache-Control', 'private, no-store').send(sectionsCsv(sections));
    } catch (e) { if (e.crm) return reply.code(e.statusCode || 400).send({ error: e.message }); throw e; }
  });
}
