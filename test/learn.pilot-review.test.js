import test from 'node:test';
import assert from 'node:assert/strict';
import {pilotReview, pilotReminder} from '../src/learn/pilot-review.js';

const day=(start,offset)=>new Date(Date.parse(start)+offset*86400000).toISOString().slice(0,10);
function example(startDay='2028-02-23',recorded=0,complete=false){
  const endDay=day(startDay,29);
  return {id:3,vertical:'services',idea:{id:'kit-check',unit:'jobs',measure:'Completed in one visit'},
    startDay,endDay,budgetCents:1850,hoursLimit:2,target:7,closedDay:complete?endDay:null,
    weeks:[1,2,3,4].map(week=>({week,entry:week<=recorded?{count:0}:null,
      startDay:day(startDay,(week-1)*7),endDay:week===4?endDay:day(startDay,7*week-1)})),
    totals:{recorded,complete,count:0,minutes:0,spendCents:0,overHours:false,overBudget:false}};
}

test('weekly prompts use UTC dates, distinguish a recorded zero and leave missed weeks open',()=>{
  const c=example();
  const start=pilotReview(c,[],c.startDay);
  assert.equal(start.status,'collect');
  assert.equal(start.targetGap,null);
  assert.equal(start.dueDay,'2028-02-29');
  assert.equal(pilotReview(c,[],'2028-02-29').status,'check-in');
  const late=pilotReview(c,[],'2028-03-01');
  assert.equal(late.status,'overdue');
  assert.equal(late.week,1);
  const zero=pilotReview(example(undefined,1),[],'2028-02-29');
  assert.equal(zero.targetGap,7);
  assert.equal(zero.week,2);
  assert.equal(zero.dueDay,'2028-03-07');
  const early=pilotReview(example(undefined,4),[],'2028-03-18');
  assert.equal(early.status,'collect');
  assert.equal(early.week,null);
  assert.equal(early.dueDay,c.endDay);
});

test('a limit takes priority over expansion and a full cycle still needs an owner decision',()=>{
  const c=example(undefined,4,true);
  c.closedDay=null;
  Object.assign(c.totals,{count:10,minutes:130,spendCents:1875,overHours:true,overBudget:true});
  const review=pilotReview(c,[],c.endDay);
  assert.equal(review.status,'limits');
  assert.equal(review.remainingMinutes,-10);
  assert.equal(review.remainingCents,-25);
  assert.equal(review.targetGap,0);
  assert.equal(review.dueDay,c.endDay);
  assert.equal(review.week,null);
  Object.assign(c.totals,{minutes:120,spendCents:1850,overHours:false,overBudget:false});
  assert.equal(pilotReview(c,[],c.endDay).status,'decide');
  assert.equal(pilotReview({...c,closedDay:c.endDay},[],c.endDay).status,'closed');
});

test('compare only complete, separate windows in the same business activity and measurement',()=>{
  const c=example(undefined,4,true),old=example('2027-12-18',4,true);
  old.id=1;
  Object.assign(c.totals,{count:9,minutes:100,spendCents:1100});
  Object.assign(old.totals,{count:4,minutes:110,spendCents:1000});
  const invalid=[{...old,vertical:'realty'},...['id','unit','measure'].map(k=>({...old,idea:{...old.idea,[k]:'other'}})),
    example('2028-01-25',4,true),{...old,closedDay:null},{...old,totals:{...old.totals,complete:false}}];
  const review=prior=>pilotReview(c,prior,c.endDay).comparison;
  assert.equal(review(invalid),null);
  const before=structuredClone(c);
  assert.deepEqual(review([...invalid,old]),{id:1,startDay:old.startDay,endDay:old.endDay,
    countDelta:5,spendDeltaCents:100,minutesDelta:-10});
  assert.equal(pilotReview(example(),[old],c.startDay).comparison,null);
  assert.deepEqual(c,before);
});

test('shelf shows only check-in timing, with no goals, measured outcomes or limit flags',()=>{
  const start='2028-02-23';
  assert.deepEqual(pilotReminder(start,[false,false,false,false],'2028-03-01'),
    {label:'Week 1 overdue',dueDay:'2028-02-29'});
  assert.deepEqual(pilotReminder(start,[true,true,true,true],'2028-03-23'),
    {label:'Decision ready',dueDay:'2028-03-23'});
  for(const bad of [null,{},false,'2028-02-30','not-a-date','2099-01-01'])
    assert.equal(pilotReminder(bad,[true,false,false,false],start),null);
  assert.equal(pilotReminder(start,[false,false],start),null);
});
