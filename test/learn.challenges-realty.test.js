import test from 'node:test';
import assert from 'node:assert/strict';
import { realty } from '../src/learn/challenges/realty.js';

const copy=s=>JSON.parse(JSON.stringify(s));
const repeat=(list,n)=>Array.from({length:n},()=>list).flat();
const compPolicy=kind=>(s,v)=>{
  if(s.selected.length<3){
    const row=s.homes[s.index].sales.find(x=>x.kind===kind&&!s.selected.includes(x.id));
    return row?.id || v.choices[0].id;
  }
  const selected=s.homes[s.index].sales.find(x=>x.kind===kind&&s.selected.includes(x.id));
  return 'use-'+selected.id;
};
const paths={
  offers:[['cash','price','allowance','normal'],['linked','price','repair','normal']],
  comps:[compPolicy('match'),compPolicy('edge')],
  chain:[['oak','pine','both','reserve','same'],['elm','pine','none','wait','regular']],
  staging:[['priority','light','afternoon','open'],['remodel','full','dusk','boost']],
  vacancy:[repeat(['crew','market'],6),repeat(['defer','reach'],6)],
};
function play(id,seed,policy){
  const engine=realty[id];
  let s=engine.start(seed);
  assert.equal(s.feedback,'');
  assert.deepEqual(s,engine.start(seed));
  const total=engine.view(s).total;
  assert.ok(Number.isInteger(total)&&total>=3&&total<=16);
  for(let turn=0;turn<total;turn++){
    const original=copy(s);
    const v=engine.view(s);
    assert.deepEqual(v,copy(v));
    assert.equal(v.round,turn+1);
    assert.equal(v.total,total);
    assert.equal(v.result,null);
    assert.ok(v.title&&v.brief&&v.evidence.length>0);
    assert.ok(v.metrics.every(x=>x.label&&typeof x.value==='string'));
    assert.ok(v.choices.every(c=>/^[a-z0-9-]+$/.test(c.id)&&c.label&&c.detail));
    assert.equal(new Set(v.choices.map(c=>c.id)).size,v.choices.length);
    const move=typeof policy==='function'?policy(s,v):policy[turn];
    assert.ok(v.choices.some(c=>c.id===move),id+' missing '+move);
    assert.throws(()=>engine.step(s,'__proto__'));
    const next=engine.step(s,move);
    assert.deepEqual(next,engine.step(copy(s),move));
    assert.deepEqual(original,s);
    assert.ok(next.feedback.length>12);
    s=copy(next);
  }
  const end=engine.view(s);
  assert.equal(end.round,end.total);
  assert.deepEqual(end.choices,[]);
  assert.ok(end.result.lesson&&end.result.summary);
  assert.ok(Number.isInteger(end.result.score)&&end.result.score>=0&&end.result.score<=100);
  assert.throws(()=>engine.step(s,'again'));
  return {s,result:end.result};
}

for(const [id,[win,lose]] of Object.entries(paths)){
  test(id+' gives playable, replayable decisions with consequences',()=>{
    const engine=realty[id];
    assert.notDeepEqual(engine.view(engine.start(1)),engine.view(engine.start(91)));
    for(const seed of [0,17,91,4294967295]){
      const success=play(id,seed,win), failure=play(id,seed,lose);
      assert.equal(success.result.won,true,id+' should be winnable');
      assert.equal(failure.result.won,false);
      assert.ok(success.result.score>failure.result.score);
    }
  });
}
test('comparable sales reveal the subject only after an estimate, consume credits once and do not allow duplicate picks',()=>{
  const g=realty.comps;
  let s=g.start(17);
  const subject=s.homes[0], file=subject.sales.find(x=>x.kind==='file');
  assert.ok(!Object.hasOwn(g.view(s),'homes'));
  const next=g.step(s,file.id);
  assert.equal(next.credits,s.credits-1);
  assert.ok(next.feedback.includes('$'));
  assert.throws(()=>g.step(next,file.id));
  for(let i=0;i<3;i++)s=g.step(s,g.view(s).choices[0].id);
  assert.equal(s.index,0);
  assert.equal(s.selected.length,3);
  s=g.step(s,g.view(s).choices[0].id);
  assert.equal(s.index,1);
  assert.equal(s.selected.length,0);
  assert.match(s.feedback,/closed at/);
});
test('a funded deposit cannot compensate for an expired closing date',()=>{
  const {s,result}=play('chain',17,['oak','pine','none','reserve','same']);
  assert.equal(result.won,false);
  assert.equal(s.uncovered,0);
  assert.ok(s.late>0);
});
test('the vacancy ledger reconciles all six prorated rent credits and repair charges',()=>{
  const {s}=play('vacancy',17,paths.vacancy[0]);
  assert.equal(s.ledger.length,6);
  assert.equal(s.net,s.ledger.reduce((sum,row)=>sum+row.rent-row.cost,-s.overhead));
  assert.ok(s.ledger.every(row=>Number.isInteger(row.rent)&&Number.isInteger(row.cost)));
});
test('signing Oak last misses the appraisal packet cutoff even with priority wires and both extensions',()=>{
  const {s,result}=play('chain',17,['pine','elm','both','reserve','same']);
  assert.equal(result.won,false);
  assert.equal(s.plan.oak,13);
  assert.equal(s.late,1);
});
test('a cheap appointment earns the disclosed rebate and pushes closing back three days',()=>{
  const x=play('offers',17,['cash','price','allowance','normal']).s;
  const y=play('offers',17,['cash','price','allowance','later']).s;
  assert.equal(y.rush,x.rush-60000);
  assert.equal(y.close,x.close+3);
});
test('filling the calendar is separate from creating inquiry demand',()=>{
  const x=play('staging',17,['priority','light','afternoon','limited']);
  assert.ok(x.s.requests>=6);
  assert.equal(x.s.booked,4);
  assert.equal(x.result.won,false);
});
test('an outside contractor frees a crew slot without creating a free repair',()=>{
  const g=realty.vacancy, original=g.start(17);
  const rush=g.step(original,'rush'), regular=g.step(original,'crew');
  assert.equal(rush.free,original.free);
  assert.equal(regular.free,original.free+original.units[0].days);
  assert.equal(regular.net-rush.net,52000);
});
