// MCP re-enters these exact REST routes with the original key and scopes.
// Browser controls, including paid refreshes, are never re-entered here.
import { deliveryHistory } from '../pm/delivery-history.js';
import { sendDebrief } from '../learn/challenges/debrief.js';
import { challengeRead,challengeWrite } from '../learn/challenges/store.js';
import { widgetIdeas } from '../ros/widget-ideas.js';
import { widgetSnapshots } from '../ros/widget-snapshots.js';
import { one } from '../db.js';
import { can } from '../security.js';
import { gateDecision,rosContext } from '../ui/roles.js';
import { fail } from '../crm/store.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { ASSIGNED_ONLY, permissionsFor } from '../field/team.js';
import { productionReview } from '../field/production-review.js';
import { fenceTakeoff } from '../field/fence-model.js';
import { readWebsiteHealth, saveWebsiteAction } from '../seo/website-actions.js';
import { trainingRead,trainingWrite } from './learn-training.js';
import { marketRead,marketPreview,marketWrite } from './learn-market.js';
import { pilotRead,pilotWrite } from '../learn/market-pilot-store.js';
import { propertyWorklist,updatePropertyWorklist } from './pm-worklist.js';
import { propertyOperations, updatePropertyTask } from './pm-workflows.js';
import { operationsRead } from './learn-operations.js';

function fencePreview(_scope,plan){
  return fenceTakeoff(plan);
}
function websiteRead(scope,query){
  if(Object.keys(query).length)fail(400,'Website health takes no query parameters.');
  return readWebsiteHealth(scope,{});
}

async function widgetsRead(scope,query){
  const requested=typeof query.ids==='string'?query.ids.split(','):[];
  const known=widgetIdeas.filter(w=>w.group!=='games');
  if(Object.keys(query).length!==1 || !requested.length || requested.length>8 ||
    new Set(requested).size!==requested.length || requested.some(id=>!known.some(w=>w.id===id)))
    fail(400,'Choose one to eight distinct business widgets.');
  const widgets=await widgetSnapshots(scope,requested);
  return {asOf:new Date().toISOString(),widgets,unavailable:requested.filter(id=>!Object.hasOwn(widgets,id))};
}
async function authorize(req,ownOnly,edit,service){
  const operations=service===operationsRead;
  const a=req.auth;
  if(!['api-key','session'].includes(a?.kind) || a.impersonator || a.support ||
      (a.kind==='session' && a.internal) || !can(a,'read') || (edit && !can(a,'write')))
    fail(403,'Direct access with the required scopes is needed.');
  const id=req.params.id;
  if(!/^[1-9]\d*$/.test(id)||!Number.isSafeInteger(Number(id)))fail(404,'Project not found.');
  const workspaceId=a.workspace.id, userId=a.user.id, projectId=Number(id);
  const membership=await one(`SELECT m.role,u.role AS userRole FROM projects p
    JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=?
    JOIN users u ON u.id=m.user_id AND u.workspace_id=p.workspace_id AND u.deactivated_at IS NULL
    WHERE p.workspace_id=? AND p.id=?`,[userId,workspaceId,projectId]);
  if(!membership)fail(404,'Project not found.');
  const owner=membership.role==='owner' && a.user.role==='owner';
  if(ownOnly && !owner)fail(403,'Direct owner access required.');
  const seat=await rosContext(a,{optionalAssignment:req.uiLibraryMode!=='preview'});
  // A direct owner key can use its read scope here without acquiring admin
  // rights or falling back to another entitled app through the learner paths.
  if([propertyOperations,updatePropertyTask,propertyWorklist,updatePropertyWorklist,deliveryHistory].includes(service)){
    if(service===deliveryHistory&&!req.apps?.has('crm'))fail(403,'Active CRM access is required for delivery history.');
    const scope={workspaceId,projectId,userId};
    const grants=await permissionsFor(scope);
    if(!owner||membership.userRole!=='owner'||!req.apps?.has('pm')||
      (seat&&seat.access?.customers!=='full')||!grants.has('properties.view')||!grants.has('leases.view')||
      grants.has('properties.assigned_only')||grants.has('crm.assigned_only')||(edit&&!grants.has('properties.edit')))
      fail(403,'Full owner access to property management is required.');
    if([propertyWorklist,updatePropertyWorklist].includes(service)&&
        (grants.has('jobs.assigned_only')||!grants.has('jobs.view')||(seat&&(seat.access?.jobs!=='full'||seat.role?.jobScope!=='all'))||
          (edit&&!grants.has('leases.edit'))))fail(403,'Full property, job and lease access is required.');
    if(service===propertyWorklist||service===updatePropertyWorklist){
      const name=edit?req.body?.action:req.query?.queue;
      if(['approvals','approval-followup','community','association-reminder','association-prepared'].includes(name)&&
        (!grants.has('money.view')||areaDecision(grants,'transactions')===false||
         (seat&&(seat.access?.money!=='full'||seat.role?.costData!==true))))
        fail(403,'Full job and cost access is required for owner and board reviews.');
    }
    return scope;
  }
  const field=service===productionReview || service===fencePreview;
  if(field || service===websiteRead || service===saveWebsiteAction){
    if(!owner || membership.userRole!=='owner' || seat?.access?.grow!=='full' || !req.apps?.has(field?'field':'seo') ||
        (service===productionReview && !req.apps.has('crm')))fail(403,'Full owner access to the required apps is needed.');
    const scope={workspaceId,projectId,userId};
    if(field){
      const grants=await permissionsFor(scope);
      if(seat.access.jobs!=='full' || seat.access.money!=='full' || seat.role?.jobScope!=='all' || seat.role.costData!==true ||
          !grants.has('jobs.view') || grants.has(ASSIGNED_ONLY) || !grants.has('money.view') ||
          areaDecision(grants,'transactions')===false || (service===productionReview && grants.has('crm.assigned_only')))
        fail(403,'Full job and cost access is needed.');
    }
    return scope;
  }
  if(service===widgetsRead)return {workspaceId,userId,projectId,seat,apps:req.apps,role:'owner',
    canManageTeam:can(a,'admin'),canMoney:seat?.role?.costData!==false,timezone:a.workspace.timezone||'UTC',log:req.log,viaApiKey:a.kind==='api-key'};
  const enabled=(app,area,method)=>req.apps?.has(app) &&
    (!seat || gateDecision({level:seat.access?.[area],method})==='allow');
  // A learner can enter through either entitled destination. A campaign
  // needs full Grow access, independent of API read vs write scope.
  const path=method=>enabled('seo','grow',method)?'/ros/grow/learn':
    (!ownOnly || operations) && enabled('field',operations?'grow':'today',method)?'/ros/learn':null;
  const canWrite=can(a,'write') && !!path('POST');
  const learnPath=path(ownOnly || canWrite?'POST':'GET');
  if(!learnPath || (edit && !canWrite))fail(403,'The required app or role is unavailable.');
  return {workspaceId,projectId,userId,role:a.user.role,canManageTeam:owner,canWrite,learnPath,
    apps:req.apps,viaApiKey:a.kind==='api-key',canMoney:seat?.role?.costData!==false,
    canViewJobs:!seat||(seat.access?.jobs==='full'&&!['own','assigned'].includes(seat.role?.jobScope))};
}

function handle(service,{training=false,edit=false}={}){
  return async (req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    try{
      const scope=await authorize(req,!training,edit,service);
      const post=req.method==='POST';
      if(post && (Object.keys(req.query||{}).length || !req.body || Array.isArray(req.body) ||
        typeof req.body!=='object' || !/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')))
        fail(400,'Send one JSON object without query parameters.');
      const result=await service(scope,post?req.body:req.query||{});
      if(!result)return reply.code(404).send({error:'project_not_found'});
      if(result.error)return reply.code(400).send(result);
      if(service===challengeRead && req.headers.accept==='application/pdf'){
        if(!result.id)fail(400,'Choose a game to download.');
        return await sendDebrief(reply,result,String(result.revision));
      }
      return result;
    }catch(e){
      if(e.crm && [400,403,404,409].includes(e.statusCode)){
        return reply.code(e.statusCode).send({error:'request_rejected',message:e.message});
      }
      req.log.error({errorCode:e.code,operation:service.name},'Project service unavailable');
      return reply.code(503).send({error:'service_unavailable'});
    }
  };
}

export function learnApiRoutes(app){
  const write={bodyLimit:32768,config:{permission:'write'}};
  app.get('/api/v1/projects/:id/property-deliveries',handle(deliveryHistory));
  app.get('/api/v1/projects/:id/property-worklist',handle(propertyWorklist));
  app.post('/api/v1/projects/:id/property-worklist',write,handle(updatePropertyWorklist,{edit:true}));
  app.get('/api/v1/projects/:id/property-operations',handle(propertyOperations));
  app.post('/api/v1/projects/:id/property-operations',write,handle(updatePropertyTask,{edit:true}));
  app.get('/api/v1/projects/:id/production-review',handle(productionReview));
  app.post('/api/v1/projects/:id/fence/preview',{bodyLimit:32768,config:{permission:'read'}},handle(fencePreview));
  app.get('/api/v1/projects/:id/website-health',handle(websiteRead));
  app.post('/api/v1/projects/:id/website-health',write,handle(saveWebsiteAction,{edit:true}));
  app.get('/api/v1/projects/:id/widgets',handle(widgetsRead));
  app.get('/api/v1/projects/:id/challenges',handle(challengeRead,{training:true}));
  app.post('/api/v1/projects/:id/challenges',write,handle(challengeWrite,{training:true,edit:true}));
  app.get('/api/v1/projects/:id/play-learn',handle(trainingRead,{training:true}));
  app.post('/api/v1/projects/:id/play-learn',write,handle(trainingWrite,{training:true,edit:true}));
  app.get('/api/v1/projects/:id/market-campaign',handle(marketRead));
  app.post('/api/v1/projects/:id/market-campaign/preview',{bodyLimit:32768,config:{permission:'read'}},handle(marketPreview));
  app.post('/api/v1/projects/:id/market-campaign',write,handle(marketWrite,{edit:true}));
  app.get('/api/v1/projects/:id/market-campaign/pilot',handle(pilotRead));
  app.post('/api/v1/projects/:id/market-campaign/pilot',write,handle(pilotWrite,{edit:true}));
  app.get('/api/v1/projects/:id/business-operations',handle(operationsRead));
}
