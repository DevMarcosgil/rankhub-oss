import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {q,one,closePool}=await import('../src/db.js');
const {setView}=await import('../src/ui/library.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {makeBook,memberWith,manual,bankFor,importCsv,csv,lineId,journalCount}=await import('./books-p4-fixture.js');
const {saveOwnerStatement,buildOwnerStatement}=await import('../src/pm/owner-statements.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,addOwner}=await import('../src/pm/properties.js');
const {trustAccount}=await import('../src/pm/trust.js');
const rec=await import('../src/books/bank-reconcile.js');
const review=await import('../src/books/bank-review.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});
async function setup({expense=false}={}){
  const t=await makeBook(randomUUID()+'@example.org',{app});
  const s=t.s;
  await setWorkspaceApps(s.workspaceId,['pm'],{source:'owner'});
  const p=await createProperty(s,{name:'Elm Terrace',unit_labels:'Unit A'});
  const c=await createContactTx(s,{name:'Elm owner'});
  const owner=(await addOwner(s,{property_id:p.id,contact_id:c.id,pct:'100',from_on:'2026-01-01'})).id;
  const save=async(start,end,rent,paid,reserve)=>saveOwnerStatement(s,buildOwnerStatement({propertyId:p.id,periodStart:start,
    periodEnd:end,actualDrawCents:paid,reserveHoldCents:reserve,ledgerEntries:[{kind:'rent',amount_cents:rent}]}));
  const record=await save('2026-03-01','2026-03-31',60025,5025,10000);
  const url=id=>'/pm/distributions?project='+s.projectId+'&statement='+id;
  const get=async(id=record.id)=>{
    const res=await t.b.get(url(id));
    assert.equal(res.statusCode,200,res.body.slice(0,110));
    return load(res.body);
  };
  const form=async(fields,id=record.id)=>{
    const stamp=(await get(id))('[name=stamp]').first().val();
    assert.ok(stamp);
    return {project:String(s.projectId),statement:String(id),stamp,confirm:'1',note:'Office check',...fields};
  };
  const post=async(fields,id=record.id)=>t.b.post(url(id),await form(fields,id));
  assert.equal((await post({action:'approve',['paid_'+owner]:'50.25'})).statusCode,303);
  assert.equal((await post({action:'draw',owner:String(owner),date:'2026-04-01',amount:'450'})).statusCode,303);
  assert.equal((await post({action:'contribution',owner:String(owner),date:'2026-04-05',amount:'100.25'})).statusCode,303);
  const bank=await bankFor(t);
  const entries=[['2026-03-02',60025],['2026-03-30',-5025],['2026-04-01',-45000],['2026-04-05',10025]];
  await importCsv(t,bank,csv(entries.map(([day,cents],i)=>[day,'Owner funds',(cents/100).toFixed(2),'transfer'+i])));
  const ledger=[],receipts=[];
  for(const [i,[day,amount]] of entries.entries()){
    const journal=await manual(t,day,'Owner funds',amount>0?'1000':(expense?'5000':'3100'),amount>0?'3100':'1000',Math.abs(amount));
    const line=(await one('SELECT id FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND journal_id=? AND account_id=?',
      [s.workspaceId,s.projectId,journal,await t.acct('1000')])).id;
    ledger.push(line);
    await review.matchLine(s,{line_id:await lineId(t,'transfer'+i),candidate:'ledger:'+line});
    const fields={bank:String(bank),line:String(line),beneficiary:'owner-'+owner,amount:(Math.abs(amount)/100).toFixed(2),
      action:'allocate',confirm:'1',note:'Bank document'};
    const {stamp}=await trustAccount(s,fields,false);
    await trustAccount(s,{...fields,stamp},true);
    receipts.push((await one('SELECT id FROM pm_trust_allocations WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND line_id=?',
      [s.workspaceId,s.projectId,bank,line])).id);
  }
  const closeBank=async()=>{
    const {id}=await rec.startReconciliation(s,{bank_account_id:bank,statement_end_on:'2026-04-30',ending_balance:'200.25'});
    await rec.setTicks(s,{reconciliation_id:id,tick:ledger,listed:ledger});
    await rec.finishReconciliation(s,{reconciliation_id:id});
    return id;
  };
  const movements=await q("SELECT id FROM pm_distribution_events WHERE workspace_id=? AND project_id=? AND statement_id=? ORDER BY id",
    [s.workspaceId,s.projectId,record.id]);
  const match=index=>({action:'bank-match',target:index===1?'prior-'+owner:'event-'+movements[index-2].id,receipt:String(receipts[index])});
  return {...t,owner,save,url:url(record.id),receipts,closeBank,match,get,form,post,bank,record,movements};
}
test('approved draw, prior payment and contribution each require bank evidence, close locks changes, undone clearing requires review',async()=>{
  const t=await setup();
  assert.equal((await t.post(t.match(2))).statusCode,409);
  assert.equal((await t.post({action:'bank-close'})).statusCode,409);
  await setView(t.workspaceId,t.userId,'classic');
  const statement=await t.closeBank();
  const classic=await t.get();
  assert.ok(classic('[data-bank-matches]').length);
  assert.ok(classic('[data-shell="classic"]').length);
  assert.equal((await t.post({...t.match(2),receipt:String(t.receipts[3])})).statusCode,409);
  const form=await t.form(t.match(1));
  const pair=await Promise.all([t.b.post(t.url,form),t.b.post(t.url,form)]);
  assert.deepEqual(pair.map(r=>r.statusCode).sort(),[303,409]);
  assert.equal((await t.post(t.match(2))).statusCode,303);
  assert.equal((await t.post({action:'reverse',event:String(t.movements[0].id)})).statusCode,409);
  assert.equal((await t.post({action:'bank-close'})).statusCode,409);
  assert.equal((await t.post(t.match(3))).statusCode,303);
  await setView(t.workspaceId,t.userId,'app');
  const mobile=await t.get();
  assert.ok(mobile('[data-shell="ros"]').length);
  assert.match(mobile('[data-bank-matches]').text(),/Ready to close/);
  assert.equal((await t.post({action:'bank-close'})).statusCode,303);
  assert.equal((await t.post({action:'contribution',owner:String(t.owner),date:'2026-04-06',amount:'25',note:'Another transfer'})).statusCode,409);
  assert.equal(await journalCount(t.projectId),4);
  const audit=await t.b.get(t.url+'&format=bank-csv');
  assert.match(audit.headers['content-disposition'],/attachment/);
  assert.match(audit.body,/450\.00/);
  await rec.undoReconciliation(t.s,{reconciliation_id:statement});
  assert.match((await t.get())('[data-bank-matches]').text(),/Review required/);
  assert.equal((await t.post({action:'bank-reopen'})).statusCode,303);
  const match=(await t.get())('[name=match]').first().val();
  assert.ok(match);
  assert.equal((await t.post({action:'bank-unmatch',match})).statusCode,303);
  assert.equal((await t.post({action:'bank-unmatch',match})).statusCode,409);
  const actions=await q('SELECT action_name FROM pm_distribution_checks WHERE workspace_id=? AND project_id=? AND statement_id=? ORDER BY id',
    [t.workspaceId,t.projectId,t.record.id]);
  assert.deepEqual(actions.map(r=>r.action_name),['bank-match','bank-match','bank-match','bank-close','bank-reopen','bank-unmatch']);
});
test('reusing a receipt on another worksheet fails, limited staff cannot inspect bank evidence or link receipts',async()=>{
  const t=await setup();
  await t.closeBank();
  const limited=await memberWith(app,t,['money.view','money.edit','leases.view','properties.view','books.view','admin'],randomUUID()+'@example.org');
  assert.equal((await limited.b.get(t.url+'&format=bank-csv')).statusCode,403);
  assert.equal((await limited.b.post(t.url,await t.form(t.match(2)))).statusCode,403);
  assert.equal((await t.post(t.match(2))).statusCode,303);
  const second=await t.save('2026-04-01','2026-04-30',45000,45000,0);
  assert.equal((await t.post({action:'approve',['paid_'+t.owner]:'450'},second.id)).statusCode,303);
  assert.equal((await t.post({...t.match(2),target:'prior-'+t.owner},second.id)).statusCode,409);
  const {stamp}=await trustAccount(t.s,{bank:String(t.bank)},false);
  await trustAccount(t.s,{bank:String(t.bank),action:'reverse',entry:String(t.receipts[2]),stamp,confirm:'1',note:'Reallocate'},true);
  assert.match((await t.get())('[data-bank-matches]').text(),/Review required/);
});

test('reconciled expense with the same amount, date and trust holder cannot also prove an owner draw',async()=>{
  const t=await setup({expense:true});
  await t.closeBank();
  assert.equal((await t.post(t.match(1))).statusCode,409);
  assert.equal((await t.post(t.match(2))).statusCode,409);
  assert.equal((await t.post(t.match(3))).statusCode,303);
});

async function splitFixture({equal=false,tagged=false,privatePayee=false}={}){
  const {tx}=await import('../src/crm/store.js');
  const ledger=await import('../src/books/ledger.js');
  const t=await makeBook(randomUUID()+'@example.org',{app});
  const {s}=t;
  const ids=[s.workspaceId,s.projectId];
  await setWorkspaceApps(s.workspaceId,['pm'],{source:'owner'});
  const p=await createProperty(s,{name:'Oak Hill',unit_labels:'A'});
  const contacts=[],owners=[];
  const shares=equal?[50,50]:[60,40];
  for(const [i,pct] of shares.entries()){
    const c=await createContactTx(s,{name:'Owner '+i});
    contacts.push(c.id);
    owners.push((await addOwner(s,{property_id:p.id,contact_id:c.id,pct:String(pct),from_on:'2026-01-01'})).id);
  }
  const record=await saveOwnerStatement(s,buildOwnerStatement({propertyId:p.id,periodStart:'2026-03-01',periodEnd:'2026-03-31',
    actualDrawCents:10000,ledgerEntries:[{kind:'rent',amount_cents:10000}]}));
  const url='/pm/distributions?project='+s.projectId+'&statement='+record.id;
  const get=async()=>{
    const res=await t.b.get(url);
    assert.equal(res.statusCode,200,res.body.slice(0,110));
    return load(res.body);
  };
  const post=async fields=>t.b.post(url,{project:String(s.projectId),statement:String(record.id),note:'Receipt verified',
    stamp:(await get())('[name=stamp]').first().val(),confirm:'1',...fields});
  assert.equal((await post({action:'approve',['paid_'+owners[0]]:String(shares[0]),['paid_'+owners[1]]:String(shares[1])})).statusCode,303);
  const bank=await bankFor(t);
  const checking=await t.acct('1000'),equity=await t.acct('3100');
  const deposit=await manual(t,'2026-03-01','Funds in','1000','3100',10000);
  const draw=await tx(db=>ledger.post(db,s,{kind:'manual',date:'2026-03-28',memo:'Owner payments',lines:[
    {account_id:checking,credit:10000n,basis:'both',contact_id:privatePayee?contacts[0]:null},
    ...shares.map((part,i)=>({account_id:equity,debit:BigInt(part*100),basis:'both',contact_id:tagged?contacts[i]:null})),
  ]}));
  const lines=await q('SELECT id FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND account_id=? AND journal_id IN (?,?) ORDER BY id',
    [...ids,checking,deposit,draw.id]);
  const outgoing=lines[1].id;
  await importCsv(t,bank,csv([['2026-03-28','Owner payment batch','-100.00','batch']]));
  await review.matchLine(s,{line_id:await lineId(t,'batch'),candidate:'ledger:'+outgoing});
  const allocate=async(line,i)=>{
    const fields={bank:String(bank),line:String(line),beneficiary:'owner-'+owners[i],amount:String(shares[i]),
      action:'allocate',confirm:'1',note:'Receipts'};
    await trustAccount(s,{...fields,stamp:(await trustAccount(s,fields,false)).stamp},true);
    return String((await one(`SELECT id FROM pm_trust_allocations WHERE workspace_id=? AND project_id=? AND property_id=?
      AND line_id=? AND beneficiary=? AND reversal_of=0 ORDER BY id DESC LIMIT 1`,[...ids,p.id,line,fields.beneficiary])).id);
  };
  for(const i of [0,1]) await allocate(lines[0].id,i);
  const first=await allocate(outgoing,0);
  const {id}=await rec.startReconciliation(s,{bank_account_id:bank,statement_end_on:'2026-03-31',ending_balance:'0.00'});
  const tick=lines.map(l=>l.id);
  await rec.setTicks(s,{reconciliation_id:id,tick,listed:tick});
  await rec.finishReconciliation(s,{reconciliation_id:id});
  const match=(i,receipt)=>({action:'bank-match',target:'prior-'+owners[i],receipt,confirmSplit:'1'});
  return {...t,get,post,url,first,bank,match,complete:()=>allocate(outgoing,1),statement:id};
}

test('a split transfer requires full allocation, staff confirmation and one verified record per owner in both shells',async()=>{
  const t=await splitFixture();
  assert.equal((await t.post(t.match(0,t.first))).statusCode,409);
  const second=await t.complete();
  await setView(t.workspaceId,t.userId,'classic');
  const screen=await t.get();
  assert.ok(screen('[data-shell="classic"]').length);
  assert.equal(screen('[data-bank-split]').length,2);
  assert.match(screen('[data-bank-split]').text(),/\$100\.00/);
  assert.equal(screen('[name=confirmSplit][required]').length,2);
  assert.equal((await t.post({...t.match(0,t.first),confirmSplit:'0'})).statusCode,400);
  assert.equal((await t.post(t.match(1,t.first))).statusCode,409);
  assert.equal((await t.post(t.match(0,t.first))).statusCode,303);
  assert.equal((await t.post(t.match(0,t.first))).statusCode,409);
  assert.equal((await t.post({action:'bank-close'})).statusCode,409);
  await setView(t.workspaceId,t.userId,'app');
  assert.equal((await t.post(t.match(1,second))).statusCode,303);
  assert.equal((await t.post({action:'bank-close'})).statusCode,303);
  const page=await t.get();
  assert.ok(page('[data-shell="ros"]').length);
  assert.equal(page('[data-bank-split]').length,2);
  const audit=await t.b.get(t.url+'&format=bank-csv');
  assert.match(audit.body,/Counterpart lines/);
  assert.match(audit.body,/100\.00/);
  assert.equal(await journalCount(t.projectId),2);
  const bank=String(t.bank);
  await trustAccount(t.s,{bank,action:'reverse',entry:second,stamp:(await trustAccount(t.s,{bank},false)).stamp,confirm:'1',note:'Wrong split'},true);
  assert.equal((await t.get())('[data-bank-matches] .pmd-owner .pmo-alert').length,2);
  const replacement=await t.complete();
  assert.equal((await t.get())('[data-bank-matches] .pmd-owner .pmo-alert').length,2);
  assert.equal((await t.post({action:'bank-reopen'})).statusCode,303);
  assert.equal((await t.post(t.match(1,replacement))).statusCode,409);
  const previous=(await t.get())('[name=match]').toArray().map(node=>node.attribs.value);
  assert.equal(previous.length,2);
  for(const match of previous) assert.equal((await t.post({action:'bank-unmatch',match})).statusCode,303);
  assert.equal((await t.post(t.match(1,second))).statusCode,409);
  assert.equal((await t.post(t.match(1,replacement))).statusCode,303);
  assert.equal((await t.post(t.match(0,t.first))).statusCode,303);
  assert.equal((await t.post({action:'bank-close'})).statusCode,303);
  assert.equal(await journalCount(t.projectId),2);
});
test('equal split amounts need unambiguous contact tags and undoing reconciliation invalidates the evidence',async()=>{
  const ambiguous=await splitFixture({equal:true});
  await ambiguous.complete();
  assert.equal((await ambiguous.post(ambiguous.match(0,ambiguous.first))).statusCode,409);
  assert.match((await ambiguous.get())('[data-bank-matches]').text(),/ambiguous/i);
  const tagged=await splitFixture({equal:true,tagged:true});
  const other=await tagged.complete();
  assert.equal((await tagged.post(tagged.match(0,tagged.first))).statusCode,303);
  assert.equal((await tagged.post(tagged.match(1,other))).statusCode,303);
  await rec.undoReconciliation(tagged.s,{reconciliation_id:tagged.statement});
  assert.equal((await tagged.get())('[data-bank-matches] .pmd-owner .pmo-alert').length,2);
  assert.equal((await tagged.post({action:'bank-close'})).statusCode,409);
});

test('a payment tagged solely to one bank payee cannot stand in for a batch of owner transfers',async()=>{
  const t=await splitFixture({privatePayee:true,tagged:true});
  const second=await t.complete();
  assert.equal((await t.post(t.match(1,second))).statusCode,409);
  assert.equal((await t.post(t.match(0,t.first))).statusCode,409);
});
