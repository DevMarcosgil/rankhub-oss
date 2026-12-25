import test from 'node:test';
import assert from 'node:assert/strict';
import { start, step } from '../src/learn/market-engine.js';
import { marketMilestones } from '../src/learn/market-milestones.js';

const setup=(vertical='services')=>({
  vertical,seed:17,turns:24,goal:'resilience',difficulty:'gentle',
  player:{name:'Private owner',cash:45000,staff:1,vans:1,stock:12,seo:25},
  rivals:[{name:'Private rival',cash:0,staff:1,vans:0,stock:0,seo:5,style:'price'}],
  areas:['Private area','Private town'].map(name=>({name,lat:30.123456,lng:null,demand:50,competition:30})),
  evidence:[{label:'Private note',detail:'Private address'}],
});
const order={area:0,ads:0,prospect:10,seo:6,hire:0,train:0,vans:0,stock:0,price:100,focus:'quality'};
const play=(options,orders)=>{
  let state=start(options);
  const history=orders.map(patch=>{
    const plan={...order,...patch};
    state=step(state,plan);
    const {cash,sales,profit,leads}=state.players[0];
    return {month:state.month,order:plan,cash,sales,profit,leads,difficulty:state.difficulty,
      monthlyProfit:state.players[0].last.profit,shares:state.areas.map(a=>a.shares[0])};
  });
  return {state,history};
};
const track=({state,history})=>marketMilestones(state,history);
const get=(t,id)=>t.items.find(row=>row.id===id);
function growth(vertical){
  return Array.from({length:24},(_,i)=>({
    hire:Number(i===0),train:i<6?(i===0?1:2):0,
    vans:Number(!i&&vertical==='services'),stock:vertical==='services'?19:0,area:i%2,
  }));
}

test('opening the solo scenario grants no badges and offers a measurable first move',()=>{
  assert.deepEqual(marketMilestones(null,[]),{earned:0,total:0,percent:0,items:[],next:null});
  const data=play(setup(),[]);
  const t=track(data);
  assert.equal(t.earned,0);
  assert.equal(t.total,12);
  assert.match(t.next.title,/solo/i);
  assert.equal(t.next.id,'launch');
  for(const badge of t.items){
    assert.equal(badge.month,null);
    assert.ok(badge.target>0);
    assert.equal(badge.earned,false);
    assert.equal(badge.active,false);
    assert.ok(badge.next.length>12);
  }
  const team=setup();
  team.player.staff=3;
  assert.doesNotMatch(track(play(team,[])).next.title,/solo/i);
});

test('a new hire counts after working a paid month and realty files count on closing',()=>{
  const plans=[{hire:1,train:1},{train:1},{}];
  const a=track(play(setup('realty'),plans.slice(0,1)));
  assert.equal(get(a,'launch').month,1);
  assert.equal(get(a,'team').earned,false);
  assert.equal(get(a,'closing').progress,1);
  assert.equal(get(a,'closing').target,2);
  assert.equal(get(a,'territory').month,null);
  const b=track(play(setup('realty'),plans));
  assert.equal(get(b,'team').month,2);
  assert.equal(get(b,'skill').month,2);
  assert.equal(get(b,'closing').month,3);
  assert.equal(get(b,'pipeline').progress,1);
  assert.equal(get(b,'delivery'),undefined);
  assert.equal(get(b,'route'),undefined);
});

test('consecutive profit and in-house delivery can lapse without erasing earned months',()=>{
  const plans=[{stock:12},{stock:10},{stock:10},{prospect:120,seo:0}];
  const t=track(play(setup(),plans));
  for(const id of ['route','profit']){
    const row=get(t,id);
    assert.equal(row.month,3,id);
    assert.equal(row.earned,true);
    assert.equal(row.active,false);
    assert.equal(row.progress,row.target);
    assert.equal(row.next,null);
  }
  assert.equal(get(t,'delivery').month,1);
  const rewind=track(play(setup(),plans.slice(0,2)));
  assert.equal(get(rewind,'profit').progress,2);
  assert.equal(get(rewind,'profit').month,null);
  const slump=track(play(setup(),[{},plans[3],{stock:12}]));
  assert.equal(get(slump,'profit').progress,1);
});

test('ties in completed work cannot claim an area, even with a rounded share advantage',()=>{
  const game=play(setup(),[{}]);
  for(const area of game.state.areas){
    area.sales=[4,4];
    area.shares=[51,49];
  }
  assert.equal(get(track(game),'territory').month,null);
  game.state.areas[1].sales=[5,4];
  assert.equal(get(track(game),'territory').month,1);
  assert.equal(get(track(game),'reach').progress,1);
  const one=setup();
  one.areas.length=1;
  assert.equal(get(track(play(one,[{stock:20},{stock:10},{stock:10}])),'reach').month,3);
});

test('a cash balance alone cannot stand in for a buyer review, loyalty or resilience',()=>{
  const options=setup();
  options.player.cash=1000000;
  const t=track(play(options,Array.from({length:8},()=>({prospect:120,seo:0}))));
  for(const id of ['delivery','search','loyalty','resilience','handover'])assert.equal(get(t,id).earned,false,id);
  assert.match(get(t,'handover').detail,/practice/i);
  assert.match(get(t,'handover').detail,/valuation/i);
});

test('both sectors can complete a full practice track, with exact first months on replay',()=>{
  for(const vertical of ['services','realty']){
    const options=setup(vertical);
    const plans=growth(vertical);
    const game=play(options,plans);
    const before=structuredClone(game);
    const t=track(game);
    assert.deepEqual(game,before);
    assert.deepEqual(t,track(JSON.parse(JSON.stringify(game))));
    assert.doesNotMatch(JSON.stringify(t),/Private|30\.123456/);
    assert.equal(t.earned,t.total,vertical+' missing '+t.items.filter(x=>!x.earned).map(x=>x.id));
    assert.equal(t.percent,100);
    assert.equal(t.next,null);
    assert.equal(new Set(t.items.map(x=>x.id)).size,t.total);
    assert.ok(get(t,'handover').month>=6);
    const early=track(play(options,plans.slice(0,5)));
    assert.equal(get(early,'handover').earned,false);
    for(const item of t.items){
      assert.ok(item.month>=1&&item.month<=24);
      const prior=track(play(options,plans.slice(0,item.month-1)));
      const earned=track(play(options,plans.slice(0,item.month)));
      assert.equal(get(prior,item.id).earned,false,item.id);
      assert.equal(get(earned,item.id).month,item.month,item.id);
      assert.equal(get(earned,item.id).percent,100);
    }
  }
});

test('the timeline runs from opening to the latest decision in original firm order without identifiers or state aliases',()=>{
  for(const vertical of ['services','realty']){
    const options=setup(vertical);
    const plans=growth(vertical).slice(0,5);
    plans[1]={...plans[1],ads:310,focus:'local'};
    const game=play(options,plans);
    const {timeline}=track(game);
    assert.deepEqual(timeline.map(row=>row.month),[0,1,2,3,4,5]);
    for(const [month,row] of timeline.entries()){
      const {state}=play(options,plans.slice(0,month));
      assert.deepEqual(row,{
        month,
        areas:state.areas.map(({sales,booked,visitors,activity})=>({sales,booked,visitors,activity})),
        firms:state.players.map(({staff,seo,reputation,profit,cash,last})=>({
          staff,seo,reputation,profit,cash,ads:last?.order.ads??0,
          area:last?.order.area??null,focus:last?.order.focus??null,
        })),
      });
    }
    assert.deepEqual(track(play(options,[])).timeline,timeline.slice(0,1));
    assert.deepEqual(track(play(options,plans.slice(0,2))).timeline,timeline.slice(0,3));
    assert.doesNotMatch(JSON.stringify(timeline),/Private|30\.123456|headline|name|evidence|order/);
    const before=structuredClone(game);
    timeline.at(-1).areas[0].sales[0]=999;
    timeline.at(-1).areas[0].booked[0]=999;
    timeline.at(-1).areas[0].visitors[0]=999;
    assert.deepEqual(game,before);
  }
});
