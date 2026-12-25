import { reviewLinks } from './worklist-export.js';
import { directoryGroups } from './directory.js';
import { loadShortcuts,saveShortcuts } from './shortcuts.js';
import { availableWorkspaces } from './workspace.js';
import { fail } from '../crm/store.js';
import { resolveView } from '../ui/library.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { propertyContext,validId } from './operations-access.js';
import { readOperations } from './operations.js';
import { canReviewRent } from './rent-review-routes.js';
import { ownerReview,statementCsv } from './owner-review.js';

export function mountPmOperations(app,{requireAuth,projectsFor,pickProject}) {
  async function render(req,reply) {
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','same-origin');
    if(req.auth.kind!=='session') fail(403,'Sign in to your workspace.');
    const projects=await projectsFor(req);
    const wanted=req.query.project??req.body?.project;
    const project=wanted===undefined?pickProject(req,projects):projects.find(p=>validId(wanted) && Number(wanted)===p.id);
    if(!project && !projects.length && wanted===undefined && req.method==='GET' && req.apps?.has('pm'))
      return reply.redirect('/projects/new');
    if(!project) fail(404,'Business not found.');
    if(req.method==='POST' && !req.body?.project) fail(400,'Select the business before continuing.');
    const projectId=project.id;
    const scope={workspaceId:req.auth.workspace.id,userId:req.auth.user.id,projectId};
    const {rights,grants,seat}=await propertyContext(req,scope);
    const financial=rights.statements && canReviewRent(grants,seat);
    const classic=resolveView(req.uiPrefs,req.uiLibraryMode)!=='app';
    const pmUrl=(slug,extra='')=>'/pm/'+slug+'?project='+projectId+extra;
    const isReview=req.routeOptions.url==='/pm/owner-review';
    if(isReview && !financial) fail(403,'Property, lease and payment access is required.');
    const title=isReview?'Owner statement':'Property management';
    const view=isReview?'pm/owner-review.ejs':'pm/home.ejs';
    const local={projectId,project,projects,rights,financial,classic,pmUrl,title,
      workOrders:!classic && financial && rights.jobs && !grants.has('properties.assigned_only')};
    local.tools=availableWorkspaces(app,{scope,rights,grants,seat,financial,req});
    if(isReview) {
      const model=await ownerReview(scope,rights,req);
      if(model.redirectId) return reply.redirect(pmUrl('owner-review','&saved='+model.redirectId),303);
      if(model.problem) reply.code(model.problem.status);
      if(req.query.format==='csv') {
        if(!model.saved || req.method!=='GET') fail(400,'Choose a saved statement to export.');
        return reply.type('text/csv; charset=utf-8').header('Content-Disposition',
          'attachment; filename="owner-statement-'+model.saved+'.csv"').send(statementCsv(model.result));
      }
      Object.assign(local,model);
    } else {
      local.groups=directoryGroups(local);
      local.reviews=reviewLinks({tools:local.tools,rights,grants,seat});
      const direct=!req.auth.impersonator&&!req.auth.support&&!req.auth.internal;
      local.shortcuts=direct?await loadShortcuts(scope,local.groups):null;
      local.savedShortcuts=req.query.saved==='shortcuts';
      if(req.method==='POST'){
        if(!direct)fail(403,'Use your own signed-in account to edit shortcuts.');
        try{
          await saveShortcuts(scope,req.body,local.shortcuts);
          return reply.redirect(pmUrl('home','&saved=shortcuts#shortcuts'),303);
        }catch(error){
          if(!error.crm||![400,409].includes(error.statusCode)||!req.headers.accept?.includes('text/html'))throw error;
          local.shortcuts=await loadShortcuts(scope,local.groups);
          local.shortcuts.problem=error.message;
          reply.code(error.statusCode);
        }
      }
      local.stats=await readOperations(scope,rights);
    }
    if(classic) return reply.page(view,local);
    const shell=buildRosNativeShellLocals(req,{project,projects},{projectId,
      classicHref:isReview?pmUrl('owner-review',local.saved?'&saved='+local.saved:''):pmUrl('home'),
      backHref:isReview?pmUrl('home'):'/library?project='+projectId,backLabel:isReview?'Property management':'Your apps'});
    return reply.view(view,{...shell,...local});
  }
  const handle=async(req,reply)=>{
    try { return await render(req,reply); }
    catch(e) {
      if(!e.crm) throw e;
      return reply.code(e.statusCode).send({error:e.message});
    }
  };
  app.get('/pm/home',{preHandler:requireAuth},handle);
  app.post('/pm/home',{preHandler:requireAuth},handle);
  app.get('/pm/owner-review',{preHandler:requireAuth},handle);
  app.post('/pm/owner-review',{preHandler:requireAuth},handle);
}
