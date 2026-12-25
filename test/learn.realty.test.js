import test from 'node:test';
import assert from 'node:assert/strict';
import { realty } from '../src/learn/realty.js';

const replay = value => JSON.parse(JSON.stringify(value));
const bestOpening = state => state.markets.find(m=>m.quarterSales >= 14 && m.offices <= 8).id;
const steady = state => [bestOpening(state),'review','referrals','criteria','market','follow','clean','credit','regular'];
const expensive = state => [state.markets.find(m=>m.quarterSales < 10).id,'public','mail','consult','premium','follow','finance','repair','regular'];
function play(seed,policy,count=9) {
  let s=realty.start(seed);
  const moves=policy(s);
  for (const id of moves.slice(0,count)) s=realty.act(s,id).state;
  return s;
}

test('the nine-stage scenario replays from JSON and rejects unknown, disabled and late moves atomically',()=>{
  assert.equal(realty.id,'realty');
  assert.equal(realty.unit,'Stage');
  assert.equal(realty.rounds,9);
  let s=realty.start(0);
  assert.deepEqual(s,realty.start(0));
  assert.notDeepEqual(realty.view(s),realty.view(realty.start(0xffffffff)));
  const moves=steady(s), headings=new Set();
  let blocked=0;
  for(let i=0;i<9;i++) {
    const prior=replay(s);
    const v=realty.view(s);
    assert.equal(v.round,i+1);
    assert.ok(v.goal && v.prompt && v.lesson && v.heading);
    headings.add(v.heading);
    assert.ok(v.metrics.length>=3);
    assert.ok(v.progress>=0 && v.progress<100);
    assert.ok(v.choices.filter(c=>!c.disabled).length>=2);
    assert.equal(new Set(v.choices.map(c=>c.id)).size,v.choices.length);
    for (const c of v.choices) {
      assert.match(c.id,/^[a-z]+(?:-[a-z]+)*$/);
      assert.ok(c.label && c.detail);
      if (c.disabled) {
        blocked++;
        assert.equal(typeof c.disabled,'string');
        assert.throws(()=>realty.act(s,c.id));
      }
    }
    for(const bad of [null, [], {}, '__proto__', 'not-an-action']) assert.throws(()=>realty.act(s,bad));
    const next=realty.act(s,moves[i]);
    assert.deepEqual(s,prior);
    assert.deepEqual(next,realty.act(prior,moves[i]));
    assert.deepEqual(next,replay(next));
    for(const key of ['title','text','lesson']) assert.ok(next.feedback[key].length>10);
    s=next.state;
  }
  assert.equal(headings.size,9);
  assert.ok(blocked>=3);
  const done=realty.view(s);
  assert.deepEqual(done.choices,[]);
  assert.equal(done.progress,100);
  assert.equal(done.round,9);
  assert.equal(s.done,true);
  assert.throws(()=>realty.act(s,'regular'));
  assert.deepEqual(realty.finish(s),realty.finish(replay(s)));
  assert.ok(realty.finish(s).lessons.length>=3);
});

test('market cards disclose different turnover, supply, competition and costs using the underlying counts',()=>{
  const seen=new Set();
  for(let seed=0;seed<32;seed++){
    const s=realty.start(seed),v=realty.view(s);
    seen.add(bestOpening(s));
    const alternatives=[];
    for(const m of s.markets) {
      const c=v.choices.find(c=>c.id===m.id);
      assert.ok(c.detail.includes((100*m.yearSales/m.homes).toFixed(1)+'%'));
      assert.ok(c.detail.includes((3*m.active/m.quarterSales).toFixed(1)+' months'));
      assert.ok(c.detail.includes(m.offices+' offices'));
      const picked=realty.act(s,c.id).state;
      alternatives.push(picked.market.valueCents);
      assert.equal(picked.market.id,m.id);
    }
    assert.ok(new Set(alternatives).size>1);
  }
  assert.equal(seen.size,3);
});

test('permission and fair-housing safeguards explain the boundary before any decision',()=>{
  const data=realty.view(play(8,steady,1));
  assert.match(JSON.stringify(data),/MLS/);
  assert.match(data.choices.find(c=>c.disabled).disabled,/permission|authorization|licen/i);
  const lead=realty.view(play(8,steady,2));
  assert.match(lead.choices.find(c=>c.disabled).disabled,/consent/i);
  const housing=realty.view(play(8,steady,3));
  assert.match(JSON.stringify(housing),/fair housing/i);
  assert.match(housing.choices.find(c=>c.disabled).disabled,/steer|protected/i);
});

test('fees stay contingent until cleared and receipts, seller proceeds and spending reconcile exactly',()=>{
  for(let seed=1;seed<=120;seed++){
    const listed=play(seed,steady,6);
    assert.equal(listed.pendingCents,0);
    const signed=realty.act(listed,'clean').state;
    const before=realty.act(signed,'credit').state;
    assert.equal(before.sellerNetCents,signed.sellerNetCents-signed.repairCents);
    for(const s of [signed,before]){
      assert.equal(s.collectedCents,0);
      assert.equal(s.pendingCents,Math.round(s.feeCents*s.sharePercent/100)-s.fileCents);
      assert.equal(s.cashCents,s.openingCents-s.spentCents);
    }
    const paid=realty.act(before,'regular').state;
    assert.equal(paid.collectedCents,before.pendingCents);
    assert.equal(paid.pendingCents,0);
    assert.equal(paid.cashCents,paid.openingCents-paid.spentCents+paid.collectedCents);
    assert.equal(paid.profitCents,paid.collectedCents-paid.spentCents);
    assert.ok(paid.closeDay<=paid.payDay);
    assert.equal(realty.finish(paid).won,true,'seed '+seed);
  }
});

test('risky timelines can run out of cash or miss collection and different offers can favor different sellers',()=>{
  let late=0, short=0, smaller=0, larger=0;
  for(let seed=0;seed<140;seed++) {
    const gamble=play(seed,expensive), report=realty.finish(gamble);
    if (gamble.payDay>90) {
      late++;
      assert.equal(gamble.collectedCents,0);
      assert.equal(report.won,false);
      assert.ok(gamble.pendingCents>0);
    }
    if(gamble.lowCents<0) { short++; assert.equal(report.won,false); }
    const listed=play(seed,steady,6);
    const clean=realty.act(listed,'clean').state;
    const lender=realty.act(listed,'finance').state;
    assert.ok(lender.closeDay>clean.closeDay);
    if (lender.sellerNetCents<clean.sellerNetCents) smaller++;
    if (lender.sellerNetCents>clean.sellerNetCents) larger++;
  }
  assert.ok(late && short && smaller && larger);
});

test('all reachable choices sampled across seeds stay deterministic and keep cents integral',()=>{
  const moves=new Set();
  for(let seed=0;seed<200;seed++) {
    let s=realty.start(seed);
    for(let step=0;step<9;step++) {
      const v=realty.view(s);
      const options=v.choices.filter(c=>!c.disabled);
      for(const c of options) moves.add(c.id);
      s=realty.act(s,options[(seed+step*7)%options.length].id).state;
      for(const [k,val] of Object.entries(s)) if(k.endsWith('Cents')) assert.ok(Number.isSafeInteger(val),k);
      assert.ok(s.day<=90);
      assert.deepEqual(s,replay(s));
    }
    const result=realty.finish(s);
    assert.ok(result.title && result.text && Number.isInteger(result.score));
    assert.ok(result.score>=0 && result.score<=100);
    assert.equal(typeof result.won,'boolean');
  }
  assert.ok(moves.size>=25);
});

test('reported office concentration excludes uncredited listing sides and remains a valid share',()=>{
  let missing=0;
  for(let seed=0;seed<50;seed++) {
    const s=realty.start(seed);
    for (const market of s.markets) {
      assert.ok(market.credited>0 && market.credited<=market.yearSales);
      assert.ok(market.leaderSales>0 && market.leaderSales<=market.credited-market.offices+1);
      const card=realty.view(s).choices.find(c=>c.id===market.id);
      assert.ok(card.detail.includes((100*market.leaderSales/market.credited).toFixed(1)+'%'));
      assert.ok(card.detail.includes((market.yearSales-market.credited)+' uncredited'));
      if(market.credited<market.yearSales) missing++;
    }
  }
  assert.ok(missing>0);
});

test('expedited payout can change whether the commission clears within the quarter',()=>{
  let changed=0;
  for(let seed=0;seed<300;seed++) {
    const pending=play(seed,s=>[bestOpening(s),'review','mail','criteria','premium','follow','finance','credit'],8);
    const regular=realty.act(pending,'regular').state;
    const rush=realty.act(pending,'priority').state;
    if(regular.pendingCents && rush.collectedCents) {
      changed++;
      assert.equal(regular.pendingCents,rush.collectedCents);
      assert.equal(regular.sellerNetCents,rush.sellerNetCents);
      assert.ok(rush.payDay<=90 && regular.payDay>90);
    }
  }
  assert.ok(changed>0);
});

test('a completed but unpaid closing is distinguishable from a sale still under contract',()=>{
  const delayed=state=>[bestOpening(state),'review','mail','criteria','premium','follow','finance','credit','regular'];
  const statuses = new Set();
  for(let seed=0;seed<80;seed++) {
    for(const strategy of [steady,delayed,expensive]) {
      const result=play(seed,strategy);
      const metric=realty.view(result).metrics[2];
      const expected=result.payDay<=90?'Cleared':result.closeDay<=90?'Due from broker':'Contingent';
      assert.equal(metric.label,expected);
      statuses.add(expected);
      assert.equal(result.ledger.reduce((n,row)=>n+row.receivedCents-row.expenseCents,result.openingCents),result.cashCents);
    }
  }
  assert.equal(statuses.size,3);
});
