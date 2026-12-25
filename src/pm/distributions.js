import {isBankAction,checkDistribution,appendCheck} from './distributions-bank.js';
// Reviewed owner worksheets are immutable. Each approved distribution keeps
// its own fee terms and shares. Later cash movements only record what happened
// elsewhere and can be corrected with an equal, opposite event.
import {createHash} from 'node:crypto';
import {q} from '../db.js';
import {txRetry,activity,fail,str} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {dueOnFor} from './leases.js';
import {parseAmount,distributionPlan,applyEvents} from './distributions-model.js';

export async function distributionQueue(scope){
  const vis=await propertyFilterSql(scope,'p.id');
  return q(`SELECT s.id,p.name,DATE_FORMAT(s.period_start,'%Y-%m-%d') first_day,DATE_FORMAT(s.period_end,'%Y-%m-%d') last_day,
    d.id approved FROM pm_owner_statements s
    JOIN pm_properties p ON p.workspace_id=s.workspace_id AND p.project_id=s.project_id AND p.id=s.property_id
    LEFT JOIN pm_owner_distributions d ON d.workspace_id=s.workspace_id AND d.project_id=s.project_id AND d.property_id=s.property_id AND d.statement_id=s.id
    WHERE s.workspace_id=? AND s.project_id=? AND p.archived_at IS NULL${vis.sql}
    ORDER BY s.period_end DESC,p.name,s.id DESC`,[scope.workspaceId,scope.projectId,...vis.args]);
}

async function termsAndOwners(db,ids,s,lock){
  const contracts=(await db.all(`SELECT id, effective_on,rate_bp,minimum_cents,placement_cents,reference_text FROM pm_fee_contracts
    WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY effective_on DESC,id DESC${lock}`,ids))
    .map(r=>({id:r.id,from:fmtDate(r.effective_on),bp:r.rate_bp,minimum:r.minimum_cents,placement:r.placement_cents,note:r.reference_text}));
  const terms=contracts.find(c=>c.from<=s.period_start)||null;
  const holders=(await db.all(`SELECT o.id,o.pct_bp,o.from_on,o.to_on,COALESCE(c.name,co.name) name FROM pm_ownerships o
    LEFT JOIN crm_contacts c ON c.workspace_id=o.workspace_id AND c.project_id=o.project_id AND c.id=o.contact_id
    LEFT JOIN crm_companies co ON co.workspace_id=o.workspace_id AND co.project_id=o.project_id AND co.id=o.company_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.property_id=? AND o.from_on<=? AND (o.to_on IS NULL OR o.to_on>=?)
    ORDER BY o.id${lock}`,[...ids,s.period_end,s.period_start]))
    .map(r=>({id:r.id,bp:r.pct_bp,name:r.name,start:fmtDate(r.from_on),end:fmtDate(r.to_on)}));
  const leases=terms?.placement?await db.all(`SELECT id FROM pm_leases WHERE workspace_id=? AND project_id=? AND property_id=?
    AND status IN ('active','notice','ended') AND renewal_of_id=0 AND activated_at IS NOT NULL AND start_on BETWEEN ? AND ? ORDER BY id${lock}`,
    [...ids,s.period_start,s.period_end]):[];
  const plan=distributionPlan(s,holders,terms,leases.map(l=>l.id));
  if(holders.some(o=>!o.name)) plan.block='Restore missing ownership contact records first.';
  if(s.period_start.slice(-2)!=='01' || s.period_end!==dueOnFor(s.period_start.slice(0,7),31))
    plan.block='Use a saved full calendar month. Partial periods need a separate review.';
  return {contracts,plan};
}

// Link two posted lines only. A reversal or replacement in Books makes the
// evidence stale and requires a fresh link. Never relabel an unrelated account.
async function verifyJournal(db,ids,journal,fees,statement,lock){
  const record=await db.get(`SELECT id,entry_date,reversal_of_id FROM books_journal WHERE workspace_id=? AND project_id=? AND id=?${lock}`,
    [...ids,journal]);
  if(!record || record.reversal_of_id || fmtDate(record.entry_date)<statement.period_start || fmtDate(record.entry_date)>statement.period_end) return null;
  const reversal=await db.get(`SELECT id FROM books_journal WHERE workspace_id=? AND project_id=? AND reversal_of_id=? LIMIT 1${lock}`,[...ids,journal]);
  if(reversal) return null;
  const lines=await db.all(`SELECT l.id,l.debit_cents debit,l.credit_cents credit,a.type,a.is_bank,l.basis
    FROM books_journal_lines l JOIN books_accounts a ON a.workspace_id=l.workspace_id AND a.project_id=l.project_id AND a.id=l.account_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.journal_id=? ORDER BY l.id${lock}`,[...ids,journal]);
  if(!fees || lines.length!==2 || lines.some(l=>l.basis!=='both') ||
    !lines.some(l=>l.type==='expense' && l.debit===fees && !l.credit) ||
    !lines.some(l=>(l.type==='liability'||(l.type==='asset' && l.is_bank)) && l.credit===fees && !l.debit)) return null;
  return fmtDate(record.entry_date);
}

async function save(db,scope,ids,model,input,canLink){
  const {statement:s,plan,approved,events,result,today,stamp}=model;
  if(input.stamp!==stamp) fail(409,'Records changed. Reload and review the latest figures.');
  if(input.confirm!=='1') fail(400,'Confirm that you checked the supporting records.');
  const note=str(input.note,{label:'Reference',min:1,max:200});
  if(model.bank?.closed && input.action!=='bank-reopen') fail(409,'Reopen the bank review before making any corrections.');
  if(isBankAction(input.action)) return appendCheck(db,scope,model,input,note);
  const sid=Number(input.statement);
  if(input.action==='contract'){
    if(approved) fail(409,'This distribution already has saved fee terms.');
    if(typeof input.month!=='string'||!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(input.month))
      fail(400,'Choose a valid effective month.');
    const rate=parseAmount(input.rate,'the percentage');
    if(rate>5000) fail(400,'Use a rate of 0 to 50 percent.');
    const minimum=parseAmount(input.minimum,'the minimum fee'),placement=parseAmount(input.placement,'the fee per new lease');
    const saved=await db.run(`INSERT INTO pm_fee_contracts
      (workspace_id,project_id,property_id,effective_on,rate_bp,minimum_cents,placement_cents,reference_text,created_by)
      VALUES (?,?,?,?,?,?,?,?,?)`,[...ids,input.month+'-01',rate,minimum,placement,note,scope.userId]);
    await activity(db,scope,'pm.fee.contract',saved.insertId,'Property fee schedule saved');
    return;
  }
  if(input.action==='approve'){
    if(approved) fail(409,'A distribution is already approved for this worksheet.');
    if(plan.block) fail(409,plan.block);
    const collision=await db.get(`SELECT id FROM pm_owner_distributions WHERE workspace_id=? AND project_id=? AND property_id=?
      AND period_start<=? AND period_end>=? LIMIT 1 FOR UPDATE`,[...ids,s.period_end,s.period_start]);
    if(collision) fail(409,'An approved distribution already covers this period.');
    let paid=0;
    for(const owner of plan.owners){
      owner.paid=plan.prior?parseAmount(input['paid_'+owner.id],'the amount already paid to each owner'):0;
      if(owner.paid>owner.share) fail(409,'One owner received more than their allocation. Review the worksheet and shares.');
      paid+=owner.paid;
    }
    if(paid!==plan.prior) fail(409,'Assign exactly the payments already recorded on the worksheet.');
    const saved=await db.run(`INSERT INTO pm_owner_distributions
      (workspace_id,project_id,property_id,statement_id,period_start,period_end,allocation_json,reference_text,created_by)
      VALUES (?,?,?,?,?,?,?,?,?)`,[...ids,sid,s.period_start,s.period_end,JSON.stringify(plan),note,scope.userId]);
    await activity(db,scope,'pm.distribution.approve',saved.insertId,'Owner distribution approved');
    return;
  }
  if(!approved) fail(409,'Approve the allocation before recording a payment.');
  const kind=input.action;
  let owner=0,amount=0,day=today,journal=0,reverse=0;
  if(kind==='reverse'){
    const event=events.find(e=>String(e.id)===input.event);
    if(!event || event.reverse || result.reversed.has(event.id)) fail(409,'Choose an active record to reverse.');
    if(model.bank?.attached.has('event-'+event.id)) fail(409,'Remove the bank match before reversing this record.');
    if(event.kind==='link' && !canLink) fail(403,'Full Books and property access is required.');
    owner=event.owner;amount=-event.amount;reverse=event.id;
  } else if(kind==='link'){
    if(!canLink) fail(403,'Full Books and property access is required.');
    if(result.linked) fail(409,'Fees already have a linked journal entry.');
    if(!validId(input.journal)) fail(400,'Enter the posted journal entry number.');
    journal=Number(input.journal);
    amount=plan.fees;
    day=await verifyJournal(db,ids.slice(0,2),journal,amount,s,' FOR UPDATE');
    if(!day) fail(409,'Choose an unreversed entry for this period with matching expense and cash or payable lines.');
    const used=await db.get(`SELECT e.id FROM pm_distribution_events e
      WHERE e.workspace_id=? AND e.project_id=? AND e.journal_id=? AND e.kind='link'
      AND NOT EXISTS (SELECT 1 FROM pm_distribution_events r WHERE r.workspace_id=e.workspace_id AND r.project_id=e.project_id
        AND r.property_id=e.property_id AND r.statement_id=e.statement_id AND r.reversal_of=e.id) LIMIT 1 FOR UPDATE`,[...ids.slice(0,2),journal]);
    if(used) fail(409,'That journal entry is already linked to another distribution.');
  } else if(kind==='draw'||kind==='contribution'){
    const row=result.owners.find(o=>String(o.id)===input.owner);
    if(!row) fail(404,'Owner not found on this worksheet.');
    owner=row.id;
    if(events.some(e=>e.kind===kind && e.owner===owner && !result.reversed.has(e.id) && e.note.toLowerCase()===note.toLowerCase()))
      fail(409,'That transfer reference is already recorded for this owner. Check the activity below.');
    amount=parseAmount(input.amount,'the payment amount');
    if(amount<=0) fail(400,'Enter at least one cent.');
    if(kind==='draw' && amount>row.remaining) fail(409,'This draw exceeds the owner’s remaining allocation.');
    if(typeof input.date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(input.date)) fail(400,'Enter a valid payment date.');
    day=dateOf(input.date);
    if(day<=s.period_end || day>today) fail(400,'Use a date after the statement through today. Record earlier payments on the worksheet.');
  } else fail(400,'Choose a distribution action.');
  applyEvents(plan,[...events,{kind,owner,amount,reverse}]);
  const saved=await db.run(`INSERT INTO pm_distribution_events
    (workspace_id,project_id,property_id,statement_id,kind,ownership_id,amount_cents,occurred_on,journal_id,reversal_of,reference_text,created_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,[...ids,sid,kind,owner,amount,day,journal,reverse,note,scope.userId]);
  await activity(db,scope,'pm.distribution.'+kind,saved.insertId,'Owner distribution record added');
}

export async function distributionReview(scope,input,post,canLink,canSettle=false){
  canSettle=!!(canLink && canSettle);
  if(post && isBankAction(input.action) && !canSettle) fail(403,'Bank review requires full property and Books closing access.');
  if(!validId(input.statement)) fail(404,'Worksheet not found.');
  const vis=await propertyFilterSql(scope,'p.id');
  const lock=post?' FOR UPDATE':'';
  return txRetry(async db=>{
    const project=[scope.workspaceId,scope.projectId],today=businessDay().date;
    const row=await db.get(`SELECT s.id,s.property_id,s.statement_json,s.period_start,s.period_end FROM pm_owner_statements s
      JOIN pm_properties p ON p.workspace_id=s.workspace_id AND p.project_id=s.project_id AND p.id=s.property_id
      WHERE s.workspace_id=? AND s.project_id=? AND s.id=? AND p.archived_at IS NULL${vis.sql}${lock}`,[...project,input.statement,...vis.args]);
    if(!row) fail(404,'Worksheet not found.');
    const s=JSON.parse(row.statement_json);
    if(s.suggested_draw_cents==null || Number(s.property_id)!==row.property_id || s.period_start!==fmtDate(row.period_start) ||
      s.period_end!==fmtDate(row.period_end) || s.period_end>today)
      fail(409,'Choose a reviewed worksheet with recorded owner payments and valid dates.');
    const ids=[...project,row.property_id];
    const approved=await db.get(`SELECT id,allocation_json,reference_text,created_by FROM pm_owner_distributions
      WHERE workspace_id=? AND project_id=? AND property_id=? AND statement_id=?${lock}`,[...ids,row.id]);
    const {contracts,plan}=approved?{contracts:[],plan:JSON.parse(approved.allocation_json)}:await termsAndOwners(db,ids,s,lock);
    const events=(await db.all(`SELECT id,kind,ownership_id,amount_cents,occurred_on,journal_id,reversal_of,reference_text,created_by
      FROM pm_distribution_events WHERE workspace_id=? AND project_id=? AND property_id=? AND statement_id=? ORDER BY id${lock}`,[...ids,row.id]))
      .map(e=>({id:e.id,kind:e.kind,owner:e.ownership_id,amount:e.amount_cents,date:fmtDate(e.occurred_on),
        journal:e.journal_id,reverse:e.reversal_of,note:e.reference_text,actor:e.created_by}));
    const result=approved?applyEvents(plan,events):null;
    const verified=result?.linked && canLink?await verifyJournal(db,project,result.linked.journal,plan.fees,s,lock):null;
    const model={statement:s,statementId:row.id,today,contracts,plan,approved,events,result,verified};
    model.bank=approved?await checkDistribution(db,scope,model,lock,canSettle):null;
    model.stamp=createHash('sha256').update(JSON.stringify([ids,row.id,scope.userId,today,contracts,plan,events,verified,
      approved?.id,model.bank?.previous,model.bank?.version])).digest('hex');
    if(post) await save(db,scope,ids,model,input,canLink);
    return model;
  });
}
