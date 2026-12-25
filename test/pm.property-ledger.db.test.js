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
const {createProperty}=await import('../src/pm/properties.js');
const {makeBook,memberWith,manual}=await import('./books-p4-fixture.js');
const {tx}=await import('../src/crm/store.js');
const {reverse,post}=await import('../src/books/ledger.js');
let app,t,p,other,path,entry;
before(async()=>{
  await resetTables();
  app=await buildApp({logger:false});
  t=await makeBook(randomUUID()+'@example.org',{app});
  await setWorkspaceApps(t.workspaceId,['pm']);
  p=(await createProperty(t.s,{name:'West Hall',unit_labels:'1'})).id;
  other=await makeBook(randomUUID()+'@example.org',{app});
  other.pid=(await createProperty(other.s,{name:'Another owner',unit_labels:'2'})).id;
  path='/pm/property-ledger?project='+t.projectId+'&from=2026-02-01&to=2026-03-31&basis=cash';
  entry=await manual(t,'2026-02-02','Sample invoice','6150','1000',25001);
});
after(async()=>{await app?.close();await closePool();});
async function page(url=path){
  const r=await t.b.get(url);
  assert.equal(r.statusCode,200,r.body.slice(0,150));
  assert.match(r.headers['cache-control'],/no-store/);
  return load(r.body);
}
function data($,key){
  return Object.fromEntries($(key).find('input[type=hidden]').toArray().map(el=>[$(el).attr('name'),$(el).val()]));
}
async function input(id,targets){
  const $=await page(path+'&journal='+id);
  const body={...data($,'[data-classify]'),action:'preview',reason:'Monthly review'};
  const selects=$('[data-classify] select').toArray();
  assert.equal(selects.length,targets.length);
  selects.forEach((el,i)=>{body[$(el).attr('name')]=String(targets[i]);});
  return body;
}
async function preview(body){
  const result=await t.b.post(path,body);
  assert.equal(result.statusCode,200,result.body.slice(0,130));
  const $=load(result.body);
  assert.ok($('[data-save]').length);
  return {$,save:{...data($,'[data-save]'),action:'approve',confirm:'yes'}};
}
const stored=()=>one('SELECT COUNT(*) n FROM pm_ledger_reviews WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId]);
test('the ledger blocks foreign properties, changed preview, stale review and unauthorized staff',async()=>{
  const staff=await memberWith(app,t,['properties.view','leases.view','money.view','books.view'],randomUUID()+'@example.org');
  assert.equal((await staff.b.get(path)).statusCode,403);
  assert.equal((await staff.b.get(path+'&export=csv')).statusCode,403);
  assert.equal((await t.b.get(path+'&book='+other.pid)).statusCode,404);
  assert.equal((await t.b.get(path+'&journal='+await manual(other,'2026-02-12','Private','6150','1000',200))).statusCode,404);
  const wrong=await input(entry,[other.pid,0]);
  assert.equal((await t.b.post(path,wrong)).statusCode,404);
  const initial=await page();
  assert.match(initial('[data-unassigned]').text(),/1/);
  const review=await preview(await input(entry,[p,0]));
  assert.match(review.$('[data-preview]').text(),/Due to/);
  assert.match(review.$('[data-preview]').text(),/Due from/);
  assert.equal((await stored()).n,0);
  const key=Object.keys(review.save).find(k=>k.startsWith('line_'));
  assert.ok(key);
  assert.equal((await t.b.post(path,{...review.save,[key]:'0'})).statusCode,409);
  assert.equal((await t.b.post(path,{...review.save,confirm:''})).statusCode,400);
  assert.equal((await staff.b.post(path,review.save)).statusCode,403);
  const codes=await Promise.all([t.b.post(path,review.save),t.b.post(path,review.save)]);
  assert.deepEqual(codes.map(r=>r.statusCode).sort(),[303,409]);
  assert.equal((await stored()).n,1);
});
test('both interfaces agree on corporate and property amounts, and consolidated activity eliminates offsets',async()=>{
  for(const mode of ['classic','app']){
    await setView(t.workspaceId,t.userId,mode);
    const all=await page();
    assert.ok(all(mode==='app'?'body[data-shell=ros]':'#classic-navigation').length);
    assert.equal(all('[data-debits]').attr('data-debits'),'25001');
    assert.doesNotMatch(all('[data-accounts]').text(),/Due to|Due from|Another owner/);
    const company=await page(path+'&book=0');
    const site=await page(path+'&book='+p);
    assert.match(site('[data-accounts]').text(),/Due to/);
    assert.match(company('[data-accounts]').text(),/Due from/);
    for(const $ of [company,site]){
      assert.equal($('[data-debits]').attr('data-debits'),'25001');
      assert.equal($('[data-credits]').attr('data-credits'),'25001');
    }
    const csv=await t.b.get(path+'&book='+p+'&export=csv');
    assert.match(csv.headers['content-type'],/text\/csv/);
    assert.match(csv.body,/West Hall/);
    assert.match(csv.body,/25001/);
    assert.doesNotMatch(csv.body,/Another owner/);
  }
});
test('a correction creates another review and a later reversal cancels the original offsets on their original accounts',async()=>{
  const original=await q('SELECT * FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND journal_id=? ORDER BY id',[t.workspaceId,t.projectId,entry]);
  const correction=await preview(await input(entry,[0,p]));
  assert.equal((await t.b.post(path,correction.save)).statusCode,303);
  assert.equal((await stored()).n,2);
  assert.deepEqual(await q('SELECT * FROM books_journal_lines WHERE workspace_id=? AND project_id=? AND journal_id=? ORDER BY id',[t.workspaceId,t.projectId,entry]),original);
  await tx(db=>reverse(db,t.s,entry,{date:'2026-03-05'}));
  const property=await page(path+'&book='+p);
  assert.match(property('[data-accounts]').text(),/Due from/);
  assert.doesNotMatch(property('[data-accounts]').text(),/Due to/);
  assert.equal(property('[data-net]').toArray().every(el=>property(el).attr('data-net')==='0'),true);
  const march=await page(path.replace('2026-02-01','2026-03-01')+'&book='+p);
  assert.equal(march('[data-debits]').attr('data-debits'),'25001');
  assert.match(march('[data-accounts]').text(),/Due from/);
});
test('cash and accrual reporting are separated and a newly closed period rejects a pending change',async()=>{
  const ar=await t.acct('6150'),bank=await t.acct('1000');
  const e=await tx(db=>post(db,t.s,{kind:'manual',date:'2026-02-15',lines:[
    {account_id:ar,debit:100,basis:'accrual'},{account_id:bank,credit:100,basis:'accrual'},
    {account_id:ar,debit:200,basis:'cash'},{account_id:bank,credit:200,basis:'cash'}]}));
  const review=await preview(await input(e.id,[p,p,0,0]));
  assert.equal((await t.b.post(path,review.save)).statusCode,303);
  // The February entry and its March reversal both count toward gross activity.
  assert.equal((await page(path+'&book='+p))('[data-debits]').attr('data-debits'),'50002');
  assert.equal((await page(path.replace('basis=cash','basis=accrual')+'&book='+p))('[data-debits]').attr('data-debits'),'50102');
  const changed=await preview(await input(e.id,[0,0,0,0]));
  await q("UPDATE books_settings SET closing_date='2026-02-28' WHERE workspace_id=? AND project_id=?",[t.workspaceId,t.projectId]);
  assert.equal((await t.b.post(path,changed.save)).statusCode,409);
  assert.equal((await stored()).n,3);
  assert.equal((await t.b.get(path+'&book=0&to=2027-01-01')).statusCode,400);
  await setWorkspaceApps(t.workspaceId,['books'],{status:'canceled'});
  assert.equal((await t.b.get(path+'&export=csv')).statusCode,403);
});
