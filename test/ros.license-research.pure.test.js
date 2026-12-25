import test from 'node:test';
import assert from 'node:assert/strict';
import { states } from '../src/ros/license-directory.js';
import { industries,phases,types,cycles,planChecks,nextDeadline } from '../src/ros/license-research.js';

test('all state, business stage and industry combinations start unverified, undated and with a source',()=>{
  assert.equal(states.length,51);
  let combinations=0;
  for(const region of states) {
    for(const industry of Object.keys(industries)) {
      for(const phase of Object.keys(phases)) {
        const plan=planChecks(region,industry,phase,'Example County');
        assert.ok(plan.length>=3);
        assert.equal(new Set(plan.map(x=>x.key)).size,plan.length);
        for(const entry of plan) {
          assert.equal(entry.status,'research');
          assert.equal(entry.expires,null);
          assert.equal(entry.evidence,'');
          assert.equal(entry.cadence,'none');
          assert.ok(Object.hasOwn(types,entry.type));
          assert.equal(entry.state,region.code);
          assert.ok(entry.title&&entry.notes&&entry.responsible);
          const url=new URL(entry.source);
          assert.equal(url.protocol,'https:');
          assert.equal(url.username+url.password+url.hash+url.search,'');
        }
        combinations++;
      }
    }
  }
  assert.equal(combinations,3366);
});
test('calendar math preserves original day through leap years and quarter boundaries',()=>{
  assert.equal(nextDeadline('2024-02-29','annual',29),'2025-02-28');
  assert.equal(nextDeadline('2027-02-28','annual',29),'2028-02-29');
  assert.equal(nextDeadline('2026-11-30','quarterly',30),'2027-02-28');
  assert.equal(nextDeadline('2026-11-30','semiannual',30),'2027-05-30');
  assert.equal(nextDeadline('2026-11-30','none',30),null);
  assert.equal(nextDeadline('9999-12-01','annual',1),null);
  for(const cadence of Object.keys(cycles)){
    if(cadence==='none') continue;
    let day='2024-03-31';
    for(let n=0;n<30;n++){
      const next=nextDeadline(day,cadence,31);
      assert.ok(next>day);
      assert.equal(new Date(Date.parse(next)+86400000).getUTCDate(),1);
      day=next;
    }
  }
});
