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
const {makeBook,bankFor,memberWith}=await import('./books-p4-fixture.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {setView}=await import('../src/ui/library.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,createPropertyJob,addOwner}=await import('../src/pm/properties.js');
const {createVendor}=await import('../src/books/vendors.js');
const {enterBill}=await import('../src/books/bills.js');
const {markApPaid}=await import('../src/field/store.js');
const {startReconciliation,setTicks,finishReconciliation}=await import('../src/books/bank-reconcile.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

async function setup(){
  const book=await makeBook(randomUUID()+'@example.org',{app});
  const {s,b,workspaceId,projectId}=book,keys=[workspaceId,projectId];
  await setWorkspaceApps(workspaceId,['pm','crm','field','books'],{source:'owner'});
  const contact=await createContactTx(s,{name:'Owner'});
  const property=(await createProperty(s,{name:'Maple House'})).id;
  await addOwner(s,{property_id:property,contact_id:contact.id,pct:'100'});
  const job=(await createPropertyJob(s,{property_id:property,contact_id:contact.id,type:'Maintenance'})).id;
  const vendor=(await createVendor(s,{name:'Heating company'})).id;
  const base='/pm/vendors?project='+projectId+'&batches=1';
  const post=input=>b.post(base,{project:projectId,batches:'1',...input});
  const enter=async(number,extra={})=>enterBill(s,{vendor_id:vendor,invoice_no:number,invoice_date:'2026-03-01',amount:'25.01',...extra});
  const approved=async number=>{
    const {id}=await enter(number,{job_id:job});
    await q("UPDATE field_ap SET approval='approved' WHERE workspace_id=? AND project_id=? AND id=?",[...keys,id]);
    return String(id);
  };
  const preview=bills=>post({action:'preview',bills});
  const reviewed=async bills=>{
    const result=await preview(bills);
    assert.equal(result.statusCode,200);
    const stamp=load(result.body)('input[name=stamp]').val();
    assert.ok(stamp);
    return {action:'freeze',bills,stamp,confirm:'yes'};
  };
  const freeze=async bills=>{
    const result=await post(await reviewed(bills));
    assert.equal(result.statusCode,303);
    return result.headers.location;
  };
  return {book,s,b,keys,job,vendor,base,post,enter,approved,preview,reviewed,freeze};
}

test('a new company bill invalidates saved payment files in both shells without paying the job bill',async()=>{
  const {book,s,b,keys,vendor,approved,enter,freeze}=await setup();
  const id=await approved('HVAC-009/1');
  const other=(await createVendor(s,{name:'Different vendor'})).id;
  await enter('HVAC-009/1',{kind:'credit'});
  await enter('HVAC-009/1',{vendor_id:other});
  await enter('HVAC-9/1');
  await enter('HVAC-009/2');
  const project=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other business','')",[s.workspaceId])).insertId;
  // A stale vendor reference on an imported row in another project cannot block this book.
  await q(`INSERT INTO field_company_expenses (workspace_id,project_id,vendor_id,supplier,invoice_no,amount_cents)
    VALUES (?,?,?,'Other business','HVAC-009/1',2501)`,[s.workspaceId,project,vendor]);
  const page=await freeze(id);
  assert.equal((await b.get(page+'&download=payouts')).statusCode,200);
  await enter('HVAC-009/1',{amount:'30.01',payee:'Private payee'});
  const staff=await memberWith(app,book,['jobs.assigned_only','properties.view','books.view'],randomUUID()+'@example.org');
  assert.equal((await staff.b.get(page+'&download=payouts')).statusCode,403);
  for(const view of ['classic','app']){
    await setView(s.workspaceId,s.userId,view);
    for(const file of ['payouts','allocations']){
      const blocked=await b.get(page+'&download='+file);
      assert.equal(blocked.statusCode,409);
      assert.doesNotMatch(blocked.body,/Private payee|pay_vendor_cents|owner_expense_cents/);
    }
    const detail=await b.get(page);
    assert.equal(detail.statusCode,200);
    assert.match(detail.body,/Possible duplicate/i);
    assert.doesNotMatch(detail.body,/download=payouts|download=allocations|Private payee/);
  }
  const bill=await one('SELECT paid_at,paid_cents FROM field_ap WHERE workspace_id=? AND project_id=? AND id=?',[...keys,id]);
  assert.deepEqual([bill.paid_at,bill.paid_cents],[null,null]);
});

test('format changes on another job bill or company bill block preview and stale approvals',async()=>{
  const {b,keys,base,job,enter,approved,preview,reviewed,post}=await setup();
  const id=await approved('Phase-001.A'),second=await approved('Phase-001.B');
  const firstReview=await reviewed(id),secondReview=await reviewed(second);
  await enter('phase 001/a',{job_id:job});
  await enter('PHASE_001 b');
  for(const review of [firstReview,secondReview]){
    assert.equal((await post(review)).statusCode,409);
    assert.equal((await preview(review.bills)).statusCode,409);
  }
  const desk=load((await b.get(base)).body);
  assert.equal(desk('input[name=bills]').length,0);
  assert.match(desk('body').text(),/Possible duplicate/i);
  const batches=await q('SELECT id FROM pm_vendor_batches WHERE workspace_id=? AND project_id=?',keys);
  assert.equal(batches.length,0);
});

test('a later matching company bill keeps the private receipt as history and removes current verification',async()=>{
  const {book,s,b,keys,enter,approved,post,freeze}=await setup();
  const bank=await bankFor(book);
  const id=await approved('FL-410'),page=await freeze(id);
  const date='2026-03-05';
  await markApPaid(s,{id,paid:'25.01',paid_at:date});
  const line=await one(`SELECT l.id FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id
    AND l.workspace_id=j.workspace_id AND l.project_id=j.project_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.source_id=? AND j.source_kind='bill_payment'
      AND j.locked=0 AND j.reversal_of_id=0 AND l.credit_cents>0`,[...keys,id]);
  const {id:statement}=await startReconciliation(s,{bank_account_id:bank,statement_end_on:'2026-03-31',ending_balance:'-25.01'});
  await setTicks(s,{reconciliation_id:statement,tick:[line.id]});
  await finishReconciliation(s,{reconciliation_id:statement});
  const batch=new URL(page,'https://example.org').searchParams.get('batch');
  const stamp=load((await b.get(page)).body)('[data-payment-check] [name=stamp]').val();
  const proof={action:'verify',batch,bill:id,reference:'Receipt-25',amount:'25.01',date,confirm:'yes',stamp};
  assert.equal((await post(proof)).statusCode,303);
  assert.match((await b.get(page)).body,/1 of 1 verified/);
  await enter('fl / 410');
  const detail=load((await b.get(page)).body);
  assert.match(detail('[data-payment-summary]').text(),/0 of 1 verified/);
  assert.match(detail('[data-payment-check]').text(),/Previous check.*Receipt-25/);
  assert.equal(detail('[data-payment-check] form').length,0);
  assert.equal((await post(proof)).statusCode,409);
  assert.equal((await b.get(page+'&download=payouts')).statusCode,409);
  const report=await b.get(page+'&download=verification');
  assert.equal(report.statusCode,200);
  assert.doesNotMatch(report.body,/Receipt-25|pay_vendor_cents/);
  const payment=await one('SELECT paid_cents FROM field_ap WHERE workspace_id=? AND project_id=? AND id=?',[...keys,id]);
  assert.equal(payment.paid_cents,2501);
});
