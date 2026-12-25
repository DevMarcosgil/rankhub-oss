import { test } from 'node:test';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import { learnLinks, learnSearch, resolveLearnLinks } from '../src/ros/learn-links.js';

const empty={learnHref:null,marketHref:null};
const grow='/ros/grow/learn?project=7',today='/ros/learn?project=7';
const market=grow+'&tab=market';
const request=(role='owner')=>({
  auth:{kind:'session',workspace:{id:5},user:{id:12,role}},
  apps:new Set(['seo','field']),
  packScope:{projectId:7,workspaceId:5,userId:12,canManageTeam:true},
  canOpenRelated:()=>true,ros:{access:{grow:'full',today:'full'}},
});
function enabled(t) {
  const before=config.rosFullSuite.enabled;
  config.rosFullSuite.enabled=true;
  t.after(()=>{config.rosFullSuite.enabled=before;});
}
test('owner training and campaign shortcuts stay in the selected business',async t=>{
  enabled(t);
  const req=request();
  assert.deepEqual(learnLinks(req,7),{learnHref:grow,marketHref:market});
  req.routeOptions={url:'/ros/today'};
  assert.deepEqual(learnLinks(req,7),{learnHref:today,marketHref:market});
  assert.deepEqual(learnLinks(req,8),empty);
  assert.deepEqual(learnLinks({...req,packScope:{...req.packScope,workspaceId:19}},7),empty);
  const classic={auth:req.auth,apps:req.apps};
  assert.deepEqual(await resolveLearnLinks(classic,7),{learnHref:grow,marketHref:market});
  assert.deepEqual(await resolveLearnLinks(request('member'),7),{learnHref:today,marketHref:null});
});
test('entitlements, personal sessions and seat access decide visibility separately',t=>{
  enabled(t);
  const req=request();
  for(const flag of ['support','internal','impersonator'])assert.deepEqual(learnLinks({...req,auth:{...req.auth,[flag]:true}},7),empty);
  for(const id of [null,undefined,0,-1,'7&tab=market',NaN,1.5]) assert.deepEqual(learnLinks(req,id),empty);
  assert.deepEqual(learnLinks({},7),empty);
  assert.deepEqual(learnLinks({...req,apps:new Set(['field'])},7),{learnHref:today,marketHref:null});
  assert.deepEqual(learnLinks({...req,canOpenRelated:()=>false},7),empty);
  assert.equal(learnLinks({...req,packScope:{...req.packScope,canManageTeam:false}},7).marketHref,null);
  for(const role of ['admin','member','viewer']){
    const member=request(role);
    assert.deepEqual(learnLinks(member,7),{learnHref:today,marketHref:null});
    member.ros.access.today='hidden';
    member.ros.access.grow='view';
    assert.deepEqual(learnLinks(member,7),{learnHref:grow,marketHref:null});
    member.ros.access.grow='hidden';
    assert.deepEqual(learnLinks(member,7),empty);
  }
  config.rosFullSuite.enabled=false;
  assert.deepEqual(learnLinks(req,7),empty);
});
test('search matches public descriptions only within visible routes',()=>{
  const all={learnHref:grow,marketHref:market};
  assert.deepEqual(learnSearch(all,''),all);
  assert.deepEqual(learnSearch(all,'play & LEARN'),{learnHref:grow,marketHref:null});
  assert.deepEqual(learnSearch(all,'market campaign'),{learnHref:null,marketHref:market});
  assert.deepEqual(learnSearch({learnHref:grow,marketHref:null},'market campaign'),empty);
  assert.deepEqual(learnSearch(all,'water heater invoice'),empty);
});
