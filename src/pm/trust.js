// This subledger annotates posted Books lines. It never creates or modifies a
// journal entry, a payment, a bank match, a statement or an invoice.
import {activity,fail,str,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {bankAccountOf,listBankAccounts} from '../books/bank-accounts.js';
import {validId} from './operations-access.js';
import {amountOf,cents,compareStatement,digest,positions} from './trust-model.js';

const eligible=bank=>bank.account_type==='asset' && ['checking','savings'].includes(bank.kind);
export async function trustBanks(scope){
  return (await listBankAccounts(scope)).filter(eligible);
}

// The key includes the specific ownership interval or lease party, so a person
// with multiple homes, leases or fund types cannot spend across those balances.
async function beneficiaries(db,ids,lock){
  const owners=await db.all(`SELECT o.id,o.property_id property,p.name building,COALESCE(c.name,co.name) holder,
    o.from_on,o.to_on,p.archived_at
    FROM pm_ownerships o JOIN pm_properties p ON p.workspace_id=o.workspace_id AND p.project_id=o.project_id AND p.id=o.property_id
    LEFT JOIN crm_contacts c ON c.workspace_id=o.workspace_id AND c.project_id=o.project_id AND c.id=o.contact_id
    LEFT JOIN crm_companies co ON co.workspace_id=o.workspace_id AND co.project_id=o.project_id AND co.id=o.company_id
    WHERE o.workspace_id=? AND o.project_id=? ORDER BY p.name,o.id${lock}`,ids);
  const tenants=await db.all(`SELECT a.id,l.id lease,p.id property,p.name building,u.label unit,c.name holder,p.archived_at
    FROM pm_lease_parties a
    JOIN pm_leases l ON l.workspace_id=a.workspace_id AND l.project_id=a.project_id AND l.id=a.lease_id
    JOIN pm_properties p ON p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.id=l.property_id
    JOIN pm_units u ON u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.property_id=p.id AND u.id=l.unit_id
    JOIN crm_contacts c ON c.workspace_id=a.workspace_id AND c.project_id=a.project_id AND c.id=a.contact_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.role='tenant' ORDER BY p.name,l.id,a.id${lock}`,ids);
  const result=[];
  for(const row of owners){
    if(row.holder) result.push({key:'owner-'+row.id,property:row.property,
      label:'Owner · '+row.holder+' · '+row.building+' · Share #'+row.id,
      start:fmtDate(row.from_on),end:fmtDate(row.to_on),archived:!!row.archived_at});
  }
  for(const row of tenants){
    for(const kind of ['security','holding']) result.push({key:kind+'-'+row.id,property:row.property,
      label:(kind==='security'?'Security':'Holding')+' deposit · '+row.holder+' · '+row.building+' '+row.unit+' · Lease #'+row.lease,
      lease:row.lease,archived:!!row.archived_at});
  }
  return result;
}

async function readLedger(db,scope,bank,today,lock){
  const ids=[scope.workspaceId,scope.projectId];
  const account=[...ids,bank.id];
  const statements=(await db.all(`SELECT id,statement_end_on day,ending_balance_cents ending,cleared_cents cleared,difference_cents difference
    FROM books_reconciliations WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND status='finished'
    AND statement_end_on<=? ORDER BY statement_end_on DESC,id DESC${lock}`,[...account,today]))
    .map(r=>({id:r.id,day:fmtDate(r.day),ending:cents(r.ending),cleared:cents(r.cleared),difference:cents(r.difference)}));
  const dates=new Map(statements.map(s=>[s.id,s.day]));
  const imported=(await db.all(`SELECT posted_on FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND bank_account_id=?
    AND status='new' AND posted_on<=? ORDER BY posted_on,id${lock}`,[...account,today])).map(row=>fmtDate(row.posted_on));
  const lines=(await db.all(`SELECT l.id,j.entry_date day,j.id journal,j.memo,l.debit_cents debit,l.credit_cents credit,
      l.cleared_reconciliation_id clearing
    FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.account_id=? AND l.basis IN ('cash','both') AND j.entry_date<=?
    ORDER BY j.entry_date,l.id${lock}`,[...ids,bank.account_id,today])).map(r=>({id:r.id,day:fmtDate(r.day),
      journal:r.journal,memo:r.memo,amount:cents(cents(r.debit)-cents(r.credit)),cleared:dates.get(r.clearing)||null}));
  const opening=cents(bank.opening_balance_cents);
  if(opening){
    const day=fmtDate(bank.opening_on);
    if(!day || day>today) fail(409,'Set a valid opening date in Books before allocating this account.');
    lines.unshift({id:0,day,journal:null,memo:'Bank opening balance',amount:opening,cleared:day});
  }
  const entries=(await db.all(`SELECT id,property_id property,beneficiary,beneficiary_name label,line_id line,
    effective_on day,amount_cents amount,reversal_of,due_on,reason,created_by actor,created_at
    FROM pm_trust_allocations WHERE workspace_id=? AND project_id=? AND bank_account_id=? ORDER BY id${lock}`,account))
    .map(r=>({id:r.id,property:r.property,key:r.beneficiary,label:r.label,line:r.line,
      day:fmtDate(r.day),amount:cents(r.amount),reverse:r.reversal_of,due:fmtDate(r.due_on),note:r.reason,actor:r.actor,recorded:fmtDate(r.created_at)}));
  const history=(await db.all(`SELECT id,statement_id statement,through_on,reopening_of,reason,snapshot_json,created_by actor,created_at
    FROM pm_trust_reviews WHERE workspace_id=? AND project_id=? AND bank_account_id=? ORDER BY id DESC${lock}`,account))
    .map(r=>({id:r.id,statement:r.statement,through:fmtDate(r.through_on),reopens:r.reopening_of,
      note:r.reason,snapshot:JSON.parse(r.snapshot_json),actor:r.actor,recorded:fmtDate(r.created_at)}));
  return {lines,entries,history,statements,imported};
}

function summary(ledger){
  const {lines,entries,history,statements,imported}=ledger;
  const {balances,assigned,reversed,total}=positions(entries);
  const reopened=new Set(history.map(h=>h.reopens).filter(Boolean));
  const active=history.filter(h=>!h.reopens && !reopened.has(h.id));
  const latest=active[0];
  const closed=latest?.through||'';
  const current=statements[0];
  const byStatement=new Map(statements.map(s=>[s.id,s]));
  const compare=statement=>compareStatement(statement,lines,entries,imported);
  // Undo in Books, a new import, or a backdated posting invalidates the
  // corresponding sign-off. Keep its original evidence and require a review.
  for(const row of active){
    const source=byStatement.get(row.statement);
    const now=source?compare(source):null;
    row.stale=!now?.ready || digest(row.snapshot)!==digest(now.snapshot);
  }
  for(const row of history) row.reopened=reopened.has(row.id);
  const pending=[];
  for(const line of lines){
    const left=cents(line.amount-(assigned.get(line.id)||0));
    if(left) pending.push({...line,left,locked:line.day<=closed,
      changed:Math.sign(left)!==Math.sign(line.amount)||Math.abs(left)>Math.abs(line.amount)});
  }
  const comparison=current?compare(current):null;
  const stale=active.some(h=>h.stale);
  const canSign=!!comparison?.ready && !stale && current.day>closed;
  return {balances,total,reversed,closed,latest,current,comparison,stale,canSign,pending};
}

function refundDate(value){
  if(typeof value!=='string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value)) fail(400,'Enter the refund review date.');
  return dateOf(value,'Refund review date');
}

function nextEntry(model,input){
  const {entries,reversed,balances,closed,people,today,pending}=model;
  if(input.action==='reverse'){
    const original=entries.find(e=>String(e.id)===input.entry);
    if(!original) fail(404,'Allocation not found.');
    if(!original.amount || original.reverse || reversed.has(original.id)) fail(409,'Choose a current allocation to reverse.');
    if(original.day<=closed) fail(409,'Reopen the signed review before correcting this entry.');
    return {...original,id:0,reverse:original.id,amount:-original.amount,due:null};
  }
  const balance=balances.find(b=>b.key===input.beneficiary);
  if(input.action==='deadline'){
    if(!balance?.total || balance.key.startsWith('owner-')) fail(409,'Choose an outstanding resident deposit.');
    return {...balance,id:0,day:today,line:-1,amount:0,reverse:0,due:refundDate(input.due)};
  }
  if(input.action!=='allocate') fail(400,'Choose a trust account action.');
  if(input.line!=='0' && !validId(input.line)) fail(400,'Choose a register entry.');
  const line=pending.find(l=>String(l.id)===input.line);
  if(!line) {
    if(model.lines.some(l=>String(l.id)===input.line)) fail(409,'That entry is fully allocated.');
    fail(404,'Register entry not found.');
  }
  if(line.locked || line.changed) fail(409,'Check the source in Books and reopen any signed review before allocating.');
  const person=people.find(b=>b.key===input.beneficiary);
  if(!person) fail(404,'Beneficiary not found.');
  if(line.left>0 && (person.archived || (person.start && person.start>line.day) || (person.end && person.end<line.day)))
    fail(409,'Choose a property and ownership record valid on the receipt date.');
  const amount=amountOf(input.amount);
  if(amount>Math.abs(line.left)) fail(409,'The amount exceeds what is left to allocate on this line.');
  const due=input.due?refundDate(input.due):null;
  if(due && (!person.lease || line.left<0 || due<line.day)) fail(400,'Use a review date on or after a resident deposit receipt.');
  return {...person,id:0,line:line.id,day:line.day,amount:line.left<0?-amount:amount,reverse:0,due};
}

async function save(db,scope,model,input){
  if(input.stamp!==model.stamp) fail(409,'The account changed. Reload it and check the latest figures.');
  if(input.confirm!=='1') fail(400,'Confirm that you reviewed the account and records.');
  const reason=str(input.note,{min:1,max:220,label:'Reference or reason'});
  const account=[scope.workspaceId,scope.projectId,model.bank.id];
  const {latest,current,comparison,canSign}=model;
  if(input.action==='sign'||input.action==='reopen'){
    const reopen=input.action==='reopen';
    if(reopen && (!latest || input.review!==String(latest.id))) fail(409,'Only the latest signed review can be reopened.');
    if(!reopen && (!canSign || input.statement!==String(current.id))) fail(409,'Resolve the differences and review the latest finished statement.');
    const row=await db.run(`INSERT INTO pm_trust_reviews
      (workspace_id,project_id,bank_account_id,statement_id,through_on,reopening_of,reason,snapshot_json,created_by)
      VALUES (?,?,?,?,?,?,?,?,?)`,[...account,reopen?latest.statement:current.id,reopen?latest.through:current.day,
        reopen?latest.id:0,reason,JSON.stringify(reopen?null:comparison.snapshot),scope.userId]);
    await activity(db,scope,'pm.trust.'+input.action,row.insertId,reopen?'Trust review reopened':'Trust review signed');
    return;
  }
  const row=nextEntry(model,input);
  positions([...model.entries,row]);
  const result=await db.run(`INSERT INTO pm_trust_allocations
    (workspace_id,project_id,bank_account_id,property_id,beneficiary,beneficiary_name,line_id,effective_on,amount_cents,
     reversal_of,due_on,reason,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [...account,row.property,row.key,row.label.slice(0,480),row.line,row.day,row.amount,row.reverse,row.due,reason,scope.userId]);
  await activity(db,scope,'pm.trust.'+input.action,result.insertId,'Trust allocation record added');
}

export async function trustAccount(scope,input,post){
  if(!validId(input.bank)) fail(404,'Account not found.');
  return txRetry(async db=>{
    // All writers take the same bank lock before reading its lines and history.
    const bank=await bankAccountOf(db,scope,input.bank,{lock:post,activeOnly:post});
    if(!eligible(bank)) fail(404,'Choose a checking or savings account.');
    const today=businessDay().date;
    const lock=post?' FOR UPDATE':'';
    const ledger=await readLedger(db,scope,bank,today,lock);
    const people=await beneficiaries(db,[scope.workspaceId,scope.projectId],lock);
    const stamp=digest([scope.workspaceId,scope.projectId,bank.id,bank.name,today,ledger,people]);
    const model={bank,today,people,stamp,...ledger,...summary(ledger)};
    if(post) await save(db,scope,model,input);
    return model;
  });
}
