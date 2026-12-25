// Home pins may expose counts, never private records or instructions to write.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {ensureTestDb,resetTables} from './helpers.js';
import {widgetIdeas} from '../src/ros/widget-ideas.js';

await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner}=await import('../src/auth.js');
const {setWorkspaceApps,APP_KEYS}=await import('../src/entitlements.js');
const {widgetSnapshots}=await import('../src/ros/widget-snapshots.js');
const pay=await import('../src/crm/payments.js');
const {localToday}=await import('../src/ros/ros-boardroom-metrics.js');

let scope,other,sibling;
async function project(workspaceId){
  return (await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Private company','example.org')",[workspaceId])).insertId;
}
async function owner(email){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email,password:'longenough1!',workspaceName:'My private account'});
  await setWorkspaceApps(workspaceId,APP_KEYS);
  return {workspaceId,userId,projectId:await project(workspaceId),role:'owner',canMoney:true,canManageTeam:true,
    timezone:'America/New_York',apps:new Set(APP_KEYS)};
}
const home=['next-visit','missed-calls','invoice-review','local-reach','estimates'];
const month=new Date().toISOString().slice(0,7);
before(async()=>{
  await resetTables();
  scope=await owner('widgets-owner@example.org');
  other=await owner('widgets-other@example.org');
  sibling=await project(scope.workspaceId);
  const {workspaceId:wid,projectId:pid}=scope;
  const contact=(await q("INSERT INTO crm_contacts(workspace_id,project_id,name) VALUES (?,?,'Private client')",[wid,pid])).insertId;
  const disposition=(await q("INSERT INTO crm_call_dispositions(workspace_id,project_id,label) VALUES (?,?,'Missed call')",[wid,pid])).insertId;
  await q("INSERT INTO crm_call_logs(workspace_id,project_id,contact_id,direction,note,disposition_id) VALUES (?,?,?,'inbound','Private note',?)",[wid,pid,contact,disposition]);
  await q("INSERT INTO field_calendar_events(workspace_id,project_id,type,title,start_at,end_at) VALUES (?,?,'other','Private appointment',DATE_ADD(UTC_TIMESTAMP(),INTERVAL 1 DAY),DATE_ADD(UTC_TIMESTAMP(),INTERVAL 25 HOUR))",[wid,pid]);
  await pay.createDocument(scope,{kind:'estimate',contact_id:contact,title:'Private estimate'});
  const invoice=await pay.createDocument(scope,{kind:'invoice',contact_id:contact,title:'Private invoice',due_date:'2020-01-01'});
  await pay.addLine(scope,{document_id:invoice.id,description:'Private line',quantity:'1',unit_price:'950.00'});
  await pay.finalize(scope,{document_id:invoice.id});
  await pay.createDocument(scope,{kind:'invoice',contact_id:contact,title:'Private draft',due_date:'2020-01-01'});
  const cells=[{lat:38,lon:-85,position:1,top:[]},{lat:38.1,lon:-85.1,position:8,top:[]}];
  await q("INSERT INTO map_rank_runs(project_id,keyword,grid,cost,run_at) VALUES (?,'Private service',?,0,?)",[pid,JSON.stringify({cells}),month+'-01 00:00:00']);
  await q("INSERT INTO books_mileage(workspace_id,project_id,trip_on,business,miles_tenths) VALUES (?,?,?,1,103),(?,?,?,0,999)",[wid,pid,localToday(),wid,pid,localToday()]);
});
after(closePool);

test('default pins use the project calendar, call log, finalized balance, saved grid and drafts',async()=>{
  const cards=await widgetSnapshots(scope,home);
  assert.deepEqual(Object.keys(cards).sort(),[...home].sort());
  assert.match(cards['next-visit'].value,/\d+:\d\d/);
  assert.equal(cards['missed-calls'].value,'1 missed');
  assert.equal(cards['invoice-review'].value,'1 overdue');
  assert.equal(cards.estimates.value,'1 draft');
  assert.equal(cards['local-reach'].value,'50% top three');
  assert.doesNotMatch(JSON.stringify(cards),/private|950\.00|38\.1|example\.org/i);
  for(const active of [other,{...scope,projectId:sibling}]){
    const empty=await widgetSnapshots(active,home);
    assert.equal(empty['next-visit'].value,'No upcoming visits');
    assert.equal(empty['missed-calls'].value,'0 missed');
    assert.equal(empty['invoice-review'].value,'0 open');
    assert.equal(empty.estimates.value,'0 drafts');
    assert.equal(empty['local-reach'].value,'No samples');
  }
});

test('an evening visit comes before the following all-day event even when UTC order differs',async()=>{
  const projectId=await project(scope.workspaceId);
  const day=offset=>new Date(Date.parse(localToday()+'T00:00:00Z')+offset*86400000).toISOString().slice(0,10);
  const tomorrow=day(1), nextDay=day(2);
  const params=[scope.workspaceId,projectId];
  await q(`INSERT INTO field_calendar_events(workspace_id,project_id,type,title,all_day,start_at,end_at) VALUES
    (?,?,'other','Private all-day event',1,?,?),(?,?,'other','Private evening visit',0,?,?)`,
    [...params,nextDay,day(3),...params,nextDay+' 01:00:00',nextDay+' 02:00:00']);
  const cards=await widgetSnapshots({...scope,projectId},['next-visit']);
  assert.match(cards['next-visit'].value,/^2[01]:00$/);
  assert.ok(cards['next-visit'].detail.startsWith(tomorrow));
});

test('invalid membership, nonowners, paid-data restrictions and unrecognized widgets cannot disclose counts',async()=>{
  for(const invalid of [null,{...scope,role:'member'},{...scope,userId:other.userId},{...scope,projectId:other.projectId},
    {...scope,apps:new Set()}])assert.deepEqual(await widgetSnapshots(invalid,home),{});
  assert.deepEqual(await widgetSnapshots({...scope,canMoney:false},['next-hire','invoice-review','business-miles','stock-gaps','estimates']),{});
  assert.deepEqual(await widgetSnapshots({...scope,seat:{role:{jobScope:'assigned'}}},home),{});
  assert.deepEqual(await widgetSnapshots({...scope,seat:{role:{costData:false},access:{money:'full'}}},['invoice-review']),{});
  assert.deepEqual(await widgetSnapshots({...scope,viaApiKey:true},['stock-gaps','crew-hours']),{});
  assert.deepEqual(await widgetSnapshots(scope,['unknown','market-turn','__proto__','constructor','listing-turnover']),{});
  assert.deepEqual(await widgetSnapshots(scope,Array(9).fill('next-visit')),{});
});

test('all supported business pins show compact first-party values or setup instructions without seeding a pipeline',async()=>{
  const active=widgetIdeas.filter(w=>w.group!=='games'&&w.id!=='listing-turnover').map(w=>w.id);
  const pipelineCount=async()=>Number((await one('SELECT COUNT(*) n FROM crm_pipelines WHERE workspace_id=? AND project_id=?',[scope.workspaceId,scope.projectId])).n);
  const before=await pipelineCount();
  for(let i=0;i<active.length;i+=8){
    const ids=active.slice(i,i+8);
    const cards=await widgetSnapshots(scope,ids);
    for(const id of ids){
      const card=cards[id];
      assert.ok(card,id);
      assert.deepEqual(Object.keys(card).sort(),['detail','value']);
      assert.ok(card.value.length&&card.detail.length,id);
      assert.doesNotMatch(JSON.stringify(card),/private|undefined|\bNaN\b|example\.org/i,id);
    }
    if(cards['business-miles'])assert.equal(cards['business-miles'].value,'10.3 mi');
  }
  assert.equal(await pipelineCount(),before);
});
