// Check external disbursements without changing Books, bank data or payment status.
import {createHash} from 'node:crypto';
import {activity,fail,str} from '../crm/store.js';
import {centsOf,dateOf,fmtDate} from '../field/store.js';
import {seal,unseal} from '../vault.js';
import {toCsv} from '../util/csv.js';
import {validId} from './operations-access.js';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const binding=(keys,batch,bill,hash)=>['pm-vendor-settlement',...keys,batch,bill,hash].join(':');
const sameBill=(bill,current)=>current&&['id','propertyId','job','vendorId','number','amount','account','due','issued','approval','vendor','property','recurring']
  .every(key=>bill[key]===current[key]);

async function source(db,keys,ids,lock){
  // The credit on a live bill_payment is the bank side. An open tick is not a
  // final statement. A bank match alone does not prove the payment cleared.
  return db.all(`SELECT a.id,a.paid_at,a.paid_cents,a.paid_method,a.paid_bank_account_id,
      j.id journal,j.entry_date,l.id line,l.account_id,l.job_id,l.vendor_id,l.credit_cents,
      b.id bank,m.bank_line_id linked,m.amount_cents match_amount,k.id bank_line,k.amount_cents bank_amount,k.posted_on,
      r.id statement,r.statement_end_on,r.status,r.difference_cents,r.adjustment_journal_id,r.finished_at
    FROM field_ap a
    LEFT JOIN books_journal j ON j.workspace_id=a.workspace_id AND j.project_id=a.project_id
      AND j.source_kind='bill_payment' AND j.source_id=a.id AND j.reversal_of_id=0 AND j.locked=0
    LEFT JOIN books_journal_lines l ON l.journal_id=j.id AND l.workspace_id=a.workspace_id AND l.project_id=a.project_id
      AND l.basis='both' AND l.credit_cents>0 AND l.debit_cents=0
    LEFT JOIN books_bank_accounts b ON b.workspace_id=a.workspace_id AND b.project_id=a.project_id AND b.account_id=l.account_id
    LEFT JOIN books_bank_matches m ON m.workspace_id=a.workspace_id AND m.project_id=a.project_id AND m.journal_line_id=l.id
    LEFT JOIN books_bank_lines k ON k.workspace_id=a.workspace_id AND k.project_id=a.project_id
      AND k.bank_account_id=b.id AND k.id=m.bank_line_id AND k.status='matched'
    LEFT JOIN books_reconciliations r ON r.workspace_id=a.workspace_id AND r.project_id=a.project_id
      AND r.id=l.cleared_reconciliation_id AND r.bank_account_id=b.id
    WHERE a.workspace_id=? AND a.project_id=? AND a.id IN (?) ORDER BY a.id,j.id,l.id${lock}`,[...keys,ids]);
}

export function inspectPayment(bill,current,rows,today){
  const e=rows[0];
  const date=fmtDate(e?.paid_at);
  const paid=Number(e?.paid_cents??0);
  const bankMatch=!!e?.bank_line&&Number(e.match_amount)===-paid&&Number(e.bank_amount)===-paid;
  const result={bank:e?.bank,bankMatch,paid:null,due:null,date,ready:false,journal:e?.journal,statement:e?.statement};
  const stop=status=>({...result,status:result.partial?'Partial payment · '+status:status});
  if(rows.length!==1||e.id!==bill.id||!sameBill(bill,current)||!['Unpaid','Paid in Books','Review partial payment','Overpayment'].includes(current.state))
    return stop('Check bill, vendor or approval in Books');
  if(!date){
    if(paid||e.journal) return stop('Payment records disagree');
    result.paid=0;
    result.due=bill.amount;
    return stop((current.paymentVersion??0)!==(bill.paymentVersion??0)?'Payment reversed in Books':'Awaiting payment in Books');
  }
  if(!Number.isSafeInteger(paid)||paid<=0) return stop('Verify paid amount in Books');
  result.paid=paid;
  result.due=bill.amount-paid;
  if(paid>bill.amount) return stop('Overpayment');
  result.partial=paid<bill.amount;
  if(current.state!==(result.partial?'Review partial payment':'Paid in Books')) return stop('Payment records disagree');
  if(date>today||!e.journal||!e.line||e.job_id!==bill.job||e.vendor_id!==bill.vendorId||
      Number(e.credit_cents)!==paid||fmtDate(e.entry_date)!==date||
      (e.paid_bank_account_id&&e.account_id!==e.paid_bank_account_id))
    return stop('Check payment journal and date');
  if(!e.bank) return stop('Connect this bank account in Books');
  const ending=fmtDate(e.statement_end_on);
  if(e.linked&&(!bankMatch||!e.posted_on||fmtDate(e.posted_on)>today||(ending&&fmtDate(e.posted_on)>ending))) return stop('Check bank match amount and account');
  if(!e.statement||!ending||ending<date||ending>today||e.status!=='finished'||!e.finished_at||e.difference_cents==null||Number(e.difference_cents)!==0)
    return stop('Finish bank reconciliation');
  if(e.adjustment_journal_id) return stop('Review adjusted statement separately');
  return {...result,ready:true,status:result.partial?'Partial payment reconciled · verify receipt':'Reconciled · verify receipt'};
}

export async function verification(db,scope,batch,plan,current,today,lock=''){
  const keys=[scope.workspaceId,scope.projectId];
  const rows=await source(db,keys,plan.lines.map(r=>r.id),lock);
  const history=await db.all(`SELECT * FROM pm_vendor_settlements
    WHERE workspace_id=? AND project_id=? AND batch_id=? ORDER BY id DESC${lock}`,[...keys,batch.id]);
  const checks=new Map();
  let count=0,verified=0,partialCount=0,remaining=0,unknown=0,overpaid=0;
  // A paid amount in field_ap is the current total, not an additional
  // installment. Never add amounts from superseded statements or journals.
  for(const bill of plan.lines){
    const entries=rows.filter(row=>row.id===bill.id);
    const live=current.find(r=>r.id===bill.id);
    const check=inspectPayment(bill,live,entries,today);
    const hash=digest([keys,batch.id,bill,entries]);
    const evidence=history.filter(r=>r.ap_id===bill.id).map(r=>({
      id:r.id,by:r.verified_by,at:fmtDate(r.verified_at),journal:r.journal_id,statement:r.reconciliation_id,
      reference:unseal(r.reference_sealed,binding(keys,batch.id,bill.id,r.source_digest)).reference,
      amount:Number(r.amount_cents),paidOn:fmtDate(r.paid_on),
      current:check.ready&&r.source_digest===hash&&r.journal_id===check.journal&&r.reconciliation_id===check.statement&&
        Number(r.amount_cents)===check.paid&&fmtDate(r.paid_on)===check.date
    }));
    const confirmed=evidence.some(r=>r.current);
    const canVerify=!batch.archived_at&&live?.batch===batch.id&&check.ready&&!confirmed;
    if(check.due===null) unknown++;
    else if(check.due<0) overpaid++;
    else remaining+=check.due;
    if(confirmed){
      verified+=check.paid;
      if(check.partial) partialCount++;
      else count++;
    }
    const stamp=digest([scope.userId,hash,evidence[0]?.id]);
    const status=confirmed?(check.partial?'Partial payment verified':'Verified'):check.status;
    checks.set(bill.id,{...check,hash,evidence,confirmed,canVerify,stamp,status});
  }
  return {checks,count,verified,partialCount,remaining:unknown?null:remaining,unknown,overpaid};
}

export async function verifyReceipt(db,scope,batch,checks,input){
  if(!validId(input.bill)||!checks.has(Number(input.bill))) fail(404,'Bill not found in this batch.');
  const id=Number(input.bill),check=checks.get(id);
  if(!check.canVerify||check.stamp!==input.stamp) fail(409,'Review the latest Books payment and finished statement before verifying.');
  const reference=str(input.reference,{min:2,max:64,label:'Receipt reference'});
  if(!/^[A-Za-z0-9][A-Za-z0-9._/-]+$/.test(reference)||reference.replace(/\D/g,'').length>8)
    fail(400,'Use a short receipt label with at most eight digits. Do not include account numbers.');
  for(const [otherId,other] of checks){
    if(otherId!==id&&other.evidence.some(e=>e.reference.toLowerCase()===reference.toLowerCase()))
      fail(409,'This receipt label is already linked to another bill in this batch. Verify the original records.');
  }
  const date=dateOf(str(input.date,{min:1,max:10,label:'Payment date'}));
  const amount=centsOf(str(input.amount,{min:1,max:18,label:'Paid amount'}));
  if(input.confirm!=='yes'||amount!==check.paid||date!==check.date)
    fail(400,'Check the amount and payment date against Books, then confirm the receipt.');
  const keys=[scope.workspaceId,scope.projectId];
  const sealed=JSON.stringify(seal({reference},binding(keys,batch.id,id,check.hash)));
  const result=await db.run(`INSERT INTO pm_vendor_settlements
    (workspace_id,project_id,batch_id,ap_id,journal_id,reconciliation_id,amount_cents,paid_on,source_digest,reference_sealed,verified_by,verified_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,NOW(3))`,[...keys,batch.id,id,check.journal,check.statement,amount,date,check.hash,sealed,scope.userId]);
  await activity(db,scope,'pm.vendor.payment.verified',result.insertId,'Reviewed a vendor payment against Books and a finished statement.');
}

export function verificationFile(batch,plan,checks){
  const rows=plan.lines.map(bill=>{
    const proof=checks.get(bill.id);
    return {batch_id:batch.id,bill_id:bill.id,vendor:bill.vendor,invoice:bill.number,
      reviewed_cents:bill.amount,books_paid_cents:proof.paid,remaining_cents:proof.due,paid_date:proof.date,
      verified_cents:proof.confirmed?proof.paid:0,fully_verified:proof.confirmed&&!proof.partial?'yes':'no',
      contract:plan.installments?.contract||'',job_id:bill.job,journal_id:proof.journal,statement_id:proof.statement,status:proof.status,
      verified_by:proof.evidence.find(r=>r.current)?.by??'',prior_review:proof.evidence.length?'yes':'no'};
  });
  return {csv:toCsv(Object.keys(rows[0]).map(key=>({key})),rows),filename:'vendor-verification-'+batch.id+'.csv'};
}
