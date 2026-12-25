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
const {createProperty,addOwner}=await import('../src/pm/properties.js');
const {createContactTx,tx}=await import('../src/crm/store.js');
const {makeBook,memberWith,manual,bankFor,csv,importCsv}=await import('./books-p4-fixture.js');
const rec=await import('../src/books/bank-reconcile.js');
const {insertCompanyExpense}=await import('../src/field/store.js');
const {createVendor}=await import('../src/books/vendors.js');
const {reverseManual}=await import('../src/books/ledger.js');
const {saveOwnerStatement,buildOwnerStatement}=await import('../src/pm/owner-statements.js');
const {distributionReview}=await import('../src/pm/distributions.js');
const {trustAccount}=await import('../src/pm/trust.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

async function setup(){
  const t=await makeBook(randomUUID()+'@example.org',{app});
  const s=t.s;
  await setWorkspaceApps(t.workspaceId,['pm'],{source:'owner'});
  const property=await createProperty(s,{name:'Pine House',unit_labels:'Unit A',address_line1:'1 Sample St',city:'Example',state:'KY'});
  const c=await createContactTx(s,{name:'Property Owner'});
  const owner=await addOwner(s,{property_id:property.id,contact_id:c.id,pct:'100',from_on:'2026-01-01'});
  const statement=await saveOwnerStatement(s,{...buildOwnerStatement({propertyId:property.id,periodStart:'2026-03-01',periodEnd:'2026-03-31',
    reserveHoldCents:20000,managementFeePct:5,ledgerEntries:[{kind:'rent',amount_cents:100001}]}),rent_source:'manual'});
  const data={statement:String(statement.id),confirm:'1',note:'Reference'};
  async function update(fields){
    const state=await distributionReview(s,data,false,true);
    await distributionReview(s,{...data,...fields,stamp:state.stamp},true,true);
  }
  await update({action:'approve'});
  await update({action:'draw',owner:String(owner.id),amount:'200.01',date:'2026-04-01'});
  const journal=await manual(t,'2026-03-31','Fee','6150','1000',5000);
  await update({action:'link',journal:String(journal)});
  const vendor=await createVendor(s,{name:'Pool Crew',track_1099:'1',tax_id_last4:'8273'});
  const expense=amount=>tx(db=>insertCompanyExpense(db,s,{supplier:'Pool Crew',amount,invoice_date:'2026-03-10',paid_at:'2026-03-10'}));
  await expense('2100');
  const url='/pm/year-end?project='+s.projectId+'&year=2026';
  async function get(){
    const r=await t.b.get(url);
    assert.equal(r.statusCode,200,r.body.slice(0,110));
    return load(r.body);
  }
  const key='vendor-'+vendor.id;
  async function form(fields){
    const $=await get();
    const stamp=$('[data-case="'+key+'"] [name=stamp]').first().val();
    assert.ok(stamp);
    return {project:String(s.projectId),year:'2026',confirm:'1',stamp,recipient:key,reference:'CPA-ABC',action:'review',form:'nec',amount:'2100',...fields};
  }
  const post=async fields=>t.b.post(url,await form(fields));
  return {...t,key,url,get,form,post,expense,journal,owner};
}

test('Classic and ROS show separate property, owner and company controls, cash movement and vendor exceptions',async()=>{
  const t=await setup();
  const bank=await bankFor(t);
  const journal=await manual(t,'2026-03-01','Trust receipt','1000','3100',50000);
  const line=await one('SELECT id FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND journal_id=? AND account_id=?',
    [t.workspaceId,t.projectId,journal,await t.acct('1000')]);
  const fields={bank:String(bank),line:String(line.id),beneficiary:'owner-'+t.owner.id,amount:'500',note:'Owner funds',confirm:'1',action:'allocate'};
  const {stamp}=await trustAccount(t.s,fields,false);
  await trustAccount(t.s,{...fields,stamp},true);
  for(const view of ['classic','app']){
    await setView(t.workspaceId,t.userId,view);
    const $=await t.get();
    assert.ok($(view==='classic'?'[data-shell="classic"]':'[data-shell="ros"]').length);
    assert.match($('[data-owners]').text(),/Property Owner/);
    assert.match($('[data-owners]').text(),/\$200\.01/);
    assert.match($('[data-properties]').text(),/Pine House/);
    assert.match($('[data-properties]').text(),/\$500\.00/);
    assert.match($('[data-properties]').text(),/manual/i);
    assert.match($('[data-company]').text(),/\$50\.00/);
    assert.match($('[data-vendors]').text(),/Pool Crew/);
    assert.match($('[data-vendors]').text(),/W-9/);
    assert.doesNotMatch($('[data-year-end]').text(),/8273/);
  }
  const csv=await t.b.get(t.url+'&format=csv');
  assert.match(csv.headers['content-disposition'],/attachment/);
  assert.match(csv.body,/2100\.00/);
  assert.match(csv.body,/200\.01/);
  assert.doesNotMatch(csv.body,/8273/);
  await reverseManual(t.s,{journal_id:t.journal,date:'2026-04-02'});
  assert.match((await t.get())('[data-properties]').text(),/fee evidence/i);
});
test('manual filing status and correction history preserve earlier observations, reject stale and concurrent approvals',async()=>{
  const t=await setup();
  assert.equal((await t.post({action:'accepted'})).statusCode,409);
  for(const bad of [{reference:'123-45-6789'},{reference:'EIN-123456789'},{amount:'1e3'},{confirm:''}]){
    assert.equal((await t.post(bad)).statusCode,400);
  }
  const form=await t.form({});
  const settled=await Promise.all([t.b.post(t.url,form),t.b.post(t.url,form)]);
  assert.deepEqual(settled.map(r=>r.statusCode).sort(),[303,409]);
  assert.equal((await t.post({action:'submitted'})).statusCode,303);
  assert.equal((await t.post({action:'accepted'})).statusCode,303);
  await t.expense('25');
  assert.match((await t.get())('[data-vendors]').text(),/Figures changed/);
  assert.equal((await t.post({action:'correction',amount:'2125',reference:'CPA-CORR'})).statusCode,303);
  assert.equal((await t.post({action:'accepted'})).statusCode,303);
  const history=await q('SELECT state,amount_cents FROM pm_year_end_reviews WHERE workspace_id=? AND project_id=? ORDER BY id',[t.workspaceId,t.projectId]);
  assert.deepEqual(history.map(h=>h.state),['review','submitted','accepted','correction','accepted']);
  assert.deepEqual(history.map(h=>h.amount_cents),[210000,210000,210000,212500,212500]);
});
test('whole-book restrictions, year bounds and recipient scope apply to downloads and writes',async()=>{
  const t=await setup(),other=await setup();
  const limited=await memberWith(app,t,['properties.view','leases.view','admin','money.view','money.edit','books.view','books.close','properties.assigned_only'],randomUUID()+'@example.org');
  assert.equal((await limited.b.get(t.url+'&format=csv')).statusCode,403);
  assert.equal((await t.b.get('/pm/year-end?project='+t.projectId+'&year=2099')).statusCode,400);
  assert.equal((await t.post({recipient:other.key})).statusCode,404);
  await setWorkspaceApps(t.workspaceId,['books'],{source:'owner',status:'canceled'});
  assert.equal((await t.b.get(t.url+'&format=csv')).statusCode,403);
});

test('bank coverage separates import activity, open and finished statements and tracks the scoped review queue',async()=>{
  const t=await setup(),other=await setup();
  const id=await bankFor(t,'1000',{name:'Acorn bank'});
  await bankFor(other,'1000',{name:'Foreign bank'});
  await importCsv(t,id,csv([['2026-03-01','Deposit','50','D1'],['2026-03-15','Fee','-10','F1'],['2026-04-01','Receipt','150','D2']]));
  const {id:statement}=await rec.startReconciliation(t.s,{bank_account_id:id,statement_end_on:'2026-02-28',ending_balance:'0'});
  const bank=async()=> (await t.get())('[data-bank-coverage]');
  const block=await bank();
  assert.match(block.text(),/Acorn bank/);
  assert.doesNotMatch(block.text(),/Foreign bank/);
  assert.match(block.text(),/2026-03-01/);
  assert.match(block.text(),/2026-04-01/);
  assert.match(block.text(),/Open statement/);
  assert.equal(block.find('[data-pending]').text().trim(),'3');
  assert.match(block.text(),/No finished statement/);
  for(const tool of ['bank-import','bank-review','bank-reconcile']){
    const link=block.find('a[href^="/books/'+tool+'?"]');
    const url=new URL(link.attr('href'),'https://example.org');
    assert.equal(url.searchParams.get('project'),String(t.projectId));
    assert.equal(url.searchParams.get('bank_account_id'),String(id));
    const result=await t.b.get(url.pathname+url.search);
    assert.equal(result.statusCode,200);
    assert.doesNotMatch(result.body,/This tool hit an error/);
  }
  await rec.finishReconciliation(t.s,{reconciliation_id:statement});
  const after=await bank();
  assert.match(after.text(),/Reconciled through 2026-02-28/);
  const earlier=await t.b.get('/pm/year-end?project='+t.projectId+'&year=2025');
  assert.equal(load(earlier.body)('[data-bank-coverage] [data-pending]').text().trim(),'0');
});
