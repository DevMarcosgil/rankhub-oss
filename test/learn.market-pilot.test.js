import test from 'node:test';
import assert from 'node:assert/strict';
import { start, step } from '../src/learn/market-engine.js';
import { pilotIdeas } from '../src/learn/market-pilot.js';

const plan={area:0,ads:100,prospect:12,seo:4,train:0,hire:0,vans:0,stock:0,price:100,focus:'local'};
function scenario(vertical) {
  const firm={name:'Private operator',cash:60000,staff:1,vans:1,stock:12,seo:30};
  return start({seed:17,turns:12,goal:'profit',vertical,difficulty:'even',player:firm,
    rivals:[{...firm,name:'Private competitor',style:'brand'}],
    areas:[{name:'Private location',lat:34.73125,lng:-85.21367,demand:950,competition:30}],
    evidence:[{label:'Private source',detail:'Private contact'}]});
}
const ideasById=s=>Object.fromEntries(pilotIdeas(s).map(p=>[p.id,p]));

test('Ideas require a completed turn and reject unknown sectors or invalid counts',()=>{
  const opening=scenario('services');
  for(const input of [null,{},opening,{...opening,month:1}])assert.deepEqual(pilotIdeas(input),[]);
  const played=step(opening,plan);
  assert.deepEqual(pilotIdeas({...played,setup:{vertical:'other'}}),[]);
  for(const bad of [-1,1.2,NaN,null,'Private contact']){
    const s=structuredClone(played);
    s.players[0].last.search=bad;
    assert.deepEqual(pilotIdeas(s),[]);
  }
});

test('Each sector gets four stable, private, replay-safe pilot ideas with four weekly actions',()=>{
  const ids=new Set();
  for(const sector of ['services','realty']){
    let s=step(scenario(sector),plan);
    const before=structuredClone(s);
    const ideas=pilotIdeas(s);
    assert.deepEqual(s,before);
    assert.equal(ideas.length,4);
    assert.deepEqual(pilotIdeas(s),ideas);
    assert.doesNotMatch(JSON.stringify(ideas),/Private|34\.73125|85\.21367|60000|undefined|NaN|Infinity/);
    for(const idea of ideas){
      assert.match(idea.id,/^[a-z-]{1,24}$/);
      assert.ok(!ids.has(idea.id)); ids.add(idea.id);
      assert.match(idea.why,/simulat/i);
      assert.match(idea.unit,/^[a-z]+s$/);
      assert.ok(idea.title && idea.caution && idea.measure.includes(idea.unit));
      assert.equal(new Set(idea.steps).size,4);
      assert.ok(idea.steps.every(text=>text.length>25));
      assert.ok(idea.tools.length>=1&&idea.tools.length<=2);
      for(const {label,route} of idea.tools){
        assert.ok(label);
        assert.match(route,/^\/ros\/grow\/(report|scorecard|resources|stock|campaigns|territories|realty|board)$/);
      }
    }
    const original=structuredClone(ideas);
    ideas[0].steps[0]='changed'; ideas[0].tools[0].route='https://example.invalid';
    assert.deepEqual(pilotIdeas(s),original);
    for(let i=1;i<12;i++)s=step(s,plan);
    assert.deepEqual(pilotIdeas(s).map(p=>p.id),original.map(p=>p.id));
  }
});

test('Service experiments separate unconverted inquiries from requests blocked by capacity',()=>{
  const s=step(scenario('services'),plan);
  const player=s.players[0];
  Object.assign(player.last,{leads:29,bookings:10,missed:8,capacity:10,consumed:7,search:4});
  player.stock=3;
  const p=ideasById(s);
  assert.match(p['service-search'].why,/4 of 10/);
  assert.match(p['estimate-return'].why,/11 /);
  assert.match(p['crew-routing'].why,/8 /);
  assert.match(p['kit-check'].why,/7 .*3 /);
  const blocked=step(scenario('services'),{...plan,prospect:116});
  const zero=ideasById(blocked);
  assert.doesNotMatch(zero['service-search'].why,/0 of 0/);
  assert.doesNotMatch(JSON.stringify(zero),/NaN|Infinity/);
});

test('Realty pilots use signed files and the pending pipeline without treating them as closings',()=>{
  const s=step(scenario('realty'),plan);
  const player=s.players[0];
  assert.equal(player.last.sales,0);
  assert.ok(player.last.bookings>0);
  const p=ideasById(s);
  assert.match(p['file-review'].why,new RegExp(player.last.bookings+' pending'));
  assert.match(p['listing-prep'].why,/0 closings/);
  assert.doesNotMatch(JSON.stringify(p),/kits|van |\/stock|Private|\$/);
  const changed=structuredClone(s);
  changed.players[1].last.search=12345;
  changed.players[0].last.order.area='Private';
  changed.players[0].pending[0].rate=12345;
  assert.deepEqual(pilotIdeas(changed),pilotIdeas(s));
});
