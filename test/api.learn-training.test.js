import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trainingAction, trainingCatalog } from '../src/api/learn-training.js';
import { courses, snapshot } from '../src/learn/session.js';
import { lessons } from '../src/learn/lessons.js';

const scope={projectId:23,learnPath:'/ros/learn',canManageTeam:false};
const blank=()=>courses.map(course=>snapshot(course,null));
const base={track:'agency',revision:0,confirm:true};
const plan={...base,action:'plan',vertical:'services',play:'brand-2',baseline:120.25,target:60,days:14,note:'Time the contact form.'};
const review={...base,action:'review',actual:80.5,decision:'adjust',evidence:'Tested on mobile.'};

test('the catalog exposes all real tracks, paths, current progress and a playable private sample',()=>{
  const records=blank();
  // Fastify's query parser uses an empty prototype one level above null.
  const parsed=Object.create(Object.create(null));
  const catalog=trainingCatalog(scope,parsed,records);
  assert.deepEqual(catalog.courses.map(c=>c.track),courses.map(c=>c.id));
  assert.equal(catalog.courses.length,8);
  assert.equal(catalog.comingSoon.length,15);
  assert.ok(catalog.comingSoon.every(idea=>!catalog.courses.some(c=>c.track===idea.id)));
  assert.ok(catalog.links.comingSoon.endsWith('#coming-soon'));
  assert.equal(catalog.path.id,'services');
  assert.deepEqual(catalog.paths.map(p=>p.id),['services','realty','seller']);
  assert.equal(catalog.selected,null);
  assert.equal(catalog.links.calendar,'/ros/learn?project=23&download=calendar');
  assert.equal(catalog.links.offlineGame,'/ros/learn?project=23&download=field');
  assert.equal(catalog.links.team,undefined);
  assert.equal(catalog.links.seller,undefined);
  for(const course of courses){
    const result=trainingCatalog(scope,{path:'seller',track:course.id},records);
    const s=result.selected;
    assert.equal(s.track,course.id);
    assert.equal(s.revision,0);
    assert.equal(s.game,null);
    assert.equal(s.sample.seed,17);
    assert.deepEqual(s.sample.choices,course.view(course.start(17)).choices);
    assert.equal(result.path.id,'seller');
    assert.ok(s.actions.includes('start'));
    assert.ok(!s.actions.includes('choose'));
    assert.ok(s.links.a4.includes('track='+s.track));
    assert.ok(s.links.letter.endsWith('&download=letter'));
    assert.ok(s.exercises.length>0);
    assert.equal(s.lessons.length,3);
    for(const lesson of s.lessons) {
      assert.equal(lesson.answer,undefined);
      assert.ok(lesson.choices.every(c=>!Object.hasOwn(c,'why')));
    }
  }
  assert.deepEqual(records,blank());
});

test('only a learner’s own coded training outcomes and measured exercise values are returned',()=>{
  const records=blank(), course=courses.find(c=>c.id==='agency'), learner=records.find(c=>c.track==='agency');
  const [first,second,third]=lessons.agency;
  const wrong=second.choices.find(c=>c.id!==second.answer);
  const move=course.act(course.start(17),'homes');
  const secret='NEVER-EXPORT-THIS';
  const row={round:1,key:'homes',feedback:{...move.feedback,note:secret},note:secret};
  const exercise={play:'brand-2',vertical:'services',baseline:12025,target:6000,started:'2026-01-01',due:'2026-01-15',note:secret};
  Object.assign(learner,{revision:8,seed:17,game:course.view(move.state),steps:1,playing:true,sessions:1,
    journal:[row],books:[{label:secret,file:secret}],plan:exercise,shared:true,history:[{seed:17,day:'2025-12-01',won:true,score:94,journal:[row],note:secret}],
    reviews:[{...exercise,actual:8050,decision:'adjust',evidence:secret,hit:false,day:'2026-01-14'}],
    checks:{[first.id]:{choice:first.answer,attempts:1,passed:true,note:secret},
      [second.id]:{choice:wrong.id,attempts:1,passed:false},[secret]:{attempts:12}}});
  const catalog=trainingCatalog({...scope,learnPath:'/ros/grow/learn',canManageTeam:true},{track:'agency',path:'realty'},records);
  assert.ok(!JSON.stringify(catalog).includes(secret));
  const s=catalog.selected;
  assert.ok(catalog.links.team.endsWith('&tab=team'));
  assert.ok(catalog.links.seller.endsWith('&download=seller'));
  assert.equal(catalog.links.offlineGame,'/ros/grow/learn?project=23&download=field');
  assert.equal(s.revision,8);
  assert.equal(s.plan.baseline,120.25);
  assert.equal(s.reviews[0].actual,80.5);
  assert.equal(s.history[0].score,94);
  assert.ok(s.actions.includes('choose'));
  assert.ok(s.actions.includes('restart'));
  assert.ok(s.actions.includes('review'));
  assert.ok(!s.actions.includes('start'));
  assert.equal(s.checks[first.id].passed,true);
  assert.equal(s.checks[second.id].feedback,wrong.why);
  assert.equal(s.checks[third.id],undefined);
  assert.equal(s.lessons[0].answer,first.answer);
  assert.equal(s.lessons[2].answer,undefined);
  assert.ok(s.game.choices.some(c=>c.id==='hire'));
  const limited=trainingCatalog({...scope,canWrite:false},{track:'agency'},records);
  assert.deepEqual(limited.selected.actions,[]);
  assert.equal(limited.links.offlineGame,'/ros/learn?project=23&download=field');
});

test('write requests convert only explicit, action-specific fields into personal session commands',()=>{
  const send=body=>trainingAction({...base,...body}).input;
  assert.equal(send({action:'start',workshop:true}).workshop,'yes');
  assert.equal(send({action:'restart',replace:true}).confirm,'yes');
  assert.equal(send({action:'discardPlan',discard:true}).confirm,'yes');
  assert.equal(send({action:'choose',choice:'homes'}).choice,'homes');
  assert.equal(send({action:'answer',lesson:lessons.agency[0].id,choice:'a'}).choice,'a');
  assert.equal(send({action:'replay'}).action,'replay');
  assert.equal(send(plan).baseline,120.25);
  assert.equal(send(review).actual,80.5);
});

test('read and write contracts reject unauthorized switches, type coercion and extra controls',()=>{
  for(const query of [null,[],{path:'shop'},{path:'constructor'},{track:'market'},{track:['agency']},{project:23},{format:'json'}])
    assert.throws(()=>trainingCatalog(scope,query,blank()),{statusCode:400});
  for(const bad of [null,[],Object.assign(Object.create({confirm:true}),{track:'agency',revision:0,action:'start'}),{...base,action:'start',confirm:'yes'},{...base,action:'start',confirm:false},
    {track:'agency',action:'start',revision:0}, ...[
      {action:'start',revision:'0'},{action:'start',revision:-1},{action:'start',revision:1.2},{action:'start',track:'market'},
      {action:'start',seed:17},{action:'start',workshop:'yes'},{action:'start',member:3},{action:'start',workspaceId:2},
      {action:'restart'},{action:'restart',replace:'true'},{action:'discardPlan'},{action:'discardPlan',discard:false},
      {action:'replay',workshop:true},{action:'choose',choice:[]},{action:'choose',choice:'ok',amount:90},
      {action:'answer',lesson:'unknown',choice:'a'},{action:'answer',lesson:lessons.agency[0].id,choice:'z'},
      {action:'assign',member:3},{action:'share',share:'yes'},{action:'bookmark'},{action:'remove'},
      {action:'constructor'},{action:'__proto__'}, {...plan,days:'14'},{...plan,days:92},{...plan,target:150},
      {...plan,play:'unlisted'},{...plan,note:' '},{...plan,note:'x'.repeat(241)},{...plan,note:'two\nlines'},
      {...review,decision:'publish'},{...review,actual:'2'},{...review,actual:-1},{...review,actual:1.234},
      {...review,actual:Infinity},{...review,actual:10000001},{...review,evidence:{}},
    ].map(b=>({...base,...b}))]) assert.throws(()=>trainingAction(bad),{statusCode:400});
});
