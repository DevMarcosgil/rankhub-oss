import {test} from 'node:test';
import assert from 'node:assert/strict';
import {amountOf,compareStatement,positions} from '../src/pm/trust-model.js';

const day='2026-06-30',next='2026-07-01';
const statement={id:1,day,ending:0,difference:0,cleared:0};
const key='security-1';
const line={id:1,amount:17,day,cleared:day};
const entries=[
  {id:1,day,key,label:'Resident',line:1,amount:17,due:day},
  {id:2,day,key,label:'Resident',line:2,amount:-17},
];
test('preserves cents and rejects negative values, unsupported formats and overflow',()=>{
  assert.equal(amountOf('1000.01'),100001);
  for(const input of ['-1','1e2','12.344',0,['12'],'0.00','10000000000000']){
    assert.throws(()=>amountOf(input),{statusCode:400});
  }
  assert.throws(()=>positions([{...entries[0],amount:Number.MAX_SAFE_INTEGER},{...entries[0],id:2}]),{statusCode:422});
});
test('offsetting omissions, unreviewed imports, and mismatched clearing cannot certify a tie',()=>{
  const lines=[line,{...line,id:2,amount:-17}];
  const compare=(s,e,imports=[])=>compareStatement(s,lines,e,imports);
  assert.equal(compare(statement,[]).fundDifference,0);
  assert.equal(compare(statement,[]).ready,false);
  assert.equal(compare(statement,entries,[day]).ready,false);
  assert.equal(compare(statement,entries,[next]).ready,true);
  assert.equal(compare({...statement,cleared:1},entries).ready,false);
  assert.equal(compare({...statement,cleared:1,ending:1},entries).bankDifference,1);
  assert.equal(compare({...statement,cleared:1,ending:1},entries).ready,false);
});
test('a later clearing preserves an earlier snapshot and new entries fall in the next period',()=>{
  const lines=[{...line,cleared:null},{...line,id:2,amount:-17,day:next}];
  const before=compareStatement(statement,lines,entries.slice(0,1),[]);
  assert.equal(before.ready,true);
  assert.equal(before.snapshot.deposits,17);
  const after=compareStatement(statement,[{...line,cleared:next},lines[1]],[entries[0],{...entries[1],day:next}],[]);
  assert.deepEqual(before.snapshot,after.snapshot);
});
test('refund review dates clear on full return, follow a new deposit and can be adjusted',()=>{
  const nextReceipt={...entries[0],id:3,line:3,day:next,due:null};
  const due=rows=>positions(rows).balances[0].due;
  assert.equal(due(entries),null);
  assert.equal(due([...entries,nextReceipt]),null);
  assert.equal(due([...entries,nextReceipt,{id:4,key,day:next,line:-1,due:next,amount:0}]),next);
});
test('separate balances are mandatory for each fund and each effective date',()=>{
  assert.throws(()=>positions([entries[0],{...entries[1],key:'holding-1'}]),{statusCode:409});
  assert.throws(()=>positions([{...entries[0],day:next},entries[1]]),{statusCode:409});
  assert.throws(()=>positions([...entries,{...entries[0],id:3,reverse:1,amount:-17}]),{statusCode:409});
});
