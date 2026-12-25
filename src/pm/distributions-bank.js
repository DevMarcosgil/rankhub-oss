// An owner name and a similar dollar figure do not prove a payment. Require an
// owner-specific trust allocation, a matching Books entry, an imported bank
// transaction and a finished reconciliation. Each record is checked again on
// every read. No changes are made to transfers, the trust ledger or Books.
import {createHash} from 'node:crypto';
import {activity,fail} from '../crm/store.js';
import {fmtDate} from '../field/store.js';
import {toCsv} from '../util/csv.js';
import {dollars} from './rent-review-model.js';
import {resolveSplit} from './distributions-split.js';

const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const actions=['bank-match','bank-unmatch','bank-close','bank-reopen'];
export const isBankAction=action=>actions.includes(action);
const safe=n=>{
  if(!Number.isSafeInteger(n)) fail(422,'Check the recorded amount before matching.');
  return n;
};

function paymentTargets({result,events,statement}){
  const rows=[];
  for(const owner of result.owners){
    if(owner.paid) rows.push({key:'prior-'+owner.id,owner:owner.id,name:owner.name,label:'Paid on worksheet',
      amount:owner.paid,sign:-1,from:statement.period_start,to:statement.period_end});
    for(const e of events){
      if(e.owner!==owner.id || !['draw','contribution'].includes(e.kind) || result.reversed.has(e.id)) continue;
      rows.push({key:'event-'+e.id,owner:owner.id,name:owner.name,label:(e.kind==='draw'?'Draw #':'Contribution #')+e.id,
        amount:e.amount,sign:e.kind==='draw'?-1:1,from:e.date,to:e.date});
    }
  }
  return rows;
}

function groups(rows,key){
  const all=new Map();
  for(const row of rows){
    if(!all.has(row[key])) all.set(row[key],[]);
    all.get(row[key]).push(row);
  }
  return all;
}

// One imported payment must map to one reconciled bank leg. Verify all of its
// other cash legs, including allocations outside this worksheet. Only expose
// the current owner's own counterpart lines and a digest of the entire split.
async function ledgerEvidence(db,workspace,project,rows,lock){
  const journals=groups(rows,'journal_id');
  const ledger=await db.all(`SELECT x.id,x.journal_id journal,x.account_id account,a.type,a.is_bank bank,
      x.contact_id contact,x.vendor_id vendor,x.credit_cents-x.debit_cents amount
    FROM books_journal_lines x LEFT JOIN books_accounts a
      ON a.workspace_id=x.workspace_id AND a.project_id=x.project_id AND a.id=x.account_id
    WHERE x.workspace_id=? AND x.project_id=? AND x.journal_id IN (?) AND x.basis IN ('cash','both')
    ORDER BY x.journal_id,x.id${lock}`,[workspace,project,[...journals.keys()]]);
  const allLines=groups(ledger,'journal');
  const eligible=new Map(),splits=new Map();
  for(const [journal,receipts] of journals){
    const first=receipts[0];
    const entries=allLines.get(journal)||[];
    const source=entries.find(l=>l.id===first.line_id);
    if(!source || source.amount!==-first.total) continue;
    const parts=entries.filter(l=>l!==source);
    if(parts.length===1){
      // Preserve the original two-line evidence format and existing snapshots.
      if(['liability','equity'].includes(parts[0].type) && parts[0].amount===first.total)
        for(const row of receipts) eligible.set(row.id,null);
    }else if(parts.length>1 && !source.vendor) splits.set(first.line_id,{first,source,parts,receipts});
  }
  if(!splits.size) return eligible;
  const allocations=await db.all(`SELECT t.id,t.line_id line,t.property_id property,t.bank_account_id bank,
      t.beneficiary,t.effective_on,t.amount_cents amount,o.id owner,o.contact_id contact,o.company_id company
    FROM pm_trust_allocations t LEFT JOIN pm_ownerships o
      ON o.workspace_id=t.workspace_id AND o.project_id=t.project_id AND o.property_id=t.property_id
      AND o.id=CAST(SUBSTRING(t.beneficiary,7) AS UNSIGNED) AND t.beneficiary LIKE 'owner-%'
    WHERE t.workspace_id=? AND t.project_id=? AND t.line_id IN (?) AND t.reversal_of=0
      AND NOT EXISTS (SELECT 1 FROM pm_trust_allocations rev WHERE rev.workspace_id=t.workspace_id AND rev.project_id=t.project_id
        AND rev.bank_account_id=t.bank_account_id AND rev.reversal_of=t.id)
    ORDER BY t.line_id,t.id${lock}`,[workspace,project,[...splits.keys()]]);
  const grouped=groups(allocations,'line');
  for(const [line,{first,source,parts,receipts}] of splits){
    const owners=grouped.get(line)||[];
    if(owners.some(a=>!a.owner || a.beneficiary!=='owner-'+a.owner || a.bank!==first.bank_id ||
      (source.contact && a.contact!==source.contact) || fmtDate(a.effective_on)!==fmtDate(first.effective_on) || (!a.contact && !a.company))) continue;
    const assigned=resolveSplit(first.total,parts,owners);
    if(!assigned) continue;
    const hash=digest([source,parts,owners]);
    for(const receipt of receipts){
      const matches=assigned.get(receipt.id);
      if(!matches) continue;
      eligible.set(receipt.id,{total:first.total,allocations:owners.length,parts:parts.length,hash,
        lines:matches.map(p=>({id:p.id,account:p.account,type:p.type,amount:p.amount}))});
    }
  }
  return eligible;
}

async function availableProofs(db,ids,model,lock){
  const [workspace,project,property,statement]=ids;
  const rows=await db.all(`SELECT t.id,t.beneficiary,t.effective_on,t.amount_cents,t.line_id,
      b.id bank_id,b.name bank_name,j.id journal_id,m.amount_cents total,m.id match_id,z.id bank_line_id,z.posted_on,
      r.id reconciliation_id,r.statement_end_on
    FROM pm_trust_allocations t
    JOIN books_bank_accounts b ON b.workspace_id=t.workspace_id AND b.project_id=t.project_id AND b.id=t.bank_account_id
      AND b.kind IN ('checking','savings')
    JOIN books_accounts a ON a.workspace_id=b.workspace_id AND a.project_id=b.project_id AND a.id=b.account_id
      AND a.is_bank=1 AND a.type='asset'
    JOIN books_journal_lines l ON l.workspace_id=t.workspace_id AND l.project_id=t.project_id AND l.id=t.line_id
      AND l.account_id=b.account_id AND l.basis IN ('cash','both')
    JOIN books_journal j ON j.workspace_id=l.workspace_id AND j.project_id=l.project_id AND j.id=l.journal_id
      AND j.entry_date=t.effective_on AND j.reversal_of_id=0 AND j.locked=0
    JOIN books_bank_matches m ON m.workspace_id=l.workspace_id AND m.project_id=l.project_id AND m.journal_line_id=l.id
      AND m.amount_cents=l.debit_cents-l.credit_cents
    JOIN books_bank_lines z ON z.workspace_id=m.workspace_id AND z.project_id=m.project_id AND z.id=m.bank_line_id
      AND z.bank_account_id=b.id AND z.status IN ('matched','added') AND z.amount_cents=m.amount_cents AND z.journal_id=j.id
    JOIN books_reconciliations r ON r.workspace_id=t.workspace_id AND r.project_id=t.project_id AND r.bank_account_id=b.id
      AND r.id=l.cleared_reconciliation_id AND r.status='finished' AND r.difference_cents=0 AND r.ending_balance_cents=r.cleared_cents
      AND r.statement_end_on>=j.entry_date AND r.statement_end_on>=z.posted_on
    WHERE t.workspace_id=? AND t.project_id=? AND t.property_id=? AND t.reversal_of=0 AND t.line_id>0 AND t.beneficiary LIKE 'owner-%'
      AND t.effective_on>=? AND r.statement_end_on<=? AND SIGN(t.amount_cents)=SIGN(m.amount_cents)
      AND ABS(t.amount_cents)<=ABS(m.amount_cents)
      AND NOT EXISTS (SELECT 1 FROM books_bank_matches other WHERE other.workspace_id=z.workspace_id AND other.project_id=z.project_id
        AND other.bank_line_id=z.id AND other.id<>m.id)
      AND NOT EXISTS (SELECT 1 FROM books_journal v WHERE v.workspace_id=j.workspace_id AND v.project_id=j.project_id AND v.reversal_of_id=j.id)
      AND NOT EXISTS (SELECT 1 FROM pm_trust_allocations x WHERE x.workspace_id=t.workspace_id AND x.project_id=t.project_id
        AND x.bank_account_id=t.bank_account_id AND x.reversal_of=t.id)
    ORDER BY t.id${lock}`,[workspace,project,property,model.statement.period_start,model.today]);
  if(!rows.length) return [];
  const evidence=await ledgerEvidence(db,workspace,project,rows,lock);
  // Lock the source rows before checking prior claims across all statements.
  // A replacement allocation cannot reclaim a previously matched counterpart
  // until the reviewer explicitly detaches the old evidence.
  const held=await db.all(`SELECT c.statement_id,c.allocation_id,c.snapshot_json,t.line_id FROM pm_distribution_checks c
    JOIN pm_trust_allocations t ON t.workspace_id=c.workspace_id AND t.project_id=c.project_id
      AND t.property_id=c.property_id AND t.id=c.allocation_id
    WHERE c.workspace_id=? AND c.project_id=? AND t.line_id IN (?) AND c.action_name='bank-match'
      AND NOT EXISTS (SELECT 1 FROM pm_distribution_checks u WHERE u.workspace_id=c.workspace_id
        AND u.project_id=c.project_id AND u.property_id=c.property_id AND u.statement_id=c.statement_id
        AND u.action_name='bank-unmatch' AND u.reversal_of=c.id) ORDER BY c.id${lock}`,
    [workspace,project,[...new Set(rows.map(r=>r.line_id))]]);
  const claims=groups(held,'line_id');
  const proofs=[];
  for(const r of rows){
    if(!evidence.has(r.id)) continue;
    const split=evidence.get(r.id);
    const used=claims.get(r.line_id)?.some(c=>{
      if(c.allocation_id===r.id) return c.statement_id!==statement;
      if(!split) return false;
      const prior=JSON.parse(c.snapshot_json).split;
      return !prior || prior.lines.some(l=>split.lines.some(p=>p.id===l.id));
    });
    if(used) continue;
    proofs.push({
      allocation:r.id,beneficiary:r.beneficiary,day:fmtDate(r.effective_on),amount:safe(r.amount_cents),line:r.line_id,
      bank:r.bank_id,bankName:r.bank_name,journal:r.journal_id,match:r.match_id,transaction:r.bank_line_id,
      posted:fmtDate(r.posted_on),reconciliation:r.reconciliation_id,through:fmtDate(r.statement_end_on),
      ...(split?{split}:{}),
    });
  }
  return proofs;
}

function qualifies(target,proof){
  return proof.beneficiary==='owner-'+target.owner && Math.sign(proof.amount)===target.sign &&
    proof.day>=target.from && proof.day<=target.to;
}

export async function checkDistribution(db,scope,model,lock,canSettle){
  const ids=[scope.workspaceId,scope.projectId,model.statement.property_id,model.statementId];
  const checks=await db.all(`SELECT id,action_name,target_key,allocation_id,reversal_of,snapshot_json,reference_text,created_by,created_at
    FROM pm_distribution_checks WHERE workspace_id=? AND project_id=? AND property_id=? AND statement_id=? ORDER BY id${lock}`,ids);
  const last=checks.at(-1);
  const closed=last?.action_name==='bank-close';
  const detached=new Set(checks.filter(c=>c.action_name==='bank-unmatch').map(c=>c.reversal_of));
  const active=checks.filter(c=>c.action_name==='bank-match' && !detached.has(c.id));
  const attached=new Set(active.map(c=>c.target_key));
  const previous=last?.id||0;
  if(!canSettle) return {closed,attached,previous};
  const targets=paymentTargets(model);
  const sources=targets.length?await availableProofs(db,ids,model,lock):[];
  const held=new Set(active.map(c=>c.allocation_id));
  const history=checks.map(c=>({id:c.id,action:c.action_name,target:c.target_key,reverse:c.reversal_of,
    evidence:JSON.parse(c.snapshot_json),note:c.reference_text,user:c.created_by,date:fmtDate(c.created_at)}));
  const problems=[];
  let matched=0,unmatched=0;
  for(const target of targets){
    target.matches=active.filter(c=>c.target_key===target.key).map(c=>{
      const proof=JSON.parse(c.snapshot_json);
      const current=sources.find(s=>s.allocation===c.allocation_id);
      const valid=!!current && qualifies(target,current) && digest(current)===digest(proof);
      return {id:c.id,proof,valid};
    });
    const total=target.matches.filter(m=>m.valid).reduce((n,m)=>safe(n+Math.abs(m.proof.amount)),0);
    target.left=safe(target.amount-total);
    target.invalid=target.matches.some(m=>!m.valid) || target.left<0;
    if(target.invalid) problems.push('Review required for '+target.label+' · '+target.name+'. Remove the outdated match and check Books.');
    target.candidates=target.invalid?[]:sources.filter(p=>!held.has(p.allocation) && qualifies(target,p) && Math.abs(p.amount)<=target.left);
    matched=safe(matched+total);
    unmatched=safe(unmatched+target.left);
  }
  if(unmatched) problems.push('Match every recorded payment and contribution.');
  if(active.some(c=>!targets.some(t=>t.key===c.target_key))) problems.push('A payment changed. Review its bank match.');
  if(model.result.remaining) problems.push('Record any remaining owner payments after they actually clear.');
  if(model.plan.fees && !model.verified) problems.push('Verify fee evidence in Books.');
  if(model.result.afterFees<model.statement.reserve_hold_cents) problems.push('The recorded balance is below the reserve.');
  if(model.statement.trust_variance_cents!=null && model.statement.trust_variance_cents!==0)
    problems.push('Review the bank difference on the saved worksheet.');
  const snapshot={statement:model.statementId,approved:model.approved.id,paid:model.result.paid,
    contributed:model.result.contributed,remaining:model.result.remaining,afterFees:model.result.afterFees,
    feeJournal:model.result.linked?.journal||0,matched,checks:active.map(c=>c.id),events:model.events.map(e=>e.id)};
  if(closed && digest(snapshot)!==digest(history.at(-1).evidence)) problems.push('The signed figures changed. Reopen this review.');
  const version=digest([previous,targets,snapshot,problems]);
  return {previous,attached,closed,history,targets,problems,matched,unmatched,snapshot,version};
}

export async function appendCheck(db,scope,model,input,note){
  const bank=model.bank;
  const action=input.action;
  if(!bank || !actions.includes(action)) fail(400,'Choose a bank review step.');
  if(bank.closed && action!=='bank-reopen') fail(409,'Reopen this review before changing bank evidence.');
  let evidence=bank.snapshot,target='',allocation=0,reverse=0;
  if(action==='bank-match'){
    const payment=bank.targets.find(t=>t.key===input.target);
    const proof=payment?.candidates.find(p=>String(p.allocation)===input.receipt);
    if(!proof) fail(409,'Choose available reconciled evidence for this owner, date and amount.');
    if(proof.split && input.confirmSplit!=='1') fail(400,'Confirm the beneficiary and every line of the split payment.');
    target=payment.key;allocation=proof.allocation;evidence=proof;
  }
  if(action==='bank-unmatch'){
    const payment=bank.targets.find(t=>t.matches.some(m=>String(m.id)===input.match));
    if(!payment) fail(409,'That match is no longer active.');
    target=payment.key;reverse=Number(input.match);
    evidence=payment.matches.find(m=>m.id===reverse).proof;
    allocation=evidence.allocation;
  }
  if(action==='bank-close' && bank.problems.length) fail(409,'Finish matching all payments and clear review items first.');
  if(action==='bank-reopen'){
    if(!bank.closed) fail(409,'This review is already open.');
    reverse=bank.previous;
  }
  try{
    const saved=await db.run(`INSERT INTO pm_distribution_checks
      (workspace_id,project_id,property_id,statement_id,previous_id,action_name,target_key,allocation_id,reversal_of,
       snapshot_json,reference_text,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [scope.workspaceId,scope.projectId,model.statement.property_id,model.statementId,bank.previous,
        action,target,allocation,reverse,JSON.stringify(evidence),note,scope.userId]);
    await activity(db,scope,'pm.distribution.'+action,saved.insertId,'Owner payment evidence reviewed');
  }catch(e){
    if(e.code==='ER_DUP_ENTRY') fail(409,'Another reviewer changed this distribution. Check the latest records.');
    throw e;
  }
}

export function bankChecksCsv(model){
  const headers=['Worksheet','Review','Action','UTC date','User','Payment','Reverses','Owner allocation','Amount USD',
    'Bank transaction','Bank date','Journal','Reconciliation','Statement through','Recorded draws USD','Contributions USD','Review reference',
    'Split total USD','Allocation count','Counterpart lines','Counterpart amounts USD','Split digest'];
  return toCsv(headers.map((label,key)=>({label,key})),model.bank.history.map(row=>{
    const e=row.evidence;
    return [model.statementId,row.id,row.action,row.date,row.user,row.target,row.reverse||'',e.allocation,dollars(e.amount),
      e.transaction,e.posted,e.journal,e.reconciliation,e.through,dollars(e.paid),dollars(e.contributed),row.note,
      dollars(e.split?.total),e.split?.allocations,e.split?.lines.map(l=>l.id).join(' / '),
      e.split?.lines.map(l=>dollars(l.amount)).join(' / '),e.split?.hash];
  }));
}
