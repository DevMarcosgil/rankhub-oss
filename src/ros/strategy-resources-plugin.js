import { coverageForResources } from './training-matrix.js';
import { resourceTools } from './strategy-readiness.js';
import { registerFleetRoutes } from './fleet-plugin.js';
import { mountStockRoom } from './stock-room.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { readStrategyResources, changeStrategyResources } from './strategy-resources.js';

export function registerStrategyResourceRoutes(app,store) {
  registerFleetRoutes(app,store);
  mountStockRoom(app);
  async function owner(req,reply) {
    reply.header('Cache-Control','private, no-store');
    if (!directOwner(req.auth)) return reply.code(403).send({error:'owner_only'});
    if (req.query.project!==String(req.packScope.projectId)) return reply.code(404).send({error:'project_not_found'});
  }
  async function page(req,reply,error=null) {
    const projectId = req.packScope.projectId;
    const view = await readStrategyResources(req.packScope);
    if (req.query.format==='json') return reply.send({view});
    const tools=resourceTools(req);
    const coverage=tools.some(t=>t.track==='skills') ? await coverageForResources(req.packScope) : new Map();
    const settings = await store.getSettingsData({projectId});
    const shell = buildRosNativeShellLocals(req,settings,{
      projectId, classicHref:'/field/timesheets?project='+projectId,
      backHref:req.apps.has('seo') ? '/ros/grow?project='+projectId : '/ros/jobs?project='+projectId,
      backLabel:req.apps.has('seo') ? 'Grow' : 'Jobs',
    });
    return reply.view('ros/page-resources.ejs',{ ...shell, view, projectId, error, tools, coverage });
  }
  app.get('/ros/grow/resources',{preHandler:owner},async (req,reply)=>page(req,reply));
  app.post('/ros/grow/resources',{preHandler:owner},async (req,reply)=>{
    try {
      const result = await changeStrategyResources(req.packScope,req.body);
      const target = ['profile','count','restock','create'].includes(result.action) ? result.key : 'allocations';
      return reply.redirect('/ros/grow/resources?project='+req.packScope.projectId+'#'+target,303);
    } catch(err) {
      if (!err.crm) throw err;
      reply.code(err.statusCode);
      if ([400,409].includes(err.statusCode) && req.headers.accept?.includes('text/html')) return page(req,reply,err.message);
      return reply.send({error:err.message});
    }
  });
}
