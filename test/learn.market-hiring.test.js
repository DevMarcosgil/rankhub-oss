import test from 'node:test';
import assert from 'node:assert/strict';
import {start,step,quote,marketOverhead} from '../src/learn/market-engine.js';
import {hiringOutlook} from '../src/learn/market-hiring.js';
import {strategyOutlook} from '../src/learn/market-strategy.js';

const firm={name:'Private operator',cash:60000,staff:1,vans:2,stock:10,seo:25};
const order={area:0,ads:300,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'quality',difficulty:'even'};
function game(vertical='services',overrides={},demand=1000){
  return start({seed:4294967295,turns:12,goal:'profit',vertical,difficulty:'even',
    player:{...firm,...overrides},rivals:[{...firm,name:'Private rival',style:'brand'}],
    areas:[{name:'Private district',demand,competition:45,presence:[23,18]}],
    evidence:[{label:'Private evidence',detail:'Private detail'}]});
}
const flat=n=>({low:n,median:n,high:n});

test('hiring outlook validates the exact draft, includes existing hires and never changes the game',()=>{
  const s=game(), before=structuredClone(s);
  const draft={...order,hire:1,vans:1,train:1,token:'Private data'};
  const input=structuredClone(draft);
  const r=hiringOutlook(s,draft);
  assert.equal(r.available,true);
  assert.deepEqual(r.order,quote(s,draft).order);
  assert.deepEqual(r.hireOrder,{...r.order,hire:2});
  assert.deepEqual(s,before);
  assert.deepEqual(draft,input);
  assert.deepEqual(r,hiringOutlook(s,draft));
  assert.doesNotMatch(JSON.stringify(r),/Private/);
  assert.equal(r.monthly[0].profit,-1200);
  assert.equal(r.monthly[0].sales,0);
  assert.equal(r.extraSales.median,50);
  for(const bad of [{hire:-1},{prospect:110,train:1},{ads:60001},{price:99.4},{area:1},{focus:'invalid'}]){
    assert.throws(()=>hiringOutlook(s,{...order,...bad}),{statusCode:400});
  }
});

test('a funded vehicle and steady demand let the new teammate fill ten additional jobs each working month',()=>{
  const r=hiringOutlook(game(),order);
  assert.equal(r.months,6);
  assert.equal(r.trials,11);
  assert.equal(r.monthly.length,6);
  assert.equal(r.upfront,1200);
  assert.equal(r.payroll,3600);
  assert.equal(r.totalCost,19200);
  assert.equal(r.contribution,1065);
  assert.equal(r.breakEvenSales,19);
  assert.deepEqual(r.periodBreakEvenSales,flat(19));
  assert.deepEqual(r.pendingCosts,flat(0));
  assert.deepEqual(r.extraSales,flat(50));
  assert.deepEqual(r.profit,flat(34050));
  assert.deepEqual(r.extraPending,flat(0));
  assert.equal(r.paybackCases,11);
  assert.equal(r.cappedCases,0);
  assert.equal(r.hireDeficits,0);
  assert.deepEqual(r.monthly.map(v=>v.profit),[-1200,7050,7050,7050,7050,7050]);
  const stranded=hiringOutlook(game('services',{vans:0,stock:0}),order);
  assert.deepEqual(stranded.extraSales,flat(0));
  assert.deepEqual(stranded.profit,flat(-19200));
  assert.equal(stranded.paybackCases,0);
});

test('early deficits can coexist with profitable real estate hiring and uncollected fees',()=>{
  const r=hiringOutlook(game('realty',{cash:13000}),order);
  assert.equal(r.contribution,5400);
  assert.equal(r.breakEvenSales,4);
  assert.deepEqual(r.monthly.map(m=>m.sales),[0,0,0,3,3,3]);
  // Cutting all $300 of month-two ads still leaves $300 of unavoidable signing costs unfunded.
  assert.deepEqual(r.monthly.map(m=>m.profit),[-1200,-5100,-5400,12600,12600,12600]);
  assert.deepEqual(r.profit,flat(26100));
  assert.deepEqual(r.extraSales,flat(9));
  assert.deepEqual(r.extraPending,flat(36000));
  assert.equal(r.lowestCash,-300);
  assert.equal(r.hireDeficits,11);
  assert.equal(r.baseDeficits,0);
  assert.equal(r.monthly[1].deficits,11);
  assert.equal(r.paybackCases,11);
  assert.equal(r.cappedCases,11);
  assert.deepEqual(r.pendingCosts,flat(3600));
  assert.deepEqual(r.periodBreakEvenSales,flat(5));
});

test('realty follow-up ads leave enough for signings in both the hiring and entered strategy paths',async()=>{
  for(const [cash,hire] of [[6900,0],[13500,1]]){
    const s=game('realty',{cash});
    const h=hiringOutlook(s,order);
    const draft=hire?h.hireOrder:h.order;
    const first=step(s,draft);
    const second=step(first,{...order,ads:200});
    assert.equal(first.players[0].cash,hire?8800:3400);
    assert.equal(second.players[0].last.bookings,hire?5:2);
    assert.equal(second.players[0].cash,0);
    assert.equal(step(first,order).players[0].cash,-100);
    const {plans:[entered]}=await strategyOutlook(s,draft,{months:6});
    assert.equal(entered.lowestCash,0);
    assert.equal(entered.deficits,0);
    assert.equal(hire?h.hireDeficits:h.baseDeficits,entered.deficits);
    assert.equal(h.cappedCases,h.trials);
    if(hire){
      assert.equal(h.lowestCash,entered.lowestCash);
      assert.deepEqual(h.monthly.map(m=>m.cash),entered.monthly.map(m=>m.cash));
    }
  }
});

test('realty period break-even includes fees paid to sign files that will close after the campaign',()=>{
  const draft={...order,price:90};
  let state=game('realty');
  for(let i=0;i<8;i++)state=step(state,draft);
  const h=hiringOutlook(state,draft);
  assert.equal(h.months,4);
  assert.equal(h.totalCost,12000);
  assert.equal(h.contribution,4800);
  assert.equal(h.breakEvenSales,3);
  assert.deepEqual(h.extraSales,flat(3));
  assert.deepEqual(h.extraPending,flat(32400));
  assert.deepEqual(h.pendingCosts,flat(6*600));
  assert.deepEqual(h.periodBreakEvenSales,flat(4));
  assert.equal(h.paybackCases,0);
  assert.deepEqual(h.profit,flat(3*4800-12000-6*600));
});

test('the hire can use fees that clear now while future fees stay unavailable',()=>{
  const opened=game('realty',{cash:7200});
  const one=step(opened,order);
  const two=step(one,order);
  assert.equal(two.players[0].cash,200);
  const outlook=hiringOutlook(two,order);
  assert.equal(outlook.available,true);
  assert.equal(outlook.monthly[0].cash,7500);
  const lower=step(game('realty',{cash:4200}),order);
  assert.equal(lower.players[0].pendingCash,12000);
  assert.equal(hiringOutlook(lower,order).available,false);
});

test('check team limit, available funds and remaining time including settlement before projecting',()=>{
  for(const [s,draft,text] of [
    [game('services',{cash:1499}),order,/cash|up front/i],
    [game('services',{staff:99}),{...order,hire:1},/100/],
    [{...game(),month:11},order,/month/i],
    [{...game(),month:12},order,/finished|complete/i],
    [{...game('realty'),month:9},order,/clos|fee/i],
  ]){
    const result=hiringOutlook(s,draft);
    assert.equal(result.available,false);
    assert.match(result.reason,text);
  }
  const short=hiringOutlook({...game(),month:10},order);
  assert.equal(short.totalCost,4800);
  assert.deepEqual(short.monthly.map(m=>m.month),[11,12]);
  const realty=hiringOutlook({...game('realty'),month:8},order);
  assert.equal(realty.months,4);
  assert.deepEqual(realty.extraSales,flat(3));
  assert.equal(hiringOutlook(game('services',{cash:1500}),order).available,true);
});

test('matched paths carry prior history, cap follow-up kit and ad purchases and measure differences before medians',()=>{
  const opening=game('services',{cash:18000,stock:12},62);
  const s=step(opening,{...order,price:85});
  const draft={...order,ads:10500,seo:11,prospect:19,train:1,price:115,difficulty:'tough'};
  const r=hiringOutlook(s,draft);
  const paths=[];
  for(let i=1;i<=11;i++){
    const seed=(s.setup.seed+Math.imul(i,0xbb67ae85))>>>0;
    const trial={...s,setup:{...s.setup,seed}};
    let capped=false;
    const arms=[0,1].map(extra=>{
      const run=[];
      let current=trial;
      for(let j=0;j<6;j++){
        const p=current.players[0];
        const plan={...draft,hire:extra};
        if(j){
          const hours=p.staff*120-plan.prospect-plan.seo;
          const need=Math.max(0,Math.min(p.vans*10,Math.floor(hours/12))-p.stock);
          const free=Math.max(0,p.cash-marketOverhead(p.staff,p.vans));
          const stock=Math.min(need,Math.floor(free/85));
          const ads=Math.min(plan.ads,free-stock*85);
          capped ||= stock<need || ads<plan.ads;
          Object.assign(plan,{stock,ads,hire:0,train:0});
        }
        current=step(current,plan);
        run.push(current.players[0]);
      }
      return run;
    });
    paths.push({base:arms[0],hire:arms[1],capped});
  }
  const stats=read=>{
    const values=paths.map(read).sort((a,b)=>a-b);
    return {low:values[0],median:values[5],high:values[10]};
  };
  const delta=({hire,base})=>hire[5].profit-base[5].profit;
  assert.deepEqual(r.profit,stats(delta));
  assert.ok(r.profit.low<r.profit.high);
  assert.deepEqual(r.extraSales,stats(({hire,base})=>hire[5].sales-base[5].sales));
  assert.equal(r.lowestCash,Math.min(...paths.flatMap(v=>v.hire.map(p=>p.cash))));
  assert.equal(r.paybackCases,paths.filter(v=>delta(v)>=0).length);
  assert.equal(r.cappedCases,paths.filter(v=>v.capped).length);
  assert.ok(r.cappedCases>0);
  for(const [i,m] of r.monthly.entries()){
    assert.equal(m.month,i+2);
    assert.equal(m.profit,stats(({hire,base})=>hire[i].last.profit-base[i].last.profit).median);
    assert.equal(m.cumulative,stats(({hire,base})=>hire[i].profit-base[i].profit).median);
    assert.equal(m.cash,stats(({hire})=>hire[i].cash).median);
    assert.equal(m.deficits,paths.filter(v=>v.hire[i].cash<0).length);
  }
});
