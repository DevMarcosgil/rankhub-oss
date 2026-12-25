import test from 'node:test';
import assert from 'node:assert/strict';
import {start,step,quote} from '../src/learn/market-engine.js';
import {parseCsv} from '../src/util/csv.js';
import {scenario,replay,saveRun,loadRun,ledgerCsv} from '../data/field-campaign/journal.js';

const districts=['North Ridge','Cedar Park','Rivergate','Old Town','East Bank','Southport'];
const draft={area:0,ads:0,prospect:12,seo:4,train:0,hire:0,vans:0,stock:0,price:100,focus:'local'};
const decode=csv=>parseCsv(csv,{strictQuotes:true});

test('field campaigns are repeatable, fictional and customizable only through the supported settings',()=>{
  const service=scenario();
  assert.deepEqual(service,scenario({name:'PRIVATE',player:{cash:0,name:'PRIVATE'},rivals:[],areas:[],
    evidence:[{label:'PRIVATE',detail:'PRIVATE'}],asOf:'PRIVATE'}));
  assert.deepEqual(service.player,{name:'Your company',cash:24000,staff:1,vans:1,stock:12,seo:18});
  assert.deepEqual([service.vertical,service.turns,service.goal,service.difficulty,service.seed],
    ['services',12,'profit','even',42]);
  assert.deepEqual(service.rivals.map(r=>[r.name,r.style]),[['Apex Group','expansion'],['Juniper','brand']]);
  assert.ok(service.rivals[0].staff>service.rivals[1].staff&&service.rivals[1].staff>1);
  const realty=scenario({vertical:'realty',goal:'reach',difficulty:'gentle',turns:24,seed:0,cash:0,staff:2,seo:38});
  assert.deepEqual(realty.player,{name:'Your company',cash:0,staff:2,seo:38,stock:0,vans:0});
  assert.deepEqual([realty.turns,realty.goal,realty.difficulty,realty.seed],[24,'reach','gentle',0]);
  assert.ok(realty.rivals.every(r=>!r.stock&&!r.vans));
  assert.ok(realty.areas.every((a,i)=>a.demand<service.areas[i].demand));
  for(const setup of [service,realty]){
    assert.deepEqual(start(setup).setup,setup);
    assert.deepEqual(setup.areas.map(a=>a.name),districts);
    assert.ok(setup.areas.every(a=>a.lat===null&&a.lng===null));
    assert.deepEqual(setup.evidence,[]);
    assert.deepEqual(loadRun(saveRun(setup,[])),{state:start(setup),orders:[]});
  }
  for(const bad of [{seed:-1},{seed:0x100000000},{goal:'other'},{turns:13},{staff:0},{seo:'18'},{cash:2.7},{vertical:'other'}])
    assert.throws(()=>scenario(bad));
});

test('replay rebuilds the same state and strips caller-provided outcomes, identities and metadata',()=>{
  const setup=scenario({stock:16,vans:2,staff:2,cash:42000,seed:0xffffffff});
  const unsafe=structuredClone(setup);
  unsafe.player.name='=PRIVATE';
  unsafe.player.profit=999999;
  unsafe.rivals[0].cash=0;
  unsafe.areas[0].name='@PRIVATE';
  unsafe.areas[1].demand=999;
  unsafe.evidence=[{label:'PRIVATE',detail:'PRIVATE'}];
  const orders=[{...draft,ads:250,hire:1,train:1,stock:4,vans:1,difficulty:'tough',profit:99999,token:'PRIVATE'},
    {...draft,area:4,price:115,focus:'quality'}, {...draft,area:2,difficulty:'gentle',focus:'coverage'}];
  const before=structuredClone({unsafe,orders});
  const expected=[];
  let state=start(setup);
  for(const order of orders){
    const canonical=quote(state,order).order;
    state=step(state,canonical);
    expected.push(canonical);
  }
  const result=replay(unsafe,orders);
  assert.deepEqual(result,{state,orders:expected});
  assert.equal(result.orders[1].difficulty,'tough');
  const saved=saveRun(unsafe,orders);
  assert.deepEqual(JSON.parse(saved),{version:1,setup,orders:expected});
  assert.deepEqual(loadRun(saved),result);
  assert.equal(saveRun(setup,expected),saved);
  assert.doesNotMatch(saved+ledgerCsv(unsafe,orders),/PRIVATE|999999|99999/);
  assert.deepEqual({unsafe,orders},before);
});

test('invalid files, altered scenarios, extra fields, unsupported versions and impossible turns fail closed',()=>{
  const setup=scenario();
  const text=saveRun(setup,[draft]);
  const data=JSON.parse(text);
  for(const bad of [null,{},1,'', 'null','[]','{}','{broken','<script>',text+'{}',' '.repeat(200001)+text]){
    assert.throws(()=>loadRun(bad));
  }
  assert.throws(()=>loadRun(text.replace('"version":1','"version":2,"version":1')));
  assert.throws(()=>loadRun(text.replace('"ads":0','"ads":9999,"ads":0')));
  assert.throws(()=>loadRun(text.replace('Your company','雪'.repeat(70000))),/200 kB/);
  assert.deepEqual(loadRun(JSON.stringify({orders:data.orders,setup:data.setup,version:1},null,2)),loadRun(text));
  for(const edit of [
    x=>{x.version=2;}, x=>{x.version='1';}, x=>{delete x.setup;}, x=>{x.state={cash:9999};},
    x=>{x.setup.seed='42';}, x=>{x.setup.player.name='=1+2';}, x=>{x.setup.player.cash=-1;},
    x=>{x.setup.rivals[0].staff=1;}, x=>{x.setup.areas[0].lat=38.4;}, x=>{x.setup.areas.pop();},
    x=>{x.setup.evidence=[{label:'extra',detail:'extra'}];}, x=>{x.setup.player.email='extra';},
    x=>{x.orders=null;}, x=>{x.orders[0].foo='extra';}, x=>{x.orders[0].ads=50000;},
    x=>{x.orders[0].focus='@cmd';}, x=>{x.orders[0].area=6;}, x=>{x.orders[0].prospect=120;},
    x=>{delete x.orders[0].difficulty;},x=>{x.orders=Array(13).fill(x.orders[0]);},
  ]){
    const altered=structuredClone(data);
    edit(altered);
    assert.throws(()=>loadRun(JSON.stringify(altered)));
  }
  assert.throws(()=>loadRun(text.replace('"version":1','"version":1,"__proto__":{"wrong":true}')));
  for(const invalid of [null,{},[null],[{...draft,hire:50}],[{...draft,seo:-1}],Array(13).fill(draft)]){
    for(const fn of [replay,saveRun,ledgerCsv])assert.throws(()=>fn(setup,invalid));
  }
  assert.throws(()=>replay(scenario({vertical:'realty'}),[{...draft,vans:1}]));
  assert.throws(()=>replay(scenario({cash:1000}),[{...draft,ads:1000},{...draft,ads:24000}]));
  assert.deepEqual(loadRun(text).orders,data.orders);
});

test('48-month saves replay in both industries and every ledger row reconciles with the engine',()=>{
  for(const vertical of ['services','realty']){
    const setup=scenario({vertical,turns:48,seed:31,goal:'resilience',staff:2,stock:15,vans:2,cash:500000});
    const opening=decode(ledgerCsv(setup,[]));
    assert.equal(opening.length,1);
    const orders=Array.from({length:48},(_,i)=>({...draft,area:i%6,ads:100+i,stock:vertical==='services'?7:0,
      train:i%6===0?1:0,price:i%2?110:95,focus:i%3?'local':'coverage',difficulty:['gentle','even','tough'][i%3]}));
    const saved=saveRun(setup,orders);
    assert.ok(new TextEncoder().encode(saved).length<200000);
    const loaded=loadRun(saved);
    const [head,...rows]=decode(ledgerCsv(setup,orders));
    assert.deepEqual([head],opening);
    assert.equal(new Set(head).size,head.length);
    assert.equal(rows.length,48);
    let s=start(setup);
    for(const [i,row] of rows.entries()){
      assert.equal(row.length,head.length);
      const cell=label=>row[head.indexOf(label)];
      const amount=label=>Number(cell(label));
      const previous=s;
      s=step(s,orders[i]);
      const [p,...rivals]=s.players,m=p.last;
      assert.equal(amount('Month'),i+1);
      assert.equal(cell('Target district'),districts[orders[i].area]);
      assert.equal(cell('Difficulty'),orders[i].difficulty);
      assert.equal(amount('Ads (USD)'),orders[i].ads);
      assert.equal(amount('Opening cash (USD)'),previous.players[0].cash);
      assert.equal(amount('Closing cash (USD)'),p.cash);
      assert.equal(amount('Revenue (USD)')-amount('Cash outlay (USD)'),p.cash-previous.players[0].cash);
      assert.equal(amount('Revenue (USD)')-amount('Expenses (USD)'),m.profit);
      assert.equal(amount('Monthly profit (USD)'),m.profit);
      assert.equal(amount('Profit to date (USD)'),p.profit);
      assert.equal(amount('Pending fees (USD)'),p.pendingCash);
      assert.equal(amount('Kits on hand'),p.stock);
      assert.equal(amount('Leads'),m.leads);
      assert.equal(amount('Bookings'),m.bookings);
      assert.equal(amount('Completed sales'),m.sales);
      assert.equal(amount('Capacity'),m.capacity);
      assert.equal(amount('Missed requests'),m.missed);
      assert.equal(amount('Districts led'),s.areas.filter(a=>a.sales[0]>Math.max(...a.sales.slice(1))).length);
      for(const a of s.areas){
        assert.equal(amount(a.name+' sales to date'),a.sales[0]);
        assert.equal(cell(a.name+' share (%)'),a.sales.some(Boolean)?String(a.shares[0]):'');
      }
      for(const r of rivals)assert.equal(amount(r.name+' profit to date (USD)'),r.profit);
      if(vertical==='realty'&&i<2){
        assert.ok(m.profit<0);
        assert.equal(amount('Completed sales'),0);
        assert.equal(amount('Revenue (USD)'),0);
      }
    }
    assert.deepEqual(loaded.state,s);
    assert.ok(loaded.state.result);
    assert.equal(saveRun(loaded.state.setup,loaded.orders),saved);
  }
});
