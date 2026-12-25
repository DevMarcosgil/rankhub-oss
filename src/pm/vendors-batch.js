// Review-only Accounts Payable instructions. Never mark an invoice paid from an export.
import {createHash} from 'node:crypto';
import {txRetry,activity,fail,str} from '../crm/store.js';
import {businessDay,fmtDate,centsOf} from '../field/store.js';
import {toCsv} from '../util/csv.js';
import {validId} from './operations-access.js';
import {verification,verifyReceipt,verificationFile} from './vendors-verification.js';
import {invoiceKey} from './vendors-match.js';
import {apportion} from './distributions-model.js';
import {dollars} from './rent-review-model.js';

const selected=value=>{
  const items=[].concat(value??[]);
  if(!items.length||items.length>50||!items.every(validId)||new Set(items.map(Number)).size!==items.length)
    fail(400,'Select between 1 and 50 distinct bills.');
  return items.map(Number).sort((a,b)=>a-b);
};
const digest=(s,plan)=>createHash('sha256').update(JSON.stringify([s.workspaceId,s.projectId,s.userId,plan])).digest('hex');
const fields='workspace_id=? AND project_id=?';
const duplicate='Possible duplicate · check the invoice number in Books';

// A company bill and a job bill may represent the same payable. Check both
// when preparing instructions and again on every download or receipt review.
// Lock matching bill rows during decisions, including in the subqueries.
const duplicateBill=lock=>`(
  EXISTS(SELECT 1 FROM field_ap x WHERE x.workspace_id=a.workspace_id AND x.project_id=a.project_id
    AND x.vendor_id=a.vendor_id AND x.kind='bill' AND x.id<>a.id
    AND ${invoiceKey('x.invoice_no')}=${invoiceKey('a.invoice_no')}${lock})
  OR EXISTS(SELECT 1 FROM field_company_expenses e WHERE e.workspace_id=a.workspace_id AND e.project_id=a.project_id
    AND e.vendor_id=a.vendor_id AND e.kind='bill'
    AND ${invoiceKey('e.invoice_no')}=${invoiceKey('a.invoice_no')}${lock})
)`;

async function bills(db,keys,ids=null,lock='',receipts=false){
  // Explicit approval in Books, or an accepted portal invoice posted through
  // Books when its policy requires no further approval. For recurring job bills
  // with no Books approval step, require explicit human review before freezing.
  const rows=await db.all(`SELECT a.id,a.invoice_no AS number,a.amount_cents AS amount,a.due_date,a.vendor_id,
      a.paid_at,a.paid_cents,a.approval,a.job_id,a.account_id,a.invoice_date,v.name AS vendor,
      p.id AS property_id,p.name AS property,b.batch_id,
      (SELECT MAX(jp.id) FROM books_journal jp WHERE jp.workspace_id=a.workspace_id AND jp.project_id=a.project_id
        AND jp.source_kind='bill_payment' AND jp.source_id=a.id) payment_version,
      EXISTS(SELECT 1 FROM books_journal jp WHERE jp.workspace_id=a.workspace_id AND jp.project_id=a.project_id
        AND jp.source_kind='bill_payment' AND jp.source_id=a.id AND jp.locked=0 AND jp.reversal_of_id=0) live_payment,
      (SELECT MAX(u.id) FROM books_recurring_runs u
        JOIN books_recurring t ON t.workspace_id=u.workspace_id AND t.project_id=u.project_id AND t.id=u.recurring_id AND t.kind='bill'
        WHERE u.workspace_id=a.workspace_id AND u.project_id=a.project_id AND u.record_kind='ap' AND u.record_id=a.id
          AND u.occurrence_on=a.invoice_date AND t.amount_cents=a.amount_cents
          AND a.job_id=JSON_EXTRACT(IF(JSON_VALID(t.template),t.template,'{}'),'$.job_id')
          AND a.vendor_id=JSON_EXTRACT(IF(JSON_VALID(t.template),t.template,'{}'),'$.vendor_id')) recurring_id,
      ${invoiceKey('a.invoice_no')} invoice_key,${duplicateBill(lock)} has_duplicate,
      EXISTS(SELECT 1 FROM pm_vendor_invoices i JOIN pm_vendor_orders o ON o.id=i.order_id
        AND o.workspace_id=i.workspace_id AND o.project_id=i.project_id AND o.latest_id=i.id
        WHERE i.workspace_id=a.workspace_id AND i.project_id=a.project_id AND i.property_id=p.id
          AND i.vendor_id=a.vendor_id AND i.ap_id=a.id AND i.status='posted' AND i.reviewed_by IS NOT NULL
          AND o.job_id=a.job_id AND i.amount_cents=a.amount_cents AND i.invoice_no=a.invoice_no) reviewed
    FROM field_ap a JOIN field_jobs j ON j.workspace_id=a.workspace_id AND j.project_id=a.project_id AND j.id=a.job_id
    JOIN pm_properties p ON p.workspace_id=j.workspace_id AND p.project_id=j.project_id AND p.id=j.property_id
    JOIN books_vendors v ON v.workspace_id=a.workspace_id AND v.project_id=a.project_id AND v.id=a.vendor_id
    LEFT JOIN pm_vendor_batch_bills b ON b.workspace_id=a.workspace_id AND b.project_id=a.project_id AND b.ap_id=a.id AND b.active_slot=0
    WHERE a.workspace_id=? AND a.project_id=? AND a.kind='bill' AND p.archived_at IS NULL AND p.status<>'inactive'
      AND j.deleted_at IS NULL AND j.archived_at IS NULL AND v.archived_at IS NULL
      ${ids?'AND a.id IN (?)':receipts?'AND b.id IS NULL':'AND a.paid_at IS NULL AND b.id IS NULL'}
      ${receipts?`AND NOT EXISTS (SELECT 1 FROM pm_vendor_settlements z JOIN books_journal pmt ON
        pmt.workspace_id=z.workspace_id AND pmt.project_id=z.project_id AND pmt.id=z.journal_id
        AND pmt.source_kind='bill_payment' AND pmt.source_id=z.ap_id AND pmt.locked=0 AND pmt.reversal_of_id=0
        JOIN books_reconciliations sr ON sr.workspace_id=z.workspace_id AND sr.project_id=z.project_id
          AND sr.id=z.reconciliation_id AND sr.status='finished'
        WHERE z.workspace_id=a.workspace_id AND z.project_id=a.project_id AND z.ap_id=a.id)`:''}
    ORDER BY a.id${lock}`,ids?[...keys,ids]:keys);
  return rows.map(r=>{
    const recurring=r.approval==='none'&&r.recurring_id?r.recurring_id:null;
    const approved=r.approval==='approved'||(r.approval==='none'&&(r.reviewed||recurring));
    const paid=r.paid_at?Number(r.paid_cents??r.amount):0;
    const valid=Number.isSafeInteger(r.amount)&&r.amount>0&&Number.isSafeInteger(paid)&&paid>=0;
    const state=!r.invoice_key?'Verify bill':r.has_duplicate?duplicate:
      (!r.paid_at&&r.live_payment)||!valid?'Verify bill':
      !approved?'Check approval':r.paid_at?(paid>r.amount?'Overpayment':paid===r.amount?'Paid in Books':'Review partial payment'):
      r.paid_cents?'Review partial payment':'Unpaid';
    return {id:r.id,property:r.property,propertyId:r.property_id,job:r.job_id,vendor:r.vendor,vendorId:r.vendor_id,
      number:r.number,amount:r.amount,due:fmtDate(r.due_date),issued:fmtDate(r.invoice_date),
      approval:r.approval,account:r.account_id,batch:r.batch_id,state,...(receipts?{recorded:paid,paymentDate:fmtDate(r.paid_at)}:{}),...(recurring?{recurring}:{}),...(r.payment_version?{paymentVersion:Number(r.payment_version)}:{})};
  });
}

// One current payment per Books bill. A contract schedule groups independent
// invoices without manufacturing bills or treating a reversal as an installment.
function schedule(input){
  const contract=str(input.contract,{max:64,label:'Contract reference'});
  const amount=centsOf(str(input.contractTotal,{max:18,label:'Contract total'}),'Contract total');
  if(!contract&&amount==null) return null;
  if(!/^[A-Za-z0-9][A-Za-z0-9._/ -]{1,63}$/.test(contract)||!amount)
    fail(400,'Give a short contract reference and the total for all installments, or leave both blank.');
  return {contract,amount};
}

async function prepare(db,keys,rows,today,batch,lock='',installments=null,receipts=false){
  const eligible=r=>r.state==='Unpaid'||(receipts&&r.paymentDate&&r.recorded>0&&
    ['Paid in Books','Review partial payment'].includes(r.state));
  if(receipts&&!rows.some(r=>r.paymentDate)) fail(409,'Include a bill with an existing payment to start receipt review.');
  if(rows.some(r=>r.state===duplicate)) fail(409,'Possible duplicate. Check this vendor’s job bills and company bills in Books before continuing.');
  if(rows.some(r=>r.batch!==batch||!eligible(r))) fail(409,'Check approval, invoice number, payment or an existing batch before continuing.');
  const owners=await db.all(`SELECT o.id,o.property_id,o.contact_id,o.company_id,o.pct_bp AS bp,
      COALESCE(c.name,co.name) AS name FROM pm_ownerships o
    LEFT JOIN crm_contacts c ON c.workspace_id=o.workspace_id AND c.project_id=o.project_id AND c.id=o.contact_id
      AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL
    LEFT JOIN crm_companies co ON co.workspace_id=o.workspace_id AND co.project_id=o.project_id AND co.id=o.company_id AND co.archived_at IS NULL
    WHERE o.workspace_id=? AND o.project_id=? AND o.property_id IN (?) AND o.from_on<=?
      AND (o.to_on IS NULL OR o.to_on>=?) ORDER BY o.id${lock}`,[...keys,rows.map(r=>r.propertyId),today,today]);
  const lines=[];
  let total=0;
  for(const {batch:ignored,...bill} of rows){
    const holders=owners.filter(o=>o.property_id===bill.propertyId);
    if(holders.some(o=>!o.name?.trim()||!!o.contact_id===!!o.company_id||!Number.isInteger(o.bp)||o.bp<=0)||
       new Set(holders.map(o=>o.contact_id+'-'+o.company_id)).size!==holders.length||
       holders.reduce((sum,o)=>sum+o.bp,0)!==10000)
      fail(409,'Check the owners of '+bill.property+'. Current shares must total exactly 100% with no duplicate owner or missing contact.');
    lines.push({...bill,owners:apportion(bill.amount,holders)});
    total+=bill.amount;
    if(!Number.isSafeInteger(total)) fail(422,'Split this batch into smaller totals.');
  }
  if(installments){
    const [first]=lines;
    if(lines.length<2||lines.some(b=>b.job!==first.job||b.vendorId!==first.vendorId||b.propertyId!==first.propertyId)
       ||new Set(lines.map(b=>b.number.trim().toLowerCase())).size!==lines.length)
      fail(409,'Select distinct installment invoices for one vendor and one property job.');
    if(total!==installments.amount) fail(409,'The selected installments must add up to the agreed contract amount.');
  }
  return {date:today,total,lines,...(installments?{installments}:{}),...(receipts?{receipts:true}:{})};
}

function exportPlan(batch,plan,format){
  const rows=[];
  for(const bill of plan.lines){
    const info={batch,as_of:plan.date,bill_id:bill.id,invoice:bill.number,vendor_id:bill.vendorId,vendor:bill.vendor,
      property_id:bill.propertyId,property:bill.property,due:bill.due,currency:'USD',
      ...(plan.installments?{contract:plan.installments.contract}:{})};
    if(format==='payouts') rows.push({...info,pay_vendor_cents:bill.amount});
    else for(const o of bill.owners) rows.push({...info,ownership_id:o.id,owner:o.name,basis_points:o.bp,owner_expense_cents:o.share});
  }
  return {csv:toCsv(Object.keys(rows[0]).map(key=>({key})),rows),filename:'vendor-'+format+'-'+batch+'.csv'};
}

export async function vendorBatch({scope,base,input,post}){
  const keys=[scope.workspaceId,scope.projectId],today=businessDay().date;
  const url=base+'&batches=1';
  const receipts=input.receipts==='1';
  const view={receipts,dollars,batchMode:true,batchUrl:url,invoice:null,batch:null,plan:null,today,stale:false,fmtDate};
  const user=scope.userId;
  try{
    return await txRetry(async db=>{
      if(post&&!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',keys))
        fail(404,'Business not found.');
      if(post&&['preview','freeze'].includes(input.action)){
        const ids=selected(input.bills);
        const rows=await bills(db,keys,ids,' FOR UPDATE',receipts);
        if(receipts&&rows.length!==ids.length) fail(409,'Check existing batches, recorded receipts and invoice availability.');
        if(rows.length!==ids.length) fail(404,'One or more bills are unavailable.');
        const plan=await prepare(db,keys,rows,today,null,' FOR UPDATE',schedule(input),receipts);
        const stamp=digest(scope,plan);
        if(input.action==='preview') return {...view,plan,stamp};
        if(plan.lines.some(b=>b.recurring)&&input.recurring!=='yes') fail(409,'Check recurring invoices against the vendor originals before saving.');
        if(input.confirm!=='yes'||input.stamp!==stamp) fail(409,'Review the latest bills and ownership again before approving.');
        const result=await db.run(`INSERT INTO pm_vendor_batches (workspace_id,project_id,snapshot_json,approved_by,approved_at)
          VALUES (?,?,?,?,NOW(3))`,[...keys,JSON.stringify(plan),user]);
        const batch=result.insertId;
        await db.run('INSERT INTO pm_vendor_batch_bills (workspace_id,project_id,batch_id,ap_id) VALUES ?',
          [ids.map(id=>[...keys,batch,id])]);
        await activity(db,scope,'pm.vendor.batch',batch,receipts?'Owner opened a receipts-only batch.':'Owner reviewed vendor payment instructions.');
        return {redirect:url+'&batch='+batch};
      }
      if(post&&input.action!=='verify'){
        if(input.action!=='archive'||!validId(input.batch)||input.confirm!=='yes') fail(400,'Confirm the batch to archive.');
        const result=await db.run(`UPDATE pm_vendor_batches SET archived_by=?,archived_at=NOW(3)
          WHERE ${fields} AND id=? AND archived_at IS NULL`,[user,...keys,input.batch]);
        if(!result.affectedRows) fail(409,'This batch is unavailable or archived.');
        await db.run(`UPDATE pm_vendor_batch_bills SET active_slot=id WHERE ${fields} AND batch_id=? AND active_slot=0`,[...keys,input.batch]);
        await activity(db,scope,'pm.vendor.batch.archived',Number(input.batch),'Payment instructions archived.');
        return {redirect:url};
      }
      if(!post&&input.batch===undefined){
        const rows=await bills(db,keys,null,'',receipts);
        const history=await db.all(`SELECT id,approved_at,archived_at FROM pm_vendor_batches
          WHERE ${fields} ORDER BY archived_at IS NULL DESC,id DESC`,keys);
        const recurring=await db.all(`SELECT r.id,r.name,r.mode,r.amount_cents,r.next_on,r.last_error,p.name AS property
          FROM books_recurring r
          JOIN field_jobs j ON j.workspace_id=r.workspace_id AND j.project_id=r.project_id
            AND j.id=JSON_EXTRACT(IF(JSON_VALID(r.template),r.template,'{}'),'$.job_id')
          JOIN pm_properties p ON p.id=j.property_id AND p.workspace_id=r.workspace_id AND p.project_id=r.project_id
          WHERE r.workspace_id=? AND r.project_id=? AND r.kind='bill' AND r.mode IN ('scheduled','reminder')
            AND r.active=1 AND r.next_on IS NOT NULL AND j.deleted_at IS NULL AND j.archived_at IS NULL
            AND p.archived_at IS NULL AND p.status<>'inactive' ORDER BY r.next_on,r.id`,keys);
        return {...view,history,rows,recurring};
      }
      if(!validId(input.batch)) fail(404,'Batch not found.');
      const lock=post||input.download!==undefined?' FOR UPDATE':'';
      const batch=await db.get(`SELECT * FROM pm_vendor_batches WHERE ${fields} AND id=?${lock}`,[...keys,input.batch]);
      if(!batch) fail(404,'Batch not found.');
      const plan=JSON.parse(batch.snapshot_json);
      const current=await bills(db,keys,plan.lines.map(r=>r.id),lock);
      const report=await verification(db,scope,batch,plan,current,today,lock);
      if(post){
        await verifyReceipt(db,scope,batch,report.checks,input);
        return {redirect:url+'&batch='+batch.id};
      }
      if(input.download==='verification') return verificationFile(batch,plan,report.checks);
      const states=new Map(current.map(r=>[r.id,r.state]));
      let stale=!!plan.receipts||!!batch.archived_at||current.length!==plan.lines.length;
      if(!stale){
        try{
          const latest=await prepare(db,keys,current,today,batch.id,lock,plan.installments);
          stale=digest(scope,latest)!==digest(scope,plan);
        }catch(e){if(!e.crm) throw e; stale=true;}
      }
      if(input.download!==undefined){
        if(stale) fail(409,'Refresh this batch. Payment status, date or reviewed details have changed.');
        if(!['payouts','allocations'].includes(input.download)) fail(400,'Choose an available file.');
        return exportPlan(batch.id,plan,input.download);
      }
      return {...view,plan,batch,states,stale,report};
    });
  }catch(e){
    if(e.errno===1062) fail(409,'One of these bills is already in a batch.');
    throw e;
  }
}
