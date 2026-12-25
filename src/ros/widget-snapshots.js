// On-demand cards for the owner's visible pins. The launcher checks the seat
// and destination. Recheck owner membership, enabled products and money grants
// here before consulting the same read models as the source pages. No raw row,
// user text, customer identity, address or provider credential leaves this module.
import { one } from '../db.js';
import { appsFor } from '../entitlements.js';
import { permissionsFor } from '../field/team.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { gateDecision } from '../ui/roles.js';
import { launchState } from '../seo/launch-studio.js';
import { strategyBrief } from '../api/strategy-brief.js';
import { widgetIdeas } from './widget-ideas.js';
import { canOpenRosPage } from './ros-request-scope.js';
import { createRosStoreAdapter } from './ros-store-adapter.js';
import { buildBidFollowUpQueue } from './ros-followup-engine.js';
import { readStockSummary } from './stock-room.js';
import { readRegister } from './ros-boardroom-register.js';
import { localToday } from './ros-boardroom-metrics.js';
import { licensePulse } from './license-store.js';
import { loadWeekly } from './weekly-scorecard.js';
import { readHiring } from './hiring-store.js';
import { readJourney } from './business-journey.js';

const card = (value,detail) => ({value,detail});
const number = (n,unit) => n+' '+unit+(Number(n)===1?'':'s');
const count = (items,predicate) => items.filter(predicate).length;
const once = fn => {
  let pending;
  return () => (pending ??= fn());
};
const sources = new Map(widgetIdeas.filter(w=>w.group!=='games' && w.id!=='listing-turnover').map(w=>[w.id,w.route]));

// The native ROS calendar and the collections, dispatch and year-end pages
// use the Eastern business day. The license register uses the workspace zone.
// Only run readers for requested cards and coalesce siblings in this request.
function readers(scope) {
  const {workspaceId,projectId}=scope;
  const keys=[workspaceId,projectId], project={projectId};
  const today=localToday(), year=today.slice(0,4);
  const store=createRosStoreAdapter(scope);
  const schedule=once(()=>store.listScheduleEvents({...project,date:today}));
  const jobs=once(()=>store.listJobs(project));
  const calls=once(()=>store.getCallsData(project));
  const territory=once(()=>strategyBrief(scope,{}));
  const contacts=once(()=>one(`SELECT COUNT(*) AS n, SUM(created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 7 DAY)) AS added
    FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND deleted_at IS NULL
    AND merged_into_id IS NULL`,keys));
  const payments=once(()=>one(`SELECT COUNT(*) AS n,SUM(received_on=?) AS receipts FROM crm_manual_payments
    WHERE workspace_id=? AND project_id=? AND reversed_at IS NULL AND received_on BETWEEN ? AND ?`,
    [today,...keys,today.slice(0,7)+'-01',today]));
  const calendarTime = new Intl.DateTimeFormat('en-GB',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date());
  return {
    'next-visit':async()=>{
      const events=(await schedule()).filter(e=>e.date>today ||
        (e.date===today && (e.time_label==='All day'||e.start_time>=calendarTime)));
      // Timed events use UTC in storage while all-day dates are literal.
      // An evening visit can sort after tomorrow's all-day row in SQL.
      const first=events.sort((a,b)=>a.date.localeCompare(b.date))[0];
      if(!first)return card('No upcoming visits','No more scheduled starts in the next seven days.');
      const label=first.time_label==='All day'?'All day':first.start_time;
      return card(label,(first.date===today?'Today':first.date)+' · Eastern calendar');
    },
    'crew-route':async()=>{
      const day=(await schedule()).filter(e=>e.date===today);
      return card(number(day.length,'stop'),day.length?'Today · '+number(day.filter(e=>e.job_id).length,'linked job'):'No calendar stops today.');
    },
    'rain-delay':async()=>{
      const day=(await schedule()).filter(e=>e.date===today);
      return card(number(day.length,'event'),'On today’s schedule. Check conditions before moving visits.');
    },
    'job-stages':async()=>{
      const list=await jobs();
      const label=list.length===500?'Latest 500 jobs':number(list.length,'job');
      return card(label,count(list,j=>j.stage==='needs_bid')+' awaiting a bid · '+count(list,j=>j.stage==='in_progress')+' in progress');
    },
    'crew-hours':async()=>{
      const entries=await store.listTimecardEntries(project);
      return card(count(entries,e=>!e.clock_out)+' open',entries.length===500?'Among the latest 500 time entries.':'Shifts without a clock-out.');
    },
    equipment:async()=>{
      const row=await one('SELECT COUNT(*) AS n FROM field_facility_assets WHERE workspace_id=? AND project_id=? AND active=1',keys);
      return card(number(row.n,'asset'),'Active tools and equipment in the register.');
    },
    'stock-gaps':async()=>{
      const view=await readStockSummary(scope);
      if(!view.items)return card('No stock recorded','Add supplies to check reorder levels.');
      return card(number(view.shortages,'shortage'),number(view.lateOrders,'late order')+' · '+view.suggestions+' to reorder');
    },
    'site-photos':async()=>{
      const page=await store.gallery({...project,page:1,search:''});
      return card(page.hasMore?'24+ photos':number(page.photos.length,'photo'),'Job photos linked to active customers.');
    },
    'missed-calls':async()=>{
      const {calls:rows}=await calls();
      const n=count(rows,c=>c.outcome==='missed');
      const voice=count(rows,c=>c.outcome==='voicemail');
      return card(n+' missed',number(voice,'voicemail')+' · '+(rows.length===200?'latest 200 calls':number(rows.length,'logged call')));
    },
    'open-chats':async()=>{
      const {messages}=await calls();
      return card(count(messages,m=>m.unread)+' unread',messages.length===200?'Among the latest 200 open conversations.':number(messages.length,'open conversation'));
    },
    'new-lead':async()=>{
      const row=await contacts();
      return card(number(Number(row.added||0),'contact'),'Added in the past seven days.');
    },
    'customer-search':async()=>{
      const row=await contacts();
      return card(number(row.n,'contact'),'Active contacts in this business.');
    },
    'open-deals':async()=>{
      const pipeline=await store.pipelineData(project);
      if(!pipeline?.selected)return card('No pipeline','Set up a pipeline to track deals.');
      const deals=pipeline.stages.flatMap(stage=>stage.deals);
      return card(count(deals,d=>d.status==='open')+' open',deals.length===300?'Latest 300 deals in the first pipeline.':'Deals in the first visible pipeline.');
    },
    estimates:async()=>{
      const page=await store.estimateRows(project);
      const drafts=count(page.rows,r=>r.status==='draft');
      return card(number(drafts,'draft'),page.hasMore?'Latest 24 estimates and proposals.':'Estimates and proposals · '+page.rows.length+' total');
    },
    'bid-follow-up':async()=>{
      const list=await jobs();
      const queue=buildBidFollowUpQueue({jobs:list,projectId,staleDays:3});
      return card(number(queue.count,'bid'),list.length===500?'Waiting 3+ days · Latest 500 jobs':'Submitted at least three days ago.');
    },
    'return-visits':async()=>{
      const reminders=await store.listMaintenanceReminders(project);
      return card(count(reminders,r=>r.due_date&&r.due_date<=today)+' due','Active maintenance reminders through today.');
    },
    'cash-activity':async()=>{
      const row=await payments();
      return card(number(row.n,'payment'),'Recorded this month, excluding reversals.');
    },
    'invoice-review':async()=>{
      // Match the Money hub, including its latest-300 window and credits.
      const row=await one(`SELECT COUNT(*) AS n,SUM(due_date<?) AS late FROM (
        SELECT workspace_id,project_id,status,due_date,total_cents,paid_cents,credited_cents FROM crm_documents
        WHERE workspace_id=? AND project_id=? AND kind='invoice' ORDER BY id DESC LIMIT 300
      ) bills WHERE bills.workspace_id=? AND bills.project_id=? AND status NOT IN ('draft','void','canceled','cancelled','paid')
        AND total_cents>COALESCE(paid_cents,0)+COALESCE(credited_cents,0)`,[today,...keys,...keys]);
      return card(row.late>0?row.late+' overdue':row.n+' open',
        number(row.n,'unpaid invoice')+' among the latest 300.');
    },
    'daily-deposit':async()=>{
      const row=await payments();
      return card(number(Number(row.receipts||0),'receipt'),'Recorded today, excluding reversals.');
    },
    'business-miles':async()=>{
      const row=await one(`SELECT SUM(miles_tenths) AS distance,COUNT(*) AS n FROM books_mileage
        WHERE workspace_id=? AND project_id=? AND business=1 AND trip_on BETWEEN ? AND ?`,[...keys,year+'-01-01',today]);
      return card((Number(row.distance||0)/10).toFixed(1)+' mi',number(row.n,'business trip')+' this year');
    },
    'vendor-payments':async()=>{
      const report=await store.yearReport({...project,year,vendors:true});
      if(!report.started)return card('Set up Books','Start tracking vendor payments.');
      return card(count(report.rows,r=>!r.w9)+' missing W-9',number(report.rows.length,'tracked vendor')+' · '+year);
    },
    'year-end':async()=>{
      const report=await store.yearReport({...project,year,vendors:false});
      if(!report.started)return card('Set up Books','Connect your books to review this year.');
      return card(report.live?'Books active':'Review setup',year+' cash-basis report · Check income and expenses.');
    },
    'weekly-margin':async()=>{
      const view=await loadWeekly(scope);
      const margin=view.metrics.find(m=>m.key==='margin')?.cells[0]?.actual;
      return Number.isFinite(margin)
        ?card((margin/100).toFixed(1)+'%','Job margin last week, before overhead.')
        :card('No reading','No recorded margin for the last completed week.');
    },
    'board-review':async()=>{
      const view=await readRegister(scope,today);
      return card(view.overdue+' overdue',view.soon+' due within 30 days · '+number(view.items.length,'board item'));
    },
    launch:async()=>{
      const draft=await launchState(scope);
      if(!draft.brief)return card('No draft','Choose your first audience and service area.');
      const done=count(draft.checks,c=>c.done);
      return card(done+' of '+draft.checks.length,draft.approved?'Draft approved. Verify publication separately.':
        done===draft.checks.length?'Checks complete. Review the draft.':'Launch checks complete so far.');
    },
    renewals:async()=>{
      const data=await licensePulse(scope,scope.timezone);
      return data.total ? card(data.attention+' due',data.soon+' due soon · '+data.undated+' without a date')
        :card('No entries','Record license and insurance deadlines.');
    },
    'search-fixes':async()=>{
      const row=await one(`SELECT c.health_score,c.pages_crawled FROM projects p JOIN crawls c ON c.project_id=p.id
        AND (c.workspace_id=p.workspace_id OR c.workspace_id IS NULL) WHERE p.workspace_id=? AND p.id=? AND c.state='done'
        ORDER BY COALESCE(c.finished_at,c.created_at) DESC,c.id DESC LIMIT 1`,keys);
      if(!row)return card('No audit','Run a site audit to identify search fixes.');
      return card(row.health_score==null?'Audit complete':Number(row.health_score)+'/100',number(row.pages_crawled,'page')+' in the last completed audit');
    },
    'rival-watch':async()=>{
      const {competitors}=await territory();
      const c=competitors.organic;
      return !c.comparable ? card(number(competitors.watched,'rival'),'Monthly traffic estimates need two comparable months.')
        :card(c.growing+' growing','Estimated traffic rose for '+c.growing+' of '+c.comparable+' comparable rivals.');
    },
    'local-reach':async()=>{
      const {map,month}=await territory();
      return !map.samples ? card('No samples','No saved search grid samples for '+month+'.')
        :card(map.topThreePct+'% top three',number(map.samples,'saved search sample')+' · '+month);
    },
    'next-hire':async()=>{
      const {live,plan}=await readHiring(scope,{format:'csv'});
      return card(number(live.signed,'signed job'),plan?number(plan.forecast.pressure.length,'month')+' under pressure in the saved forecast.':'Compare workload with a hiring scenario.');
    },
    'exit-readiness':async()=>{
      const view=await readJourney(scope);
      const stage=view.stages.find(s=>s.key===view.current);
      return card(stage.title,stage.done+' of '+stage.total+' milestones complete · '+view.urgent.length+' urgent');
    },
  };
}

export async function widgetSnapshots(scope, ids) {
  if(scope?.role!=='owner' || !(scope.apps instanceof Set) ||
      ![scope.workspaceId,scope.projectId,scope.userId].every(n=>Number.isSafeInteger(n)&&n>0) ||
      !Array.isArray(ids) || !ids.length || ids.length>8)return {};
  const requested=[...new Set(ids)].filter(id=>sources.has(id));
  if(!requested.length)return {};
  const {workspaceId,projectId,userId,seat}=scope;
  if(['assigned','own'].includes(seat?.role?.jobScope))return {};
  const owner=await one(`SELECT p.id FROM projects p
    JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
    JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=? AND m.role='owner'
    JOIN users u ON u.id=m.user_id AND u.workspace_id=p.workspace_id AND u.deactivated_at IS NULL AND u.role='owner'
    WHERE p.workspace_id=? AND p.id=?`,[userId,workspaceId,projectId]);
  if(!owner)return {};
  const [enabled,grants]=await Promise.all([appsFor(workspaceId),permissionsFor(scope)]);
  const apps=new Set([...scope.apps].filter(a=>enabled.has(a)));
  const canMoney=scope.canMoney===true && seat?.role?.costData!==false && grants.has('money.view') && areaDecision(grants,'transactions')!==false;
  const allowed=requested.filter(id=>{
    if((scope.viaApiKey||scope.canManageTeam===false)&&['stock-gaps','crew-hours'].includes(id))return false;
    const route=sources.get(id);
    if(seat && route.startsWith('/ros/grow/') && seat.access?.grow!=='full')return false;
    return canOpenRosPage(route,{apps,seat,grants,canMoney,gateDecision,areaDecision});
  });
  const read=readers({...scope,apps,canMoney});
  const out={};
  // Keep the connection footprint bounded, even when several pins need
  // reports. An unavailable source leaves a shortcut, never a false zero.
  for(const id of allowed){
    try{
      out[id]=await read[id]();
    }catch(err){
      scope.log?.warn?.({id,code:err.code},'Widget source unavailable');
    }
  }
  return out;
}
