import {createHash} from 'node:crypto';
import {q,one} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {dateOf,fmtDate,writeLog} from '../field/store.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {allocatePool,methods} from './recoveries-model.js';

const reader={all:q,get:one};
const ids=s=>[s.workspaceId,s.projectId];
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const norm=value=>value.toLowerCase().replace(/\s+/g,' ').trim();
const days=(a,b)=>(Date.parse(b)-Date.parse(a))/86400000+1;
const notFound=()=>fail(404,'Allocation not found.');
const changed=()=>fail(409,'Leases or earlier allocations have changed. Check the figures again before approving.');
const lock=write=>write?' FOR UPDATE':'';

function label(value,name,max){
  const val=typeof value==='string'?value.replace(/\s+/g,' ').trim():'';
  if(!val||val.length>max||/[\u0000-\u001f\u007f]/.test(val))
    fail(400,'Enter '+name+' using up to '+max+' characters.');
  return val;
}
function date(value,name){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value<'1900-01-01')fail(400,'Check the '+name+'.');
  return dateOf(value,name);
}

export async function recoveryIndex(s,before){
  const vis=await propertyFilterSql(s,'p.id');
  if(before!=null&&!validId(before))fail(400,'Check the page number.');
  const props=await q(`SELECT p.id,p.name FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
    AND p.archived_at IS NULL`+vis.sql+' ORDER BY p.name,p.id',[...ids(s),...vis.args]);
  const batches=await q(`SELECT b.id,b.method,b.category,b.state,b.source_ref,p.name,b.start_on,b.end_on,
    (SELECT COUNT(*) FROM pm_recovery_lines i WHERE i.workspace_id=b.workspace_id AND i.project_id=b.project_id
      AND i.batch_id=b.id AND i.balance_cents<0 AND i.resolved_at IS NULL) credits
    FROM pm_recovery_batches b JOIN pm_properties p ON p.id=b.property_id AND p.workspace_id=b.workspace_id AND p.project_id=b.project_id
    WHERE b.workspace_id=? AND b.project_id=? AND p.archived_at IS NULL`+vis.sql+
    (before?' AND b.id<?':'')+' ORDER BY b.id DESC LIMIT 31',[...ids(s),...vis.args,...(before?[Number(before)]:[])]);
  return {props,batches:batches.slice(0,30),next:batches.length>30?batches[29].id:null};
}

function period(input){
  const {method}=input;
  if(typeof method!=='string'||!Object.hasOwn(methods,method))fail(400,'Choose an allocation method.');
  if(!validId(input.property))fail(400,'Choose a property.');
  const start=date(input.start,'service start'),end=date(input.end,'service end');
  if(end<start||days(start,end)>366) fail(400,'Choose a service period of one to 366 days.');
  return {property:Number(input.property),method,start,end,days:days(start,end)};
}

// Chargeable days are inclusive. A closed lease without a move-out date uses the
// earlier of the original term end and the actual close. Never bill draft leases.
async function roster(db,s,period,vis,write){
  const {property,start,end}=period;
  const where=[...ids(s),property];
  const p=await db.get(`SELECT p.id,p.name FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
    AND p.id=? AND p.archived_at IS NULL`+vis.sql+lock(write),[...where,...vis.args]);
  if(!p)fail(404,'Property not found.');
  const units=await db.all(`SELECT id,label,sqft FROM pm_units WHERE workspace_id=? AND project_id=?
    AND property_id=? ORDER BY id`+lock(write),where);
  const unitMap=new Map(units.map(u=>[u.id,u]));
  const building=units.length&&units.every(u=>u.sqft>0)?units.reduce((n,u)=>n+Number(u.sqft),0):null;
  const rows=await db.all(`SELECT l.id,l.unit_id,l.status,l.revision,l.start_on,l.move_out_on,l.end_on,l.ended_at
    FROM pm_leases l WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? AND l.status IN ('active','notice','ended')
    AND l.start_on<=? AND (l.end_on IS NULL OR l.end_on>=?) AND (l.move_out_on IS NULL OR l.move_out_on>=?)
    AND (l.status<>'ended' OR COALESCE(l.move_out_on,DATE(l.ended_at),l.end_on)>=?) ORDER BY l.id`+lock(write),
    [...where,end,start,start,start]);
  const parties=rows.length?await db.all(`SELECT x.lease_id,x.contact_id,x.role,c.name,c.deleted_at
    FROM pm_lease_parties x LEFT JOIN crm_contacts c ON c.id=x.contact_id AND c.workspace_id=x.workspace_id AND c.project_id=x.project_id
    WHERE x.workspace_id=? AND x.project_id=? AND x.lease_id IN (?) AND x.role IN ('tenant','occupant') ORDER BY x.id`+lock(write),
    [...ids(s),rows.map(l=>l.id)]):[];
  const leases=rows.map(row=>{
    const unit=unitMap.get(row.unit_id);
    if(!unit)fail(409,'A lease has no matching unit. Check the property before continuing.');
    const first=[start,fmtDate(row.start_on)].sort().pop();
    const last=[end,fmtDate(row.end_on),fmtDate(row.move_out_on),row.status==='ended'&&!row.move_out_on?fmtDate(row.ended_at):null]
      .filter(Boolean).sort()[0];
    const members=parties.filter(x=>x.lease_id===row.id);
    const payer=members.find(x=>x.role==='tenant');
    const eligible=payer?.name&&!payer.deleted_at;
    return {id:Number(row.id),revision:row.revision,status:row.status,unit:unit.label,sqft:unit.sqft,first,last,days:days(first,last),
      people:members.length,payer:eligible?Number(payer.contact_id):null,tenant:eligible?payer.name:''};
  });
  const history=await db.all(`SELECT b.id,b.category,b.source_ref,b.method,b.start_on,b.end_on,i.lease_id,i.balance_cents,i.charge_id,
    c.status,c.amount_cents,d.id doc_id,d.status doc_status,d.total_cents,d.credited_cents,d.currency,d.contact_id
    FROM pm_recovery_batches b JOIN pm_recovery_lines i ON i.batch_id=b.id AND i.property_id=b.property_id
      AND i.workspace_id=b.workspace_id AND i.project_id=b.project_id
    LEFT JOIN pm_charges c ON c.id=i.charge_id AND c.lease_id=i.lease_id AND c.project_id=i.project_id AND c.workspace_id=i.workspace_id
    LEFT JOIN crm_documents d ON d.id=c.document_id AND d.workspace_id=c.workspace_id AND d.project_id=c.project_id AND d.kind='invoice'
    WHERE b.workspace_id=? AND b.project_id=? AND b.property_id=? AND b.state='approved' AND b.start_on<=? AND b.end_on>=?
    ORDER BY b.id,i.lease_id`+lock(write),[...where,end,start]);
  return {...period,name:p.name,leases,building,history,roster:digest({period,leases,building,history})};
}

export async function recoveryForm(s,input){
  return roster(reader,s,period(input),await propertyFilterSql(s,'p.id'),false);
}

function applyEstimates(form,input,category){
  const kind=form.method.split('-')[0],seen=new Set();
  const leases=form.leases.filter(l=>input['pick_'+l.id]==='1').map(l=>{
    if(!l.payer)fail(409,'Each selected lease needs an available tenant.');
    return {...l,estimates:0,sources:[]};
  });
  for(const h of form.history){
    const lease=leases.find(l=>l.id===Number(h.lease_id));
    if(!lease)continue;
    const previous=h.method.split('-')[0];
    if(kind==='sales'&&previous==='sales')fail(409,'Percentage rent already covers these dates on lease #'+lease.id+'.');
    if(norm(h.category)!==norm(category))continue;
    if(['cam','estimate'].includes(kind)&&previous==='cam')
      fail(409,'This cost group was already reconciled for lease #'+lease.id+'. Check allocation #'+h.id+'.');
    if(previous!=='estimate'||!['estimate','cam'].includes(kind)||!Number(h.balance_cents)||h.status==='void')continue;
    if(kind==='estimate')fail(409,'An estimate for this cost group already covers these dates. Check allocation #'+h.id+'.');
    if(fmtDate(h.start_on)<form.start||fmtDate(h.end_on)>form.end)
      fail(409,'Include the complete estimate period for allocation #'+h.id+'.');
    if(h.status!=='posted'||!['issued','partial','paid'].includes(h.doc_status)||h.currency!=='USD'||
        Number(h.contact_id)!==lease.payer||Number(h.total_cents)!==Number(h.balance_cents)||
        Number(h.amount_cents)!==Number(h.balance_cents)||Number(h.credited_cents)||seen.has(h.doc_id))
      fail(409,'Check the draft, invoice or credit on estimate #'+h.id+' before reconciling.');
    seen.add(h.doc_id);
    lease.estimates+=Number(h.balance_cents);
    lease.sources.push({id:h.id,amount:Number(h.balance_cents)});
  }
  return leases;
}

export async function saveReview(s,input){
  const vis=await propertyFilterSql(s,'p.id');
  const dates=period(input),ref=label(input.ref,'a unique bill or worksheet reference',100);
  const category=label(input.category,'a cost group',80),due=date(input.due,'due date');
  if(due<dates.start)fail(400,'Use a due date on or after the start of service.');
  return txRetry(async db=>{
    const form=await roster(db,s,dates,vis,true);
    if(input.roster!==form.roster)changed();
    const eligible=applyEstimates(form,input,category);
    const pool=allocatePool(form,eligible,input);
    const snapshot={...dates,ref,category,due,roster:form.roster,pool,
      skipped:form.leases.filter(l=>input['pick_'+l.id]!=='1').map(l=>l.id)};
    let r;
    try{
      r=await db.run(`INSERT INTO pm_recovery_batches
        (workspace_id,project_id,property_id,source_ref,category,method,start_on,end_on,due_on,snapshot_json,created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,[...ids(s),dates.property,ref,category,dates.method,dates.start,dates.end,due,JSON.stringify(snapshot),s.userId]);
    }catch(e){
      if(e.code==='ER_DUP_ENTRY')fail(409,'This property already has that bill reference. Open its saved review below or discard it before starting over.');
      throw e;
    }
    await activity(db,s,'pm.recovery.review',r.insertId,'Property #'+dates.property);
    return Number(r.insertId);
  });
}

async function getReview(db,s,id,vis,write){
  if(!validId(id))notFound();
  const b=await db.get(`SELECT b.*,p.name FROM pm_recovery_batches b
    JOIN pm_properties p ON p.workspace_id=b.workspace_id AND p.project_id=b.project_id AND p.id=b.property_id
    WHERE b.workspace_id=? AND b.project_id=? AND b.id=? AND p.archived_at IS NULL`+vis.sql+lock(write),
    [...ids(s),Number(id),...vis.args]);
  if(!b)notFound();
  const snapshot=JSON.parse(b.snapshot_json);
  return {id:Number(b.id),name:b.name,state:b.state,createdBy:b.created_by,created:fmtDate(b.created_at),
    decidedBy:b.decided_by,decided:fmtDate(b.decided_at),snapshot,stamp:digest([b.id,snapshot])};
}

export async function reviewDetail(s,id){
  const saved=await getReview(reader,s,id,await propertyFilterSql(s,'p.id'),false);
  const links=await q(`SELECT i.lease_id,i.charge_id,i.credit_reference,i.resolved_by,i.resolved_at,
    c.amount_cents,c.due_on,c.status,d.number,d.status doc_status,d.currency,d.total_cents,d.contact_id
    FROM pm_recovery_lines i LEFT JOIN pm_charges c ON c.id=i.charge_id AND c.lease_id=i.lease_id
      AND c.workspace_id=i.workspace_id AND c.project_id=i.project_id
    LEFT JOIN crm_documents d ON d.id=c.document_id AND d.workspace_id=c.workspace_id AND d.project_id=c.project_id AND d.kind='invoice'
    WHERE i.workspace_id=? AND i.project_id=? AND i.property_id=? AND i.batch_id=?`,
    [...ids(s),saved.snapshot.property,saved.id]);
  const byLease={};
  for(const row of links){
    const line=saved.snapshot.pool.lines.find(l=>l.id===Number(row.lease_id));
    if(!line)continue;
    const changed=Number(row.amount_cents)!==line.balance || fmtDate(row.due_on)!==saved.snapshot.due ||
      (row.status==='posted'&&(!['paid','issued','partial'].includes(row.doc_status)||row.currency!=='USD'||
        Number(row.total_cents)!==line.balance||Number(row.contact_id)!==line.payer));
    byLease[line.id]={...row,changed};
  }
  return {...saved,byLease};
}

// The roster read locked every eligible lease. Match addCharge's per-lease
// sequence so these drafts remain ordinary lease charges with the same posting,
// invoice, void and payment path. Never auto-post a recovery.
async function draft(db,s,b,line){
  const sn=b.snapshot,kind=sn.method.startsWith('utility-')?'utility':'fee';
  const month=sn.due.slice(0,7);
  const last=await db.get(`SELECT seq FROM pm_charges WHERE workspace_id=? AND project_id=?
    AND lease_id=? AND kind=? AND period=? ORDER BY seq DESC LIMIT 1 FOR UPDATE`,[...ids(s),line.id,kind,month]);
  const memo=[methods[sn.method],sn.category,sn.start+' to '+sn.end,'Allocation #'+b.id].join(' · ');
  const result=await db.run(`INSERT INTO pm_charges
    (workspace_id,project_id,lease_id,kind,period,seq,due_on,amount_cents,status,memo,created_by)
    VALUES (?,?,?,?,?,?,?,?,'draft',?,?)`,[...ids(s),line.id,kind,month,Number(last?.seq??0)+1,sn.due,line.balance,memo,s.userId]);
  await writeLog(db,s,null,'lease','Allocation #'+b.id+' created a draft '+kind+' on lease #'+line.id+'.');
  return result.insertId;
}

async function resolveCredit(db,s,b,input){
  if(!validId(input.lease)||b.state!=='approved')notFound();
  const ref=label(input.reference,'the credit memo or refund reference',120);
  const r=await db.run(`UPDATE pm_recovery_lines SET credit_reference=?,resolved_by=?,resolved_at=NOW(3)
    WHERE workspace_id=? AND project_id=? AND property_id=? AND batch_id=? AND lease_id=?
      AND balance_cents<0 AND resolved_at IS NULL`,[ref,s.userId,...ids(s),b.snapshot.property,b.id,Number(input.lease)]);
  if(!r.affectedRows)fail(409,'No outstanding credit to record on this lease.');
  await activity(db,s,'pm.recovery.credit',b.id,'External credit recorded for lease #'+input.lease);
  return b.id;
}

export async function decideReview(s,input){
  if(!['approve','discard','resolve'].includes(input.action)||input.confirm!=='1')fail(400,'Confirm the action before continuing.');
  const vis=await propertyFilterSql(s,'p.id');
  return txRetry(async db=>{
    const b=await getReview(db,s,input.batch,vis,true);
    if(input.action==='resolve')return resolveCredit(db,s,b,input);
    if(b.state!=='review'||input.stamp!==b.stamp)fail(409,'This review has changed. Open the current allocation.');
    const sn=b.snapshot,approve=input.action==='approve';
    if(approve){
      const cfg=await db.get('SELECT currency FROM crm_payment_settings WHERE workspace_id=? AND project_id=? FOR UPDATE',ids(s));
      if(cfg&&cfg.currency!=='USD')fail(409,'Only US dollar billing is supported.');
      const live=await roster(db,s,period(sn),vis,true);
      if(live.roster!==sn.roster)changed();
      for(const line of sn.pool.lines){
        const charge=line.balance>0?await draft(db,s,b,line):0;
        await db.run(`INSERT INTO pm_recovery_lines (workspace_id,project_id,property_id,batch_id,lease_id,balance_cents,charge_id)
          VALUES (?,?,?,?,?,?,?)`,[...ids(s),sn.property,b.id,line.id,line.balance,charge]);
      }
    }
    const state=approve?'approved':'discarded';
    await db.run(`UPDATE pm_recovery_batches SET state=?,reference_slot=?,decided_by=?,decided_at=NOW(3)
      WHERE workspace_id=? AND project_id=? AND property_id=? AND id=? AND state='review'`,
      [state,approve?0:b.id,s.userId,...ids(s),sn.property,b.id]);
    await activity(db,s,'pm.recovery.'+state,b.id,'Property #'+sn.property);
    return b.id;
  });
}
