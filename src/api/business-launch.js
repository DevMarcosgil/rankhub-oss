// Scoped API and MCP access to private drafts only. Review and exports require a browser owner.
import { strategyBrief } from './strategy-brief.js';
import { readAgencyReport } from '../seo/agency-report.js';
import { can } from '../security.js';
import { launchState, updateLaunch } from '../seo/launch-studio.js';

export function businessLaunchRoutes(app) {
  async function handle(req,reply) {
    reply.header('Cache-Control','private, no-store');
    const a = req.auth;
    const edit = req.method === 'POST';
    if (!req.apps?.has('seo') || a.user.role !== 'owner' || a.impersonator || a.support || !can(a,'read') ||
        (edit && !can(a,'write'))) return reply.code(403).send({error:'owner_permission_required'});
    const id = req.params.id;
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return reply.code(404).send({error:'project_not_found'});
    const scope = {workspaceId:a.workspace.id,projectId:Number(id),userId:a.user.id};
    try {
      if (req.routeOptions.url.endsWith('/strategy-brief')) {
        try {
          const report=await strategyBrief(scope,req.query || {});
          if (!report) return reply.code(404).send({error:'project_not_found'});
          if (report.error) return reply.code(400).send(report);
          return report;
        } catch {
          // Never send a database error, user notes or provider details to an agent.
          return reply.code(503).send({error:'strategy_brief_unavailable'});
        }
      }
      if (req.routeOptions.url.endsWith('/market-report')) {
        const report=await readAgencyReport(scope);
        return report || reply.code(404).send({error:'project_not_found'});
      }
      if (edit) {
        const b = req.body || {};
        if (Object.keys(b).some(k=>!['brief','revision','confirm'].includes(k))) return reply.code(400).send({error:'invalid_fields'});
        await updateLaunch(scope,{action:'save',brief:b.brief,revision:b.revision,confirm:b.confirm},true);
      }
      return await launchState(scope);
    } catch(e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send({error:'launch_request_failed',message:e.message});
    }
  }
  app.get('/api/v1/projects/:id/strategy-brief',handle);
  app.get('/api/v1/projects/:id/market-report',handle);
  app.get('/api/v1/projects/:id/launch',handle);
  app.post('/api/v1/projects/:id/launch',handle);
}
