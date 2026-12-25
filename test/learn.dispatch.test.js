import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatch as game } from '../src/learn/dispatch.js';

const safe = ['priority','relief','standard','route','pair','both','rest','transfer'];
const workshop = ['priority','train','buffer','extra','pair','both','pickup','transfer'];
const go = (state,id) => game.act(state,id).state;
const play = (ids,seed=17) => ids.reduce(go,game.start(seed));
const choose = (state,id) => game.view(state).choices.find(c=>c.id===id);
const sum = array => array.reduce((n,x)=>n+x,0);

test('eight immutable JSON decisions survive a replay and the signed commitments are attainable',()=>{
  assert.equal(game.id,'dispatch');
  assert.equal(game.rounds,8);
  assert.equal(game.title,'Dispatch week');
  for(const seed of [-1,0.9,0x100000000,'0',NaN]) assert.throws(()=>game.start(seed));
  assert.notDeepEqual(game.start(0),game.start(1));
  for(const seed of [0,1,17,0x100000,0xffffffff]){
    let s=game.start(seed);
    assert.equal(game.finish(s).won,false);
    for(let i=0;i<8;i++){
      const snapshot=JSON.stringify(s);
      const v=game.view(s);
      assert.equal(v.round,i+1);
      assert.equal(v.progress,Math.round(i*100/8));
      assert.equal(v.metrics.length,4);
      assert.ok(v.goal&&v.heading&&v.prompt&&v.lesson);
      for(const m of [...v.metrics,...v.detail]) assert.ok(m.label&&m.value);
      for(const c of v.choices) assert.ok(c.id&&c.label&&c.detail);
      assert.ok(new Set(v.choices.map(c=>c.id)).size===v.choices.length);
      for(const id of ['constructor',null,'__proto__',{},7,...v.choices.filter(c=>c.disabled).map(c=>c.id)])
        assert.throws(()=>go(s,id));
      const next=game.act(s,safe[i]);
      assert.equal(JSON.stringify(s),snapshot);
      assert.deepEqual(next,game.act(JSON.parse(snapshot),safe[i]));
      assert.deepEqual(next,JSON.parse(JSON.stringify(next)));
      assert.ok(next.feedback.title&&next.feedback.text&&next.feedback.lesson);
      s=next.state;
    }
    assert.equal(game.view(s).progress,100);
    assert.deepEqual(game.view(s).choices,[]);
    assert.throws(()=>go(s,'transfer'));
    assert.equal(game.finish(s).won,true);
  }
});

test('a parked van needs release or a rental, an expired credential stays blocked, orientation uses two real hours',()=>{
  const start=game.start(17);
  assert.ok(choose(start,'drive').disabled);
  const hold=go(start,'regular');
  assert.match(choose(hold,'expired').disabled,/expired/i);
  assert.throws(()=>go(hold,'expired'));
  const trained=play(['regular','train','standard']);
  assert.equal(trained.capacity,6);
  const rental=go(trained,'route');
  assert.equal(rental.cost.rental,rental.job.rental);
  assert.equal(go(trained,'wait').cost.rental,0);
  assert.equal(play(safe.slice(0,4)).cost.rental,0);
  assert.equal(play(safe.slice(0,4)).capacity,8);
  const long=play(['priority','train','standard','route'],0);
  assert.match(choose(long,'pair').disabled,/hours/);
  assert.throws(()=>go(long,'pair'));
  const uncovered=play(['priority','hold','standard','route']);
  assert.ok(choose(uncovered,'first').disabled);
  assert.ok(!choose(uncovered,'partner').disabled);
});

test('held inventory cannot be double-booked, supplier arrival changes which stops fit',()=>{
  const late=play(['priority','relief','economy','route']);
  assert.equal(late.stock,5);
  assert.equal(late.held,3);
  assert.equal(late.inbound,5);
  assert.match(choose(late,'pair').disabled,/kits/);
  assert.throws(()=>go(late,'pair'));
  const onTime=play(safe.slice(0,4));
  assert.equal(onTime.stock,8);
  assert.equal(onTime.held,3);
  assert.equal(onTime.inbound,0);
  assert.ok(!choose(onTime,'pair').disabled);
  const short=play(['priority','train','standard','extra','pair']);
  assert.equal(short.stock,short.held);
  assert.ok(choose(short,'both').disabled);
  const recovery=go(go(short,'east'),'recover');
  assert.equal(recovery.held,0);
  assert.equal(recovery.rushed,1);
  assert.equal(recovery.late,1);
  assert.equal(recovery.done.length,7);
});

test('a late recovery can win, an untouched queue cannot, a high margin alone cannot pay payroll',()=>{
  const late=play(['priority','relief','economy','route','first','both','recover','transfer']);
  assert.equal(late.late,1);
  assert.equal(game.finish(late).won,true);
  const missed=play(['regular','hold','economy','wait','defer','east','rest','card']);
  assert.equal(game.finish(missed).won,false);
  const slow=play([...safe.slice(0,-1),'terms']);
  const transfer=play(safe);
  const card=play([...safe.slice(0,-1),'card']);
  assert.equal(game.finish(slow).won,false);
  assert.equal(transfer.billed,slow.billed);
  assert.ok(transfer.cash>slow.cash&&card.cash>transfer.cash);
  assert.equal(card.paid,card.billed);
  assert.equal(card.cost.fees,Math.round(card.billed*29/1000)+card.done.length*30);
  assert.equal(game.finish(play(workshop)).won,true);
  assert.equal(game.finish(play(['regular',...safe.slice(1)])).won,true);
});

test('all available paths reconcile labor, inventory, credits, cash and recognized contribution',()=>{
  let wins=0, losses=0;
  function check(s){
    assert.equal(s.cash,s.job.opening+s.paid-sum(Object.values(s.cost)));
    assert.ok(Number.isSafeInteger(s.cash)&&s.cash>=0);
    assert.ok(s.stock>=s.held&&s.held>=0);
    assert.equal(s.stock+s.inbound+s.consumed,8+s.ordered+s.rushed);
    assert.equal(s.done.length,new Set(s.done).size);
    assert.equal(s.billed,sum(s.done.map(i=>s.job.stops[i].price))-s.late*7500);
    assert.ok(s.billed>=s.paid);
    const v=game.view(s);
    assert.doesNotMatch(JSON.stringify(v),/undefined|NaN|Infinity/);
    if(s.step===8){
      const result=game.finish(s);
      const contribution=s.billed-sum(Object.values(s.cost))+s.cost.parts-s.consumed*s.job.unit;
      const booked=s.done.filter(i=>i<6).length;
      assert.equal(result.won,booked===6&&s.late<=1&&s.cash>=s.job.opening+60000&&4*contribution>=s.billed);
      assert.ok(result.score>=0&&result.score<=100&&Number.isInteger(result.score));
      assert.ok(result.title&&result.text&&result.lessons.length);
      if(result.won) wins++; else losses++;
      return;
    }
    const available=v.choices.filter(c=>!c.disabled);
    assert.ok(available.length>=1);
    for(const c of available)check(go(s,c.id));
  }
  for(const seed of [0,17,0xffffffff]) check(game.start(seed));
  assert.ok(wins>20&&losses>100);
});

test('instructor case 17 distinguishes invoice income, stock expense and cleared cash',()=>{
  const week=play(workshop);
  assert.deepEqual(week.done,[0,1,6,2,3,4,5,7]);
  assert.equal(week.billed,435100);
  assert.equal(week.consumed,13);
  assert.equal(week.job.unit,8050);
  assert.equal(week.crewHours,23);
  assert.equal(week.paid,348080);
  assert.equal(week.cash,706730);
  assert.equal(week.cost.parts,40250);
  assert.equal(sum(Object.values(week.cost)),191350);
  assert.match(game.finish(week).text,/\$1,793\.50 contribution/);
  assert.equal(game.finish(week).score,100);
  const delayed=play([...workshop.slice(0,-1),'terms']);
  assert.equal(delayed.cash,554445);
  assert.equal(delayed.billed-delayed.paid,239305);
  assert.equal(game.finish(delayed).score,80);
  assert.match(game.finish(delayed).lessons.join(' '),/\$555\.55/);
  assert.equal(game.finish(delayed).won,false);
  const card=play([...workshop.slice(0,-1),'card']);
  assert.equal(card.cost.fees,12858);
  assert.equal(card.cash,780892);
});

test('an approved partner supplies its own kits and releases the unused East allocation on completion',()=>{
  const before=play(safe.slice(0,5));
  const after=go(before,'cover');
  assert.equal(before.held,3);
  assert.equal(after.held,0);
  assert.equal(before.stock,after.stock);
  assert.equal(before.crewHours,after.crewHours);
  assert.equal(after.outsourced,2);
  assert.equal(before.cash-after.cash,104000);
  assert.equal(after.cost.partner,104000);
  const final=go(go(after,'pickup'),'transfer');
  assert.equal(final.rushed,0);
  assert.equal(final.cost.freight,2000);
  assert.equal(final.consumed,8);
  assert.equal(final.stock,3);
});

test('learners can reconcile each route quote and final costs even after leaving the earlier screens',()=>{
  const state=play(workshop.slice(0,6));
  const page=game.view(state);
  assert.ok(page.detail.some(r=>r.label==='Kit cost' && r.value==='$80.50'));
  assert.match(choose(state,'pickup').detail,/\$22\.50/);
  const final=game.view(play(workshop));
  assert.ok(final.detail.some(r=>r.label==='Van and rental' && r.value==='$329.00'));
  assert.ok(final.detail.some(r=>r.label==='Route labor' && r.value==='$1,012.00'));
});
