import test from 'node:test';
import assert from 'node:assert/strict';
import { districts as game } from '../src/learn/districts.js';

const ids=['maple','depot','canal','grove','summit','harbor'];
const neighbors=[[1,3],[0,2,3,4],[1,4,5],[0,1,4],[1,2,3,5],[2,4]];
const plan=['open-maple','retain-maple','crew','open-grove','retain-depot','serve','retain-maple','retain-grove'];
const copy=value=>JSON.parse(JSON.stringify(value));
const play=(s,actions)=>actions.reduce((state,id)=>game.act(state,id).state,s);
const choice=(s,id)=>game.view(s).choices.find(c=>c.id===id);
const tile=(s,id)=>game.view(s).districts.find(d=>d.id===id);

test('six offset hexes have symmetric links and blind spots reveal no market evidence',()=>{
  const s=game.start(17), v=game.view(s);
  assert.equal(game.id,'districts');
  assert.equal(v.round,1);
  assert.equal(v.progress,0);
  assert.deepEqual(v.districts.map(d=>d.id),ids);
  assert.deepEqual(v.districts.filter(d=>d.known).map(d=>d.id),['maple','depot','grove']);
  assert.deepEqual(v.districts.filter(d=>d.active).map(d=>d.id),['depot']);
  v.districts.forEach((d,i)=>{
    assert.deepEqual([...d.neighbors].sort(),neighbors[i].map(n=>ids[n]).sort());
    assert.equal(v.choices.filter(c=>c.district===d.id).length,1);
    if(!d.known) for(const key of ['rival','ours','total','leader']) assert.equal(d[key],null);
  });
  const altered=copy(s);
  Object.assign(altered.districts[5],{priceCents:400000,entryCents:1,opening:99,market:null});
  assert.deepEqual(game.view(altered),v);
  assert.match(choice(s,'scout-harbor').disabled,/route/i);
  assert.throws(()=>game.act(s,'scout-harbor'));
  assert.throws(()=>game.act(s,'open-canal'));
  assert.throws(()=>game.act(s,'open-depot'));
  assert.throws(()=>game.act(s,'constructor'));
});

test('a survey gives evidence only, and Harbor opens for scouting after an adjacent route starts',()=>{
  let s=game.start(17);
  s=play(s,['scout-canal']);
  const c=tile(s,'canal');
  assert.ok(c.known&&!c.active&&c.leader&&c.total>c.rival);
  assert.equal(c.ours,0);
  assert.ok(choice(s,'scout-harbor').disabled);
  s=play(s,['open-canal']);
  assert.equal(tile(s,'canal').active,true);
  assert.ok(!choice(s,'scout-harbor').disabled);
  s=play(s,['scout-harbor']);
  assert.equal(tile(s,'harbor').known,true);
  assert.match(choice(s,'open-harbor').disabled,/slots/i);
  assert.throws(()=>game.act(s,'open-harbor'));
  s=play(s,['crew','open-harbor']);
  assert.ok(tile(s,'harbor').active);
  assert.throws(()=>game.act(s,'crew'));
  assert.ok(!tile(s,'summit').known);
});

test('no fake share from uncovered markets, and the same competing firms move on the same weeks',()=>{
  let s=game.start(17), base=game.start(17);
  const start=tile(s,'depot');
  for(const move of plan){
    s=game.act(s,move).state;
    base=game.act(base,'serve').state;
    for(const id of ['maple','depot','grove']){
      const a=tile(s,id), b=tile(base,id);
      assert.equal(a.leader,b.leader);
      assert.equal(a.rival,b.rival);
      assert.equal(a.total-a.ours,b.total-b.ours);
    }
  }
  assert.ok(tile(base,'depot').rival!==start.rival||tile(base,'depot').leader!==start.leader);
  assert.equal(tile(base,'depot').ours,start.ours-2);
  assert.equal(game.finish(base).won,false);
  assert.ok(game.finish(s).won);
});

test('one action per week, no mutations or hidden rerolls and terminal state rejects extra choices',()=>{
  for(const seed of [-1,1.3,'1',null,4294967296]) assert.throws(()=>game.start(seed));
  let s=game.start(17);
  assert.deepEqual(game.start(17),s);
  assert.notDeepEqual(game.view(game.start(3)),game.view(s));
  assert.equal(game.finish(s).won,false);
  for(const [index,id] of plan.entries()){
    const before=copy(s), v=game.view(s);
    assert.equal(v.round,index+1);
    assert.deepEqual(s,before);
    assert.ok(v.goal&&v.prompt&&v.heading&&v.lesson);
    assert.equal(v.metrics.length,4);
    const step=game.act(s,id);
    assert.deepEqual(step,game.act(copy(s),id));
    assert.deepEqual(step,copy(step));
    assert.deepEqual(s,before);
    for(const key of ['title','text','lesson']) assert.ok(step.feedback[key].length>5);
    s=step.state;
  }
  const final=game.view(s);
  assert.equal(final.progress,100);
  assert.deepEqual(final.choices,[]);
  assert.throws(()=>game.act(s,'serve'));
  assert.ok(game.finish(s).lessons.length>=2);
  assert.ok(game.finish(s).won);
  const changed=play(game.start(17),plan.with(1,'serve'));
  assert.ok(changed.profitCents<s.profitCents);
});

test('crew slots, budget, event timing and profit reconcile on many legal routes',()=>{
  let blocked=0;
  for(const seed of [0,1,17,122,1234,4294967295]){
    assert.ok(game.finish(play(game.start(seed),plan)).won,'route can meet all goals for seed '+seed);
    for(let n=0;n<48;n++){
      let s=game.start(seed);
      for(let i=0;i<8;i++){
        const view=game.view(s);
        const moves=view.choices.filter(c=>!c.disabled);
        assert.ok(moves.some(c=>c.id==='serve'));
        for(const c of view.choices.filter(c=>c.disabled&&c.disabled.includes('budget'))){
          assert.throws(()=>game.act(s,c.id)); blocked++;
        }
        const id=moves[(n*17+i*i*i+seed)%moves.length].id;
        s=game.act(s,id).state;
        const row=s.ledger.at(-1);
        const districts=game.view(s).districts;
        assert.ok(row.jobs<=row.slots);
        assert.equal(row.jobs,districts.reduce((n,d)=>n+(d.ours??0),0));
        for(const d of districts.filter(d=>d.known)) assert.ok(d.total>d.rival+d.ours);
        assert.equal(row.contributionCents,s.districts.reduce((n,d)=>n+d.jobs*d.priceCents,0));
        assert.equal(row.netCents,row.contributionCents-row.overheadCents-row.costCents);
        assert.equal(s.profitCents,s.ledger.reduce((n,r)=>n+r.netCents,0));
        assert.equal(s.spentCents,s.ledger.reduce((n,r)=>n+r.costCents,0));
        assert.ok(s.spentCents<=s.budgetCents);
        assert.ok(Number.isSafeInteger(s.profitCents));
      }
      const result=game.finish(s);
      assert.ok(result.score>=0&&result.score<=100&&Number.isInteger(result.score));
    }
  }
  assert.ok(blocked>0);
});

test('workshop route reconciles with replay and the sample never claims the whole market',()=>{
  const main=play(game.start(17),plan);
  const alt=play(game.start(17),plan.with(1,'serve'));
  const total=(s,k)=>s.ledger.reduce((n,r)=>n+r[k],0);
  assert.equal(total(main,'contributionCents'),560600);
  assert.equal(total(main,'overheadCents'),198000);
  assert.equal(main.spentCents,98300);
  assert.equal(main.profitCents,264300);
  assert.equal(game.finish(main).score,96);
  assert.equal(game.finish(main).won,true);
  assert.equal(tile(main,'grove').status,'Tied');
  assert.equal(total(main,'jobs')-total(alt,'jobs'),17);
  assert.equal(main.profitCents-alt.profitCents,17*5200-9000);
  assert.equal(game.finish(alt).won,false);
  assert.equal(game.finish(alt).score,86);
  const report=game.view(main);
  assert.match(report.metrics[1].hint,/\$5,606.*\$1,980.*\$983/);
  assert.match(report.metrics[3].hint,/sample/);
});

test('the higher-cost route through Summit reaches Harbor and leads a sample with less than half the visits',()=>{
  const route=['scout-summit','open-summit','scout-harbor','crew','open-harbor','open-maple','retain-summit','serve'];
  const expanded=play(game.start(17),route);
  assert.equal(expanded.budgetCents-expanded.spentCents,4400);
  assert.equal(expanded.profitCents,320600);
  assert.equal(game.finish(expanded).score,100);
  assert.equal(tile(expanded,'summit').ours,6);
  assert.equal(tile(expanded,'summit').total,15);
  assert.equal(tile(expanded,'summit').status,'Ahead');
  assert.equal(tile(expanded,'harbor').status,'Tied');
  assert.equal(tile(expanded,'canal').total,null);
  assert.equal(game.finish(expanded).won,true);
});
