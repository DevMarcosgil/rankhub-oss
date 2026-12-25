import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables, createBrowser } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.UI_APP_LIBRARY = '1';
await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

let app, web, owner, project, sibling, foreign, outsider;
const path = '/ros/grow/journey';
const url = (id = project) => path + '?project=' + id;
const read = async (id = project) => {
  const res = await web.get(url(id) + '&format=json');
  assert.equal(res.statusCode, 200, res.body.slice(0, 180));
  return res.json();
};
const post = input => web.post(url() + '&format=json', input);
const cookie = user => 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 });
before(async () => {
  await resetTables();
  const signup = async name => {
    const user = await createWorkspaceWithOwner({ email: name + '@example.com', password: 'a-long-test-password', workspaceName: name });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    return user;
  };
  owner = await signup('journey');
  outsider = await signup('another');
  const add = async (user, name) => (await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [user.workspaceId, name, name + '.example'])).insertId;
  project = await add(owner, 'Builder');
  sibling = await add(owner, 'Shop');
  foreign = await add(outsider, 'Other');
  app = await buildApp({ logger: false });
  web = createBrowser(app, { cookie: cookie(owner) });
});
after(async () => { await app?.close(); await closePool(); });

const day = new Date().toISOString().slice(0,10);
const save = async (kind,data,status = 200) => {
  const before = await read();
  const reply = await post({ action:'transition', revision:before.revision, kind,...data });
  assert.equal(reply.statusCode,status,reply.body.slice(0,250));
  const after = await read();
  assert.equal(after.revision, before.revision + (status === 200 ? 1 : 0));
  return after.transition;
};
const duty = { title:'Quotes', lead:'Alex', backup:'Jo', authority:'Approve up to $100', quality:'Confirm margin',
  training:'Qualified', reviewer:'Pat', observed:day, due:day, hours:'8' };
test('critical responsibilities require a trained backup and a recent absence drill for this assignment', async () => {
  await save('duty',{...duty,backup:'Alex'},400);
  const work = await save('duty',duty);
  const id = work.duty[0].id;
  const drill = { dutyId:id, date:day, hours:'8', calls:'0', result:'Passed', note:'Quote approved' };
  await save('drill',{...drill,dutyId:9999},404);
  await save('drill',{...drill,calls:'1'},400);
  const failed = await save('drill',{...drill,calls:'1',result:'Blocked',correction:'Review discounts',due:day});
  assert.equal(failed.covered,0);
  const passed = await save('drill',drill);
  assert.equal(passed.covered,1);
  const revised = await save('duty',{...duty,entry_id:id,lead:'New lead'});
  assert.equal(revised.covered,0);
  assert.equal(revised.duty[0].previous[0].lead,'Alex');
  assert.equal((await read(sibling)).transition.duty.length,0);
});
test('diligence references expire and must have a separate reviewer', async () => {
  const doc = { title:'Lease schedule', topic:'assets', owner:'Pat', reviewer:'Jo', reference:'D-111',
    state:'Verified', reviewed:'2020-01-01', due:'2021-01-01' };
  await save('document',{...doc,reviewer:'Pat'},400);
  await save('document',{...doc,reference:'https://example.com/private'},400);
  assert.equal((await save('document',doc)).verified,0);
  const updated = await save('document',{...doc,entry_id:(await read()).transition.document[0].id,due:'2099-01-01'});
  assert.equal(updated.verified,1);
});
test('cash stress, competing bids, signed terms, confirmed receipts and handover stay private', async () => {
  const plan = { route:'Sale', cash:'18000', reserve:'3000', inflow:'10000', outflow:'9000', replacement:'1000',
    stress:'20', floor:'50000', review:day, rationale:'Timing' };
  const health = await save('plan',plan);
  assert.equal(health.plan[0].downside,-200000);
  assert.equal(health.plan[0].months,7.5);
  const offer = { title:'Purple Buyer', state:'Proposed', due:day, price:'100000.55', escrow:'5000', note:'15000',
    earnout:'10000', fees:'1000.09', debt:'20000', conditions:'Consent' };
  await save('offer',{...offer,fees:'0.123'},400);
  await save('offer',{...offer,escrow:'99999'},400);
  const {offer:[bid]} = await save('offer',offer);
  assert.equal(bid.immediate,4900046);
  assert.equal(bid.gap,-99954);
  const signed = {...offer,state:'Signed',entry_id:bid.id,proof:'Funding and purchase agreement on file'};
  await save('offer',{...signed,proof:''},400);
  await save('offer',signed);
  await save('offer',{...signed,title:'Alt',entry_id:''},409);
  const close = {...signed,state:'Settled',settled:day,received:'49000',confirmation:'Checked settlement statement'};
  await save('offer',{...close,received:''},400);
  const settled = await save('offer',close);
  assert.equal(settled.offer[0].variance,-46);
  assert.notEqual((await read()).current,'sold');
  const task = { offerId:bid.id, title:'Milestone one', type:'Earnout', amount:'5000', lead:'Taylor', due:day, state:'Open' };
  await save('obligation',{...task,offerId:99999},404);
  const outstanding = await save('obligation',task);
  assert.equal(outstanding.offer[0].unassigned,2500000);
  const cleared = await save('obligation',{...task,entry_id:outstanding.obligation[0].id,state:'Complete',
    received:'4500.50',confirmation:'Matched receipt',completed:day});
  assert.equal(cleared.offer[0].collected,5350050);
  const summary = await web.get(path+'/summary.json?project='+project);
  assert.doesNotMatch(summary.body,/Purple Buyer|D-111|Matched receipt/);
  assert.equal((await web.get(url(foreign)+'&work=offer')).statusCode,404);
});
test('owner workspace pages have CSRF, links, edit forms and mobile markup',async()=>{
  for (const key of ['duty','drill','plan','document','offer','obligation']) {
    const r = await web.get(url()+'&work='+key);
    assert.equal(r.statusCode,200,r.body.slice(0,200));
    assert.match(r.body,/name="_csrf"/);
    assert.match(r.body,/name="entry_id"/);
    if (['offer','obligation'].includes(key)) assert.match(r.body,/name="received" value=""/);
    assert.match(r.body,/name="action" value="transition"/);
  }
});
test('role ramps compare paid work and training capacity, record cash dates and require observed sign-off', async () => {
  const hire = {title:'Estimator', lead:'Sales lead', sample:'Prepare a paid supervised quote',rubric:'Within 2% of verified materials',
    workload:'80', hours:'120', trainingHours:'40', jobHours:'4', contribution:'150.25', payroll:'2900.50',
    overhead:'200', setup:'150', firstPay:'1500.50', funds:'1500', payDate:day, start:day, due:day, state:'Training' };
  await save('ramp',{...hire,trainingHours:'121'},400);
  await save('ramp',{...hire,state:'Independent'},400);
  const {ramp:[plan]} = await save('ramp',hire);
  assert.equal(plan.jobs,20);
  assert.equal(plan.breakEven,21);
  assert.equal(plan.firstMonth,-24550);
  assert.equal(plan.cashGap,15050);
  const signed = await save('ramp',{...hire,entry_id:plan.id,state:'Independent',reviewer:'Lead',
    observed:day, finding:'Met standard under supervision',paidOn:day});
  assert.equal(signed.ramp[0].previous[0].state,'Training');
  assert.equal(signed.actions.some(a=>a.kind==='ramp' && a.title.includes('payroll')),false);
  assert.match((await web.get(url()+'&work=ramp')).body,/First-month contribution after costs/);
});
test('changed procedure invalidates coverage and a stale owner form cannot change current terms',async()=>{
  const sop = {action:'procedure',title:'Check inventory',responsible:'Buyer',steps:'Read the weekly report'};
  const res = await post({...sop,revision:(await read()).revision});
  const procedure = res.json().revision;
  const created = await save('duty',{...duty,title:'Inventory',procedure});
  const d = created.duty[0];
  await save('drill',{dutyId:d.id,date:day,hours:8,calls:0,result:'Passed',note:'Count verified'});
  assert.equal((await read()).transition.duty[0].covered,true);
  const rev = (await read()).revision;
  assert.equal((await post({...sop,id:procedure,revision:rev,steps:'Verify count again'})).statusCode,200);
  assert.equal((await read()).transition.duty[0].covered,false);
  assert.equal((await post({action:'transition',kind:'duty',revision:rev, ...duty})).statusCode,409);
  await save('drill',{dutyId:d.id,date:day,hours:8,calls:0,result:'Passed',note:'Wrong process'},409);
});
test('settlement must follow signed terms, collection schedules cannot exceed their category and access stays private',async()=>{
  const bid = (await read()).transition.offer[0];
  const task = {offerId:bid.id,type:'Earnout',title:'Bonus',lead:'Taylor',amount:'5000.01',due:day,state:'Open'};
  await save('obligation',task,409);
  await save('obligation',{...task,amount:'5000'},200);
  await save('obligation',{...task,amount:'5000'},409);
  const update = {action:'transition',kind:'offer',entry_id:bid.id,title:'Purple Buyer',state:'Settled',price:'123450',debt:'20000',fees:'500',note:'15000',earnout:'10000',escrow:'5000',
    due:day,conditions:'changed',proof:'Changed',received:'0',settled:day,confirmation:'Proposed'};
  await save('offer',update,409);
  const other = createBrowser(app,{cookie:cookie(outsider)});
  assert.equal((await other.get(url()+'&work=offer')).statusCode,404);
  assert.equal((await other.post(url()+'&format=json',{...update,revision:(await read()).revision})).statusCode,404);
});
test('buyer disclosure tracking requires current review, permission, expiry and recorded revocation', async () => {
  const t = (await read()).transition;
  const {id:offerId} = t.offer[0];
  const doc = t.document[0];
  const disclosure = {offerId,documentId:doc.id,title:'Lease schedule review',type:'Disclosure',lead:'Counsel',
    state:'Open',due:day,granted:day,permission:'NDA and redaction confirmed'};
  await save('obligation',{...disclosure,documentId:99999},404);
  await save('obligation',{...disclosure,permission:''},400);
  await save('obligation',{...disclosure,due:'2099-12-31'},400);
  const open = await save('obligation',disclosure);
  const id = open.obligation[0].id;
  const rework = { entry_id:doc.id, title:doc.title,topic:doc.topic,owner:doc.owner,state:'Rework',due:doc.due };
  const flagged = await save('document',rework);
  assert.equal(flagged.obligation.find(o=>o.id===id).revoke,true);
  await save('obligation',{...disclosure,title:'Unverified copy'},409);
  await save('obligation',{...disclosure,entry_id:id,state:'Cancelled',confirmation:'No longer approved'},409);
  const closed = await save('obligation',{...disclosure,entry_id:id,state:'Complete',completed:day,confirmation:'Access removed and receipt checked'});
  assert.equal(closed.obligation.find(o=>o.id===id).revoke,false);
  const html = await web.get(url()+'&work=obligation&bid='+offerId+'&task=Training');
  assert.match(html.body,/value="Training" selected/);
  assert.match(html.body,/Access removed and receipt checked/);
});
test('signed status blocks marking sold until settlement is logged and owners confirm separately',async()=>{
  const b = createBrowser(app,{cookie:cookie(owner)});
  const run = async(data,expected=200)=>{
    const before = await read(sibling);
    const r = await b.post(url(sibling)+'&format=json',{...data,revision:before.revision});
    assert.equal(r.statusCode,expected,r.body);
    return (await read(sibling));
  };
  const bid = {action:'transition',kind:'offer',title:'Buyer B',state:'Signed',price:'50000',debt:'10000',fees:'1500',note:'0',earnout:'0',escrow:'0',
    due:day,conditions:'No open conditions',proof:'Agreement and funding recorded'};
  const signed = await run(bid);
  await run({action:'stage',stage:'deal'});
  await run({action:'milestone',key:'closing',status:'done',note:'Counsel confirmed'});
  await run({action:'stage',stage:'sold',confirm:'SOLD'},409);
  const settled = await run({...bid,entry_id:signed.transition.offer[0].id,state:'Settled',settled:day,received:'38500',confirmation:'Receipt checked'});
  assert.equal(settled.current,'deal');
  await run({action:'stage',stage:'sold',confirm:''},400);
  assert.equal((await run({action:'stage',stage:'sold',confirm:'SOLD'})).current,'sold');
});
