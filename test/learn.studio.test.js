import test from 'node:test';
import assert from 'node:assert/strict';
import { studio } from '../src/learn/studio.js';

const trained = ['search','standard','van','technician','training','promote','audit','cash'];
const flexible = ['partners','premium','supplier','subcontract','training','manager','audit','hold'];
const copy = s => JSON.parse(JSON.stringify(s));
function advance(state,id) {
  const before = copy(state);
  const result = studio.act(state,id);
  assert.deepEqual(state,before);
  assert.deepEqual(result,studio.act(copy(state),id));
  assert.deepEqual(copy(result),result);
  for (const key of ['title','text','lesson']) assert.ok(result.feedback[key]?.length>8);
  return result.state;
}
const play = (seed,ids) => ids.reduce(advance,studio.start(seed));

test('eight quarterly decisions, deterministic replay, safe invalid IDs and a readable final report',()=>{
  assert.equal(studio.unit,'Quarter');
  assert.equal(studio.rounds,8);
  const start=studio.start(0);
  assert.deepEqual(start,studio.start(0));
  assert.notDeepEqual(studio.view(start),studio.view(studio.start(4294967295)));
  const headings=new Set();
  let state=start;
  for (let i=0;i<=8;i++){
    const before=copy(state);
    const v=studio.view(state);
    assert.deepEqual(v,studio.view(copy(state)));
    assert.equal(v.round,Math.min(i+1,8));
    assert.equal(v.progress,Math.round(100*i/8));
    assert.ok(v.heading && v.prompt && v.lesson && v.goal && v.metrics.length>=3);
    assert.ok(v.metrics.every(m=>m.label && typeof m.value==='string'));
    assert.equal(new Set(v.choices.map(c=>c.id)).size,v.choices.length);
    for (const id of [null,{},'__proto__','constructor','unknown',true]) assert.throws(()=>studio.act(state,id));
    for (const c of v.choices){
      assert.match(c.id,/^[a-z][a-z-]+$/);
      assert.ok(c.label && c.detail);
      if (c.disabled) assert.throws(()=>studio.act(state,c.id));
    }
    assert.deepEqual(state,before);
    if (i===8){
      assert.deepEqual(v.choices,[]);
      assert.throws(()=>studio.act(state,'hold'));
      assert.deepEqual(studio.finish(state),studio.finish(copy(state)));
    } else {
      headings.add(v.heading);
      state=advance(state,trained[i]);
    }
  }
  assert.equal(headings.size,8);
});

test('all quarterly accounts reconcile to the cent, including receivables, fleet and prepaid parts',()=>{
  const opening=studio.start(19);
  for (const setup of ['van','stock','supplier']) {
    const final=play(19,['partners','standard',setup,'apprentice','training','manager','audit','hold']);
    let cash=opening.cash,ar=0,assets=opening.cash;
    for(const row of final.history){
      for (const amount of Object.values(row).filter(v=>typeof v==='number')) assert.ok(Number.isSafeInteger(amount));
      assert.equal(row.jobs,Math.min(row.orders,row.capacity));
      assert.equal(row.collections,ar+row.sales-row.receivable);
      assert.equal(row.cash,cash+row.collections-row.cashOut);
      assets+=row.profit;
      assert.equal(row.cash+row.receivable+row.partsBook+row.fleetBook,assets);
      cash=row.cash;
      ar=row.receivable;
    }
    assert.ok(final.history[2][setup==='van'?'fleetBook':setup==='stock'?'partsBook':'capacity']>0);
  }
});

test('search matures later, hiring creates recurring costs, and field training first consumes capacity',()=>{
  const s=play(17,trained.slice(0,6));
  assert.deepEqual(s.history.slice(0,3).map(q=>q.searchLeads),[0,0,26]);
  const alt=play(17,['prospect','standard','van','technician','training','promote']);
  assert.ok(alt.history[0].inquiries>s.history[0].inquiries);
  assert.equal(alt.history[2].searchLeads,0);
  assert.ok(s.history[3].payroll>0 && s.history[4].payroll===s.history[3].payroll);
  const without=play(17,trained.slice(0,4).concat('advertise','manager'));
  assert.ok(s.history[4].capacity<without.history[4].capacity);
  assert.ok(s.history[5].callbackRate<without.history[5].callbackRate);
  assert.ok(s.history[5].payroll>s.history[4].payroll);
});

test('owner-dependent firms cannot promise a transfer and contingent value differs from cash paid at closing',()=>{
  const solo=play(31,['prospect','standard','supplier','solo','advertise','sell','pipeline']);
  assert.ok(studio.view(solo).choices.find(c=>c.id==='cash').disabled);
  assert.throws(()=>studio.act(solo,'cash'));
  assert.equal(studio.finish(advance(solo,'hold')).won,false);
  const ready=play(31,trained.slice(0,7));
  const a=advance(ready,'cash'), b=advance(ready,'earnout');
  assert.deepEqual(a.history.at(-1).profit,b.history.at(-1).profit);
  assert.equal(a.exit.atClose,a.exit.received);
  assert.ok(b.exit.atClose<a.exit.atClose && b.exit.received>=b.exit.atClose);
  assert.equal(advance(ready,'hold').exit.received,0);
});

test('a healthy employee-led firm and a partner operation both have a winnable route',()=>{
  for (const path of [trained,flexible]) {
    const results=Array.from({length:24},(_,seed)=>studio.finish(play(seed,path)));
    assert.ok(results.some(r=>r.won),JSON.stringify(results[0]));
    assert.ok(results.every(r=>Number.isInteger(r.score)&&r.score>=0&&r.score<=100&&r.lessons.length>=2));
  }
});

test('the decision tree has no dead ends and rewards different outcomes across the full score range',()=>{
  const scores=new Set(),results=new Set();
  let endings=0,bridges=0;
  function explore(s){
    if(s.turn===8){
      const report=studio.finish(s);
      assert.ok(report.score>=0 && report.score<=100);
      if(report.won) scores.add(report.score);
      results.add(report.won);
      endings++;
      return;
    }
    const choices=studio.view(s).choices.filter(c=>!c.disabled);
    assert.ok(choices.length>0);
    for (const c of choices) {
      const next=studio.act(s,c.id).state;
      const quarter=next.history.at(-1);
      assert.equal(quarter.interest,Math.round(Math.max(0,-s.cash)*4/100));
      if(quarter.interest)bridges++;
      assert.equal(quarter.choice,c.id);
      assert.ok(quarter.jobs>=0 && quarter.jobs<=quarter.orders && quarter.jobs<=quarter.capacity);
      assert.equal(next.cash+next.receivable+quarter.partsBook+quarter.fleetBook,
        studio.start(0).cash+next.history.reduce((n,r)=>n+r.profit,0));
      explore(next);
    }
  }
  explore(studio.start(0));
  assert.ok(endings>2500);
  assert.equal(results.size,2);
  assert.ok(scores.size>=8,'better deals should still improve a winning score');
  assert.ok(bridges>0,'a shortfall must matter to at least one route');
});

test('seeds cannot bypass the final quarter, and earnouts can fall short or pay out in full',()=>{
  for(const seed of [null,NaN,-1,1.2,4294967296])assert.throws(()=>studio.start(seed));
  assert.throws(()=>studio.finish(studio.start(2)));
  const bonus=new Set();
  for(let seed=0;seed<40;seed++){
    const s=play(seed,trained.slice(0,7).concat('earnout'));
    assert.equal(s.exit.received,s.exit.atClose+s.exit.contingent);
    assert.equal(s.exit.retention>=85,s.exit.contingent>0);
    bonus.add(s.exit.contingent>0);
  }
  assert.deepEqual([...bonus].sort(),[false,true]);
});
