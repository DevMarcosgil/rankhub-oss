// Deliberately narrower than the owner screens. Only project ID, calendar
// values, numeric aggregates and our own fixed instructions may cross this
// boundary. Never spread a DB record, map label or strategy note into output.
import { txRetry } from '../crm/store.js';
import { normalizeRuns, summarizeSignals } from '../ros/territory-signals.js';
import { priorMonth, evaluateArea } from '../ros/territory-board.js';
import { marketMovement } from '../ros/market-movement.js';
import { scoreCampaign, tactics } from '../ros/campaign-engine.js';

const monthPattern=/^20\d{2}-(0[1-9]|1[0-2])$/;
const pct=(n,d)=>d ? Math.round(n*1000/d)/10 : null;
const present=(n,value)=>n ? value : null;
const parse=v=>typeof v==='string' ? JSON.parse(v) : v;
const count=(rows,predicate)=>rows.filter(predicate).length;

async function mapSummary(db,ids,month,previous) {
  // Same two-month window, point limits and matching rules as the owner
  // territory map. Do not query any job, team, customer or licensed feed.
  const runs=await db.all(`SELECT r.id,r.project_id,r.keyword,r.grid,r.run_at FROM map_rank_runs r
    JOIN projects p ON p.id=r.project_id WHERE p.workspace_id=? AND p.id=?
      AND r.run_at>=? AND r.run_at<DATE_ADD(?,INTERVAL 1 MONTH) AND r.run_at<=UTC_TIMESTAMP()
    ORDER BY r.run_at DESC,r.id DESC LIMIT 501`,[...ids,previous+'-01',month+'-01']);
  const diagnostics={};
  const rows=normalizeRuns(runs,diagnostics).filter(row=>Math.abs(row.lat)<=85);
  const now=rows.filter(row=>row.month===month);
  const before=rows.filter(row=>row.month===previous);
  const {first,top3,measurements:n,points,keywords}=summarizeSignals(now);
  const {summary:m,cells}=marketMovement(now,before);
  const places=await db.all(`SELECT lat,lon,radius_km FROM strategy_areas
    WHERE workspace_id=? AND project_id=? AND archived_at IS NULL`,ids);
  const territories={saved:places.length,unknown:0,scout:0,contested:0,leading:0};
  for (const area of places) {
    const {tier}=evaluateArea({lat:+area.lat,lon:+area.lon,radiusKm:+area.radius_km},now,before,null,null);
    if (tier==='lead'||tier==='cross') territories.leading++;
    else if (tier==='contested') territories.contested++;
    else if (tier==='scout') territories.scout++;
    else territories.unknown++;
  }
  return {
    samples:n,locations:points,searches:keywords,firstPct:pct(first,n),topThreePct:pct(top3,n),
    closeToFirst:present(n-m.ambiguous,cells.reduce((sum,cell)=>sum+cell.close,0)),
    movement:{
      matched:m.matched,ambiguous:m.ambiguous,newSamples:m.newPoints,
      gained:present(m.matched,m.taken),lost:present(m.matched,m.lost),held:present(m.matched,m.defended),
      netFirst:present(m.matched,m.taken-m.lost),rivalChanges:present(m.matched,m.changed),
    },territories,
    coverage:{
      runLimitReached:runs.length>500,omissions:diagnostics.invalid+diagnostics.failed+diagnostics.empty,
      truncated:diagnostics.truncated>0,superseded:diagnostics.superseded,
    },
  };
}

function changes(rows,key) {
  const measured=rows.filter(r=>r[key]!=null);
  const paired=measured.filter(r=>r['prior_'+key]!=null);
  const n=paired.length;
  return {measured:measured.length,comparable:n,
    growing:present(n,count(paired,r=>Number(r[key])>Number(r['prior_'+key]))),
    declining:present(n,count(paired,r=>Number(r[key])<Number(r['prior_'+key]))),
    unchanged:present(n,count(paired,r=>Number(r[key])===Number(r['prior_'+key]))),
  };
}
async function rivalSummary(db,ids,month,previous) {
  const rows=await db.all(`SELECT a.organic_etv AS traffic,b.organic_etv AS prior_traffic,
      a.organic_count AS terms,b.organic_count AS prior_terms
    FROM projects p JOIN competitor_watch w ON w.project_id=p.id
    LEFT JOIN competitor_snapshots a ON a.project_id=p.id AND a.domain=w.domain AND a.month=?
    LEFT JOIN competitor_snapshots b ON b.project_id=p.id AND b.domain=w.domain AND b.month=?
    WHERE p.workspace_id=? AND p.id=?`,[month,previous,...ids]);
  return {watched:rows.length,organic:changes(rows,'traffic'),keywords:changes(rows,'terms')};
}

function funnel(rounds) {
  function sum(metric) {
    if(!rounds.length) return null;
    return rounds.reduce((total,r)=>{
      if(!Number.isSafeInteger(r[metric]) || r[metric]<0) throw new Error('invalid_tally');
      return total+r[metric];
    },0);
  }
  return {rounds:rounds.length,inquiries:sum('leads'),qualified:sum('qualified'),wins:sum('won')};
}

// A sale this month may close an inquiry from an earlier month. Ratios are
// defined over cumulative records only. Status and limits are always current.
function campaignSummary(rows,month,previous,today,vertical) {
  const all=[];
  const byTactic=Object.keys(tactics[vertical]).map(tactic=>({tactic,campaigns:0,entries:[]}));
  const current={total:rows.length,active:0,paused:0,finished:0,stopped:0,overLimit:0,overdue:0,unmeasured:0};
  for (const r of rows) {
    if (!['active','paused','finished','stopped'].includes(r.state)) throw new Error('invalid_state');
    current[r.state]++;
    const rounds=parse(r.rounds_json);
    if(!Array.isArray(rounds) || rounds.length>13) throw new Error('invalid_rounds');
    all.push(...rounds);
    const plan=parse(r.plan_json);
    const group=byTactic.find(g=>g.tactic===plan.tactic);
    const selected=rounds.filter(round=>round.day.slice(0,7)===month);
    if(group && selected.length) {
      group.campaigns++;
      group.entries.push(...selected);
    }
    if (r.state==='active'||r.state==='paused') {
      const {constrained}=scoreCampaign(plan,rounds);
      if(constrained) current.overLimit++;
      if(!rounds.length) current.unmeasured++;
      const next=new Date(r.started+'T00:00:00Z');
      next.setUTCDate(next.getUTCDate()+7*(rounds.length+1));
      if(r.state==='active' && next.toISOString().slice(0,10)<today) current.overdue++;
    }
  }
  const period=m=>funnel(all.filter(round=>round.day.slice(0,7)===m));
  const lifetime=funnel(all);
  return {current,period:period(month),previous:period(previous),
    byTactic:byTactic.filter(g=>g.campaigns).map(g=>({tactic:g.tactic,campaigns:g.campaigns,...funnel(g.entries)})),
    lifetime:{...lifetime,qualifiedPct:pct(lifetime.qualified,lifetime.inquiries),closePct:pct(lifetime.wins,lifetime.qualified)}};
}

function decisionsFor({projectId:id,month,map,competitors,campaigns}) {
  const actions=[];
  const mapLink='/ros/grow/territories?project='+id+'&month='+month;
  const marketLink='/ros/grow/market?project='+id+'&month='+month;
  const add=(priority,role,code,metric,value,instruction,stopWhen,href,vertical=null)=>{
    actions.push({priority,role,code,metric,value,instruction,stopWhen,href,vertical});
  };
  for (const vertical of ['services','realty']) {
    const {current,lifetime}=campaigns[vertical];
    const link='/ros/grow/campaigns?project='+id+'&vertical='+vertical;
    const campaign=(priority,role,code,metric,value,instruction,stopWhen)=>
      add(priority,role,code,'campaigns.'+vertical+'.'+metric,value,instruction,stopWhen,link,vertical);
    if(current.overLimit) campaign(1,'finance','review_limits','current.overLimit',current.overLimit,
      'Hold expansion. Compare recorded effort and spending with the original limits.',
      'Resolve the variance before another test.');
    if(current.overdue) campaign(2,'operations','review_backlog','current.overdue',current.overdue,
      'Review open campaigns and reconcile missing results with the owner.',
      'Every overdue round has a recorded outcome or a documented pause.');
    if(current.unmeasured) campaign(3,'operations','establish_baseline','current.unmeasured',current.unmeasured,
      'Confirm tracking before the first review. Separate unanswered inquiries from zero inquiries.',
      'The first result is documented or the experiment is closed.');
    if (lifetime.rounds && !lifetime.inquiries) campaign(3,'marketing','check_discovery','lifetime.inquiries',0,
      'Test the inquiry path end to end and confirm reporting coverage.',
      'An inquiry reaches the expected queue and can be attributed.');
    else if(lifetime.inquiries && !lifetime.qualified) campaign(3,'sales','check_fit','lifetime.qualified',0,
      'Review how the offer matches the market and how inquiries qualify.',
      'The team agrees on a qualification rule and a test of the offer.');
    else if(lifetime.qualified && !lifetime.wins) campaign(3,'sales','review_conversion','lifetime.wins',0,
      'Check response times, follow-up and objections before changing the offer.',
      'A review identifies a specific bottleneck and a follow-up measure.');
    else if(lifetime.wins) campaign(4,'sales','review_repeatability','lifetime.closePct',lifetime.closePct,
      'Compare results across review dates. Check capacity and contribution before recommending growth.',
      'The owner can distinguish recurring results from a single win.');
  }
  if(!map.territories.saved) add(2,'owner','define_territory','map.territories.saved',0,
    'Choose a service area and one relevant search to benchmark.',
    'The owner has defined the first territory and a repeatable search.',mapLink);
  if(!map.samples || !map.movement.matched || map.coverage.truncated) add(3,'marketing','check_coverage',
    'map.movement.matched',map.movement.matched,'Check for a comparable grid in both months before interpreting rank changes.',
    'Both months cover the same searches and sample points with known limits.',mapLink);
  if(map.movement.lost>0) add(2,'marketing','diagnose_losses','map.movement.lost',map.movement.lost,
    'Inspect lost first positions and check whether service information changed.',
    'Identify one factual correction and a comparable follow-up measurement.',mapLink);
  if(map.closeToFirst>0) add(3,'marketing','review_near_wins','map.closeToFirst',map.closeToFirst,
    'Inspect second and third positions. Compare relevance before drafting a change.',
    'The owner can name a measurable improvement to test.',mapLink);
  if(!competitors.organic.comparable || competitors.organic.growing) add(3,'strategy',
    competitors.organic.comparable?'compare_rival_movement':'establish_benchmark',
    'competitors.organic.comparable',competitors.organic.comparable,
    'Compare watched sites over consecutive months. Treat traffic estimates as a signal for further research.',
    'The comparison covers the same sites and two consecutive months.',marketLink);
  // An empty board still needs a decision for each function. Avoid
  // substituting one vertical’s outcomes for the other.
  const campaignLink='/ros/grow/campaigns?project='+id;
  const fallback=(role,code,metric,value,instruction,stopWhen,href)=>{
    if(!actions.some(a=>a.role===role)) add(4,role,code,metric,value,instruction,stopWhen,href);
  };
  fallback('sales','define_qualification','map.territories.saved',map.territories.saved,
    'Define one qualified inquiry for the target area. Separate repeat contacts from new prospects.',
    'The owner has an unambiguous rule for counting inquiries and wins.',campaignLink);
  fallback('finance','set_limits','map.territories.saved',map.territories.saved,
    'Review the effort and cost limits of the next experiment. Check assumptions before allocating resources.',
    'The owner has a documented stop condition and a review date.',campaignLink);
  fallback('operations','check_capacity','map.territories.leading',map.territories.leading,
    'Compare service coverage with available capacity before committing to another market.',
    'Someone has verified the ability to handle additional work.',campaignLink);
  fallback('marketing','maintain_visibility','map.firstPct',map.firstPct,
    'Review which high-visibility searches generate qualified demand.',
    'A follow-up measurement includes both visibility and inquiry outcomes.',mapLink);
  fallback('strategy','check_market_mix','competitors.watched',competitors.watched,
    'Review the breadth of the competitor benchmark and separate directories from providers.',
    'The comparison group reflects the same service and market.',marketLink);
  add(5,'owner','review_next_test','map.territories.leading',map.territories.leading,
    'Review one small experiment with sales, operations and finance. Set a measurable goal and a review date.',
    'The owner decides whether to hold, adjust or test. No automatic execution.',mapLink);
  return actions.sort((a,b)=>a.priority-b.priority);
}

// Optional practice view of this same owner's brief. Keep the aggregate
// evidence separate from fictional values. A saved search rank cannot tell us
// a competitor's budget, sales volume, market share or actual service area.
function simulationBrief({month,monthToDate,map,competitors,campaigns},vertical) {
  const {rounds,inquiries,qualified,wins}=campaigns[vertical].period;
  const {samples,topThreePct,coverage}=map;
  const {watched,organic}=competitors;
  const services=vertical==='services';
  const seo=topThreePct==null?25:20+Math.round(60*topThreePct/100);
  return {schemaVersion:1,readOnly:true,month,monthToDate,simulation:{
    vertical,
    evidence:{
      samples,topThreePct,limited:coverage.runLimitReached||coverage.truncated||coverage.omissions>0,
      watchedSites:watched,comparedSites:organic.comparable,growingSites:organic.growing,
      rounds,inquiries,qualified,wins,
    },
    starter:{
      turns:12,goal:'profit',difficulty:'even',
      player:{cash:12000,staff:1,vans:services?1:0,stock:services?8:0,seo},
      rivals:[{index:0,style:'balanced'}],areas:[{index:0,demand:services?30:12,competition:35}],
    },
    basis:'Search samples and website trends cover the project. Growth compares stored organic estimates with the previous month. Campaign counts cover the selected vertical only. Null means unknown. SEO uses 20 plus 60 times the top-three fraction, or 25 without samples. Other starting values are fictional. Visibility cannot establish market share or demand.',
    reply:'Propose only the starter JSON object for manual review. Use existing fields, whole numbers and zero-based indexes. Keep the first area and rival anonymous. Do not call other tools or take actions.',
  }};
}

export async function strategyBrief(scope,query) {
  const today=new Date().toISOString().slice(0,10);
  const currentMonth=today.slice(0,7);
  const month=query.month===undefined?currentMonth:query.month;
  const {simulation}=query;
  if (simulation!==undefined&&!['services','realty'].includes(simulation)) return {error:'invalid_simulation'};
  if (Object.keys(query).some(k=>k!=='month'&&k!=='simulation') || typeof month!=='string' ||
      !monthPattern.test(month) || month>currentMonth) return {error:'invalid_strategy_period'};
  const previous=priorMonth(month);
  const ids=[scope.workspaceId,scope.projectId];
  return txRetry(async db=>{
    const project=await db.get(`SELECT p.id FROM projects p
      JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.role='owner'
      JOIN users u ON u.id=m.user_id AND u.workspace_id=p.workspace_id AND u.role='owner'
      WHERE p.workspace_id=? AND p.id=? AND m.user_id=? AND u.deactivated_at IS NULL`,[...ids,scope.userId]);
    if (!project) return null;
    const map=await mapSummary(db,ids,month,previous);
    const competitors=await rivalSummary(db,ids,month,previous);
    const records=await db.all(`SELECT vertical,state,DATE_FORMAT(started,'%Y-%m-%d') AS started,plan_json,rounds_json
      FROM strategy_campaigns WHERE workspace_id=? AND project_id=?`,ids);
    const campaigns={};
    for(const vertical of ['services','realty']) campaigns[vertical]=campaignSummary(records.filter(r=>r.vertical===vertical),month,previous,today,vertical);
    const result={schemaVersion:1,projectId:project.id,month,previousMonth:previous,asOf:today,
      monthToDate:month===currentMonth,readOnly:true,map,competitors,campaigns};
    if(simulation) return simulationBrief(result,simulation);
    return {...result,decisions:decisionsFor(result),basis:{
      map:'Saved local search samples, latest usable result per search and point. Movement compares matched, unambiguous leaders. First position is visibility only.',
      coverage:'The two-month window includes up to 500 saved grids, 49 points per grid and 20 results per point. Territories may overlap.',
      competitors:'Currently watched sites with stored monthly estimates. Comparisons require adjacent months for each metric.',
      campaigns:'Owner-recorded rounds use UTC dates. Period and byTactic cover the selected month. Previous covers the prior month. Current status, limits and lifetime totals reflect today.',
      decisions:'Suggestions for human review, ordered by priority. Values refer to the named metric. Null means unavailable. No execution or external refresh.',
    }};
  });
}
