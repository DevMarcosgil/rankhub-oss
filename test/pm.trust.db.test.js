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
const {createProperty,readProperty,addOwner}=await import('../src/pm/properties.js');
const {createLease,removeParty,activateLease,offerRenewal}=await import('../src/pm/leases.js');
const {createContactTx,tx}=await import('../src/crm/store.js');
const {makeBook,memberWith,bankFor,manual,journalCount}=await import('./books-p4-fixture.js');
const rec=await import('../src/books/bank-reconcile.js');
let app;
before(async()=>{ await resetTables(); app=await buildApp({logger:false}); });
after(async()=>{await app?.close();await closePool();});

async function setup(){
  const t=await makeBook(randomUUID()+'@example.org',{app});
  const s=t.s;
  await setWorkspaceApps(t.workspaceId,['books','field','crm','pm'],{source:'owner'});
  const p=await createProperty(s,{name:'Courtyard',unit_labels:'B',address_line1:'1 Sample St',city:'Example',state:'KY'});
  const unit=(await readProperty(s,p.id)).units[0];
  const tenant=await createContactTx(s,{name:'Linen Resident'});
  const contact=await createContactTx(s,{name:'Courtyard Owner'});
  const owner=await addOwner(s,{property_id:p.id,contact_id:contact.id,pct:'100',from_on:'2026-01-01'});
  const lease=await createLease(s,{unit_id:unit.id,tenant_contact_id:tenant.id,start_on:'2026-03-01',rent:'750',deposit:'400',due_day:'1'});
  const bank=await bankFor(t,'1000',{name:'Dedicated escrow'});
  await manual(t,'2026-03-02','Escrow receipt','1000','3100',40001);
  await manual(t,'2026-03-10','Refund','3100','1000',15000);
  const lines=(await q('SELECT id FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND account_id=? ORDER BY id',[s.workspaceId,s.projectId,await t.acct('1000')])).map(l=>l.id);
  const party=await one("SELECT id FROM pm_lease_parties WHERE workspace_id=? AND project_id=? AND lease_id=? AND role='tenant'",[s.workspaceId,s.projectId,lease.id]);
  const url='/pm/trust?project='+s.projectId+'&bank='+bank;
  async function get(){
    const res=await t.b.get(url);
    assert.equal(res.statusCode,200,res.body.slice(0,120));
    return load(res.body);
  }
  async function form(fields){
    const $=await get();
    const stamp=$('input[name=stamp]').first().val();
    assert.ok(stamp);
    return {project:String(s.projectId),bank:String(bank),action:'allocate',line:String(lines[0]),beneficiary:'security-'+party.id,
      amount:'400.01',note:'Deposit taken',confirm:'1',stamp,...fields};
  }
  const post=async fields=>t.b.post(url,await form(fields));
  return {...t,owner:'owner-'+owner.id,party:'security-'+party.id,leaseId:lease.id,partyId:party.id,bank,lines,url,get,form,post};
}
async function statement(t){
  const {id}=await rec.startReconciliation(t.s,{bank_account_id:t.bank,statement_end_on:'2026-03-31',ending_balance:'400.01'});
  await rec.setTicks(t.s,{reconciliation_id:id,tick:[t.lines[0]],listed:t.lines});
  await rec.finishReconciliation(t.s,{reconciliation_id:id});
  return id;
}
test('split receipts, track deposit refunds and match adjusted bank, control and beneficiary balances without rewriting Books',async()=>{
  const t=await setup();
  await setView(t.workspaceId,t.userId,'classic');
  const index=await t.b.get('/pm/trust?project='+t.projectId);
  assert.match(index.body,/Dedicated escrow/);
  let $=await t.get();
  assert.ok($('[data-shell="classic"]').length);
  assert.match($('[data-trust]').text(),/No finished statement/);
  assert.match($('[data-trust]').text(),/Linen Resident/);
  assert.equal((await t.post({amount:'300.01',due:'2026-03-20'})).statusCode,303);
  assert.equal((await t.post({amount:'100.01',beneficiary:t.owner})).statusCode,409);
  assert.equal((await t.post({amount:'100',beneficiary:t.owner})).statusCode,303);
  const refund={line:String(t.lines[1]),amount:'150',note:'Refund check'};
  assert.equal((await t.post({...refund,beneficiary:t.owner})).statusCode,409);
  const id=await statement(t);
  await setView(t.workspaceId,t.userId,'app');
  $=await t.get();
  assert.ok($('[data-shell="ros"]').length);
  const sign={action:'sign',statement:String(id)};
  assert.equal((await t.post(sign)).statusCode,409);
  assert.equal((await t.post(refund)).statusCode,303);
  $=await t.get();
  assert.match($('[data-holdings]').text(),/\$150\.01/);
  assert.match($('[data-holdings]').text(),/2026-03-20/);
  assert.match($('[data-match]').text(),/\$400\.01/);
  assert.match($('[data-match]').text(),/\$250\.01/);
  assert.match($('[data-match]').text(),/Ready to sign/);
  assert.equal((await t.post(sign)).statusCode,303);
  assert.equal((await t.post({action:'deadline',due:'2026-04-01'})).statusCode,303);
  assert.match((await t.get())('[data-holdings]').text(),/2026-04-01/);
  $=await t.get();
  const entry=$('input[name=entry]').first().val()||$('[data-entry]').first().attr('data-entry');
  assert.ok(entry);
  assert.equal((await t.post({action:'reverse',entry})).statusCode,409);
  assert.equal((await t.post(sign)).statusCode,409);
  assert.equal(await journalCount(t.projectId),2);
  await rec.undoReconciliation(t.s,{reconciliation_id:id});
  $=await t.get();
  assert.match($('[data-history]').text(),/Review required/);
  const review=$('[name=review]').first().val();
  assert.ok(review);
  assert.equal((await t.post({action:'reopen',review,note:'Statement undone'})).statusCode,303);
  assert.match((await t.get())('[data-history]').text(),/Statement undone/);
});
test('replays, stale forms, account isolation, reversals and historical overdrafts',async()=>{
  const t=await setup(),other=await setup();
  assert.equal((await t.b.get('/pm/trust?project='+t.projectId+'&bank='+other.bank)).statusCode,404);
  assert.equal((await t.post({beneficiary:other.party})).statusCode,404);
  assert.equal((await t.post({line:String(other.lines[0])})).statusCode,404);
  for(const bad of [{amount:'1e2'},{amount:'0'},{amount:'2.005'},{due:'2026-02-29'},{confirm:''},{note:''}]){
    assert.equal((await t.post(bad)).statusCode,400);
  }
  const form=await t.form({amount:'100'});
  const responses=await Promise.all([t.b.post(t.url,form),t.b.post(t.url,form)]);
  assert.deepEqual(responses.map(r=>r.statusCode).sort(),[303,409]);
  const entry=(await t.get())('[name=entry]').first().val();
  assert.ok(entry);
  assert.equal((await t.post({action:'reverse',entry})).statusCode,303);
  assert.equal((await t.post({action:'reverse',entry})).statusCode,409);
  const count=async()=>Number((await one('SELECT COUNT(*) n FROM pm_trust_allocations WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId])).n);
  assert.equal(await count(),2);
  assert.equal((await t.post({})).statusCode,303);
  assert.equal((await t.post({line:String(t.lines[1]),amount:'150'})).statusCode,303);
  await manual(t,'2026-03-14','Later deposit','1000','3100',20000);
  const later=await one('SELECT id FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND account_id=? ORDER BY id DESC LIMIT 1',[t.workspaceId,t.projectId,await t.acct('1000')]);
  assert.equal((await t.post({line:String(later.id),amount:'200'})).statusCode,303);
  const earlier=await one('SELECT id FROM pm_trust_allocations WHERE workspace_id=? AND project_id=? AND amount_cents=40001',[t.workspaceId,t.projectId]);
  assert.equal((await t.post({action:'reverse',entry:String(earlier.id)})).statusCode,409);
  assert.equal(await count(),5);
});
test('a tenant stays on the lease until security and holding allocations have been reversed',async()=>{
  const t=await setup();
  const remove=()=>removeParty(t.s,{lease_id:t.leaseId,party_id:t.partyId});
  for(const kind of ['security','holding']){
    const beneficiary=kind+'-'+t.partyId;
    assert.equal((await t.post({beneficiary,amount:'150'})).statusCode,303);
    await assert.rejects(remove,{statusCode:409,message:/deposit/i});
    assert.equal((await t.post({beneficiary,amount:'150',line:String(t.lines[1])})).statusCode,303);
    // A zero balance still has a releasable allocation if the withdrawal is corrected.
    await assert.rejects(remove,{statusCode:409,message:/deposit/i});
    const entries=await q(`SELECT id FROM pm_trust_allocations WHERE workspace_id=? AND project_id=?
      AND beneficiary=? ORDER BY id DESC`,[t.workspaceId,t.projectId,beneficiary]);
    for(const row of entries) assert.equal((await t.post({action:'reverse',entry:String(row.id)})).statusCode,303);
  }
  assert.equal((await remove()).id,t.partyId);
});
test('renewed leases check the original tenant deposit through the entire chain without transferring it',async()=>{
  const {priorDepositReview}=await import('../src/pm/lease-deposits.js');
  const t=await setup();
  let id=t.leaseId;
  await activateLease(t.s,{lease_id:id},{today:'2026-03-01'});
  for(const start_on of ['2026-04-01','2026-05-01']){
    const draft=await offerRenewal(t.s,{lease_id:id,start_on,rent:'750'});
    id=draft.id;
    await activateLease(t.s,{lease_id:id},{today:start_on});
  }
  const lease=await one('SELECT id,unit_id,property_id,renewal_of_id FROM pm_leases WHERE workspace_id=? AND project_id=? AND id=?',
    [t.workspaceId,t.projectId,id]);
  const args=[t.workspaceId,t.projectId,lease.property_id,id];
  const needsReview=(source=lease,lock='')=>tx(db=>priorDepositReview(db,args,source,lock));
  assert.equal(await needsReview(),false);
  assert.equal(await needsReview({...lease,renewal_of_id:id}),true);
  const other=await setup();
  assert.equal(await needsReview({...lease,renewal_of_id:other.leaseId}),true);
  assert.equal((await t.post({amount:'150'})).statusCode,303);
  assert.equal(await needsReview(),true);
  assert.equal(await needsReview(lease,' FOR UPDATE'),true);
  assert.equal((await t.post({amount:'150',line:String(t.lines[1])})).statusCode,303);
  assert.equal(await needsReview(),false);
  assert.equal((await t.post({beneficiary:'holding-'+t.partyId,amount:'1'})).statusCode,303);
  assert.equal(await needsReview(),true);
  assert.equal(await journalCount(t.projectId),2);
});
test('move desk keeps possession available but stops a renewed lease settlement while prior deposits remain',async()=>{
  const {seedPropertyManagement}=await import('../src/pm/seeds.js');
  const {giveNotice}=await import('../src/pm/leases.js');
  const {markDone}=await import('../src/pm/inspections.js');
  const {businessDay}=await import('../src/field/store.js');
  const t=await setup(),today=businessDay().date;
  await seedPropertyManagement(t.s);
  await activateLease(t.s,{lease_id:t.leaseId});
  const draft=await offerRenewal(t.s,{lease_id:t.leaseId,start_on:'2026-04-01',rent:'750'});
  await activateLease(t.s,{lease_id:draft.id});
  await giveNotice(t.s,{lease_id:draft.id,move_out_on:today});
  const row=await one('SELECT property_id FROM pm_leases WHERE workspace_id=? AND project_id=? AND id=?',
    [t.workspaceId,t.projectId,draft.id]);
  const base='/pm/moves?project='+t.projectId;
  const detail=base+'&property='+row.property_id+'&exit='+draft.id;
  const post=fields=>t.b.post(base,{project:String(t.projectId),property:String(row.property_id),lease:String(draft.id),confirm:'1',...fields});
  const scheduled=await post({action:'walkthrough',day:today});
  assert.equal(scheduled.statusCode,303);
  const inspection=new URL(scheduled.headers.location,'http://test').searchParams.get('id');
  await markDone(t.s,{inspection_id:inspection,performed_on:today});
  const stamp=load((await t.b.get(detail)).body)('[data-handover] [name=stamp]').val();
  assert.equal((await post({action:'handover',stamp,inspection,keys:'returned',possession:today,due:today,proof:'Return 1'})).statusCode,303);
  const review=async()=>{
    const r=await t.b.get(detail);
    assert.equal(r.statusCode,200);
    return load(r.body);
  };
  const form={action:'disposition',stamp:(await review())('[data-disposition] [name=stamp]').val(),received:'150',ledger:'Ledger check'};
  assert.ok(form.stamp);
  assert.equal((await t.post({amount:'150'})).statusCode,303);
  assert.ok([403,409].includes((await post(form)).statusCode),'a late predecessor receipt must stop the open worksheet');
  for(const view of ['classic','app']){
    await setView(t.workspaceId,t.userId,view);
    const $=await review();
    assert.equal($('[data-handover]').length,1);
    assert.equal($('[data-disposition-review],[data-disposition],[data-remittance]').length,0);
    assert.match($('[data-pm-moves]').text(),/trust/i);
    assert.ok([403,409].includes((await t.b.get(detail+'&format=csv')).statusCode));
  }
  assert.equal((await t.post({amount:'150',line:String(t.lines[1])})).statusCode,303);
  const current=(await review())('[data-disposition] [name=stamp]').val();
  assert.ok(current);
  assert.equal((await post({...form,stamp:current,received:'0'})).statusCode,303);
  assert.equal((await t.b.get(detail+'&format=csv')).statusCode,200);
  assert.equal((await t.post({amount:'1'})).statusCode,303);
  const blocked=await t.b.get(detail+'&format=csv');
  assert.ok([403,409].includes(blocked.statusCode));
  assert.doesNotMatch(blocked.body,/Ledger check/);
});
test('trust access requires full property, money and Books privileges',async()=>{
  const t=await setup();
  const role=['properties.view','leases.view','money.view','money.edit','admin','books.view'];
  for(const grants of [role,[...role,'books.close','properties.assigned_only']]){
    const member=await memberWith(app,t,grants,randomUUID()+'@example.org');
    assert.equal((await member.b.get(t.url)).statusCode,403);
    assert.equal((await member.b.post(t.url,await t.form({}))).statusCode,403);
  }
  const body=await t.form({});
  await setWorkspaceApps(t.workspaceId,['books'],{source:'owner',status:'canceled'});
  const res=await t.b.get(t.url);
  assert.equal(res.statusCode,200);
  assert.doesNotMatch(load(res.body)('[data-trust]').text(),/Dedicated escrow|Linen Resident/);
  assert.equal((await t.b.post(t.url,body)).statusCode,403);
});
