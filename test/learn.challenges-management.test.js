import test from 'node:test';
import assert from 'node:assert/strict';
import { management } from '../src/learn/challenges/management.js';

function play(game, ids, seed=17) {
  let state=game.start(seed);
  for (const id of ids) {
    const before=structuredClone(state);
    const view=game.view(state);
    assert.equal(view.result,null);
    assert.ok(view.choices.some(c=>c.id===id),id);
    const next=game.step(state,id);
    assert.deepEqual(state,before);
    assert.ok(next.feedback.length>10);
    assert.deepEqual(next,game.step(before,id));
    assert.deepEqual(next,JSON.parse(JSON.stringify(next)));
    state=next;
  }
  const final=game.view(state);
  assert.equal(final.round,final.total);
  assert.deepEqual(final.choices,[]);
  assert.ok(final.result.summary && final.result.lesson);
  assert.ok(Number.isInteger(final.result.score) && final.result.score>=0 && final.result.score<=100);
  assert.throws(()=>game.step(state,ids.at(-1)));
  return {state,...final.result};
}

test('every management challenge has bounded, seeded, serializable turns and rejects invented moves',()=>{
  assert.deepEqual(Object.keys(management).sort(),['board','clicks','exit','hire','rescue']);
  for (const game of Object.values(management)) {
    const opening=game.start(17);
    assert.deepEqual(opening,game.start(17));
    assert.notDeepEqual(game.view(opening),game.view(game.start(18)));
    assert.throws(()=>game.step(opening,'not-a-choice'));
    for (const index of [0,1,2]) {
      let s=game.start(index),n=0;
      for (;;) {
        const v=game.view(s);
        assert.ok(v.title && v.brief && v.evidence.length && v.metrics.length);
        assert.ok(v.metrics.every(m=>m.label && typeof m.value==='string'));
        if(v.result){assert.equal(n,v.total);break;}
        assert.ok(++n<=16);
        assert.equal(v.round,n);
        assert.equal(new Set(v.choices.map(c=>c.id)).size,v.choices.length);
        assert.ok(v.choices.every(c=>/^[a-z0-9-]+$/.test(c.id) && c.label && c.detail));
        s=game.step(s,v.choices[index%v.choices.length].id);
      }
    }
  }
});

test('an hourly handoff protects two checks and releases ten hours, waiting alone does neither',()=>{
  for(const seed of [0,17,43,4294967295]){
    const r=play(management.hire,['wait','document','hourly','coach','hourly','delegate'],seed);
    assert.ok(r.won && r.state.hours>=10 && r.state.cash>=r.state.reserve);
    assert.equal(r.state.reserve,216000);
    assert.equal(play(management.hire,['wait','document','wait','sell','wait','sell'],seed).won,false);
  }
  const lock=management.hire.step(management.hire.start(2),'staff');
  const month=management.hire.step(lock,'coach');
  assert.ok(!management.hire.view(month).choices.some(c=>c.id==='wait'));
  const outreach=management.hire.step(management.hire.step(month,'outreach'),'delegate');
  const inbox=management.hire.step(management.hire.step(month,'staff'),'delegate');
  assert.ok(outreach.hours<inbox.hours);
  assert.ok(outreach.cash>inbox.cash);
  assert.equal(outreach.reserve,inbox.reserve);
  assert.equal(outreach.setup,0);
});

test('receipt identity, refunds and incremental gross profit determine attribution wins',()=>{
  const seen=new Set();
  for(const seed of [0,1,2,3,17]){
    const game=management.clicks;
    let s=game.start(seed);
    const ledger=[];
    for(let i=0;i<5;i++){
      const receipts=game.view(s).evidence.filter(e=>e.startsWith('Receipt '));
      const decision=receipts.some(line=>line.includes('refunded'))?'zero':
        new Set(receipts.map(line=>line.split(' ')[1])).size===1?'one':'two';
      ledger.push(decision);
      s=game.step(s,decision);
    }
    const best=game.view(s).choices.map(c=>play(game,[...ledger,c.id],seed));
    assert.equal(best.filter(x=>x.won).length,1);
    const win=best.find(x=>x.won);
    seen.add(win.state.paused);
    assert.ok(win.state.nextProfit*win.state.spend > win.state.profit*win.state.nextSpend);
    assert.equal(play(game,['zero','zero','zero','zero','zero',win.state.paused],seed).won,false);
  }
  assert.equal(seen.size,3);
});

test('board decisions must satisfy quarterly revenue and the lowest reserve simultaneously',()=>{
  for(const seed of [0,17,99]){
    const r=play(management.board,['aging','deposits','pilot','steady','steady'],seed);
    assert.ok(r.won && r.state.sales>=r.state.target && r.state.low>r.state.floor);
    const slow=play(management.board,['aging','deposits','debt','steady','steady'],seed);
    assert.equal(slow.won,false);
    assert.ok(slow.state.sales<slow.state.target);
    const broke=play(management.board,['pipeline','ads','office','steady','steady'],seed);
    assert.ok(!broke.won && broke.state.low<=broke.state.floor);
  }
});

test('service recovery needs documented remedies, timely handoffs and a prevention action',()=>{
  const g=management.rescue;
  for(const seed of [0,17,29]){
    let s=g.start(seed);
    const plan=[];
    for(let i=0;i<5;i++){
      const ref=g.view(s).title;
      const [action,team]=ref.includes('charge')?['reverse','billing']:
        ref.includes('appointment')?['rebook','dispatch']:
        ref.includes('estimate')?['correct','billing']:
        ref.includes('installation')?['inspect','dispatch']:['confirm','care'];
      plan.push(action,team);
      s=g.step(g.step(s,action),team);
    }
    const final=g.view(s);
    const results=final.choices.map(c=>play(g,[...plan,c.id],seed));
    assert.ok(results.every(r=>r.state.resolved===5));
    assert.equal(results.filter(r=>r.won).length,1);
    const bad=[...plan];bad[0]='coupon';bad[2]='coupon';
    assert.ok(final.choices.every(c=>!play(g,[...bad,c.id],seed).won));
  }
});

test('exit offers separate immediate proceeds from contingent pay and honor the transition cap',()=>{
  const days=['specialist','specialist','prepare','prepare','prepare'];
  for(const seed of [0,17,99]){
    const r=play(management.exit,[...days,'cash'],seed);
    assert.ok(r.won && r.state.cleared===10 && r.state.net>=50000000 && r.state.transition<=60);
    const risky=play(management.exit,[...days,'earnout'],seed);
    assert.ok(!risky.won && risky.state.net<50000000);
    const solo=play(management.exit,[...Array(5).fill('prepare'),'cash'],seed);
    assert.ok(!solo.won && solo.state.transition>60);
    const thin=play(management.exit,[...Array(5).fill('brief'),'cash'],seed);
    assert.ok(!thin.won && thin.state.cleared<10);
  }
});
