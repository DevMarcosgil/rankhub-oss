import { config } from '../config.js';
import { workLog, workspaceUsage } from './work-log.js';
import { directOwner } from '../launch/feature-panel.js';
import { toCsv } from '../util/csv.js';

export const isWorkspaceOwner = req => directOwner(req.auth) && (!req.ros || req.ros.roleKey === 'owner');

export function registerWorkPages(app, { store, page, routes }) {
  const wrap = handler => async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    try { return await handler(req, reply); }
    catch (err) {
      if (err.crm && [400, 403, 404, 409].includes(err.statusCode)) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  };

  app.get('/ros/work-log', wrap(async (req, reply) => {
    if (!isWorkspaceOwner(req)) return reply.code(403).send({ error: 'owner_only' });
    const { projectId } = req.packScope;
    const view = await workLog(req.packScope, req.query, req.apps.has('seo'));
    if (req.query.format === 'csv') {
      const cols = ['project_id', 'business', 'key', 'at', 'label', 'actor', 'state', 'result', ...(config.rosWorkLogEvidence ? ['evidence'] : [])].map(key => ({ key }));
      const body = toCsv(cols, view.rows);
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="work-log.csv"').send(body);
    }
    view.usage = await workspaceUsage(req.packScope);
    return page(req, reply, 'ros/page-work-log.ejs', { projectId, view }, view, '/ros/today?project=' + projectId);
  }));

  app.get('/ros/jobs/:id/brief', wrap(async (req, reply) => {
    const { projectId, canEditJobs } = req.packScope;
    const jobId = Number(req.params.id);
    const data = await store.readBrief({ projectId, jobId });
    const view = { ...data, project_id: projectId, canEdit: canEditJobs && !req.auth.impersonator && !req.auth.support };
    return page(req, reply, 'ros/page-job-brief.ejs', { projectId, view }, view, '/ros/jobs/' + jobId + '?project=' + projectId);
  }));

  app.post('/ros/jobs/:id/brief', wrap(async (req, reply) => {
    if (req.auth.kind !== 'session' || req.auth.impersonator || req.auth.support) return reply.code(403).send({ error: 'permission_denied' });
    if (req.body?.project == null) return reply.code(404).send({ error: 'project_not_found' });
    const { projectId } = req.packScope;
    const jobId = Number(req.params.id);
    const result = await store.updateBrief({ projectId, jobId, input: req.body });
    if (req.query.format === 'json') return { ok: true, ...result };
    return reply.redirect('/ros/jobs/' + jobId + '/brief?project=' + projectId, 303);
  }));
  routes.push('GET /ros/work-log', 'GET /ros/jobs/:id/brief', 'POST /ros/jobs/:id/brief');
}
