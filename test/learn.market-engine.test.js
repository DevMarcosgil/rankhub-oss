import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {start,step,quote} from '../src/learn/market-engine.js';

const copy = value => JSON.parse(JSON.stringify(value));
const player={name:'Test operator',cash:12000,staff:1,vans:1,stock:8,seo:25};
const setup=(vertical='services')=>({
  vertical,seed:17,turns:12,goal:'profit',difficulty:'even',asOf:'2026-12-12',
  player:{...player},rivals:[{...player,name:'Shop A',style:'price'},{...player,name:'Shop B',style:'brand'}],
  areas:['North','East','West'].map((name,i)=>({name,lat:null,lng:null,demand:30+i*4,competition:30+i*6})),
  evidence:[{label:'Sources',detail:'Training only'}],
});
const order={area:0,ads:300,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local'};
const noCost={...order,ads:0};
const invalid={statusCode:400,crm:true};

test('campaign is isolated from operational data, clocks and outside providers',()=>{
 const source=readFileSync(new URL('../src/learn/market-engine.js',import.meta.url),'utf8');
 assert.doesNotMatch(source,/\b(?:fetch\(|Math\.random\(|Date\.now\(|process\.env\b|XMLHttpRequest\b|localStorage\b)/);
});
test('setup validation, canonical replay data and disallowed overrides',()=>{
 const input=setup(), before=copy(input);
 const s=start({...input,token:'private',player:{...player,profit:999999}});
 assert.deepEqual(input,before);
 assert.equal(s.setup.token,undefined);
 assert.equal(s.players[0].profit,0);
 assert.equal(s.month,0);
 assert.equal(s.result,null);
 assert.equal(s.last,null);
 assert.equal(s.players.length,3);
 assert.deepEqual(s.areas[0].shares,[0,0,0]);
 assert.deepEqual(start(copy(s.setup)),s);
 for(const arg of [{turns:13},{seed:-1},{seed:4294967296},{vertical:'constructor'},{goal:'other'},{difficulty:'10'},{areas:[]},
   {rivals:[]},{player:{...player,staff:0}},{areas:[{...input.areas[0],demand:0}]},{player:{...player,seo:'90'}}])
    assert.throws(()=>start({...input,...arg}),invalid);
});
test('quote accounts for up-front cash, hours and crew training before a job is accepted',()=>{
 const s=start(setup());
 const q=quote(s,{...order,train:1,hire:1,stock:4,vans:1});
 assert.equal(q.upfront,300+250+1200+4*85+2800);
 assert.equal(q.cashAvailable,12000);
 assert.equal(q.fixed,2000+2*180);
 assert.equal(q.hours,120-12-4-16);
 assert.equal(q.capacity,Math.floor(q.hours/12));
 assert.equal(q.rate,1500);
 for(const bad of [{area:-1},{area:3},{ads:-1},{prospect:116,train:1},{train:2},{stock:4993},{vans:100},{price:131},{price:'90'},
   {hire:8,vans:2},{ads:12001},{seo:5.2},{focus:'__proto__'},{difficulty:'all'}]){
   assert.throws(()=>quote(s,{...order,...bad}),invalid);
   assert.throws(()=>step(s,{...order,...bad}),invalid);
 }
 const t=step(s,{...order,hire:1,train:1,difficulty:'tough',profit:1000000});
 assert.equal(t.setup.difficulty,'even');
 assert.equal(t.difficulty,'tough');
 assert.equal(t.players[0].staff,2);
 assert.ok(t.players[0].skill>s.players[0].skill);
 assert.equal(quote(t,noCost).hoursTotal,240);
 assert.equal(t.players[0].last.order.profit,undefined);
});
test('real estate commitments use no vans or supplies and settle two months later at their original rate',()=>{
 const s=start(setup('realty'));
 assert.equal(s.players[0].stock,0);
 assert.equal(s.players[0].vans,0);
 assert.throws(()=>step(s,{...order,vans:1}),invalid);
 const a=step(s,{...order,price:90}), first=a.players[0];
 assert.ok(first.bookings>0);
 assert.equal(first.sales,0);
 assert.equal(first.pendingCash,first.bookings*5400);
 assert.equal(first.cash,12000-300-2000-first.bookings*600);
 const b=step(a,noCost);
 assert.equal(b.players[0].sales,0);
 assert.equal(quote(b,noCost).incoming,first.pendingCash);
 const c=step(b,{...noCost,price:130});
 assert.equal(c.players[0].sales,first.bookings);
 assert.equal(c.players[0].revenue,first.pendingCash);
});

test('replay, staffing budgets, quote limits and stock reconcile across all 48 months in both industries',()=>{
 for(const vertical of ['services','realty']){
  const opening=setup(vertical);
  const rivals=['price','balanced','brand','expansion','price','brand'].map((style,i)=>({
    ...player,style,name:'Shop '+i,cash:i===0?0:30000,stock:i===0?0:8,vans:i===0?0:1,
  }));
  const areas=Array.from({length:8},(_,i)=>({...opening.areas[0],name:'Area '+i,demand:15+i*6,competition:i*11}));
  let s=start({...opening,turns:48,goal:'resilience',seed:4294967295,rivals,areas});
  for(let m=0;m<48;m++){
   const plan={...order,area:m%8,stock:vertical==='services'?8:0,focus:'quality',difficulty:['even','tough','gentle'][m%3]};
   const before=copy(s);
   const t=step(s,plan);
   assert.deepEqual(s,before);
   assert.deepEqual(t,step(before,plan));
   assert.deepEqual(copy(t),t);
   t.players.forEach((p,i)=>{
     const prior=s.players[i], l=p.last;
     const pay=sum(prior.pending.filter(x=>x.due===m+1),v=>v.rate*v.count);
     assert.ok(l.upfront<=Math.max(0,prior.cash+pay));
     assert.ok(p.staff>=prior.staff && p.staff<=100 && p.stock>=0 && p.stock<=5000);
     assert.equal(p.stock,prior.stock+l.order.stock-l.consumed);
     assert.equal(p.cash,prior.cash+l.revenue-l.outlay);
     assert.equal(p.profit,p.revenue-p.costs);
     const initial=i?t.setup.rivals[i-1]:t.setup.player;
     assert.equal(p.profit,p.cash-initial.cash+(p.stock-initial.stock)*85);
     assert.equal(p.pendingCash,sum(p.pending,x=>x.count*x.rate));
     assert.equal(p.sales,sum(t.areas,a=>a.sales[i]));
     assert.equal(p.bookings,prior.bookings+l.bookings);
     assert.equal(p.bookings,p.sales+sum(p.pending,x=>x.count));
     assert.equal(l.search+l.outreach+l.paid+l.repeat+l.referrals,l.bookings);
     assert.equal(l.bookings,l.served+l.subcontracted);
     assert.equal(l.bookings,sum(t.areas,a=>a.booked[i]));
     assert.ok(l.bookings<=l.capacity);
     assert.ok(l.hours>=0 && l.hours<=prior.staff*120);
     assert.ok(l.served<=(vertical==='services'?p.vans*10:l.capacity));
     assert.ok(l.subcontracted<=2);
     assert.ok(p.reputation>=0&&p.reputation<=100&&p.seo<=100&&p.seo>=0);
     for(const key of ['profit','costs','cash','leads','reputation','sales','revenue','pendingCash'])assert.ok(Number.isSafeInteger(p[key]));
   });
   for(const a of t.areas){
     assert.ok(sum(a.visitors)<=a.activity);
     assert.ok(a.booked.every((n,i)=>n<=a.visitors[i]));
     assert.equal(sum(a.shares),sum(a.sales)?100:0);
   }
   assert.equal(!!t.result,m===47);
   s=t;
  }
  assert.equal(s.result.won,s.goals.find(g=>g.id==='resilience').met);
  assert.throws(()=>step(s,order),invalid);
  assert.throws(()=>quote(s,order),invalid);
 }
});
const sum=(xs,fn=n=>n)=>xs.reduce((s,x)=>s+fn(x),0);

test('limited real estate portfolios still earn occasional referrals after a closing, never repeat same-house credit',()=>{
 let total=0;
 for(let seed=0;seed<20;seed++){
   let s=start({...setup('realty'),seed});
   for(let m=0;m<12;m++){
     s=step(s,{...order,focus:'quality',area:m%3});
     const p=s.players[0];
     if(m<3)assert.equal(p.referrals,0);
     assert.equal(p.repeat,0);
   }
   total+=s.players[0].referrals;
 }
 assert.ok(total>0,'low-volume referrals should not be permanently rounded away');
});

test('radius metadata stays paired with known map coordinates',()=>{
 const input=setup();
 input.areas[0]={...input.areas[0],lat:33.22,lng:-87.21,radiusKm:2.5};
 assert.deepEqual(start(input).setup.areas,input.areas);
 assert.equal(start(input).areas[0].radiusKm,2.5);
});

test('solo practice runs can win against two larger rivals without running out of cash',()=>{
 for(const vertical of ['services','realty']){
   const config=setup(vertical), service=vertical==='services';
   config.rivals=['balanced','brand'].map((style,i)=>({
     ...player,name:'Rival '+i,style,staff:2+i,vans:2+i,stock:(2+i)*8,cash:18000+2000*i,seo:35+10*i,
   }));
   config.areas=config.areas.map((a,i)=>({
     ...a,competition:[35,62,25][i],demand:(service?[30,48,22]:[12,18,8])[i],
   }));
   let s=start(config);
   let lowestCash=s.players[0].cash;
   for(let month=1;month<=12;month++){
     const plan={...order,focus:'quality',price:90,seo:12,prospect:20,
       hire:Number(month===(service?1:2)),train:Number(service?month<=3:month>=2&&month<=4),
       vans:Number(service&&month===2),stock:service?([1,15,13,16][month-1]??17):0};
     s=step(s,plan);
     const p=s.players[0];
     lowestCash=Math.min(lowestCash,p.cash);
     if(service&&month===1)assert.deepEqual([p.last.upfront,p.sales,p.profit,p.cash,p.stock],[1835,6,1560,13985,3]);
   }
   const [p,...rivals]=s.players;
   assert.ok(s.result.won&&s.goals.every(g=>g.met));
   assert.deepEqual([p.sales,p.profit,Math.max(...rivals.map(r=>r.profit)),p.cash,p.pendingCash,lowestCash],
     service?[188,95930,83070,108525,0,12000]:[41,125250,111418,137250,54000,3250]);
   assert.deepEqual(s.areas.map(a=>a.sales[0]>Math.max(...a.sales.slice(1))),[true,false,true]);
 }
});

test('replaying a different search plan preserves external conditions and changes future demand',()=>{
 const opening=setup();
 const s=start({...opening,areas:opening.areas.map(a=>({...a,demand:300}))});
 const invested=step(s,{...noCost,seo:48}), neglected=step(s,{...noCost,seo:0});
 assert.deepEqual(invested.areas.map(a=>a.visitors),neglected.areas.map(a=>a.visitors));
 assert.ok(invested.players[0].last.capacity<neglected.players[0].last.capacity);
 assert.ok(invested.players[0].local[0].search>invested.players[0].local[1].search);
 const a=step(invested,noCost), b=step(neglected,noCost);
 assert.equal(a.last.lines[0],b.last.lines[0]);
 assert.deepEqual(a.areas.map(x=>x.activity),b.areas.map(x=>x.activity));
 assert.ok(a.areas[0].visitors[0]>b.areas[0].visitors[0]);
});

test('closing fees cannot fund early purchases while a deficit can recover when receivables settle',()=>{
 const s=start({...setup('realty'),player:{...player,cash:0}});
 const one=step(s,noCost),two=step(one,noCost);
 assert.ok(one.players[0].cash<0);
 assert.ok(one.players[0].pendingCash>0);
 assert.match(one.last.lines.join(' '),/unfunded gap/);
 assert.throws(()=>step(one,{...noCost,ads:1}),invalid);
 const available=two.players[0].cash+one.players[0].pendingCash;
 assert.ok(available>0);
 assert.equal(quote(two,noCost).cashAvailable,available);
 assert.throws(()=>step(two,{...noCost,ads:available+1}),invalid);
 assert.ok(step(two,noCost).players[0].cash>0);
});
test('geographic evidence gives a local starting advantage without manufacturing completed jobs',()=>{
 const s=setup();
 s.areas[0].presence=[0,35,12];
 const base=start(setup()),known=start(s);
 assert.equal(known.players[1].local[0].search,35);
 assert.equal(known.players[1].local[1].search,0);
 assert.deepEqual(known.areas[0].sales,[0,0,0]);
 assert.ok(step(known,order).areas[0].visitors[1]>step(base,order).areas[0].visitors[1]);
 s.areas[0].presence=[0,999];
 assert.throws(()=>start(s),invalid);
});
