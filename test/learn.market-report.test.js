import { identity as tr } from '../src/i18n.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import ejs from 'ejs';
import { start, step, quote } from '../src/learn/market-engine.js';
import { marketReport, marketReportCsv } from '../src/learn/market-report.js';
import { parseCsv } from '../src/util/csv.js';

const firm={name:'Private business',staff:1,cash:18000,vans:1,stock:8,seo:25};
const setup=(vertical='services')=>({
  vertical,seed:17,turns:12,goal:'reach',difficulty:'even',player:firm,
  rivals:[{...firm,name:'=privateFormula()',style:'price'},{...firm,name:'<svg onload=bad()>',style:'brand'}],
  areas:['<script>secret()</script>','Private district'].map(name=>({name,lat:33.123456,lng:10,demand:260,competition:35})),
  evidence:[{label:'Private lead',detail:'Hidden site details'}],
});
const order={area:0,ads:0,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local'};
const run=(options,orders)=>{
  let state=start(options);
  const history=orders.map(changes=>{
    state=step(state,{...order,...changes});
    const {profit,cash,sales,leads}=state.players[0];
    return {month:state.month,difficulty:state.difficulty,profit,cash,sales,leads,
      shares:state.areas.map(a=>a.shares[0]),headline:'Private notes'};
  });
  return {state,history,archive:[]};
};
const render=input=>ejs.renderFile('views/ros/market-report.ejs',{tr,
  ...input,report:marketReport(input),url:'/ros/grow/learn?project=1&tab=market&download=report',
});

test('no report or download action before a month has closed',async()=>{
  assert.equal(marketReport({state:null}),null);
  const empty=run(setup(),[]);
  assert.equal(marketReport(empty),null);
  assert.equal((await render(empty)).trim(),'');
});

test('reconciles cash, inventory, new payroll, missed requests and channels for all firms without mutating the game',()=>{
  const data=run(setup(),[{hire:1,stock:18,ads:300}]);
  const before=structuredClone(data);
  const report=marketReport(data);
  assert.deepEqual(data,before);
  assert.deepEqual(report,marketReport(data));
  assert.equal(report.firms.length,3);
  for(const [i,f] of report.firms.entries()){
    const p=data.state.players[i];
    assert.equal(f.cashChange,p.cash-firm.cash);
    assert.equal(f.profit,f.revenue-f.costs);
    assert.equal(f.profit-f.cashChange,85*(p.stock-firm.stock));
    assert.equal(f.bookings+f.free,f.capacity);
    assert.equal(f.missed,p.last.missed);
    assert.equal(f.bookings,Object.values(f.channels).reduce((a,b)=>a+b,0));
  }
  const owner=report.firms[0];
  assert.ok(owner.missed>0);
  assert.equal(owner.fixed,quote(data.state,order).fixed);
  assert.equal(owner.fixed,5780);
  assert.equal(owner.runway,Math.floor(owner.cash/owner.fixed*10)/10);
  assert.ok(report.decisions.some(s=>s.includes(String(owner.missed))));
  assert.deepEqual(report.forecast,[]);
});

test('realty distinguishes booked files from receipts and excludes out-of-horizon fees',()=>{
  const game=run(setup('realty'),[{price:90},{price:120}]);
  const report=marketReport(game);
  const owner=report.firms[0];
  assert.equal(owner.margin,null);
  assert.equal(owner.sales,0);
  assert.equal(owner.paidCost,null);
  assert.equal(owner.share,null);
  assert.ok(report.areas.every(a=>a.needed===1 && a.leaders.length===0));
  let cash=owner.cash;
  for(const [i,row] of report.forecast.entries()){
    assert.equal(row.month,i+3);
    assert.ok(row.sales>0);
    assert.equal(row.receipts,row.sales*(i?7200:5400));
    cash+=row.receipts-2000;
    assert.equal(row.cashAfterFixed,cash);
    assert.equal(row.scored,true);
  }
  const end=marketReport(run(setup('realty'),Array.from({length:12},()=>({}))));
  assert.ok(end.forecast.every(row=>!row.scored && row.cashAfterFixed===null));
  assert.ok(end.decisions.some(s=>/score/i.test(s)));
  assert.equal(end.forecast.reduce((s,row)=>s+row.receipts,0),end.firms[0].pending);
});

test('zero capacity, no sales and a cash deficit are actionable and have no undefined ratios',async()=>{
  const game=run({...setup(),player:{...firm,cash:0}},[{prospect:120,seo:0}]);
  const report=marketReport(game);
  const owner=report.firms[0];
  assert.equal(owner.cash,-2180);
  assert.equal(owner.runway,0);
  assert.equal(owner.utilization,null);
  assert.equal(owner.margin,null);
  assert.ok(owner.missed>0);
  assert.match(report.decisions[0],/cash|gap/i);
  assert.doesNotMatch(marketReportCsv(report)+await render(game),/NaN|Infinity|undefined/);
});

test('replay deltas compare matching months and distinguish alternate, shorter or unrelated cases',()=>{
  const game=run(setup(),[{}, {difficulty:'tough'}, {}]);
  const point=game.history[1];
  const old={...point,profit:point.profit-250,cash:point.cash+50,sales:point.sales-1,leads:point.leads+3,
    turns:12,goal:'reach',vertical:'services',sameSetup:true,difficulty:'even',name:'Private start'};
  game.archive=[old,{...old,sameSetup:false},{...old,month:4},{...old,vertical:'realty',sameSetup:false}];
  const [same,other,future,cross]=marketReport(game).replays;
  assert.deepEqual(same.delta,{profit:250,cash:-50,sales:1,leads:-3});
  assert.equal(same.currentDifficulty,'tough');
  assert.equal(same.difficulty,'even');
  assert.equal(other.sameSetup,false);
  assert.deepEqual(other.delta,same.delta);
  assert.equal(future.delta,null);
  assert.equal(cross.delta,null);
});

test('share tracks completed sales, respects ties by counts and distinguishes no prior closings from 0%',()=>{
  const data=run(setup('realty'),[{}, {}, {}]);
  const zone=data.state.areas[0];
  zone.sales=[2,2,1];
  zone.shares=[40,40,20];
  const area=marketReport(data).areas[0];
  assert.deepEqual(area.leaders,[0,1]);
  assert.equal(area.needed,1);
  assert.equal(area.change,null);
  data.history[1].shares[0]=25;
  assert.equal(marketReport(data).areas[0].change,15);
});

test('CSV uses numeric values and anonymous labels without private names, notes, coordinates or raw orders',async()=>{
  const game=run(setup('realty'),[{ads:300}]);
  game.archive=[{...game.history[0],name:'Private archive',vertical:'realty',sameSetup:true,turns:12,goal:'reach'}];
  const report=marketReport(game);
  const csv=marketReportCsv(report);
  assert.doesNotMatch(JSON.stringify(report)+csv,/Private|secret|privateFormula|Hidden site|33\.123456|onload|headline/);
  const rows=parseCsv(csv,{strictQuotes:true});
  assert.deepEqual(rows[0],['Section','Subject','Month','Metric','Value','Unit']);
  assert.ok(rows.every(r=>r.length===6));
  for(const label of ['Financials','Channels','Capacity','Territory','Pipeline','History','Replay','Decision'])
    assert.ok(rows.some(r=>r[0]===label),label);
  assert.ok(rows.some(r=>r[1]==='Your firm' && r[3]==='Monthly profit' && Number(r[4])===report.firms[0].profit));
  assert.ok(rows.some(r=>r[1]==='Rival 2'));
  const html=await render(game);
  assert.match(html,/id="market-report"/);
  assert.match(html,/&amp;download=report/);
  assert.match(html,/&lt;svg/);
  assert.doesNotMatch(html,/<svg|<script|Hidden site|33\.123456/);
});

test('replays report the first differing monthly decisions only within the compared timeline',async()=>{
  const game=run(setup(),[{}, {price:115,area:1,focus:'quality',difficulty:'tough'}]);
  const firstChange={month:2,fields:[
    {key:'area',before:0,after:1},{key:'price',before:100,after:115},
    {key:'focus',before:'local',after:'quality'},{key:'difficulty',before:'even',after:'tough'},
    {key:'admin',before:'Hidden site',after:'Secret route'},
  ]};
  const saved={...game.history[1],vertical:'services',sameSetup:true,firstChange};
  game.archive=[saved,{...saved,sameSetup:false},{...saved,firstChange:{...firstChange,month:3}}];
  const report=marketReport(game);
  const [match,other,future]=report.replays;
  assert.equal(match.firstChange.month,2);
  assert.deepEqual(match.firstChange.fields.map(f=>f.key),['area','price','focus','difficulty']);
  assert.equal(other.firstChange,null);
  assert.equal(future.firstChange,null);
  const csv=marketReportCsv(report);
  assert.match(csv,/Archived price,100,%/);
  assert.match(csv,/Current price,115,%/);
  assert.doesNotMatch(csv,/Hidden site|Secret route/);
  const html=await render(game);
  assert.match(html,/First change in month 2/);
  assert.match(html,/Area 0 → Area 1/);
  assert.match(html,/100% → 115%/);
});

test('a measured zero local share can grow and a single market does not suggest switching areas',()=>{
  const single=setup();
  single.areas=single.areas.slice(0,1);
  single.areas[0].demand=3;
  const game=run(single,[{},{}]);
  game.history[0].shares=[0];
  game.history[0].areaSales=[1];
  game.state.areas[0].sales=[1,1,0];
  game.state.areas[0].shares=[50,50,0];
  const report=marketReport(game);
  assert.equal(report.areas[0].change,50);
  assert.doesNotMatch(report.decisions.join(' '),/different target area/);
  assert.doesNotMatch(marketReportCsv(report),/Cumulative cash/i);
});
