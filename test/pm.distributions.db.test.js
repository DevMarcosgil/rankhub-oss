import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {load} from 'cheerio';
import {ensureTestDb,resetTables} from './helpers.js';
process.env.UI_APP_LIBRARY='1';
process.env.ROS_FULL_SUITE='1';
await ensureTestDb();
const {buildApp}=await import('../src/app.js');
const {one,closePool}=await import('../src/db.js');
const {setView}=await import('../src/ui/library.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {createLease,activateLease}=await import('../src/pm/leases.js');
const {reverseManual}=await import('../src/books/ledger.js');
const {createProperty,readProperty,addOwner}=await import('../src/pm/properties.js');
const {createContactTx}=await import('../src/crm/store.js');
const {makeBook,memberWith,manual,journalCount}=await import('./books-p4-fixture.js');
const {saveOwnerStatement,buildOwnerStatement}=await import('../src/pm/owner-statements.js');
let app;
before(async()=>{await resetTables();app=await buildApp({logger:false});});
after(async()=>{await app?.close();await closePool();});

async function setup(){
  const t=await makeBook(randomUUID()+'@example.org',{app});
  const s=t.s;
  await setWorkspaceApps(t.workspaceId,['pm'],{source:'owner'});
  const p=await createProperty(s,{name:'East Place',unit_labels:'Unit A',address_line1:'1 Sample St',city:'Example',state:'KY'});
  const owners=[];
  for(const name of ['First Owner','Second Owner']){
    const c=await createContactTx(s,{name});
    owners.push((await addOwner(s,{property_id:p.id,contact_id:c.id,pct:'50',from_on:'2026-01-01'})).id);
  }
  const statement=await saveOwnerStatement(s,buildOwnerStatement({propertyId:p.id,periodStart:'2026-03-01',periodEnd:'2026-03-31',
    actualDrawCents:10000,reserveHoldCents:20000,managementFeePct:5,ledgerEntries:[{kind:'rent',amount_cents:100001}]}));
  const url='/pm/distributions?project='+s.projectId+'&statement='+statement.id;
  async function get(){
    const r=await t.b.get(url);
    assert.equal(r.statusCode,200,r.body.slice(0,110));
    return load(r.body);
  }
  async function form(fields){
    const $=await get();
    const stamp=$('[name=stamp]').first().val();
    assert.ok(stamp);
    return {project:String(s.projectId),statement:String(statement.id),confirm:'1',stamp,note:'Reference A',...fields};
  }
  const post=async fields=>t.b.post(url,await form(fields));
  const approve={action:'approve',['paid_'+owners[0]]:'100',['paid_'+owners[1]]:'0'};
  return {...t,p,owners,statement,url,get,form,post,approve};
}
test('Classic and ROS share a saved worksheet, a fee version, recorded flows and downloadable owner summaries',async()=>{
  const t=await setup();
  await setView(t.workspaceId,t.userId,'classic');
  const index=await t.b.get('/pm/distributions?project='+t.projectId);
  assert.match(index.body,/East Place/);
  let $=await t.get();
  assert.ok($('[data-shell="classic"]').length);
  const stale=await t.form(t.approve);
  const contract={action:'contract',month:'2026-03',rate:'6.25',minimum:'70',placement:'99'};
  assert.equal((await t.post({...contract,rate:'50.01'})).statusCode,400);
  assert.equal((await t.post(contract)).statusCode,303);
  assert.equal((await t.b.post(t.url,stale)).statusCode,409);
  assert.equal((await t.post({...t.approve,['paid_'+t.owners[0]]:'0'})).statusCode,409);
  assert.equal((await t.post(t.approve)).statusCode,303);
  await setView(t.workspaceId,t.userId,'app');
  $=await t.get();
  assert.ok($('[data-shell="ros"]').length);
  assert.match($('[data-distributions]').text(),/\$730\.01/);
  assert.equal((await t.post(t.approve)).statusCode,409);
  const data={date:'2026-04-01',owner:String(t.owners[0]),amount:'200',action:'contribution'};
  assert.equal((await t.post(data)).statusCode,303);
  assert.equal((await t.post(data)).statusCode,409);
  assert.equal((await t.post({...data,action:'draw',amount:'265.02'})).statusCode,409);
  const body=await t.form({...data,action:'draw',amount:'265.01'});
  const results=await Promise.all([t.b.post(t.url,body),t.b.post(t.url,body)]);
  assert.deepEqual(results.map(x=>x.statusCode).sort(),[303,409]);
  const csv=await t.b.get(t.url+'&format=csv&owner='+t.owners[0]);
  assert.match(csv.headers['content-disposition'],/attachment/);
  assert.match(csv.body,/First Owner/);
  assert.doesNotMatch(csv.body,/Second Owner/);
  assert.match(csv.body,/265\.01/);
  assert.match(csv.body,/200\.00/);
  const event=(await t.get())('[name=event]').first().val();
  assert.ok(event);
  assert.equal((await t.post({action:'reverse',event})).statusCode,303);
  assert.equal((await t.post({action:'reverse',event})).statusCode,409);
  assert.equal(await journalCount(t.projectId),0);
  const record=await one('SELECT owner_draw_cents FROM pm_owner_statements WHERE workspace_id=? AND project_id=? AND id=?',[t.workspaceId,t.projectId,t.statement.id]);
  assert.equal(Number(record.owner_draw_cents),10000);
});
test('wrong scopes, limited roles, invalid dates and excess payments fail closed',async()=>{
  const t=await setup(),other=await setup();
  const denied=await memberWith(app,t,['properties.view','leases.view','money.view'],randomUUID()+'@example.org');
  assert.equal((await denied.b.get(t.url)).statusCode,403);
  assert.equal((await t.b.get('/pm/distributions?project='+t.projectId+'&statement='+other.statement.id)).statusCode,404);
  assert.equal((await t.b.get(t.url+'&format=csv')).statusCode,409);
  assert.equal((await t.post(t.approve)).statusCode,303);
  const data={date:'2026-04-01',owner:String(t.owners[0]),amount:'1',action:'draw'};
  assert.equal((await t.post({...data,owner:String(other.owners[0])})).statusCode,404);
  for(const invalid of [{amount:'1.999'},{date:'2036-01-01'},{date:'2026-03-01'},{note:''},{confirm:''}]){
    assert.equal((await t.post({...data,...invalid})).statusCode,400);
  }
});
test('fees can be tied only to matching, unreversed Books debit and credit lines and never posted twice',async()=>{
  const t=await setup();
  assert.equal((await t.post(t.approve)).statusCode,303);
  const short=await manual(t,'2026-03-31','Short expense','6150','1000',4999);
  const exact=await manual(t,'2026-03-31','Management fee','6150','1000',5000);
  const fields={action:'link',journal:String(exact)};
  assert.equal((await t.post({...fields,journal:String(short)})).statusCode,409);
  assert.equal((await t.post(fields)).statusCode,303);
  assert.equal((await t.post(fields)).statusCode,409);
  assert.equal(await journalCount(t.projectId),2);
  assert.match((await t.get())('[data-distributions]').text(),/Fees linked/);
  await reverseManual(t.s,{journal_id:exact,date:'2026-04-02'});
  assert.match((await t.get())('[data-distributions]').text(),/reversed/);
  const event=(await t.get())('[name=event]').first().val();
  assert.equal((await t.post({action:'reverse',event})).statusCode,303);
  assert.equal((await t.post(fields)).statusCode,409);
});

test('a first lease activates the placement fee and invalidates an old preview',async()=>{
  const t=await setup();
  const unit=(await readProperty(t.s,t.p.id)).units[0];
  const resident=await createContactTx(t.s,{name:'Resident'});
  const lease=await createLease(t.s,{unit_id:unit.id,tenant_contact_id:resident.id,start_on:'2026-03-01',rent:'750',deposit:'400',due_day:'1'});
  assert.equal((await t.post({action:'contract',month:'2026-01',rate:'5',minimum:'0',placement:'60'})).statusCode,303);
  const before=await t.form(t.approve);
  await activateLease(t.s,{lease_id:lease.id},{today:'2026-03-01'});
  assert.equal((await t.b.post(t.url,before)).statusCode,409);
  assert.match((await t.get())('[data-distributions]').text(),/\$690\.01/);
  assert.equal((await t.post(t.approve)).statusCode,303);
});
