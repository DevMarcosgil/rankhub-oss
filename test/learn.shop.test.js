import test from 'node:test';
import assert from 'node:assert/strict';
import {shop,shopNet} from '../src/learn/shop.js';

test('unit economics use integer cents including the flat costs on each sold unit',()=>{
  assert.equal(shopNet(1000),860);
  assert.equal(shopNet(100),45);
  assert.throws(()=>shopNet(NaN));
});
test('the shop is replayable, lawful and solvent across every demand range',()=>{
  for (const seed of [0,1,6,13,19,22,65432,4294967295]){
    const replay=()=>{
      let s=shop.start(seed);
      for (const id of ['interviews','original','proof','single','search','faq','pair','repeat']){
        const v=shop.view(s);
        assert.equal(v.round,s.i+1);
        const snapshot=JSON.stringify(s);
        assert.throws(()=>shop.act(s,'fake'));
        const move=shop.act(s,id);
        assert.equal(JSON.stringify(s),snapshot);
        assert.ok(move.feedback.lesson);
        s=move.state;
        assert.equal(s.cash,shop.start(seed).cash+s.receipts-s.cost);
        assert.ok(Number.isSafeInteger(s.cash));
      }
      assert.equal(shop.view(s).choices.length,0);
      assert.throws(()=>shop.act(s,'repeat'));
      assert.ok(shop.finish(s).won,JSON.stringify(s));
      return s;
    };
    assert.deepEqual(replay(),replay());
  }
});
test('high fixed spend and weak product fit can lose and the debrief is actionable',()=>{
  let s=shop.start(5);
  for (const id of ['generic','outsourced','one','bargain','broad','ignore','new','spray']) s=shop.act(s,id).state;
  assert.equal(shop.finish(s).won,false);
  assert.ok(shop.finish(s).lessons.length>=2);
});
test('all reachable shop budgets allow a next move or a finished report across the seven markets',()=>{
 let endings=0;
 function explore(s){
   assert.ok(s.cash>=0);
   const {choices}=shop.view(s);
   if(!choices.length){
     assert.equal(s.i,shop.rounds);
     const result=shop.finish(s);
     assert.ok(result.score>=0&&result.score<=100);
     endings++;
     return;
   }
   assert.ok(choices.some(c=>!c.disabled));
   for(const c of choices){
     if(c.disabled)assert.throws(()=>shop.act(s,c.id));
     else explore(shop.act(s,c.id).state);
   }
 }
 for(let seed=0;seed<7;seed++)explore(shop.start(seed));
 assert.equal(endings,1754);
});
