import test from 'node:test';
import assert from 'node:assert/strict';
import {quote, start, step} from '../src/learn/market-engine.js';
import {strategyOutlook} from '../src/learn/market-strategy.js';

const order={area:0,ads:300,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'quality',difficulty:'tough'};
const flat=n=>({low:n,median:n,high:n});
function campaign(vertical='services',player={},demand=1000){
  const firm={name:'Private firm',staff:1,stock:3,vans:1,cash:60000,seo:18};
  return start({seed:0xffffffff,turns:12,vertical,goal:'reach',difficulty:'even',player:{...firm,...player},
    rivals:[{...firm,name:'Private rival',style:'expansion'}],
    areas:[{name:'Private district',lat:31.56789,lng:-100.56789,demand,competition:42,presence:[18,15]}],
    evidence:[{label:'Private source',detail:'Private note'}]});
}

test('strategy outlook is repeatable, isolates the campaign and strips source material and extra draft fields',async()=>{
  const state=campaign(),draft={...order,stock:3,vans:1,train:1,hire:1,name:'Private draft'};
  const before=structuredClone({state,draft});
  const r=await strategyOutlook(state,draft);
  assert.deepEqual({state,draft},before);
  assert.deepEqual(r,await strategyOutlook(state,draft));
  assert.doesNotMatch(JSON.stringify(r),/Private|31\.56789|100\.56789|evidence|players|setup/);
  assert.deepEqual([r.trials,r.month,r.turns,r.months,r.requestedMonths,r.reserve,r.goal,r.vertical],
    [15,1,12,3,3,0,'reach','services']);
  assert.deepEqual(r.plans.map(p=>p.id),['entered','protect','reputation','expand']);
  assert.deepEqual(r.plans[0].order,quote(state,draft).order);
  assert.deepEqual(r.plans[0].profitDelta,flat(0));
  assert.deepEqual(r.plans[0].salesDelta,flat(0));
  assert.equal(r.plans[0].ahead,0);
  assert.deepEqual(r.plans[0].staff,flat(2));
  const [,protect,brand,expand]=r.plans;
  assert.equal(protect.order.ads,0);
  assert.equal(brand.order.focus,'quality');
  assert.ok(brand.order.train>0&&brand.order.seo>0);
  assert.ok(expand.order.ads>0&&expand.order.stock>0);
  assert.ok(expand.staff.median>1);
  for(const p of r.plans){
    const q=quote(state,p.order);
    assert.deepEqual([p.upfront,p.fixed,p.capacity],[q.upfront,q.fixed,q.capacity]);
    assert.equal(p.order.difficulty,draft.difficulty);
    assert.equal(p.goalHits,p.goals.reach);
    assert.equal(p.monthly.at(-1).cumulative,p.profit.median);
    assert.deepEqual(p.monthly.map(m=>m.month),[1,2,3]);
  }
});

test('the last month matches paired engine outcomes, including earlier history, goals and differences before medians',async()=>{
  let state=campaign('services',{},48);
  for(let m=0;m<11;m++)state=step(state,order);
  const r=await strategyOutlook(state,{...order,price:118},{months:12,goal:'profit'});
  assert.deepEqual([r.month,r.months,r.requestedMonths,r.goal],[12,1,12,'profit']);
  const cases=Array.from({length:15},(_,i)=>{
    const seed=(state.setup.seed+Math.imul(i+1,0x3c6ef373))>>>0;
    return r.plans.map(p=>step({...state,setup:{...state.setup,seed}},p.order));
  });
  const range=read=>{
    const values=cases.map(read).sort((a,b)=>a-b);
    return {low:values[0],median:values[7],high:values[14]};
  };
  for(const [i,p] of r.plans.entries()){
    const delta=(row,key)=>row[i].players[0].last[key]-row[0].players[0].last[key];
    assert.deepEqual(p.profit,range(row=>row[i].players[0].last.profit));
    assert.deepEqual(p.profitDelta,range(row=>delta(row,'profit')));
    assert.deepEqual(p.salesDelta,range(row=>delta(row,'sales')));
    assert.equal(p.ahead,cases.filter(row=>delta(row,'profit')>0).length);
    assert.equal(p.lowestCash,range(row=>row[i].players[0].cash).low);
    assert.equal(p.goalHits,p.goals.profit);
    for(const [id,n] of Object.entries(p.goals)){
      assert.equal(n,cases.filter(row=>row[i].goals.find(goal=>goal.id===id).met).length);
    }
    assert.equal(p.order.hire,0);
  }
  await assert.rejects(strategyOutlook(cases[0][0],order),{statusCode:400});
});

test('realty files close after two months, including fees already pending before the forecast',async()=>{
  const state=campaign('realty');
  const r=await strategyOutlook(state,order,{months:6,goal:'resilience'});
  const [draft,,,expand]=r.plans;
  assert.deepEqual(draft.monthly.map(m=>m.sales),[0,0,2,2,2,2]);
  assert.deepEqual(draft.sales,flat(8));
  assert.deepEqual(draft.pending,flat(24000));
  assert.deepEqual(draft.profit,flat(27000));
  assert.equal(draft.lowestCash,53000);
  assert.equal(draft.goalHits,draft.goals.resilience);
  assert.ok(expand.staff.median>1);
  for(const p of r.plans){
    assert.equal(p.order.vans+p.order.stock,0);
    assert.doesNotMatch(p.description,/vehicles|kits/);
    assert.equal(p.monthly[1].cumulative,p.monthly[1].cash-state.players[0].cash);
  }
  const two=step(step(campaign('realty',{cash:7200}),order),order);
  assert.equal(two.players[0].cash,200);
  const next=await strategyOutlook(two,{...order,ads:9000},{reserve:6000});
  assert.equal(next.plans[0].monthly[0].sales,2);
  assert.equal(next.plans[0].upfront,9000);
  assert.equal(next.plans[0].belowReserve,15);
  assert.ok(next.plans.slice(1).every(p=>p.upfront<=12000+200-6000-p.fixed-600*p.capacity));
});

test('reserve trims discretionary spending and the recommendation puts avoiding deficits first',async()=>{
  const s=campaign('services',{cash:6500,vans:0,stock:0},1);
  const r=await strategyOutlook(s,{...order,ads:6500},{reserve:2500});
  assert.equal(r.plans[0].upfront,6500);
  assert.equal(r.plans[0].deficits,15);
  for(const p of r.plans.slice(1))assert.ok(p.upfront+p.fixed<=4000);
  const recommended=r.plans.find(p=>p.id===r.recommendation.id);
  assert.equal(recommended.label,r.recommendation.label);
  assert.equal(recommended.deficits,0);
  assert.match(r.recommendation.rationale,/15/);
  const dry=await strategyOutlook(campaign('services',{cash:0,staff:100,vans:100,stock:5000}),{...order,ads:0},
    {reserve:1000000,months:12});
  for(const p of dry.plans){
    assert.equal(p.upfront,0);
    assert.equal(p.belowReserve,15);
    assert.equal(p.deficits,15);
    assert.equal(p.monthly.length,12);
    assert.equal(p.monthly[0].belowReserve,15);
  }
  assert.equal(dry.plans[3].cappedCases,15);
});

test('expansion equips a crew before hiring and respects the realty closing horizon',async()=>{
  const s=campaign('services',{vans:0,stock:0});
  const expanded=(await strategyOutlook(s,order,{months:6})).plans[3];
  assert.equal(expanded.order.vans,1);
  assert.ok(expanded.order.stock>0);
  assert.equal(expanded.order.hire,0);
  assert.ok(expanded.staff.median>1);
  const realty=step(campaign('realty'),order);
  assert.ok(realty.players[0].last.missed>0);
  assert.equal((await strategyOutlook(realty,order)).plans[3].order.hire,0);
  assert.equal((await strategyOutlook(realty,order,{months:6})).plans[3].order.hire,1);
});

test('reject invalid settings and unplayable drafts before running trials',async()=>{
  const s=campaign();
  for(const options of [null,[],0,{months:4},{months:'3'},{reserve:0.5},{reserve:-1},{reserve:1000001},
    {goal:'sales'},{goal:null},{reserve:null},{months:null},{trials:500}]){
    await assert.rejects(strategyOutlook(s,order,options),{statusCode:400});
  }
  for(const change of [{area:1},{train:2},{ads:60001},{focus:'invalid'},{seo:110}]){
    await assert.rejects(strategyOutlook(s,{...order,...change}),{statusCode:400});
  }
});

test('when every plan risks missing payroll, prefer a smaller funding gap before profit and yield during trials',async()=>{
  let yielded=false;
  setImmediate(()=>{yielded=true;});
  const r=await strategyOutlook(campaign('realty',{cash:4000}),{...order,prospect:0,ads:0,seo:0},{months:3,goal:'profit'});
  assert.ok(yielded);
  assert.equal(r.plans.every(p=>p.deficits===15),true);
  const winner=r.plans.find(p=>p.id===r.recommendation.id);
  assert.equal(winner.lowestCash,Math.max(...r.plans.map(p=>p.lowestCash)));
  assert.ok(winner.lowestCash>r.plans[0].lowestCash);
  assert.match(r.recommendation.rationale,/funding gap/);
});
