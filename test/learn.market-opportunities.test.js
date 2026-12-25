import test from 'node:test';
import assert from 'node:assert/strict';
import {start,step,quote} from '../src/learn/market-engine.js';
import {territoryOutlook} from '../src/learn/market-opportunities.js';

const firm={name:'Private firm',staff:2,cash:60000,stock:20,vans:2,seo:32};
const order={area:1,ads:400,prospect:20,seo:8,hire:0,train:0,vans:0,stock:0,price:110,focus:'local',difficulty:'tough'};
function game(vertical='services',goal='profit',demand=[8,41,160]){
  return start({vertical,goal,turns:12,difficulty:'even',seed:0xffffffff,player:firm,
    rivals:['brand','expansion'].map(style=>({...firm,style,name:'Private rival '+style})),
    areas:demand.map((demand,i)=>({name:'Private district '+i,demand,competition:15+i*4,lat:38.12345,lng:-84.12345,presence:[18,20,8]})),
    evidence:[{label:'Private evidence',detail:'Confidential context'}]});
}
function ranges(values){
  const ordered=[...values].sort((a,b)=>a-b);
  return {low:ordered[0],median:ordered[7],high:ordered[14]};
}
function reconcile(state,draft){
  const r=territoryOutlook(state,draft);
  const q=quote(state,draft);
  assert.equal(r.trials,15);
  assert.equal(r.month,state.month+1);
  assert.equal(r.entered,draft.area);
  assert.equal(r.focus,draft.focus);
  assert.equal(r.rows.length,state.areas.length);
  const seeds=Array.from({length:15},(_,i)=>(state.setup.seed+Math.imul(i+1,0x3c6ef373))>>>0);
  assert.equal(new Set([state.setup.seed,...seeds]).size,16);
  const simulate=area=>seeds.map(seed=>step({...state,setup:{...state.setup,seed}},{...draft,area}));
  const control=simulate(draft.area);
  const value=p=>p.last.profit+(r.vertical==='realty'&&r.withinCampaign?p.last.bookings*q.rate:0);
  for(const [area,row] of r.rows.entries()){
    const cases=simulate(area);
    assert.equal(row.area,area);
    const players=cases.map(x=>x.players[0]);
    const districts=cases.map(x=>x.areas[area]);
    const gaps=districts.map(a=>Math.max(0,1+Math.max(...a.sales.slice(1))-a.sales[0]));
    assert.deepEqual(row.leads,ranges(districts.map(a=>a.visitors[0])));
    assert.deepEqual(row.bookings,ranges(districts.map(a=>a.booked[0])));
    assert.deepEqual(row.sales,ranges(districts.map(a=>a.sales[0]-state.areas[area].sales[0])));
    assert.deepEqual(row.gap,ranges(gaps));
    assert.deepEqual(row.profit,ranges(players.map(p=>p.last.profit)));
    assert.deepEqual(row.cash,ranges(players.map(p=>p.cash)));
    assert.deepEqual(row.missed,ranges(players.map(p=>p.last.missed)));
    assert.equal(row.deficits,players.filter(p=>p.cash<0).length);
    assert.equal(row.outright,gaps.filter(g=>g===0).length);
    assert.equal(row.ahead,players.filter((p,i)=>value(p)>value(control[i].players[0])).length);
    assert.deepEqual(row.newFees,r.vertical==='realty'?ranges(players.map(p=>p.last.bookings*q.rate)):null);
  }
  return r;
}

test('each target is paired against the draft with identical shocks and all other settings held fixed',()=>{
  const s=game(), before=structuredClone(s);
  const draft={...order,token:'Private token',extra:'<script>'};
  const report=reconcile(s,draft);
  assert.deepEqual(report,territoryOutlook(s,order));
  assert.equal(report.settlementMonth,null);
  assert.equal(report.withinCampaign,true);
  assert.equal(report.rows[1].ahead,0);
  assert.deepEqual(s,before);
  assert.deepEqual(draft,{...order,token:'Private token',extra:'<script>'});
  assert.doesNotMatch(JSON.stringify(report),/Private|Confidential|38\.12345|84\.12345|<script>|seed|evidence/i);
  assert.ok(report.method&&report.rationale);
  for(const bad of [{area:3},{ads:60001},{prospect:235},{price:79},{difficulty:'pretend'}])
    assert.throws(()=>territoryOutlook(s,{...order,...bad}),{statusCode:400});
  assert.throws(()=>territoryOutlook({...s,month:12},order),{statusCode:400});
});

test('rank uses cumulative completions, keeps equal leaders tied and identifies a unique strongest rival',()=>{
  const s=game('services','reach');
  s.areas[0].sales=[4,4,4];
  s.areas[1].sales=[2,3,7];
  s.areas[2].sales=[7,6,3];
  const r=reconcile(s,{...order,focus:'quality'});
  assert.deepEqual(r.rows.map(x=>[x.rival,x.rivalSales,x.ourSales,x.needed,x.defending]),
    [[null,4,4,1,false],[2,7,2,6,false],[1,6,7,0,true]]);
  assert.deepEqual(territoryOutlook(game(),order).rows.map(x=>x.rival),[null,null,null]);
});

test('coverage does not manufacture an advantage from the position or demand of a district',()=>{
  const r=territoryOutlook(game('services','resilience'),{...order,focus:'coverage'});
  assert.equal(r.recommended,null);
  assert.deepEqual(r.tied,[0,1,2]);
  assert.match(r.rationale,/coverage/i);
  assert.ok(r.rows.every(x=>x.ahead===0));
  const only=territoryOutlook(game('services','reach',[30]),{...order,area:0});
  assert.equal(only.rows.length,1);
  assert.match(only.rationale,/one|only/i);
});

test('files booked today do not count as sales, and fees beyond the finish stay out of comparisons',()=>{
  const s=game('realty');
  const first=reconcile(s,order);
  assert.equal(first.settlementMonth,3);
  assert.equal(first.withinCampaign,true);
  assert.ok(first.rows.some(r=>r.newFees.high>0));
  assert.ok(first.rows.every(r=>r.sales.high===0&&r.outright===0&&r.gap.low===1));
  const prior=step(s,{...order,price:85});
  const next=step(prior,{...order,ads:0});
  const third=reconcile(next,order);
  assert.equal(third.settlementMonth,5);
  assert.equal(third.rows.reduce((n,r)=>n+r.sales.median,0),prior.players[0].last.bookings);
  const bounded=reconcile({...s,month:9},order);
  assert.equal(bounded.withinCampaign,true);
  const late=reconcile({...s,month:10},order);
  assert.equal(late.withinCampaign,false);
  assert.equal(late.settlementMonth,13);
  assert.match(late.method,/after|beyond/);
  assert.throws(()=>territoryOutlook(s,{...order,vans:1}),{statusCode:400});
});

test('a comparison separates actual firm profit from pipeline value and explains equal rankings',()=>{
  const early=game('realty','profit',[2,7,21]);
  const draft=territoryOutlook(early,order);
  assert.equal(draft.recommended,2);
  assert.deepEqual(draft.tied,[]);
  assert.ok(draft.rows[2].profit.median<draft.rows[1].profit.median);
  assert.ok(draft.rows[2].ahead>7);
  assert.equal(draft.rows[2].sales.high,0);
  const last=territoryOutlook({...early,month:10},order);
  assert.equal(last.recommended,0);
  assert.equal(last.rows[2].ahead,0);
  const constrained=territoryOutlook(game('realty'),order);
  assert.deepEqual(constrained.tied,[0,1,2]);
  assert.equal(constrained.recommended,null);
  assert.match(constrained.rationale,/share|tie/);
});

test('the intake cap is real even in a busy market and the engine never fills in a fictitious sale',()=>{
  const s=game('services','resilience',[800,900]);
  const r=territoryOutlook(s,{...order,prospect:240,seo:0});
  assert.ok(r.rows.every(x=>x.bookings.high===0&&x.sales.high===0&&x.missed.low>0&&x.outright===0));
  assert.deepEqual(r.tied,[0,1]);
  assert.equal(r.recommended,null);
});
