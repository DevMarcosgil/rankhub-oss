// A planning journal only. Nothing here posts payments, changes an invoice or sends a notice.
import { createHash } from 'node:crypto';
import { q } from '../db.js';
import { fail, txRetry } from '../crm/store.js';
import { businessDay, dateOf } from '../field/store.js';
import { propertyFilterSql } from './access.js';
import { addDays, dueOnFor, nextPeriod } from './leases.js';
import { reviewFilters, summarizeRent } from './rent-review-model.js';
import { readRentReview } from './rent-review.js';
import { validId } from './operations-access.js';

export const cadences={weekly:'Every week',fortnightly:'Every two weeks',monthly:'Every month'};
export const reasons={changed:'Invoices or receipts changed',replaced:'Schedule being revised',
  error:'Entered in error',stopped:'Tracking stopped'};
const digest=(...values)=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
const check=value=>{
  if(!Number.isSafeInteger(value) || value<0) fail(422,'Verify the invoice amounts before planning installments.');
  return value;
};

export function splitSchedule(total,{first,count,cadence,initial=''},today){
  check(total);
  if(typeof first!=='string' || !/^\d{4}-\d\d-\d\d$/.test(first) || dateOf(first,'First date')<today || first>addDays(today,90))
    fail(400,'Choose a first date from today through the next 90 days.');
  if(typeof count!=='string' || !/^(?:[2-9]|1\d|2[0-4])$/.test(count) ||
     typeof cadence!=='string' || !Object.hasOwn(cadences,cadence)) fail(400,'Select 2 to 24 installments and a frequency.');
  if(typeof initial!=='string' || (initial!=='' && !/^\d{1,14}(?:\.\d{1,2})?$/.test(initial)))
    fail(400,'Enter the first amount in dollars with up to two decimal places, or leave it blank.');
  const [units,fraction='']=initial.split('.');
  const upfront=initial?BigInt(units)*100n+BigInt(fraction.padEnd(2,'0')):0n;
  const portions=BigInt(count)-(initial?1n:0n);
  const rest=BigInt(total)-upfront;
  if(rest<portions || (initial && upfront<1n)) fail(400,'Every installment must be at least one cent. Reduce the first amount or number of installments.');
  const anchor=Number(first.slice(-2));
  let period=first.slice(0,7);
  return Array.from({length:Number(count)},(_,i)=>{
    if(i) period=nextPeriod(period);
    const due=cadence==='monthly'?dueOnFor(period,anchor):addDays(first,i*(cadence==='weekly'?7:14));
    const index=BigInt(i)-(initial?1n:0n);
    const amount=index<0n?upfront:rest/portions+(index<rest%portions?1n:0n);
    return {due,amount:Number(amount)};
  });
}

export async function installmentQueue(scope){
  const vis=await propertyFilterSql(scope,'p.id');
  const report=await readRentReview(scope,{view:'late',kind:'rent'});
  const records=await q(`SELECT l.id,p.name property,u.label unit,MAX(a.active_slot=1) active,COUNT(*) plans
    FROM pm_installment_plans a
    JOIN pm_leases l ON l.id=a.lease_id AND l.property_id=a.property_id AND l.workspace_id=a.workspace_id AND l.project_id=a.project_id
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    JOIN pm_units u ON u.id=l.unit_id AND u.property_id=p.id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
    WHERE a.workspace_id=? AND a.project_id=? AND l.status IN ('active','notice','ended')${vis.sql}
    GROUP BY l.id,p.name,u.label`,[scope.workspaceId,scope.projectId,...vis.args]);
  const queue=new Map(report.rows.map(row=>[row.id,{...row,plans:0,active:0}]));
  for(const row of records) queue.set(row.id,{overdue:0,...queue.get(row.id),...row});
  const rows=[...queue.values()].sort((a,b)=>Number(b.active)-Number(a.active) || b.overdue-a.overdue ||
    a.property.localeCompare(b.property) || a.unit.localeCompare(b.unit) || a.id-b.id);
  return {today:report.today,rows};
}

// Use the same invoice rules as Rent and collections inside the lease transaction.
// The initial snapshot records the newest payment id on each specific invoice.
// A global change in the lease balance could include entirely unrelated items.
export async function invoiceSource(db,ids,lease,today,lock){
  const charges=await db.all(`SELECT ch.id,ch.lease_id leaseId,ch.status state,ch.kind,d.id docId,d.number,d.contact_id contact,
    d.currency,d.status docStatus,DATE_FORMAT(d.due_date,'%Y-%m-%d') due,
    d.total_cents billed,d.paid_cents paid,COALESCE(d.credited_cents,0) credited
    FROM pm_charges ch LEFT JOIN crm_documents d ON d.id=ch.document_id AND d.kind='invoice'
      AND d.workspace_id=ch.workspace_id AND d.project_id=ch.project_id
    WHERE ch.workspace_id=? AND ch.project_id=? AND ch.lease_id=? AND ch.kind='rent' AND ch.status='posted'
    ORDER BY ch.id${lock}`,[...ids,lease.id]);
  const docs=charges.map(c=>c.docId).filter(Boolean);
  const aliases=docs.length?await db.all(`SELECT document_id docId FROM pm_charges
    WHERE workspace_id=? AND project_id=? AND document_id IN (?) AND status='posted'${lock}`,[...ids,docs]):[];
  const counts=new Map();
  for(const {docId} of aliases) counts.set(docId,(counts.get(docId)||0)+1);
  const payments=docs.length?await db.all(`SELECT id,document_id docId,amount_cents amount,method,
      reversal_of reversal,reversed_at reversed,DATE_FORMAT(received_on,'%Y-%m-%d') received
    FROM crm_manual_payments WHERE workspace_id=? AND project_id=? AND document_id IN (?) ORDER BY id${lock}`,[...ids,docs]):[];
  const byDocument=new Map();
  for(const p of payments){
    if(!byDocument.has(p.docId)) byDocument.set(p.docId,[]);
    byDocument.get(p.docId).push(p);
  }
  const filters=reviewFilters({},today);
  const covered=[],current=new Map();
  let total=0,excluded=0;
  for(const c of charges){
    c.references=counts.get(c.docId)||0;
    const {totals}=summarizeRent({leases:[lease],charges:[{...c,received:0,reversed:0}]},filters,today);
    excluded+=totals.excluded+totals.undated;
    if(totals.excluded || totals.undated) continue;
    const events=byDocument.get(c.docId)||[];
    current.set(c.id,{...c,events});
    if(!totals.overdue) continue;
    total=check(total+totals.overdue);
    covered.push({id:c.id,docId:c.docId,number:c.number||'#'+c.docId,due:c.due,billed:c.billed,contact:c.contact,
      paid:c.paid,credited:c.credited,balance:totals.overdue,lastPayment:check(Number(events.at(-1)?.id||0))});
  }
  return {total,covered,current,excluded};
}

// Only unreversed, dated receipts added since opening qualify. Suspend matching
// for a changed invoice until staff reconcile it, even when its balance is zero.
function matchInvoice(before,now,opened,today){
  if(!now || ['docId','contact','due','billed','credited'].some(k=>now[k]!==before[k]))
    return {matched:0,issue:'Invoice link, tenant, amount, credit, status or due date changed.'};
  let matched=0;
  for(const p of now.events){
    if(p.id<=before.lastPayment) continue;
    if(p.reversal && p.reversal<=before.lastPayment)
      return {matched:0,issue:'An earlier payment was reversed.'};
    if(p.reversed || p.reversal) continue;
    if(p.method==='giftcard' || !p.received || p.received<opened || p.received>today || Number(p.amount)<=0)
      return {matched:0,issue:'Check payment dates, gift cards or adjustments.'};
    matched=check(matched+Number(p.amount));
  }
  if(matched>before.balance || Number(now.paid)-Number(before.paid)!==matched)
    return {matched:0,issue:'The invoice and receipt totals differ.'};
  return {matched,issue:null};
}

export function track(plan,current,today){
  const matches=plan.opening.covered.map(c=>matchInvoice(c,current.get(c.id),plan.opened,today));
  const matched=matches.reduce((sum,m)=>check(sum+m.matched),0);
  return {matched,matches,review:matches.some(m=>m.issue)};
}

export function scheduleRows(schedule,progress,today){
  let available=progress.matched;
  return schedule.map(item=>{
    const covered=Math.min(item.amount,available);
    available-=covered;
    const left=item.amount-covered;
    const label=progress.review?'Review required':!left?'Covered':item.due<today?'Past target':
      item.due===today?'Due today':covered?'Partly covered':'Upcoming';
    return {...item,covered,left,label};
  });
}

export async function leaseInstallments(scope,leaseId,input=null){
  const ids=[scope.workspaceId,scope.projectId];
  const vis=await propertyFilterSql(scope,'p.id');
  const action=input?.action;
  const saving=action==='save',closing=action==='cancel'||action==='complete';
  const lock=saving||closing?' FOR UPDATE':'';
  if(input && !['preview','save','cancel','complete'].includes(action)) fail(400,'Choose an installment action.');
  if(lock && input.confirm!=='1') fail(400,'Check the confirmation box to continue.');
  return txRetry(async db=>{
    const today=businessDay().date;
    const lease=await db.get(`SELECT l.id,l.status,l.rent_cents rentCents,l.deposit_cents depositCents,p.id propertyId,p.name property,u.label unit
      FROM pm_leases l
      JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
      JOIN pm_units u ON u.id=l.unit_id AND u.property_id=p.id AND u.workspace_id=l.workspace_id AND u.project_id=l.project_id
      WHERE l.workspace_id=? AND l.project_id=? AND l.id=? AND l.status IN ('active','notice','ended')${vis.sql}${lock}`,
    [...ids,leaseId,...vis.args]);
    if(!lease) fail(404,'Lease not found.');
    const keys=[...ids,lease.propertyId,lease.id];
    const plans=await db.all(`SELECT id,(active_slot=1) active,DATE_FORMAT(opened_on,'%Y-%m-%d') opened,opened_by openedBy,
      DATE_FORMAT(closed_on,'%Y-%m-%d') closed,closed_by closedBy,closed_reason reason,opening_json,closing_json
      FROM pm_installment_plans WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=?
      ORDER BY id DESC${lock}`,keys);
    const history=[];
    let active=null;
    for(const row of plans){
      const {opening_json,closing_json,...meta}=row;
      const plan={...meta,opening:JSON.parse(opening_json)};
      if(plan.active) active=plan;
      else history.push({...plan,progress:JSON.parse(closing_json)});
    }
    const {total,covered,current,excluded}=await invoiceSource(db,ids,lease,today,lock);
    const state={lease,today,total,covered,excluded,active,history,preview:null,stamp:null};
    const signature=[keys,scope.userId,today,plans[0]?.id||0];
    if(active){
      active.progress=track(active,current,today);
      state.stamp=digest(signature,active.id,active.progress);
    }
    if(!input) return state;
    if(closing){
      if(!active || !validId(input.plan) || Number(input.plan)!==active.id || input.stamp!==state.stamp)
        fail(409,'The schedule or receipt totals changed. Review them again.');
      if(action==='complete' && (active.progress.review || active.progress.matched!==active.opening.total))
        fail(409,'Check the covered invoices. Completion requires matching receipts for the full amount.');
      if(action==='cancel' && (typeof input.reason!=='string' || !Object.hasOwn(reasons,input.reason)))
        fail(400,'Choose a cancellation reason.');
      const result=await db.run(`UPDATE pm_installment_plans SET active_slot=id+1,closed_on=?,closed_by=?,closed_at=UTC_TIMESTAMP(3),
        closed_reason=?,closing_json=? WHERE workspace_id=? AND project_id=? AND property_id=? AND lease_id=? AND id=? AND active_slot=1`,
      [today,scope.userId,action==='complete'?'completed':input.reason,JSON.stringify(active.progress),...keys,active.id]);
      if(!result.affectedRows) fail(409,'This schedule already closed. Reload the lease.');
      return {saved:true};
    }
    if(active) fail(409,'This lease has an open schedule. Review it before starting another.');
    if(!total) fail(409,'There is no verified overdue rent here. Review the posted invoices.');
    const schedule=splitSchedule(total,input,today);
    const opening={total,covered,schedule,cadence:input.cadence};
    state.preview=opening;
    state.stamp=digest(signature,opening);
    if(!saving) return state;
    if(input.stamp!==state.stamp) fail(409,'The schedule or its invoices changed. Preview again before saving.');
    await db.run(`INSERT INTO pm_installment_plans (workspace_id,project_id,property_id,lease_id,opened_on,opened_by,opened_at,opening_json)
      VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3),?)`,[...keys,today,scope.userId,JSON.stringify(opening)]);
    return {saved:true};
  });
}
