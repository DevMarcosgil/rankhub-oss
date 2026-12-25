import test from 'node:test';
import assert from 'node:assert/strict';
import {quote, start, step} from '../src/learn/market-engine.js';
import {channelOutlook} from '../src/learn/market-channels.js';

const order={area:0,ads:300,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'quality',difficulty:'tough'};
const flat=n=>({low:n,median:n,high:n});
function campaign(vertical='services',player={},demand=1000){
  const firm={name:'Private firm',staff:1,stock:3,vans:1,cash:60000,seo:18};
  return start({seed:0xffffffff,turns:12,vertical,goal:'reach',difficulty:'even',player:{...firm,...player},
    rivals:[{...firm,name:'Private rival',style:'expansion'}],
    areas:[{name:'Private district',lat:31.56789,lng:-100.56789,demand,competition:42,presence:[18,15]}],
    evidence:[{label:'Private source',detail:'Private note'}]});
}

test('marketing alternatives share the draft limits, keep operations fixed and disclose no private data',async()=>{
  const s=campaign(),draft={...order,ads:305,seo:5,train:1,vans:1,stock:3,hire:1,secret:'Private text'};
  const before=structuredClone({s,draft});
  const settings={months:6,reserve:3000,goal:'resilience'};
  const result=await channelOutlook(s,draft,settings);
  assert.deepEqual(result,await channelOutlook(s,draft,settings));
  assert.deepEqual({s,draft},before);
  assert.doesNotMatch(JSON.stringify(result),/Private|31\.56789|100\.56789|evidence|players|setup|seed/);
  assert.deepEqual([result.trials,result.months,result.adLimit,result.hourLimit],[15,6,305,17]);
  const expected={entered:[305,5,12],hold:[0,0,0],search:[0,17,0],prospect:[0,0,17],paid:[305,0,0],balanced:[152,9,8]};
  assert.deepEqual(result.plans.map(p=>p.id),Object.keys(expected));
  for(const p of result.plans){
    const [ads,seo,prospect]=expected[p.id];
    assert.deepEqual(p.order,{...quote(s,draft).order,ads,seo,prospect});
    assert.ok(p.adSpend.high<=6*ads);
    assert.deepEqual(p.effortHours,flat(6*(seo+prospect)));
    assert.ok(p.behind+p.ahead<=15);
    assert.equal(p.pending,null);
    assert.ok(p.lowCash.low<=p.lowCash.median&&p.lowCash.median<=p.lowCash.high);
    assert.ok(p.deficits<=p.belowReserve);
  }
});

test('a zero budget and no outreach hours return an explicit tie, including a hold with existing leads',async()=>{
  const r=await channelOutlook(campaign(),{...order,ads:0,prospect:0,seo:0});
  assert.equal(r.recommended,null);
  assert.deepEqual(r.tied,r.plans.map(p=>p.id));
  for(const p of r.plans){
    assert.equal(p.ahead+p.behind,0);
    assert.deepEqual(p.deltaProfit,flat(0));
    assert.deepEqual(p.deltaSales,flat(0));
    assert.ok(p.leads.low>0);
    assert.deepEqual(p.paidBookings,flat(0));
    assert.deepEqual(p.outreachBookings,flat(0));
  }
});

test('an unfunded repeat budget cuts spend, leaves the first month intact and reports cash risk',async()=>{
  const r=await channelOutlook(campaign('services',{cash:300},1),order,{reserve:50000});
  const p=r.plans[0];
  assert.deepEqual(p.adSpend,flat(300));
  assert.equal(p.cappedCases,15);
  assert.equal(p.belowReserve,15);
  assert.ok(p.deficits>0);
});

test('late realty signings never count as sales or profit before the closing date',async()=>{
  const s=campaign('realty');
  s.month=10;
  const r=await channelOutlook(s,order,{months:12});
  assert.deepEqual([r.months,r.requestedMonths],[2,12]);
  for(const p of r.plans){
    assert.deepEqual(p.sales,flat(0));
    assert.ok(p.profit.high<0);
    assert.ok(p.bookings.low>0);
    assert.equal(p.pending.low,p.bookings.low*6000);
    assert.ok(p.missed.low>0);
  }
});

test('differences come from matched paths, including capacity and booking attribution',async()=>{
  const s=campaign('services',{stock:15},31);
  s.month=11;
  const r=await channelOutlook(s,order);
  const rows=[];
  for(let i=1;i<=15;i++){
    const opening={...s,setup:{...s.setup,seed:(s.setup.seed+Math.imul(i,0x7f4a7c15))>>>0}};
    const [draft,hold]=r.plans.slice(0,2).map(p=>step(opening,p.order).players[0].last);
    rows.push({...draft,deltaProfit:draft.profit-hold.profit,deltaSales:draft.sales-hold.sales});
  }
  const p=r.plans[0];
  for(const k of ['deltaProfit','deltaSales','paid','outreach','search','missed','bookings','leads']){
    const values=rows.map(x=>x[k]).sort((a,b)=>a-b);
    const key=['paid','outreach','search'].includes(k)?k+'Bookings':k;
    assert.deepEqual(p[key],{low:values[0],median:values[7],high:values[14]});
  }
  assert.equal(p.ahead,rows.filter(x=>x.deltaProfit>0).length);
  assert.equal(p.behind,rows.filter(x=>x.deltaProfit<0).length);
});

test('bad preferences, finished campaigns and impossible commitments fail before running',async()=>{
  const s=campaign();
  for(const settings of [null,[],{months:0},{reserve:-1},{goal:'bad'},{seed:1}])
    await assert.rejects(channelOutlook(s,order,settings));
  await assert.rejects(channelOutlook(s,{...order,prospect:120}),/exceed/);
  await assert.rejects(channelOutlook(s,{...order,ads:70000}),/up front/);
  await assert.rejects(channelOutlook({...s,month:12},order),/finished/);
});
