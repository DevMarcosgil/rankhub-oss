// Owner planning signals for REST and MCP. Never return a row, route supplied
// by a loader, free-text explanation, applicant, location or financial amount.
import { one } from '../db.js';
import { appsFor } from '../entitlements.js';
import { permissionsFor } from '../field/team.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { launchState } from '../seo/launch-studio.js';
import { licensePulse } from '../ros/license-store.js';
import { getSeason } from '../ros/strategy-turns.js';
import { strategyBrief } from './strategy-brief.js';
import { readJourney } from '../ros/business-journey.js';
import { readHiring } from '../ros/hiring-store.js';
import { readTrainingSummary } from '../ros/training-matrix.js';
import { loadWeekly } from '../ros/weekly-scorecard.js';
import { readRegister } from '../ros/ros-boardroom-register.js';
import { boardMetrics,boardPeriod,localToday,percent } from '../ros/ros-boardroom-metrics.js';
import { readStockSummary } from '../ros/stock-room.js';
import { readFleetReadiness } from '../ros/fleet-care.js';

const routes=['launch','licenses','strategy','territories','campaigns','journey','hiring','training','scorecard','board','stock','fleet'];
const count=(rows,fn)=>rows.filter(fn).length;
const numeric=n=>Number.isFinite(n)&&Math.abs(n)<=Number.MAX_SAFE_INTEGER?n:null;
const hundredths=n=>numeric(n)==null?null:n/100;
const indicator=b=>b?1:0;

// Undefined means no access. Null means there is a review page but the
// caller cannot safely consume figures for that section through this API.
export function operationsDashboard({projectId,vertical,asOf},views) {
  const sections={},decisions=[];
  for(const key of routes) {
    const view=views[key];
    if(view===undefined) {
      sections[key]={status:'unavailable',href:null,metrics:null,basis:'Requires the relevant app and owner permissions.'};
      continue;
    }
    const path=key==='training'?'hiring':key;
    const suffix=['strategy','territories','campaigns'].includes(key)?'&vertical='+vertical:key==='training'?'#training':'';
    const href='/ros/grow/'+path+'?project='+projectId+suffix;
    if(view===null) {
      sections[key]={status:'review',href,metrics:null,basis:'Review in the owner workspace. This report excludes restricted records.'};
      continue;
    }
    const show=(measured,data,basis)=>{
      const metrics=Object.fromEntries(Object.entries(data).map(([k,v])=>[k,numeric(v)]));
      sections[key]={status:measured?'ready':'empty',href,metrics,basis};
    };
    const suggest=(priority,reason,action)=>decisions.push({section:key,priority,reason,action,href});
    switch(key) {
      case 'launch': {
        const {brief,approved,checks,market}=view;
        const passed=count(checks,c=>c.done);
        show(brief,{draft:indicator(brief),approved:indicator(approved),checks:checks.length,passed,
          queries:market.total,researched:market.researched,withVolume:market.withVolume},
        'Current launch draft and saved research. Approval does not establish that a site is live.');
        if(!brief) suggest(2,'No launch draft is saved.','Describe one buyer, one service area and a contact method.');
        else if(market.researched<market.total) suggest(2,'Some target queries have no recorded research.','Check buyer intent and record a comparable local result before expanding the site.');
        else if(!approved||passed<checks.length) suggest(3,'The draft still needs review.','Verify claims, accessibility and the contact path before approving the draft.');
        break;
      }
      case 'licenses': {
        const {total,attention,soon,undated,research}=view;
        show(total,{total,attention,soon,undated,research},'Open register entries in the workspace time zone. Coverage depends on what the owner recorded.');
        if(attention) suggest(1,'A deadline is due today, expired or overdue.','Confirm eligibility with each authority before taking affected work.');
        else if(!total||soon||undated||research) suggest(2,'Coverage or renewal dates need confirmation.','Check applicable registrations, insurance and filing dates with the issuing offices.');
        break;
      }
      case 'strategy': {
        const {season,active,closed,available,earned,victories}=view;
        const overdue=count(active,m=>m.overdue);
        show(season,{season,active:active.length,closed:closed.length,overdue,available:available.length,
          earned:earned.length,victories:victories.length},'Current season for the selected industry. Earned decisions and completed paths span seasons.');
        if(overdue) suggest(1,'An active decision passed its review date.','Compare the recorded outcome with the original target before committing more resources.');
        else if(!active.length) suggest(3,'There is no open strategy decision.','Select one objective, set an effort limit and schedule a review.');
        break;
      }
      case 'territories': {
        const {samples,topThreePct,firstPct,territories,movement,coverage,closeToFirst}=view;
        show(samples,{samples,topThreePct,firstPct,closeToFirst,saved:territories.saved,leading:territories.leading,
          contested:territories.contested,unknown:territories.unknown,matched:movement.matched,gained:movement.gained,
          lost:movement.lost,omissions:coverage.omissions,limited:indicator(coverage.runLimitReached||coverage.truncated)},
        'Saved local search samples this UTC month. Movement compares matched locations and searches with last month. Rank cannot establish market share.');
        if(!samples||!movement.matched) suggest(3,'Month-to-month coverage is incomplete.','Check grid coverage and comparable searches before changing territory spend.');
        else if(movement.lost>movement.gained) suggest(2,'Lost first positions exceed gains.','Review matching searches and local proof before choosing a response.');
        break;
      }
      case 'campaigns': {
        const {current:c,period:p,lifetime}=view;
        show(c.total,{total:c.total,active:c.active,paused:c.paused,overLimit:c.overLimit,overdue:c.overdue,
          unmeasured:c.unmeasured,rounds:p.rounds,inquiries:p.inquiries,qualified:p.qualified,wins:p.wins,closePct:lifetime.closePct},
        'Recorded rounds for this industry this UTC month. Close rate uses lifetime wins and qualified leads. Limits and review dates reflect current plans.');
        if(c.overLimit||c.overdue) suggest(1,'A campaign exceeds a limit or needs its scheduled review.','Reconcile time, cost and qualified wins before approving additional spend.');
        else if(c.unmeasured) suggest(2,'A campaign has no recorded outcomes.','Record inquiries, qualified leads and wins for the first review.');
        break;
      }
      case 'journey': {
        const {current,stages,urgent,procedures,evidence,transition:t}=view;
        const index=stages.findIndex(s=>s.key===current),stage=stages[index];
        const overdue=count(t.actions,a=>a.overdue);
        show(view.revision||procedures.length||evidence.jobs||t.actions.length,{stage:index<0?null:index+1,stages:stages.length,
          completed:stage?.done,milestones:stage?.total,urgent:urgent.length,procedures:procedures.length,
          jobs:evidence.jobs,completeFiles:evidence.completeFiles,duties:t.total,covered:t.covered,
          diligenceTopics:t.readiness.length,verified:t.verified,obligations:t.outstanding,overdue},
        'Owner-selected stages 1–7 cover solo, first hire, team, scale, sale prep, sale and sold. Complete job files link signed work, photos and payment. Transition coverage requires current evidence.');
        if(urgent.length||overdue) suggest(1,'A milestone is blocked or an owner obligation needs review.','Resolve overdue items, verify access and record evidence before changing phases.');
        else if(t.covered<t.total) suggest(2,'A critical duty lacks verified backup coverage.','Run an absence drill and update the procedure and backup assignment.');
        else if(index>=4&&t.verified<t.readiness.length) suggest(2,'Sale preparation has unverified evidence.','Review each missing topic with an adviser before granting access to records.');
        else if(!view.revision) suggest(3,'The business phase has no recorded progress.','Choose the current phase and verify its first milestone.');
        break;
      }
      case 'hiring': {
        const {live:l,plan}=view;
        const forecast=plan?.forecast;
        show(plan||l.active||l.signed||l.completed||l.bids||l.observedWeeks,{activeWorkers:l.active,signed:l.signed,bids:l.bids,
          undated:l.undated,completed:l.completed,tracked:l.tracked,averageJobMinutes:l.averageJobMinutes,
          observedWeeks:l.observedWeeks,latestOvertimeMinutes:l.latestAverage,priorOvertimeMinutes:l.priorAverage,
          forecast:indicator(plan),pressureMonths:forecast?.pressure?.length,jobsToCover:forecast?.staffing?.jobsToCover,
          monthsCovered:forecast?.staffing?.monthsCovered?.length,cautions:forecast?.caution?.length,
          decided:plan?indicator(plan.choice):null,reviewed:plan?indicator(plan.outcome):null},
        'Live signed work and three complete months of jobs. Overtime minutes average recorded weeks within each of the last two four-week periods. Capacity and break-even figures use the latest saved forecast.');
        if(l.observedWeeks<6||l.undated) suggest(2,'Time coverage or scheduling is incomplete.','Check hours and date signed work before comparing a hire, a contractor and deferral.');
        else if(!plan||forecast?.pressure?.length) suggest(2,'Capacity needs a staffing comparison.','Test downside cash and incremental jobs needed to pay for the role before opening it.');
        break;
      }
      case 'training': {
        const {workers,ready,unassessed,missingBackup,missingSkills,missingCredentials,expired,dueSoon,overdueGoals}=view;
        show(workers,{workers,ready,unassessed,missingBackup,missingSkills,missingCredentials,expired,dueSoon,overdueGoals},
          'Active workers only. Gaps count workers. Expirations and renewals count credentials. Ready includes qualified backup coverage.');
        if(expired||missingCredentials) suggest(1,'Credential gaps may affect assignments.','Verify credential status and supervised coverage before scheduling affected work.');
        else if(unassessed||missingBackup||missingSkills||dueSoon||overdueGoals) suggest(2,'Coverage or coaching needs attention.','Verify required skills, assign a trained backup and schedule renewal checks.');
        break;
      }
      case 'scorecard': {
        const {configured,hits,misses,missing,unset,overdue}=view.summary;
        const last=name=>view.metrics.find(m=>m.key===name)?.cells[0]?.actual;
        const dealsWon=last('won'),completed=last('completed'),contacts=last('contacts');
        const observed=view.metrics.some(m=>Number.isFinite(m.cells[0]?.actual));
        show(configured||hits||misses||observed,{configured,hits,misses,missing,unset,overdue,
          contacts,dealsWon,completed,closePct:hundredths(last('close_rate')),marginPct:hundredths(last('margin')),
          hours:hundredths(last('hours')),overtimeHours:hundredths(last('overtime')),cycleDays:hundredths(last('cycle')),
          reviews:last('reviews'),fiveStarPct:hundredths(last('five_star'))},
        'Last completed Eastern business week, including manual readings. Configured goals are current. Job margin excludes overhead.');
        if(overdue||misses) suggest(2,'Weekly goals or follow-ups slipped.','Pick one missed target and agree on a corrective action and review date.');
        else if(!configured||missing) suggest(3,'A weekly target or observation is missing.','Choose a weekly goal and verify its source before interpreting progress.');
        break;
      }
      case 'board': {
        const {register:r,report:{sales:{current:c},receivables:a}}=view;
        const reviewDue=count(r.items,i=>i.reviewDue);
        const overduePct=percent(a.overdue,a.open);
        show(r.items.length||c.invoices||c.excluded||overduePct!=null,{items:r.items.length,pending:count(r.items,i=>i.pending),
          reviewDue,overdue:r.overdue,soon:r.soon,verified:r.readiness.verified,invoices:c.invoices,excluded:c.excluded,
          largestCustomerPct:c.leading[0]?.share,ownerAuthoredPct:c.ownerShare,overduePct},
        'Board register and USD invoices issued this Eastern calendar month. Excluded counts other currencies. Overdue percentage uses all outstanding USD invoice balances.');
        if(r.overdue||reviewDue) suggest(1,'A board deadline or decision checkpoint needs review.','Verify filing receipts and document the decision and next review date.');
        if(overduePct>0) suggest(2,'Some open invoice value is overdue.','Assign collections follow-up and verify payment dates before adding commitments.');
        if(c.leading[0]?.share>=25||c.ownerShare>=50) suggest(2,'Billing is concentrated by customer or owner involvement.','Review continuity risks and test a full billing cycle with a backup.');
        break;
      }
      case 'stock': {
        const {items,shortages,suggestions,openOrders,lateOrders}=view;
        show(items,{items,shortages,suggestions,openOrders,lateOrders},'Stock room counts by supply and order. Different inventory units are never added together.');
        if(shortages||lateOrders) suggest(1,'A supply shortage or late order may delay work.','Confirm receipts and available stock before promising delivery.');
        else if(suggestions) suggest(3,'Stock has reached a reorder threshold.','Check lead times and expected receipts before placing another order.');
        break;
      }
      case 'fleet': {
        const rows=Object.values(view),units=rows.length;
        const number=status=>count(rows,r=>r.status===status);
        const blocked=number('blocked'),overdue=number('overdue'),due=number('due'),noPlan=count(rows,r=>!r.hasPlan);
        show(units,{units,blocked,overdue,due,noPlan,ready:number('ready')},'Vehicles and equipment in the fleet readiness register. Unconfigured units need a service plan.');
        if(blocked||overdue) suggest(1,'Some equipment is blocked or overdue for service.','Verify readiness and arrange a substitute before dispatch.');
        else if(due||noPlan) suggest(3,'Service planning needs attention.','Check maintenance intervals and reserve service time.');
        break;
      }
    }
  }
  return {schemaVersion:1,projectId,vertical,asOf,readOnly:true,sections,decisions:decisions.sort((a,b)=>a.priority-b.priority),
    basis:'Only strategy, territory and campaign views follow the selected industry. Other sections describe this business. Null means unavailable. Empty means no supporting records. Counts and percentages support owner review only. No external refresh, filing or changes.'};
}

export async function operationsRead(scope,query={}) {
  if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(k=>k!=='vertical')||
      (query.vertical!==undefined&&!['services','realty'].includes(query.vertical))) return {error:'invalid_operations_query'};
  if(scope?.role!=='owner'||scope.canManageTeam!==true||!(scope.apps instanceof Set)||
    ![scope.userId,scope.workspaceId,scope.projectId].every(n=>Number.isSafeInteger(n)&&n>0)) return null;
  const {workspaceId,projectId,userId}=scope;
  const project=await one(`SELECT w.timezone,c.trade FROM projects p
    JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=? AND m.role='owner'
    JOIN users u ON u.id=m.user_id AND u.workspace_id=p.workspace_id AND u.deactivated_at IS NULL AND u.role='owner'
    LEFT JOIN contractor_setups c ON c.workspace_id=p.workspace_id AND c.project_id=p.id
    WHERE p.workspace_id=? AND p.id=?`,[userId,workspaceId,projectId]);
  if(!project) return null;
  const apps=await appsFor(workspaceId);
  const enabled=key=>scope.apps.has(key)&&apps.has(key);
  const vertical=query.vertical??(project.trade==='realty'?'realty':'services');
  const asOf=new Date().toISOString().slice(0,10);
  const views={};
  if(enabled('seo')) {
    const brief=await strategyBrief(scope,{month:asOf.slice(0,7)});
    if(!brief) return null;
    views.territories=vertical==='services'?brief.map:null;
    views.campaigns=brief.campaigns[vertical];
    views.launch=await launchState(scope);
    views.licenses=await licensePulse(scope,project.timezone);
    views.strategy=await getSeason(scope,vertical);
  }
  if(enabled('field') && scope.canViewJobs!==false) {
    const grants=await permissionsFor(scope);
    const admin=!scope.viaApiKey && grants.has('admin');
    const cost=scope.canMoney!==false&&grants.has('money.view')&&areaDecision(grants,'transactions')!==false;
    // Admin-only resource tools do not accept API keys. Never replace these
    // permission checks with direct reads of the underlying inventory tables.
    const local={...scope,canMoney:false};
    views.fleet=admin?await readFleetReadiness(local,null,new Set(['field'])):null;
    if(cost) views.stock=admin?await readStockSummary(scope):null;
    if(cost && enabled('crm') && grants.has('jobs.view')) {
      if(grants.has('documents.view')) views.journey=await readJourney(scope);
      views.hiring=await readHiring(scope,{format:'csv'});
      views.training=await readTrainingSummary(scope);
      views.scorecard=await loadWeekly(scope);
      const today=localToday();
      views.board={register:await readRegister(scope,today),report:await boardMetrics(scope,boardPeriod({},today),false,today)};
    }
  }
  return operationsDashboard({projectId,vertical,asOf},views);
}
