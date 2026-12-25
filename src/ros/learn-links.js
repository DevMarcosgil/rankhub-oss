import { learningTools } from '../learn/navigation.js';
import { config } from '../config.js';
import { can } from '../security.js';
import { directOwner } from '../launch/feature-panel.js';
import { gateDecision, rosContext } from '../ui/roles.js';

const hidden=()=>({learnHref:null,marketHref:null});
function eligible(req,id) {
  const auth=req?.auth, scope=req?.packScope;
  return config.rosFullSuite?.enabled && Number.isSafeInteger(id) && id>0 &&
    auth?.kind==='session' && auth.user?.id && auth.workspace?.id && can(auth,'read') &&
    !auth.internal && !auth.support && !auth.impersonator &&
    (!scope || (scope.projectId===id && scope.workspaceId===auth.workspace.id && scope.userId===auth.user.id)) &&
    (req.apps?.has('field') || req.apps?.has('seo'));
}

// Use an already-owned project from the shell, never the raw query parameter.
// The actual routes check permissions again, including on direct navigation.
export function learnLinks(req,projectId) {
  const id=typeof projectId==='string'&&/^[1-9]\d*$/.test(projectId)?Number(projectId):projectId;
  if(!eligible(req,id))return hidden();
  const available=(path,app,area)=>req.apps.has(app) &&
    (!req.ros || gateDecision({level:req.ros.access?.[area],method:'GET'})==='allow') &&
    (!req.canOpenRelated || req.canOpenRelated(path)) ? path+'?project='+id : null;
  const today=available('/ros/learn','field','today');
  const grow=available('/ros/grow/learn','seo','grow');
  const owner=directOwner(req.auth);
  const marketHref=grow && owner && can(req.auth,'write') && can(req.auth,'admin') &&
    (!req.packScope || req.packScope.canManageTeam) && (!req.ros || req.ros.access?.grow==='full')
    ? grow+'&tab=market' : null;
  const path=req.routeOptions?.url || '';
  const fromToday=path==='/ros/today'||path==='/library/app/today';
  const fromGrow=path==='/ros/grow'||req.params?.id==='grow';
  const learnHref=fromGrow || (owner&&!fromToday) ? grow||today : today||grow;
  return {learnHref,marketHref};
}

// Classic may have skipped the ROS seat lookup. The owner role is fixed.
// Never do a second lookup on native pages or resolve a seat for an absent link.
export async function resolveLearnLinks(req,projectId) {
  const links=learnLinks(req,projectId);
  if(!links.learnHref || req.ros || req.packScope || directOwner(req.auth))return links;
  const ros=await rosContext(req.auth,{optionalAssignment:req.uiLibraryMode!=='preview'});
  return learnLinks({auth:req.auth,apps:req.apps,routeOptions:req.routeOptions,params:req.params,ros},projectId);
}

export function learnSearch(links,query) {
  const text=String(query||'').trim().toLowerCase();
  if(!text)return links;
  const words=text.split(/[^a-z0-9]+/).filter(Boolean);
  if(!words.length)return hidden();
  const hits=learningTools(links).filter(tool=>{
    const labels=[tool.name,tool.keywords,tool.description].join(' ').toLowerCase();
    return words.every(w=>labels.includes(w));
  });
  const match=href=>hits.some(tool=>tool.route===href)?href:null;
  return {learnHref:match(links.learnHref),marketHref:match(links.marketHref)};
}
