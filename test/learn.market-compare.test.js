import { identity as tr } from '../src/i18n.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ejs from 'ejs';
import { start, quote, step } from '../src/learn/market-engine.js';
import { compare } from '../src/learn/market-compare.js';

const firm={name:'Private operator',cash:12000,staff:1,vans:1,stock:8,seo:25};
const order={area:0,ads:300,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'quality',difficulty:'tough'};
const zero={...order,ads:0};
function game(vertical='services',player=firm){
  return start({vertical,seed:0xffffffff,turns:12,goal:'profit',difficulty:'even',player,
    rivals:[{...firm,name:'Private rival',style:'balanced',staff:2}],
    areas:[30,16,47].map((demand,i)=>({name:'Private area '+i,demand,competition:i*25,presence:[22,9]})),
    evidence:[{label:'Source',detail:'Private note'}]});
}
const template=readFileSync(new URL('../views/ros/market-compare.ejs',import.meta.url),'utf8');

test('a comparison validates the draft first, leaves no changes and returns only simulation outputs',()=>{
  const s=game(), before=structuredClone(s);
  const draft={...order,token:'Private key',extra:'<img src=x>'};
  const report=compare(s,draft);
  assert.deepEqual(compare(s,draft),report);
  assert.deepEqual(s,before);
  assert.deepEqual(draft,{...order,token:'Private key',extra:'<img src=x>'});
  assert.equal(report.month,1);
  assert.equal(report.trials,31);
  assert.deepEqual(report.plans.map(p=>p.id),['entered','lean','expand']);
  assert.deepEqual(report.plans[0].order,order);
  assert.doesNotMatch(JSON.stringify(report),/Private|<img/);
  assert.throws(()=>compare(s,{...order,ads:12001}),{statusCode:400});
  assert.throws(()=>compare(s,{...order,prospect:117}),{statusCode:400});
  assert.throws(()=>compare({...s,month:12},draft),{statusCode:400});
});

test('each column reconciles to 31 paired alternate months including wrapped seed values',()=>{
  const s=step(game(),{...order,hire:1,stock:2});
  const r=compare(s,{...order,price:105,area:2,stock:4});
  const seeds=Array.from({length:31},(_,i)=>(s.setup.seed+Math.imul(i+1,0x6a09e667))>>>0);
  assert.equal(new Set([...seeds,s.setup.seed]).size,32);
  const rows=r.plans.map(p=>seeds.map(seed=>step({...s,setup:{...s.setup,seed}},p.order).players[0]));
  for(const [i,plan] of r.plans.entries()){
    const q=quote(s,plan.order);
    assert.equal(plan.capacity,q.capacity);
    assert.equal(plan.upfront,q.upfront);
    assert.equal(plan.order.price,105);
    assert.equal(plan.order.area,2);
    assert.equal(plan.order.difficulty,'tough');
    for(const field of ['profit','cash','leads','bookings','missed','subcontracted']){
      const values=rows[i].map(p=>field==='cash'?p.cash:p.last[field]).sort((a,b)=>a-b);
      assert.deepEqual(plan[field],{low:values[0],median:values[15],high:values[30]});
    }
    assert.equal(plan.deficits,rows[i].filter(p=>p.cash<0).length);
    assert.equal(plan.ahead,rows[i].filter((p,j)=>p.last.profit>rows[0][j].last.profit).length);
  }
  assert.ok(r.plans[1].upfront<r.plans[0].upfront);
  assert.equal(r.plans[2].order.vans,1);
  assert.ok(r.plans[2].capacity>r.plans[1].capacity);
});

test('real estate preserves prior settlement rates and isolates new fees from current profit',()=>{
  const a=step(game('realty'),{...order,price:90});
  const b=step(a,zero);
  const report=compare(b,{...order,price:120});
  assert.equal(report.month,3);
  assert.equal(report.incoming,a.players[0].pendingCash);
  assert.equal(report.settlementMonth,5);
  for(const p of report.plans){
    assert.equal(p.order.stock+p.order.vans,0);
    assert.equal(p.newFees.median,7200*p.bookings.median);
    assert.equal(p.profit.median,report.incoming-p.fixed-p.upfront-600*p.bookings.median);
    assert.equal(p.pending.median,b.players[0].pendingCash-report.incoming+p.newFees.median);
  }
  assert.throws(()=>compare(b,{...order,stock:1}),{statusCode:400});
});

test('all draft alternatives fit limits with no cash, full inventory, extreme hours and no final-month hiring',()=>{
  for(const vertical of ['services','realty']){
    for(const company of [{...firm,cash:0,vans:0,stock:0},{...firm,staff:100,stock:5000,vans:100,cash:10000000}]){
      const s=game(vertical,company);
      const draft={...zero,prospect:120*company.staff,seo:0};
      const r=compare(s,draft);
      assert.equal(new Set(r.plans.map(p=>JSON.stringify(p.order))).size,3);
      for(const p of r.plans){
        const estimate=quote(s,p.order);
        assert.ok(estimate.upfront<=estimate.cashAvailable);
        if(company.cash===0&&vertical==='realty')assert.equal(p.deficits,31);
      }
    }
    const s=step(game(vertical),{...order,prospect:116});
    assert.ok(s.players[0].last.missed>0);
    const report=compare({...s,month:11},zero);
    assert.equal(report.plans[2].order.hire,0);
    if(vertical==='realty')assert.ok(report.settlementMonth>report.turns);
  }
});

test('expansion reserves enough cash to use a new van and avoids duplicating an entered preset',()=>{
  const tight=game('services',{...firm,cash:4980,vans:0,stock:0});
  assert.equal(compare(tight,zero).plans[2].order.vans,0);
  const funded=game('services',{...firm,cash:6000,vans:0,stock:0});
  const plan=compare(funded,zero).plans[2];
  assert.equal(plan.order.vans,1);
  assert.ok(plan.order.stock>0);
  assert.ok(plan.fixed+plan.upfront<=funded.players[0].cash);
  const lean={...zero,focus:'local'};
  const same=compare(tight,lean);
  assert.deepEqual(same.plans[0].order,lean);
  assert.notDeepEqual(same.plans[1].order,lean);
});

test('rendered comparisons carry only canonical editable orders and distinguish the timing of each industry',()=>{
  for(const vertical of ['realty','services']){
    const r=compare(game(vertical),order);
    const html=ejs.render(template,{tr,comparison:r});
    assert.match(html,/id="market-comparison"/);
    assert.match(html,/31/);
    assert.doesNotMatch(html,/Private|onclick=|type="submit"|<script/);
    const drafts=Array.from(html.matchAll(/data-plan-order="([^"]+)"/g),m=>JSON.parse(m[1].replaceAll('&#34;','"')));
    assert.deepEqual(drafts,r.plans.map(p=>p.order));
    assert.equal((html.match(/type="button"/g)||[]).length,3);
    if(vertical==='realty')assert.match(html,/pending fees/i);
    else assert.match(html,/subcontracted/i);
  }
});

test('an optional coach plan faces identical shocks at the owner’s draft intensity',()=>{
  const state=game();
  const original=compare(state,order);
  const coached=compare(state,order,{...order,difficulty:'gentle',secret:'Private'});
  assert.deepEqual(coached.plans.slice(0,3),original.plans);
  assert.equal(coached.plans[3].id,'coach');
  assert.deepEqual(coached.plans[3].order,order);
  assert.deepEqual(coached.plans[3].profit,coached.plans[0].profit);
  assert.equal(coached.plans[3].ahead,0);
  assert.throws(()=>compare(state,order,{...order,ads:12001}),{statusCode:400});
  const html=ejs.render(template,{tr,comparison:coached});
  assert.match(html,/data-plan-id="coach"/);
  assert.doesNotMatch(html,/Private/);
});
