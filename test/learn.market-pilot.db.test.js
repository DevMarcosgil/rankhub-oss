import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureTestDb, resetTables } from './helpers.js';

await ensureTestDb();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { getMarket, saveMarket } = await import('../src/learn/market-store.js');
const { gameShelf } = await import('../src/learn/resume.js');
const { pilotRead, pilotWrite } = await import('../src/learn/market-pilot-store.js');

before(resetTables);
after(async () => { await closePool(); });

async function owner(name) {
  const actor = await createWorkspaceWithOwner({
    workspaceName:name, email:name+'@example.org', password:'temporary-test-password', plan:'internal',
  });
  const project = async title => (await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,'')",
    [actor.workspaceId,title])).insertId;
  return {...actor, role:'owner', canManageTeam:true, projectId:await project(name), sibling:await project(name+' Branch')};
}

function setup(vertical) {
  const base = {cash:40000, staff:2, vans:1, stock:12, seo:30};
  return {
    vertical, turns:12, seed:17, goal:'profit', difficulty:'even', player:{...base,name:'Private operator'},
    rivals:[{...base,name:'Private rival',style:'brand'}],
    areas:[{name:'Private district',lat:34.73125,lng:-85.21367,demand:140,competition:35}],
    evidence:[{label:'Private source',detail:'Private account details'}],
  };
}
const move = {area:0,ads:100,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local'};
async function play(scope,vertical='services',revision=0) {
  const game = await saveMarket(scope,revision,'start',setup(vertical));
  return saveMarket(scope,game.revision,'step',move);
}
const day = offset => new Date(Date.now()+offset*86400000).toISOString().slice(0,10);
const start = {action:'start',revision:0,confirm:true,gameRevision:2,idea:'service-search',
  baseline:4,target:8,budgetCents:2000,hoursLimit:2};
const record = {action:'record',revision:1,confirm:true,week:1,count:2,spendCents:500,minutes:30,done:true};
const finish = {action:'finish',revision:1,confirm:true,decision:'stop'};
const conflict = {statusCode:409}, invalid = {statusCode:400};
const privateRow = s => one(`SELECT progress,revision,sharing,target_day FROM ros_learning_records
  WHERE workspace_id=? AND project_id=? AND user_id=? AND track='market-pilot'`,[s.workspaceId,s.projectId,s.userId]);
const privateData = /Private|34\.73125|85\.21367|"evidence":|workspaceId|userId|customerId|requestToken|operator@example/i;

test('reads and writes recheck active owner access, workspace and project, and the learning track is private',async()=>{
  const s=await owner('pilot-privacy'), other=await owner('pilot-outsider');
  const game=await play(s);
  const saved=await pilotWrite(s,start);
  const sibling={...s,projectId:s.sibling};
  const partner=(await q("INSERT INTO users (workspace_id,email,password_hash,role) VALUES (?,?,'disabled','owner')",
    [s.workspaceId,'pilot-partner@example.org'])).insertId;
  await q("INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (?,?,'owner')",[s.workspaceId,partner]);
  for(const scoped of [other,sibling,{...s,userId:partner}]){
    const empty=await pilotRead(scoped);
    assert.equal(empty.revision,0);
    assert.equal(empty.gameRevision,0);
    assert.deepEqual(empty.ideas,[]);
    assert.equal(empty.active,null);
    assert.deepEqual(empty.history,[]);
    await assert.rejects(pilotWrite(scoped,{...record,revision:0}),conflict);
    assert.ok(!(await privateRow(scoped)));
  }
  async function denied(scope,statusCode=403){
    await assert.rejects(pilotRead(scope),{statusCode});
    await assert.rejects(pilotWrite(scope,record),{statusCode});
  }
  await denied({...s,projectId:other.projectId},404);
  for(const change of [{role:'member'},{canManageTeam:false},{userId:other.userId},{userId:String(s.userId)}])
    await denied({...s,...change});
  await q("UPDATE users SET role='member' WHERE id=? AND workspace_id=?",[partner,s.workspaceId]);
  await denied({...s,userId:partner});
  await q("UPDATE users SET role='owner',deactivated_at=NOW() WHERE id=? AND workspace_id=?",[partner,s.workspaceId]);
  await denied({...s,userId:partner});
  const row=await privateRow(s);
  assert.equal(row.revision,1);
  assert.equal(row.sharing,0);
  assert.equal(row.target_day,null);
  assert.doesNotMatch(JSON.stringify(row.progress),privateData);
  assert.doesNotMatch(JSON.stringify(saved),privateData);
  const { personal, cohort } = await import('../src/learn/session.js');
  assert.ok((await personal(s)).every(item=>item.track!=='market-pilot'));
  assert.deepEqual(await cohort(s),[]);
  assert.deepEqual(await pilotRead(s),saved);
  assert.deepEqual(await getMarket(s),game);
  await q('UPDATE workspaces SET delete_requested_at=NOW() WHERE id=?',[s.workspaceId]);
  await denied(s,404);
});

test('a completed turn is required, revisions belong to separate tracks, and the saved experiment survives a different market',async()=>{
  const s=await owner('pilot-snapshot');
  const blank=await pilotRead(s);
  assert.equal(blank.revision,0);
  assert.equal(blank.today,day(0));
  assert.equal(blank.month,0);
  assert.equal(blank.vertical,null);
  assert.equal(blank.csvHref,null);
  assert.equal(blank.calendarHref,null);
  assert.ok(!(await privateRow(s)));
  await assert.rejects(pilotWrite(s,{...start,gameRevision:0}),conflict);
  await saveMarket(s,0,'start',setup('services'));
  assert.deepEqual((await pilotRead(s)).ideas,[]);
  await assert.rejects(pilotWrite(s,{...start,gameRevision:1}),conflict);
  await saveMarket(s,1,'step',move);
  const played=await pilotRead(s);
  assert.equal(played.month,1);
  assert.equal(played.gameRevision,2);
  assert.equal(played.revision,0);
  assert.equal(played.ideas.length,4);
  await assert.rejects(pilotWrite(s,{...start,gameRevision:1}),conflict);
  assert.ok(!(await privateRow(s)));
  const saved=await pilotWrite(s,start);
  assert.equal(saved.active.month,1);
  assert.equal(saved.active.vertical,'services');
  assert.deepEqual(saved.active.idea,played.ideas.find(i=>i.id===start.idea));
  assert.equal(saved.active.idea.steps.length,4);
  assert.ok(saved.href && saved.csvHref && saved.calendarHref);
  await assert.rejects(pilotWrite(s,{...start,revision:saved.revision}),conflict);
  const replacement=await play(s,'realty',played.gameRevision);
  const current=await pilotRead(s);
  assert.equal(current.vertical,'realty');
  assert.equal(current.gameRevision,replacement.revision);
  assert.equal(current.revision,saved.revision);
  assert.deepEqual(current.active,saved.active);
  const recorded=await pilotWrite(s,record);
  const closed=await pilotWrite(s,{...finish,revision:recorded.revision,decision:'adjust'});
  assert.equal(closed.active,null);
  assert.equal(closed.history[0].decision,'adjust');
  assert.equal(closed.history[0].vertical,'services');
  assert.deepEqual(closed.history[0].idea,saved.active.idea);
  const realty=await pilotWrite(s,{...start,revision:closed.revision,gameRevision:replacement.revision,idea:'file-review'});
  assert.equal(realty.active.vertical,'realty');
  assert.equal(realty.active.idea.unit,'files');
  assert.deepEqual(realty.history,closed.history);
  assert.doesNotMatch(JSON.stringify(realty),privateData);
  assert.deepEqual(await getMarket(s),replacement);
});

test('closed action shapes, explicit consent and strict numeric bounds block client-supplied results',async()=>{
  const s=await owner('pilot-input');
  await play(s);
  const blank=await pilotRead(s);
  for(const body of [null,[],{},'start',{action:'constructor',revision:0,confirm:true}])
    await assert.rejects(pilotWrite(s,body),invalid);
  async function rejectChanges(body,changes){
    for(const change of [...changes,{confirm:false},{confirm:'yes'},{revision:String(body.revision)},
      {revision:-1},{revision:0xffffffff},{revision:1.5},{requestToken:'private'}])
      await assert.rejects(pilotWrite(s,{...body,...change}),invalid,JSON.stringify(change));
    for(const key of Object.keys(body)){
      const copy={...body};
      delete copy[key];
      await assert.rejects(pilotWrite(s,copy),invalid,'missing '+key);
    }
  }
  await rejectChanges(start,[{gameRevision:0xffffffff},{gameRevision:'2'},{gameRevision:-1},{idea:'custom'},
    {idea:['service-search']},{idea:'constructor'},{baseline:-1},{baseline:1000000},{baseline:0.5},
    {target:0},{target:start.baseline},{target:start.baseline-1},{target:1000001},{target:'8'},
    {budgetCents:-1},{budgetCents:1.5},{budgetCents:100000001},{hoursLimit:721},{hoursLimit:-1},
    {startDay:null},{startDay:'2026-02-29'},{startDay:day(0)+'T00:00:00Z'},{decision:'adopt'}]);
  for(const startDay of [day(-30),day(1)])
    await assert.rejects(pilotWrite(s,{...start,startDay}),conflict);
  assert.deepEqual(await pilotRead(s),blank);
  assert.ok(!(await privateRow(s)));
  const opened=await pilotWrite(s,{...start,baseline:999999,target:1000000,budgetCents:100000000,hoursLimit:720,startDay:day(-29)});
  await rejectChanges(record,[{done:1},{done:'false'},{week:0},{week:5},{week:'1'},{count:-1},{count:1000001},
    {count:1.5},{minutes:-1},{minutes:10081},{week:3,minutes:10081},{week:4,minutes:12961},
    {spendCents:-1},{spendCents:'500'},{spendCents:100000001},{totals:{met:true}},{gameRevision:2}]);
  await rejectChanges(finish,[{decision:'share'},{decision:['stop']},{week:1},{closedDay:day(0)}]);
  assert.deepEqual(await pilotRead(s),opened);
  const first=await pilotWrite(s,{...record,count:1000000,minutes:10080,spendCents:100000000});
  const fourth=await pilotWrite(s,{...record,revision:first.revision,week:4,count:0,minutes:12960,spendCents:0});
  assert.equal(fourth.active.totals.minutes,23040);
  assert.equal(fourth.active.totals.count,1000000);
  assert.equal(fourth.active.totals.spendCents,100000000);
  assert.equal(fourth.active.totals.overBudget,false);
});

test('the UTC schedule covers 7+7+7+9 days and separates missing entries from zero measured results',async()=>{
  const s=await owner('pilot-calendar');
  const game=await play(s);
  const opened=await pilotWrite(s,start);
  assert.equal(opened.active.startDay,day(0));
  assert.equal(opened.active.review.status,'collect');
  assert.equal(opened.active.review.targetGap,null);
  assert.deepEqual((await gameShelf(s,true)).reminder,{label:'Week 1 check-in',dueDay:day(6)});
  assert.equal((await gameShelf(s,false)).reminder,null);
  assert.equal((await gameShelf({...s,projectId:s.sibling},true)).reminder,null);
  assert.equal(opened.active.endDay,day(29));
  assert.deepEqual(opened.active.weeks,[[0,6],[7,13],[14,20],[21,29]].map(([from,to],i)=>({
    week:i+1,startDay:day(from),endDay:day(to),open:i===0,entry:null,
  })));
  await assert.rejects(pilotWrite(s,{...record,week:2}),conflict);
  await assert.rejects(pilotWrite(s,{...finish,decision:'adjust'}),conflict);
  await assert.rejects(pilotWrite(s,{...finish,decision:'adopt'}),conflict);
  assert.deepEqual(await pilotRead(s),opened);
  const zero=await pilotWrite(s,{...record,count:0,spendCents:2001,minutes:121,done:false});
  assert.equal(zero.active.review.status,'limits');
  assert.equal(zero.active.review.targetGap,8);
  assert.deepEqual((await gameShelf(s,true)).reminder,{label:'Week 2 check-in',dueDay:day(13)});
  assert.deepEqual(zero.active.totals,{
    count:0,spendCents:2001,minutes:121,recorded:1,done:0,delta:-4,costPerResultCents:null,
    overBudget:true,overHours:true,met:false,complete:false,
  });
  const correction=await pilotWrite(s,{...record,revision:zero.revision,count:8,spendCents:2000,minutes:120});
  assert.deepEqual(correction.active.totals,{
    count:8,spendCents:2000,minutes:120,recorded:1,done:1,delta:4,costPerResultCents:250,
    overBudget:false,overHours:false,met:true,complete:false,
  });
  assert.equal(correction.active.review.targetGap,0);
  assert.equal(correction.active.review.status,'collect');
  assert.deepEqual(correction.active.weeks[0].entry,{count:8,spendCents:2000,minutes:120,done:true});
  await assert.rejects(pilotWrite(s,{...finish,revision:correction.revision,decision:'adopt'}),conflict);
  assert.deepEqual(await pilotRead(s),correction);
  assert.deepEqual(await getMarket(s),game);
});

test('adoption waits for both day 30 and four records, then saves the measured results without changing the game',async()=>{
  const s=await owner('pilot-adopt');
  const game=await play(s,'realty');
  const plan={...start,idea:'listing-prep'};
  let pilot=await pilotWrite(s,{...plan,startDay:day(-28)});
  for(let week=1;week<=4;week++)pilot=await pilotWrite(s,{...record,revision:pilot.revision,week});
  await assert.rejects(pilotWrite(s,{...finish,revision:pilot.revision,decision:'adopt'}),conflict);
  assert.deepEqual(await pilotRead(s),pilot);
  // A separate business can reach day 30 without waiting for the first pilot.
  const second={...s,projectId:s.sibling};
  const siblingGame=await play(second,'realty');
  let full=await pilotWrite(second,{...plan,startDay:day(-29)});
  assert.equal(full.active.endDay,full.today);
  assert.ok(full.active.weeks.every(w=>w.open));
  for(let week=1;week<=3;week++)full=await pilotWrite(second,{...record,revision:full.revision,week});
  await assert.rejects(pilotWrite(second,{...finish,revision:full.revision,decision:'adopt'}),conflict);
  full=await pilotWrite(second,{...record,revision:full.revision,week:4});
  assert.deepEqual(full.active.totals,{
    count:8,spendCents:2000,minutes:120,recorded:4,done:4,delta:4,costPerResultCents:250,
    overBudget:false,overHours:false,met:true,complete:true,
  });
  const closed=await pilotWrite(second,{...finish,revision:full.revision,decision:'adopt'});
  assert.equal(closed.active,null);
  assert.equal(closed.calendarHref,null);
  assert.ok(closed.csvHref);
  assert.equal(closed.history.length,1);
  assert.equal(closed.history[0].decision,'adopt');
  assert.equal(closed.history[0].closedDay,day(0));
  assert.deepEqual(closed.history[0].totals,full.active.totals);
  assert.deepEqual(await pilotRead(second),closed);
  await assert.rejects(pilotWrite(second,{...record,revision:closed.revision}),conflict);
  await assert.rejects(pilotWrite(second,{...finish,revision:closed.revision}),conflict);
  assert.deepEqual(await pilotRead(s),pilot);
  assert.deepEqual(await getMarket(s),game);
  assert.deepEqual(await getMarket(second),siblingGame);
});

test('racing starts, records and decisions each commit exactly once for a revision',async()=>{
  const scope=await owner('pilot-race');
  const game=await play(scope);
  async function race(a,b){
    const result=await Promise.allSettled([pilotWrite(scope,a),pilotWrite(scope,b)]);
    assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
    assert.equal(result.find(x=>x.status==='rejected').reason.statusCode,409);
    const saved=result.find(x=>x.status==='fulfilled').value;
    assert.equal(saved.revision,a.revision+1);
    assert.deepEqual(await pilotRead(scope),saved);
    return saved;
  }
  await race(start,{...start,idea:'kit-check'});
  const checked=await race(record,{...record,count:11});
  assert.equal(checked.active.totals.recorded,1);
  assert.ok([2,11].includes(checked.active.totals.count));
  const stopped=await race({...finish,revision:2},{...finish,revision:2,decision:'adjust'});
  assert.equal(stopped.history.length,1);
  assert.deepEqual(stopped.history[0].totals,checked.active.totals);
  await assert.rejects(pilotWrite(scope,start),conflict);
  assert.deepEqual(await pilotRead(scope),stopped);
  assert.deepEqual(await getMarket(scope),game);
});

test('stopping without a check-in is allowed and only the most recent twelve decisions are retained',async()=>{
  const s=await owner('pilot-history');
  const game=await play(s);
  let pilot=await pilotRead(s);
  const ids=[];
  for(let i=0;i<13;i++){
    pilot=await pilotWrite(s,{...start,revision:pilot.revision,baseline:0,target:i+1,budgetCents:0,hoursLimit:0});
    ids.push(pilot.active.id);
    pilot=await pilotWrite(s,{...finish,revision:pilot.revision});
  }
  assert.equal(new Set(ids).size,13);
  assert.equal(pilot.revision,26);
  assert.equal(pilot.history.length,12);
  assert.ok(pilot.history.every(c=>c.decision==='stop'&&c.totals.recorded===0));
  assert.deepEqual(pilot.history.map(c=>c.id).sort((a,b)=>a-b),ids.slice(1).sort((a,b)=>a-b));
  assert.deepEqual(await pilotRead(s),pilot);
  assert.deepEqual(await getMarket(s),game);
});

test('full non-overlapping trials compare outcomes without changing the stored observations',async clock=>{
  clock.mock.timers.enable({apis:['Date'],now:Date.parse('2028-02-29T12:00:00Z')});
  const scope=await owner('pilot-comparison');
  await play(scope);
  let view=await pilotRead(scope);
  async function measure(count,minutes,spendCents){
    view=await pilotWrite(scope,{...start,startDay:day(-29),revision:view.revision});
    assert.equal(view.active.review.comparison,null);
    for(let week=1;week<=4;week++){
      view=await pilotWrite(scope,{...record,revision:view.revision,week,count,minutes,spendCents});
    }
    return pilotWrite(scope,{...finish,revision:view.revision,decision:'adjust'});
  }
  view=await measure(0,31,500);
  const previous=view.history[0];
  assert.equal(previous.review.comparison,null);
  clock.mock.timers.tick(30*86400000);
  view=await measure(1,27,400);
  assert.deepEqual(view.history[0].review.comparison,{id:previous.id,startDay:previous.startDay,endDay:previous.endDay,
    countDelta:4,spendDeltaCents:-400,minutesDelta:-16});
  assert.deepEqual(await pilotRead(scope),view);
  assert.doesNotMatch(JSON.stringify((await privateRow(scope)).progress),/countDelta|remainingMinutes|comparison/);
  assert.equal((await gameShelf(scope,true)).reminder,null);
});
