// Monthly planning is a private, read-only projection of existing observations.
// Never pass the underlying map, source documents, CRM records or plan notes
// through to the view. MLS-derived aggregates are a separate screen-only view.
import { appsFor } from '../entitlements.js';
import { marketDomain } from '../seo/market-evidence.js';
import { campaignBook } from './campaign-store.js';
import { mode,scoreCampaign,tactics } from './campaign-engine.js';
import { companyBoard } from './company-profiles.js';
import { readTerritories } from './territory-store.js';
import { priorMonth } from './territory-board.js';
import { readRealtySales } from './realty-sales.js';
import { compareNeighborhoods } from './realty-board.js';
import { monthOf,utcToday,areaKey } from './realty-import.js';
import { ownerGrowShell } from './strategy-navigation.js';

const keys=['leads','qualified','won','hours','spent','revenue','costs'];
const period=(r,month)=>r.day.slice(0,7)===month;
const countBy=(rows,key)=>rows.reduce((n,row)=>n+row[key],0);
function totals(rounds) {
  if(!rounds.length) return null;
  const value=Object.fromEntries(keys.map(k=>[k,countBy(rounds,k)]));
  const contribution=value.revenue-value.costs-value.spent;
  return {...value,rounds:rounds.length,contribution,
    perHour:value.hours?Math.round(100*contribution/value.hours):null,
    cac:value.won?Math.round(value.spent/value.won):null};
}

export function campaignReview(campaigns,vertical,month,today) {
  const previousMonth=priorMonth(month);
  const earlier=[],current=[],results=[];
  for(const c of campaigns) {
    if(c.started.slice(0,7)>month) continue;
    const toDate=c.rounds.filter(r=>r.day<=today&&r.day.slice(0,7)<=month);
    const active=toDate.filter(r=>period(r,month));
    current.push(...active);
    earlier.push(...toDate.filter(r=>period(r,previousMonth)));
    const currentPeriod=month===today.slice(0,7);
    const ongoing=currentPeriod&&['active','paused'].includes(c.state);
    if(!active.length&&!ongoing&&c.started.slice(0,7)!==month) continue;
    // Re-score through the selected month. Current campaign states must not
    // be projected backwards across unrecorded pause/resume decisions.
    const score=scoreCampaign(c.plan,toDate);
    const {remaining,timeLeft,contribution,won,qualified}=score.totals;
    const gap=Math.max(0,c.plan.wins-won);
    const required=Math.ceil(Math.max(0,-contribution)/c.plan.margin);
    const action=score.constrained?'Freeze additional spending and review the variance.':
      score.success?'Verify repeatability on a second date before adding budget.':score.step[1];
    results.push({id:c.id,label:tactics[vertical][c.plan.tactic][0],monthly:totals(active),
      cap:c.plan.cap,remaining,hoursRemaining:timeLeft,constrained:score.constrained,success:score.success,
      margin:c.plan.margin,breakEven:score.totals.breakEven,required,gap,qualifiedGap:Math.max(0,c.plan.goal-qualified),
      action,state:currentPeriod?c.state:null,overdue:currentPeriod&&c.overdue});
  }
  results.sort((a,b)=>Number(b.constrained)-Number(a.constrained)||Number(b.overdue)-Number(a.overdue)||
    (b.monthly?.spent||0)-(a.monthly?.spent||0)||a.id-b.id);
  return {current:totals(current),previous:totals(earlier),rows:results.slice(0,10),total:results.length,
    constrained:results.filter(c=>c.constrained).length,successful:results.filter(c=>c.success).length,
    overdue:results.filter(c=>c.overdue).length};
}

export function serviceReview(data) {
  const {movement,diagnostics}=data;
  const summary=movement.summary;
  const close=countBy(movement.cells,'close');
  const opportunities=movement.cells.filter(c=>c.close>0).length;
  const ranked=movement.companies.filter(c=>marketDomain(c.domain)).map(c=>({
    domain:marketDomain(c.domain),gained:c.gained,lost:c.lost,first:c.first,close:c.close,
  }));
  const areas=data.areas.map(a=>{
    const blocked=a.resources?.shortages>0;
    const change=a.movement.delta;
    const step=blocked?'Resolve crew or material shortages first':
      a.measurements<5?'Collect a larger grid':
      change!=null&&change<0?'Review lost first positions':
      !a.leads?'Check the leading service pages':
      a.jobs==null?'Verify delivery capacity':
      a.jobs<3?'Review the inquiry-to-job handoff':
      !a.ready?'Confirm crew and stock availability':'Price a limited adjacent test';
    return {id:a.id,points:a.points,observations:a.measurements,first:a.first,top3:a.top3,leads:a.leads,
      matched:a.movement.count,change,jobs:a.jobs,blocked,step};
  }).sort((a,b)=>Number(b.blocked)-Number(a.blocked)||(a.change??0)-(b.change??0)||b.observations-a.observations);
  return {summary,ranked:ranked.slice(0,8),close,opportunities,locations:movement.cells.length,
    net:summary.matched?summary.taken-summary.lost:null,areas:areas.slice(0,10),totalAreas:areas.length,
    blocked:areas.filter(a=>a.blocked).length,hasResources:data.resourcesEnabled,failed:diagnostics.failed,
    truncated:!!(diagnostics.moreJobs||diagnostics.truncated)};
}

// Public business domains only. Free text, source links and any personnel
// evidence remain in the owner's company register. Restricted BBB data is
// excluded even if an owner recorded commercial permission for in-app use.
export function companyReview(data,ranked) {
  const preferred=new Set(ranked.map(c=>c.domain));
  const rows=[];
  for(const company of data.companies) {
    const domain=marketDomain(company.domain);
    if(!domain) continue;
    const measured=company.metrics.filter(m=>m.value!=null&&!m.metric.startsWith('bbb_'));
    const changed=measured.filter(m=>m.delta!=null&&m.delta!==0);
    const metrics=measured.sort((a,b)=>Number(!!b.delta)-Number(!!a.delta)||
      Number(b.previous!=null)-Number(a.previous!=null)||b.observedOn.localeCompare(a.observedOn))
      .slice(0,4).map(m=>({metric:m.metric,kind:m.kind,label:m.label,value:m.value,unit:m.unit,previous:m.previous,
        delta:m.delta,observedOn:m.observedOn,channel:m.channel}));
    const permits=company.permits.map(p=>({city:p.city,basis:p.basis,count:p.count,delta:p.delta,partial:p.partial}));
    if(!metrics.length&&!permits.length&&!company.roles) continue;
    rows.push({domain,metrics,permits:permits.slice(0,3),roles:company.roles,changed:changed.length,ranked:preferred.has(domain)});
  }
  rows.sort((a,b)=>Number(b.ranked)-Number(a.ranked)||b.changed-a.changed||a.domain.localeCompare(b.domain));
  return {rows:rows.slice(0,6),limited:data.limited||rows.length>6};
}

const reliableLeader=side=>{
  if(!side?.leaders?.length||side.hhi==null||side.leaders[0].count===side.leaders[1]?.count) return null;
  return areaKey(side.leaders[0].name);
};
export function realtyReview(current,previous) {
  if(!current.connected||current.expired||current.feed?.blocked) return {
    available:false,reason:current.expired?'Source permission expired. Renew authorization before reviewing sales.':
      current.feed?.blocked?'The data source is blocked. Check the refresh and access settings.':
      'Connect an authorized source to review sales activity.'};
  if(!current.areas.length) return {available:false,reason:'No observations for this month. Review the coverage window.'};
  const valid=previous?.connected&&!previous.expired&&!previous.feed?.blocked&&previous.version===current.version;
  const comparable=valid&&current.coverage&&previous.coverage;
  const before=new Map((valid?previous.areas:[]).map(a=>[areaKey(a.name),a]));
  const analysis=compareNeighborhoods(current.areas,valid?previous.areas:[]);
  const changes={listing:{matched:0,changed:0},buyer:{matched:0,changed:0}};
  const rows=analysis.areas.map(a=>{
    const last=before.get(areaKey(a.name));
    if(comparable&&current.namesLicensed&&previous.namesLicensed) {
      for(const side of ['listing','buyer']) {
        const old=reliableLeader(last?.competition?.[side]);
        const next=reliableLeader(a.competition?.[side]);
        if(old&&next) {
          changes[side].matched++;
          if(old!==next) changes[side].changed++;
        }
      }
    }
    const open=a.opening?.qualified===true||a.opportunity;
    const advice=a.opening?.qualified?a.opening.action:a.next[1];
    return {name:a.name,closed:a.closed,delta:comparable?a.change:null,
      newListings:a.newListings,supplyMonths:a.supplyMonths,active:a.active,
      turnover:a.turnoverPct,momentum:a.momentum,open,advice};
  }).sort((a,b)=>Number(b.open)-Number(a.open)||b.closed-a.closed);
  const matched=rows.filter(a=>a.delta!=null);
  return {available:true,asOf:current.asOf,through:current.dataThrough,coverage:current.coverage,
    comparisons:matched.length,total:rows.length,closed:countBy(rows,'closed'),
    delta:matched.length?countBy(matched,'delta'):null,opportunities:rows.filter(a=>a.open).length,
    median:analysis.medianRate,peers:analysis.peerCount,changes,rows:rows.slice(0,8)};
}

export function plays(vertical,outcomes,market) {
  const m=outcomes.current;
  const realty=vertical==='realty';
  const decision=outcomes.constrained?'Hold expansion until spend and hours are inside an approved plan.':
    !m?'Set a single test with a cash limit, an hours limit and a weekly review.':
    m.contribution<=0?'Reconcile receipts and costs before committing more cash.':
    !outcomes.successful?'Close the largest gap to goal before expanding.':
    'Repeat the profitable test on a separate date before expanding.';
  return [
    {role:'Owner',task:decision,check:'Record a continue, change or stop decision at the next review.'},
    {role:realty?'Broker':'Marketing',task:realty?
      'Check source rights and broker approvals. Offer the same educational resource to all eligible participants.':
      !market.summary.matched?'Repeat the same search grid in the next period to establish a comparison.':
      market.summary.lost?'Review the leading listings at lost points and test one service page correction.':
      market.close?'Compare business profiles where you rank second or third and verify service categories.':
      'Test one more relevant service on the same grid.',
      check:realty?'Track consultations and signed representation separately.':'Compare matched first positions and qualified inquiries.'},
    {role:realty?'Client service':'Operations',task:market?.blocked?
      'Clear shortages in the resource board before accepting work in another area.':
      realty?'Reserve appointment time and check the follow-up process for new inquiries.':
      'Check the crew schedule, travel time and stock before issuing a promotion.',
      check:'Review the time used against the remaining hours.'},
    {role:'Finance',task:!m?.won?'Delay acquisition cost comparisons until a customer is recorded.':
      'Verify cash collected, variable costs and acquisition spending against the campaign records.',
      check:'Compare contribution per hour before moving the next dollar.'},
  ];
}

export function mountMarketReview(app,preHandler,readResources) {
  app.get('/ros/grow/market-review',{preHandler},async(req,reply)=>{
    reply.header('Referrer-Policy','no-referrer').header('X-Robots-Tag','noindex, nofollow');
    const s=req.packScope;
    if(!s.canManageTeam||!(await appsFor(s.workspaceId)).has('seo')) return reply.code(403).send({error:'owner_required'});
    try{
      const today=utcToday();
      const month=monthOf(req.query.month??today.slice(0,7));
      if(month<'2000-01'||month>today.slice(0,7)) return reply.code(400).send({error:'invalid_month'});
      const vertical=mode(req.query.vertical);
      const old=priorMonth(month);
      const json=req.query.format==='json';
      if(req.query.format&&!['json','html'].includes(req.query.format)) return reply.code(400).send({error:'unsupported_format'});
      const {campaigns}=await campaignBook(s,vertical);
      const outcomes=campaignReview(campaigns,vertical,month,today);
      let market=null,licensed=null,companies=null;
      if(vertical==='services'){
        const field=!!req.apps.has('field')&&!!req.apps.has('crm')&&(!req.ros||req.ros.access?.jobs==='full')&&!!req.canOpenRelated?.('/ros/jobs');
        const roster=field&&readResources&&req.canOpenRelated?.('/ros/grow/resources')?await readResources(s):null;
        const data=await readTerritories(s,{month},{field,resources:roster?.territories});
        market=serviceReview(data);
        companies=companyReview(await companyBoard(s,month),market.ranked);
      }else if(!json){
        const current=await readRealtySales(s,month);
        const previous=current.connected&&current.areas.length&&current.coverage?await readRealtySales(s,old):null;
        // A mid-read revocation or a different source invalidates the comparison.
        licensed=previous&&(!previous.connected||previous.version!==current.version)?
          {available:false,reason:'Source access changed. Reload after checking permissions.'}:realtyReview(current,previous);
      }
      const report={vertical,month,previousMonth:old,today,partial:month===today.slice(0,7),
        outcomes,market,companies,plays:plays(vertical,outcomes,market)};
      if(json) return report;
      return reply.view('ros/page-market-review.ejs',{
        ...await ownerGrowShell(req,s.projectId),projectId:s.projectId,report,licensed,
      });
    }catch(e) {
      if(!e.crm) throw e;
      return reply.code(e.statusCode).send({error:e.message});
    }
  });
}
