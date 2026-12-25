// Keep the home payload small. Pinned IDs are preferences, never grants.
// The browser only receives links authorized for the selected business.
import { gameShelf } from '../learn/resume.js';
import { permissionsFor } from '../field/team.js';
import { directOwner } from '../launch/feature-panel.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { gateDecision } from '../ui/roles.js';
import { can } from '../security.js';
import { config } from '../config.js';
import { courses, personal } from '../learn/session.js';
import { canOpenRosPage } from './ros-request-scope.js';
import { widgetIdeas } from './widget-ideas.js';

export function screenModel(req,scope,links,grants,progress,shelf=null){
  const {apps,ros:seat}=req;
  const owner=directOwner(req.auth)&&(!seat || seat.access?.grow==='full');
  const canMoney=grants.has('money.view') && seat?.role?.costData!==false;
  const games=links.learnHref ? courses.map(({id,title})=>{
    const saved=progress.find(p=>p.track===id);
    const summary=!saved ? 'Open game' : saved.playing ? 'Continue · '+saved.steps+(saved.steps===1?' move':' moves') :
      saved.complete ? 'Completed · Play again' : saved.sessions ? saved.mastered+' of '+saved.total+' lessons passed' : 'Start game';
    return {id,title,summary,href:links.learnHref+'&track='+id};
  }) : [];
  const widgets=[];
  for(const {route,...idea} of widgetIdeas){
    if(route==='@market'){
      if(links.marketHref)widgets.push({...idea,href:links.marketHref,summary:shelf?.campaign?
        'Month '+shelf.campaign.played+' of '+shelf.campaign.turns:'Start campaign'});
    }else if(route.startsWith('@learn?track=')){
      const game=games.find(g=>route==='@learn?track='+g.id);
      if(game)widgets.push({...idea,href:game.href,summary:game.summary});
    }else{
      if(route.startsWith('/ros/grow/')&&!owner)continue;
      if(['assigned','own'].includes(seat?.role?.jobScope))continue;
      if(!canOpenRosPage(route,{apps,seat,grants,canMoney,gateDecision,areaDecision}))continue;
      widgets.push({...idea,href:route+'?project='+scope.projectId});
    }
  }
  if(!widgets.length)return null;
  return {
    key:[scope.workspaceId,scope.userId,scope.projectId].join('.'),games,widgets,
    shelf,
    snapshotHref:directOwner(req.auth)?'/api/v1/projects/'+scope.projectId+'/widgets':null,
    completed:progress.filter(p=>p.complete).length,
    sessions:progress.reduce((n,p)=>n+p.sessions,0),
    passed:progress.reduce((n,p)=>n+p.mastered,0),
    total:progress.reduce((n,p)=>n+p.total,0),
  };
}

export async function homeScreens(req,project,links){
  const auth=req.auth;
  if(!config.rosFullSuite?.enabled || !project?.id || auth?.kind!=='session' || !auth.user?.id ||
    auth.internal || auth.support || auth.impersonator || !can(auth,'read'))return null;
  const scope={workspaceId:auth.workspace.id,userId:auth.user.id,projectId:project.id};
  try{
    const grants=await permissionsFor(scope);
    const [progress,shelf]=links.learnHref ?
      await Promise.all([personal(scope),gameShelf(scope,links.marketHref)]) : [[],null];
    return screenModel(req,scope,links,grants,progress,shelf);
  }catch(err){
    req.log?.warn({code:err.code},'Home screens unavailable');
    return null;
  }
}
