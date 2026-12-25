import {test} from 'node:test';
import assert from 'node:assert/strict';
import {plan,model,market,funnel} from '../src/pm/forecast-model.js';

const today='2028-01-31';
const p=plan({delay:'10',change:'2.5',discount:'150.01',turnCost:'25',monthly:'100',opening:'50',collection:'90'});
const active={status:'active',start:'2027-01-01',end:'2028-02-29',rent:100000,due:31,
  steps:[{on:'2028-02-15',amount:110000}]};
const home={label:'A',leases:[active],asking:125000,status:'occupied',observations:[]};

test('monthly projections apply dated rent steps, lease endings and separate move-in cost and concession from collection',()=>{
  const r=model(today,[home],p);
  assert.equal(r.scenarios.contracts.rows.length,12);
  assert.equal(r.scenarios.contracts.rows[0].month,'2028-02');
  assert.equal(r.scenarios.contracts.rows[0].scheduled,110000);
  assert.equal(r.scenarios.contracts.rows[1].scheduled,0);
  assert.equal(r.scenarios.renew.rows[1].assumed,112750);
  assert.equal(r.scenarios.renew.rows[1].concession,0);
  const turnover=r.scenarios.turn.rows[1];
  assert.equal(turnover.assumed,128125);
  assert.equal(turnover.empty,10);
  assert.equal(turnover.concession,15001);
  assert.equal(turnover.receipts,101812);
  assert.equal(turnover.expenses,12500);
  assert.equal(turnover.cash,183312);
  assert.equal(r.scenarios.turn.rows[2].concession,0);
  assert.equal(r.scenarios.turn.rows[2].expenses,10000);
  assert.equal(r.scenarios.turn.rows.at(-1).month,'2029-01');
});

test('notice prevents automatic renewal, scheduled renewals override assumptions, blanks and overlapping terms stay visible',()=>{
  const notice={...home,leases:[{...active,status:'notice',end:'2028-02-15'}]};
  const planned={...home,leases:[active,{...active,start:'2028-03-01',end:null,steps:[],rent:140000,status:'draft'}]};
  const vacant={...home,status:'vacant',priorEnd:'2028-01-01',leases:[],asking:null};
  const r=model(today,[notice,planned,vacant],p);
  assert.equal(r.scenarios.renew.rows[0].assumed,r.scenarios.turn.rows[0].assumed);
  assert.equal(r.scenarios.contracts.rows[1].scheduled,140000);
  assert.equal(r.scenarios.turn.rows[1].scheduled,140000);
  assert.equal(r.units[2].daysVacant,30);
  assert.equal(r.unpriced,1);
  assert.equal(model(today,[{...home,leases:[active,active]}],p).conflicts,1);
});

test('effective listing medians use comparable size and room counts, observed concessions, freshness and sample floors',()=>{
  const unit={beds:2,baths:1,sqft:1000};
  const row={...unit,observed:'2028-01-02',rent:140000,months:12,offer:120000};
  const good=[row,{...row,offer:0},{...row,rent:150000,offer:0}];
  const others=[{...row,sqft:1201},{...row,beds:1},{...row,observed:'2027-10-01'}];
  assert.equal(market(today,unit,[row,...others]).median,null);
  const m=market(today,unit,[...good,...others]);
  assert.equal(m.n,3);
  assert.equal(m.median,140000);
  assert.equal(m.low,130000);
  assert.equal(m.high,150000);
  const homeWithData={...home,...unit,status:'vacant',leases:[],observations:good};
  const r=model(today,[homeWithData],plan({pricing:'market',change:'0',delay:'0'}));
  assert.equal(r.scenarios.turn.rows[0].assumed,140000);
  assert.equal(r.units[0].daysVacant,null);
});

test('cost per signed lease stays unknown without documented spend or verified signatures',()=>{
  const agg=[{source:'search',inquiries:3,started:2,signed:2},{source:'other',inquiries:1,started:1,signed:0}];
  const result=funnel(agg,[{source:'search',cents:251},{source:'other',cents:400},{source:'social',cents:0}]);
  assert.equal(result.find(r=>r.source==='search').perSigned,126);
  assert.equal(result.find(r=>r.source==='search').conversion,'66.7%');
  assert.equal(result.find(r=>r.source==='other').perSigned,null);
  assert.equal(result.find(r=>r.source==='social').conversion,null);
  assert.equal(funnel(agg,[])[0].perSigned,null);
});
test('scenario controls reject bad currency, invalid timing and unrealistic percentage data',()=>{
  for(const fields of [{discount:'1.123'},{change:'-102'},{delay:'367'},{collection:'100.01'},{pricing:'unknown'},
    {turnCost:'-1'},{opening:'NaN'},{monthly:'5e6'}])assert.throws(()=>plan(fields),{statusCode:400});
});
