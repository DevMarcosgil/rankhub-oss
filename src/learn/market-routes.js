import { pilotPage } from './market-pilot-routes.js';
import { trainingPage } from './navigation.js';
// A private lab on the existing Play & Learn screen. Only an explicit, separately
// confirmed refresh reaches the existing provider queue. Orders are pure game inputs.
import { createHash } from 'node:crypto';
import { one } from '../db.js';
import { fail } from '../crm/store.js';
import { appsFor } from '../entitlements.js';
import { can } from '../security.js';
import { directOwner } from '../launch/feature-panel.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { channelOutlook } from './market-channels.js';
import { strategyOutlook } from './market-strategy.js';
import { territoryOutlook } from './market-opportunities.js';
import { hiringOutlook } from './market-hiring.js';
import { marketMilestones } from './market-milestones.js';
import { compare } from './market-compare.js';
import { marketReport, marketReportCsv } from './market-report.js';
import { start, quote, marketOverhead } from './market-engine.js';
import { getMarket,saveMarket } from './market-store.js';
import { marketSources } from './market-sources.js';
import { advise,adviseOrder,advisorBrief } from './market-advisor.js';
import { refreshStatus,requestRefresh } from './market-refresh.js';

export const marketAccess=req=>req.routeOptions.url==='/ros/grow/learn' && directOwner(req.auth) &&
  req.packScope.canManageTeam && can(req.auth,'write') && req.apps?.has('seo') &&
  (!req.ros || req.ros.access?.grow==='full');
function number(value,key) {
  if(!['number','string'].includes(typeof value)||!/^\d{1,10}$/.test(String(value))) fail(400,'Check the whole number for '+key+'.');
  return Number(value);
}
function vertical(key) {
  if(key!==undefined && !['realty','services'].includes(key))fail(400,'Choose a business type.');
  return key;
}
function edits(base,b) {
  const setup=structuredClone(base);
  const read=(key,fallback)=>b[key]===undefined?fallback:number(b[key],key);
  const company=(firm,k)=>{
    for(const key of ['cash','staff','seo','vans','stock']) firm[key]=read(k+'_'+key,firm[key]);
    if(k!=='player')firm.style=b[k+'_style']??firm.style;
  };
  company(setup.player,'player');
  setup.rivals.forEach((r,i)=>company(r,'rival'+i));
  setup.areas.forEach((r,i)=>{
    r.demand=read('area'+i+'_demand',r.demand);
    r.competition=read('area'+i+'_competition',r.competition);
  });
  setup.goal=b.goal??setup.goal;
  setup.turns=read('turns',setup.turns);
  setup.difficulty=b.difficulty??setup.difficulty;
  setup.seed=read('seed',setup.seed);
  if(b.solo==='yes')Object.assign(setup.player,{staff:1,vans:setup.vertical==='services'?1:0,stock:setup.vertical==='services'?8:0});
  if(b.extraRival){
    const extra={name:b.extraRival,staff:8,vans:5,stock:40,cash:75000,seo:75,style:'expansion'};
    company(extra,'extra');setup.rivals.push(extra);
  }
  if(b.extraArea){
    setup.areas.push({name:b.extraArea,lat:null,lng:null,demand:read('extraDemand',30),competition:read('extraCompetition',50)});
  }
  return start(setup).setup;
}
function orderFrom(body) {
  const result={focus:body.focus,difficulty:body.difficulty};
  for(const key of ['area','ads','prospect','seo','hire','train','vans','stock','price'])result[key]=number(body[key]??0,key);
  return result;
}
function stampFor(s,setup){
  // Reject stale forms after an evidence change or a submitted vertical switch.
  return createHash('sha256').update(JSON.stringify([s.workspaceId,s.projectId,setup])).digest('hex');
}
function suggested(state){
  const p=state.players[0],service=state.setup.vertical==='services';
  const available=Math.max(0,p.cash);
  const stock=service?Math.min(5000-p.stock,Math.max(0,Math.min(9*p.vans,9*p.staff)-p.stock),Math.floor(available/85)):0;
  return {area:p.last?.order.area??0,price:100,focus:'local',prospect:12,seo:4,stock,
    ads:Math.min(300,Math.floor((available-stock*85)/10)),train:0,vans:0,hire:0,difficulty:state.difficulty};
}
export async function marketPage(req,reply) {
  const s=req.packScope,b=req.body||{},posted=req.method==='POST';
  const json=req.query.format==='json';
  const home='/ros/grow/learn?project='+s.projectId;
  const url=home+'&tab=market';
  if(!marketAccess(req) || !(await appsFor(s.workspaceId)).has('seo'))
    return reply.code(403).send({error:'A signed-in owner with Grow and SEO access is required.'});
  const pilot=req.query.mode==='pilot';
  const allowed=pilot?['pilot','calendar']:['report'];
  if(req.query.track!==undefined||(req.query.download!==undefined && (posted||!allowed.includes(req.query.download))))
    return reply.code(400).send({error:'Open a separate training track to use that option.'});
  const project=await one('SELECT id,name,brand_key FROM projects WHERE workspace_id=? AND id=?',[s.workspaceId,s.projectId]);
  if(!project)return reply.code(404).send({error:'Business not found.'});
  const shell=buildRosNativeShellLocals(req,{project,projects:[project]},{projectId:s.projectId,classicHref:pilot?url+'&mode=pilot':url,backHref:home,backLabel:'Play & Learn'});
  if(pilot)return pilotPage(req,reply,{...shell,url,home,project,projectId:s.projectId});
  let view,setup,stamp,forecast=null,comparison=null,hiring=null,outlook=null,channels=null,opportunities=null,order,notes=[],status=null,notice='';
  const render=(error='')=>{
    const {state}=view;
    const draft=setup||state.setup;
    const milestones=setup?null:marketMilestones(state,view.history);
    const data={...view,setup:setup||null,stamp,forecast,comparison,hiring,outlook,channels,opportunities,milestones,notes,status,notice};
    if(json)return data;
    const report=setup?null:marketReport(view);
    // Keep the owner's comparison assumptions through quotes, errors and
    // other previews. A stale month discards the entire draft together.
    const preferences=order?{
      months:['3','6','12'].includes(String(b.horizon))?Number(b.horizon):3,
      goal:['profit','reach','resilience'].includes(b.priority)?b.priority:draft.goal,
      reserve:['string','number'].includes(typeof b.reserve)?String(b.reserve).slice(0,10):0,
    }:{months:3,goal:draft.goal,reserve:0};
    return trainingPage(req,reply,'ros/page-market-game.ejs','Market Campaign',{...shell,...data,url,project,home,report,preferences,marketOverhead,projectId:s.projectId,error,
      brief:advisorBrief(draft,setup?null:state),order:order||(!setup?suggested(state):null),
      canReport:!!req.canOpenRelated?.('/ros/grow/market'),canMap:!!req.canOpenRelated?.('/ros/grow/territories')});
  };
  try {
    const choice=vertical(posted?b.vertical:req.query.vertical);
    view=await getMarket(s);
    const {state,revision}=view;
    if(req.query.download==='report'){
      const report=marketReport(view);
      if(!report)return reply.code(409).send({error:'Play at least one month before downloading a report.'});
      return reply.type('text/csv; charset=utf-8')
        .header('Content-Disposition','attachment; filename="market-campaign-month-'+state.month+'.csv"')
        .send(marketReportCsv(report));
    }
    if(!posted?(!state||req.query.mode==='setup'):['start','advise','refresh'].includes(b.action)) {
      const origin=await marketSources(s,choice,req);
      stamp=stampFor(s,origin);
      setup=origin;
      status=await refreshStatus(s);
      if(!posted)return render();
      if(b.action==='refresh'){
        const queued=await requestRefresh(s,b);
        notice=queued.message;
        status=await refreshStatus(s);
        return render();
      }
      if(stamp!==b.stamp)fail(409,'The source snapshot changed. Review the new figures before starting.');
    }
    if(!posted)return render();
    if(number(b.revision,'revision')!==revision)fail(409,'The saved month changed. Reload before playing.');
    let payload=null;
    if(b.action==='start'||b.action==='advise'){
      const input=edits(setup,b);
      if(b.action==='advise'){
        const draft=advise(input,b.advice);
        // Additional custom rows are submitted separately on the final form.
        if(b.extraArea||b.extraRival)fail(400,'Preview AI settings first, then add any extra area or rival.');
        setup=draft.setup;notes=draft.notes;
        return render();
      }
      payload=input;
      setup=input;
    } else if(!state)fail(409,'Start a campaign before choosing a month.');
    else if(['step','quote','compare','hiring','coach','outlook','channels','territories'].includes(b.action)){
      const input=orderFrom(b);
      order=input;
      forecast=quote(state,order);
      if(b.action==='outlook'||b.action==='channels'){
        const settings={months:number(b.horizon??3,'forecast length'),reserve:number(b.reserve||0,'cash reserve'),
          goal:b.priority??state.setup.goal};
        if(b.action==='channels')channels=await channelOutlook(state,order,settings);
        else outlook=await strategyOutlook(state,order,settings);
      }
      if(b.action==='territories')opportunities=territoryOutlook(state,order);
      if(b.action==='compare')comparison=compare(state,order);
      if(b.action==='coach')comparison=compare(state,order,adviseOrder(state,b.proposal));
      if(b.action==='hiring')hiring=hiringOutlook(state,order);
      if(b.action!=='step')return render();
      payload=input;
    } else if(b.action==='rewind') payload=number(b.month,'month');
    else if(b.action==='fork')payload={id:number(b.id,'archive'),month:number(b.month,'month')};
    else if(b.action!=='replay')fail(400,'Choose a campaign action.');
    if(state && ['start','replay','rewind','fork'].includes(b.action) && b.confirm!=='yes')
      fail(400,'Confirm that you want to replace the active timeline.');
    const saved=await saveMarket(s,revision,b.action,payload);
    return json?{...saved,milestones:marketMilestones(saved.state,saved.history)}:reply.redirect(url+(b.action==='step'?'#report':'#campaign'),303);
  }catch(e){
    if(!e.crm)throw e;
    reply.code(e.statusCode);
    if(json||!view||(!setup&&!view.state)||![400,409].includes(e.statusCode))return reply.send({error:e.message});
    if(e.statusCode===409)order=null;
    return render(e.message);
  }
}
