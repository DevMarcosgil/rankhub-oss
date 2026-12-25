import {test} from 'node:test';
import assert from 'node:assert/strict';
import {duesDates, rollCall} from '../src/pm/association-rules.js';

test('monthly dates retain their anchor across leap years and reject invalid schedules',()=>{
  assert.deepEqual(duesDates('2028-01-31','3'),['2028-01-31','2028-02-29','2028-03-31']);
  assert.deepEqual(duesDates('2026-12-31',3),['2026-12-31','2027-01-31','2027-02-28']);
  for(const args of [['2026-01-01',0],['2026-01-01',13],['2026-02-30',2],['2026-01-01','12.0'],['9999-12-30',2],['',1]])
    assert.throws(()=>duesDates(...args),{statusCode:400});
});

test('board votes require a complete roll call, quorum and a majority of the full panel',()=>{
  const result=(...values)=>rollCall(values.map(choice=>({choice})));
  assert.equal(result().outcome,null);
  assert.equal(result('yes','yes',null).outcome,null);
  assert.equal(result('yes','yes','absent').outcome,'approved');
  assert.equal(result('yes','no').outcome,'declined');
  assert.equal(result('yes','abstain','no').outcome,'declined');
  assert.equal(result('yes','absent','absent').outcome,'no_quorum');
  assert.equal(result('yes','yes','absent','absent').outcome,'no_quorum');
  assert.equal(result('abstain','yes','yes').outcome,'approved');
});
