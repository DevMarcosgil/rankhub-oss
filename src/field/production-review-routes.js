import { directOwner } from '../launch/feature-panel.js';
import { appsFor } from '../entitlements.js';
import { trainingPage } from '../learn/navigation.js';
import { ownerGrowShell } from '../ros/strategy-navigation.js';
import { productionReview, productionCsv } from './production-review.js';

async function guard(req,reply) {
  reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer');
  if (!directOwner(req.auth) || !req.packScope?.canMoney || !req.packScope?.canManageTeam ||
      (req.ros && (req.ros.access?.grow!=='full' || req.ros.access?.jobs!=='full' || req.ros.access?.money!=='full')) ||
      ['own','assigned'].includes(req.ros?.role?.jobScope)) {
    return reply.code(403).send({error:'owner_only'});
  }
  const apps = await appsFor(req.auth.workspace.id);
  if (!apps.has('field') || !apps.has('crm')) return reply.code(403).send({error:'app_not_enabled'});
}

export function mountProductionReview(app) {
  app.get('/ros/grow/production',{ preHandler:guard },async (req,reply)=>{
    const scope = req.packScope;
    const {project,format='html',...filters} = req.query;
    if (project!==undefined && String(scope.projectId)!==project) return reply.code(404).send({error:'Business not found.'});
    if (!['html','csv','json'].includes(format)) return reply.code(400).send({error:'Choose HTML, CSV or JSON.'});
    const report = await productionReview(scope,filters);
    if (format==='json') return report;
    if (format==='csv') {
      return reply.type('text/csv; charset=utf-8')
        .header('Content-Disposition','attachment; filename="production-'+report.asOf+'.csv"')
        .send(productionCsv(report));
    }
    return trainingPage(req,reply,'ros/production-review.ejs','Production efficiency',{
      ...await ownerGrowShell(req,scope.projectId,'/ros/grow/production'),
      projectId:scope.projectId, report,
    });
  });
}
