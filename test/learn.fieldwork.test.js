import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyExercise, assignments, career, draftFor, calendar } from '../src/learn/fieldwork.js';

const ids = ['runway','roof','studio','realty','shop','agency','dispatch','districts'];
const today = '2026-12-29';
const goal = {action:'plan', play:'brand-2', vertical:'services', baseline:'94.07', target:'50.05',
  note:'Test my mobile form with permission. Stop after one hour.', days:'7'};
const done = {action:'review', actual:'50.05', evidence:'Three test inquiries using the same device', decision:'repeat'};

test('all eight tracks lead to measurable, immediately available strategy moves',()=>{
  const found = new Set();
  for(const id of ids) {
    for(const p of assignments(id)) {
      assert.equal(p.needs.length,0);
      assert.ok(p.metric);
      assert.ok(['up','down'].includes(p.direction));
      found.add(p.id);
    }
  }
  assert.ok(found.size>=16);
  assert.ok(assignments('realty').every(p=>p.vertical==='realty'));
  assert.deepEqual(assignments('constructor'),[]);
});
test('a staged application keeps exact figures, respects direction and requires a finished run',()=>{
  const d={sessions:0};
  const update = input=>applyExercise(d,'agency',input,today);
  assert.throws(()=>update(goal),{statusCode:409});
  d.sessions=1;
  for(const args of [{target:95},{target:goal.baseline},{days:92},{days:'0'},{note:'  '},{baseline:'1e6'},
    {target:-1},{baseline:'15.111'},{play:'field-1'},{vertical:'invalid'}]) {
    assert.throws(()=>update({...goal,...args}),{statusCode:400});
  }
  update(goal);
  assert.equal(d.plan.due,'2027-01-05');
  assert.equal(d.plan.baseline,9407);
  assert.equal(d.plan.target,5005);
  assert.throws(()=>update(goal),{statusCode:409});
  assert.throws(()=>update({...done,evidence:''}),{statusCode:400});
  assert.throws(()=>update({...done,decision:'award'}),{statusCode:400});
  assert.equal(draftFor(d.plan,'services','brand-1',today),null);
  assert.equal(draftFor(d.plan,'realty','brand-2',today),null);
  assert.equal(draftFor(d.plan,'services','brand-2',today).days,7);
  const ics=calendar([{track:'agency',plan:d.plan,due:'2026-12-31',complete:false}],today);
  assert.match(ics,/DTSTART;VALUE=DATE:20270105\r\n/);
  assert.match(ics,/DTSTART;VALUE=DATE:20261231\r\n/);
  assert.doesNotMatch(ics,/mobile form|94\.07/);
  update(done);
  assert.equal(d.plan,null);
  assert.equal(d.reviews[0].hit,true);
  assert.equal(d.reviews[0].actual,5005);
  assert.throws(()=>update(done),{statusCode:409});
});
test('integer goals reject fractions, zero is an observation and private reviews are bounded',()=>{
 const d={sessions:1};
 const add=body=>applyExercise(d,'districts',body,today);
 const data={...goal,play:'reach-1',baseline:'1',target:'4'};
 assert.throws(()=>add({...data,target:'6.01'}),{statusCode:400});
 for(let i=0;i<7;i++){
   add(data);
   add({...done,actual:i,hit:'yes'});
 }
 assert.equal(d.reviews.length,5);
 assert.equal(d.reviews[0].hit,true);
 assert.equal(d.reviews[4].hit,false);
 add(data);
 assert.throws(()=>add({action:'discardPlan'}),{statusCode:400});
 add({action:'discardPlan',confirm:'yes'});
 assert.equal(d.plan,null);
});
test('career progress never counts repeated wins twice or treats real-world outcomes as credentials',()=>{
 const records=ids.map(track=>({track,sessions:0,mastered:0,total:3,wins:0,complete:false}));
 const path=career(records,'realty');
 assert.ok(path.steps.some(s=>s.id==='realty'));
 assert.ok(!path.steps.some(s=>s.id==='roof'));
 assert.equal(path.points,0);
 const record=records.find(r=>r.track===path.steps[0].id);
 Object.assign(record,{sessions:6,mastered:3,wins:4,complete:true});
 const once=career(records,'realty');
 assert.equal(once.finished,1);
 assert.ok(once.points>0 && once.next!==record.track);
 record.wins++;record.sessions++;
 assert.equal(career(records,'realty').points,once.points);
 assert.equal(career(records,'__proto__').id,'services');
});
