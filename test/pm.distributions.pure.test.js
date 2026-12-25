import {test} from 'node:test';
import assert from 'node:assert/strict';
import {distributionPlan,applyEvents,allocationCsv} from '../src/pm/distributions-model.js';
const statement={period_start:'2026-01-01',period_end:'2026-01-31',opening_balance_cents:0,rent_collected_cents:100001,
  expenses_cents:10000,other_income_cents:0,management_fee_cents:1234,reserve_hold_cents:10000,owner_draw_cents:5000,property_name:'=123+4'};
const holders=[{id:2,bp:5000,name:'Early'},{id:1,bp:5000,name:'=SUM(A2)'}];
const terms={bp:500,minimum:6000,placement:4000};
test('contract replaces the worksheet fee, applies a minimum plus one leasing fee and allocates every cent',()=>{
  const p=distributionPlan(statement,holders,terms,[34]);
  assert.deepEqual([p.management,p.leasing,p.available],[6000,4000,70001]);
  assert.equal(p.owners.find(o=>o.id===1).share,35001);
  assert.equal(p.owners.find(o=>o.id===2).share,35000);
  const plan={...p,owners:p.owners.map(o=>({...o,paid:2500}))};
  const result=applyEvents(plan,[{id:1,kind:'contribution',owner:2,amount:1000},{id:2,kind:'draw',owner:1,amount:2000}]);
  assert.equal(result.remaining,63001);
  assert.equal(result.afterFees,74001);
  assert.equal(result.owners.find(o=>o.id===2).remaining,32500);
  assert.equal(result.owners.find(o=>o.id===1).remaining,30501);
  assert.match(allocationCsv(statement,result),/'=SUM\(A2\)/);
  assert.doesNotMatch(allocationCsv(statement,result,1),/Early/);
});
test('invalid fractions, mid-period ownership changes and reserve shortfalls block approval',()=>{
  assert.ok(distributionPlan(statement,[holders[0]],terms,[]).block);
  assert.ok(distributionPlan(statement,[holders[0],{...holders[1],start:'2026-01-03'}],terms,[]).block);
  assert.ok(distributionPlan({...statement,reserve_hold_cents:120000},holders,terms,[]).block);
});
test('split uses exact largest remainders across several owners and varied balances',()=>{
  for(const available of [1,2,3,7,12343,999991,10000000000001]){
    const p=distributionPlan({...statement,rent_collected_cents:available+20000,management_fee_cents:0,owner_draw_cents:0},
      [{id:3,bp:3333},{id:2,bp:3333},{id:1,bp:3334}],null,[]);
    assert.equal(p.owners.reduce((sum,r)=>sum+r.share,0),available);
    for(const o of p.owners) assert.ok(Math.abs(o.share-available*o.bp/10000)<1);
  }
});
test('split attribution conserves signed cents and rejects conflicting identity, mixed accounts and ambiguous amounts',async()=>{
  const {resolveSplit}=await import('../src/pm/distributions-split.js');
  const row=(id,amount,contact)=>({id,amount,contact,type:'equity'});
  const lines=[row(1,2345,50),row(2,1000,50),row(3,6656,51)];
  const payments=[row(4,3345,50),row(5,6656,51)];
  const result=resolveSplit(10001,lines,payments);
  assert.deepEqual(result.get(4).map(l=>l.id),[1,2]);
  assert.deepEqual(result.get(5).map(l=>l.id),[3]);
  assert.equal(resolveSplit(10000,lines,payments),null);
  assert.equal(resolveSplit(10001,lines,[row(4,3344,50),row(5,6657,51)]),null);
  assert.equal(resolveSplit(10001,lines,[row(4,3345,51),row(5,6656,50)]),null);
  assert.equal(resolveSplit(10001,[{...lines[0],type:'expense'},...lines.slice(1)],payments),null);
  assert.equal(resolveSplit(10001,[row(1,-1000,50),row(2,4345,50),lines[2]],payments),null);
  assert.equal(resolveSplit(10001,[row(1,3345.1,50),row(2,6655.9,51)],payments),null);
  assert.equal(resolveSplit(10001,lines,[payments[0],{...payments[1],id:4}]),null);
  assert.equal(resolveSplit(-100,[row(1,-50),row(2,-50)],[row(4,-50,50),row(5,-50,51)]),null);
  assert.equal(resolveSplit(-100,[row(1,-50,50),row(2,-50)],[row(4,-50,50),row(5,-50,51)]).get(5)[0].id,2);
});
