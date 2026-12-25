import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { resolveView } from '../ui/library.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { propertyContext,validId } from './operations-access.js';
import { canReviewRent } from './rent-review-routes.js';
import { dollars } from './rent-review-model.js';
import { readRentComparison } from './rent-comparison.js';

function money(cents){
  const [whole,part]=dollars(cents).split('.');
  return '$'+whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+part;
}

export function mountRentComparison(app) {
  app.get('/pm/rent-comparison',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','same-origin');
    if(!req.auth) return reply.redirect('/login?next='+encodeURIComponent(req.url));
    try {
      if(req.auth.kind!=='session' || !req.auth.user?.id || !req.apps?.has('pm'))
        fail(403,'Sign in to a business with Property Management access.');
      const {project:pid,unit,format='html',...extra}=req.query;
      if(!validId(pid)) fail(404,'Business not found.');
      if(Object.keys(extra).length || !['html','json'].includes(format))
        fail(400,'Choose a unit and an HTML or JSON report.');
      const scope={workspaceId:req.auth.workspace.id,userId:req.auth.user.id,projectId:Number(pid)};
      const projects=await q('SELECT id,name,brand_key FROM projects WHERE workspace_id=? ORDER BY id',[scope.workspaceId]);
      const project=projects.find(p=>Number(p.id)===scope.projectId);
      if(!project) fail(404,'Business not found.');
      const {rights,grants,seat}=await propertyContext(req,scope);
      if(!rights.statements || !canReviewRent(grants,seat)) fail(403,'Property, lease and payment access is required.');
      const report=await readRentComparison(scope,unit);
      if(format==='json') return report;
      const projectId=scope.projectId;
      const classic=resolveView(req.uiPrefs,req.uiLibraryMode)!=='app';
      const locals={classic,projectId,project,projects,report,money,canForecast:rights.editLeases&&rights.saveStatement,title:'Compare rents'};
      if(classic) return reply.page('pm/rent-comparison.ejs',locals);
      const shell=buildRosNativeShellLocals(req,{project,projects},{
        projectId,classicHref:'/pm/rent-comparison?project='+projectId+(report.target?'&unit='+report.target.id:''),
        backHref:'/pm/home?project='+projectId,backLabel:'Property management',
      });
      return reply.view('pm/rent-comparison.ejs',{...shell,...locals});
    } catch(e) {
      if(!e.crm) throw e;
      return reply.code(e.statusCode).send({error:e.message});
    }
  });
}
