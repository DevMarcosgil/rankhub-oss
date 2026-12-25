import assert from 'node:assert/strict';
import test from 'node:test';
import * as modules from 'node:module';
import { start, step } from '../src/learn/market-engine.js';

const scope={workspaceId:11,projectId:12,userId:13,role:'owner',canManageTeam:true};
const firm={name:'PRIVATE_CLIENT',cash:24000,staff:1,stock:10,vans:1,seo:25};
const initial={
  vertical:'services',turns:12,difficulty:'even',goal:'profit',seed:17,player:firm,
  rivals:[{...firm,name:'PRIVATE_RIVAL',style:'brand'}],
  areas:[{name:'PRIVATE_AREA',lat:37.137813,lng:-101.73456,demand:53,competition:60}],
  evidence:[{label:'PRIVATE_NOTE',detail:'PRIVATE_CUSTOMER'}],
};
const order={area:0,ads:0,prospect:12,seo:4,hire:0,train:0,vans:0,stock:0,price:100,focus:'local'};
const bad={crm:true,statusCode:400},stale={crm:true,statusCode:409};
const privateData=/PRIVATE_|37\.137813|101\.73456|headline|asOf|evidence|permission/;
const clean=response=>assert.doesNotMatch(JSON.stringify(response),privateData);

// Exercise real order, simulation and export code with only storage replaced.
// Hooks are scoped to imports from this service and removed before the tests.
async function load(){
  const importer=new URL('../src/api/learn-market.js',import.meta.url).href;
  const url='data:text/javascript,'+encodeURIComponent([
    'export const io={};',
    'export const getMarket=(...args)=>io.get(...args);',
    'export const saveMarket=(...args)=>io.save(...args);',
    'export const marketSources=(...args)=>io.source(...args);',
  ].join('\n'));
  const {io}=await import(url);
  const hooks=modules.registerHooks({
    resolve(spec,ctx,next){
      if(ctx.parentURL===importer && /\/market-(sources|store)\.js$/.test(spec))return {url,shortCircuit:true};
      return next(spec,ctx);
    },
  });
  try{return {io,...await import(importer)};}finally{hooks.deregister();}
}

test('owner market API projects an anonymous, playable campaign with explicit save boundaries',
  {skip:typeof modules.registerHooks!=='function'},async t=>{
    const {io,marketRead:read,marketPreview:preview,marketWrite:write}=await load();
    const log=[];
    const game={revision:0,state:null,history:[],archive:[]};
    const source=structuredClone(initial);
    io.get=s=>{assert.deepEqual(s,scope);return game;};
    io.source=(s,vertical,...extra)=>{
      assert.deepEqual(s,scope);
      assert.deepEqual(extra,[]);
      return {...source,vertical:vertical??source.vertical};
    };
    io.save=(s,revision,action,payload)=>{
      assert.deepEqual(s,scope);
      assert.equal(revision,game.revision);
      log.push({action,payload});
      if(action==='start')game.state=start(payload);
      if(action==='step'){
        game.state=step(game.state,payload);
        const {profit,sales,leads,cash}=game.state.players[0];
        game.history.push({order:payload,profit,sales,leads,cash,month:1,monthlyProfit:profit,monthlySales:sales,
          headline:'PRIVATE_HEAD',lines:['PRIVATE_LINE'],shares:[100],areaSales:[sales],difficulty:game.state.difficulty});
      }
      game.revision++;
      return game;
    };
    const empty=await read(scope,{});
    assert.equal(empty.revision,0);
    assert.equal(empty.state,null);
    assert.match(empty.links.api,/projects\/12\/market-campaign$/);
    const setup=await read(scope,{view:'setup',vertical:'services'});
    clean(setup);
    assert.match(setup.stamp,/^[a-f0-9]{64}$/);
    assert.equal(setup.settings.areas[0].index,0);
    const seed={revision:0,vertical:'services',stamp:setup.stamp};
    const open={...seed,confirm:true,action:'start'};
    const patch={goal:'reach',player:{cash:17000},rivals:[{index:0,style:'price'}]};
    const advice=await preview(scope,{...seed,action:'advise',proposal:JSON.stringify(patch)});
    clean(advice);
    assert.equal(advice.settings.player.cash,17000);
    assert.equal(advice.settings.rivals[0].style,'price');
    source.evidence[0].detail='PRIVATE_UPDATED';
    await assert.rejects(write(scope,open),stale);
    source.evidence=initial.evidence;
    await assert.rejects(write(scope,{...open,settings:{player:{name:'PRIVATE'}}}),bad);
    await assert.rejects(write(scope,{...open,vertical:'realty'}),stale);
    assert.equal(log.length,0);
    const started=await write(scope,{...open,settings:advice.settings});
    clean(started);
    assert.equal(started.revision,1);
    assert.equal(started.state.players[0].cash,17000);
    assert.equal(started.state.setup.goal,'reach');
    assert.equal(started.state.month,0);
    assert.equal(game.state.setup.player.name,firm.name);
    await assert.rejects(read(scope,{view:'report'}),stale);
    await assert.rejects(write(scope,open),stale);

    await t.test('previews keep the original revision and compare a proposal at owner-selected intensity',async()=>{
      const draft={revision:1,order:{...order,difficulty:'tough'}};
      for(const action of ['quote','compare','hiring','coach']){
        const data=await preview(scope,{action,...draft,...(action==='coach'?{proposal:JSON.stringify({...order,ads:90})}:{})});
        clean(data);
        assert.equal(data.revision,1);
        assert.ok(data.quote.capacity>0);
        if(action==='compare')assert.equal(data.comparison.plans.length,3);
        if(action==='hiring')assert.equal(data.hiring.available,true);
        if(action==='coach'){
          assert.equal(data.order.ads,90);
          assert.equal(data.quote.upfront,90);
          assert.deepEqual(data.comparison.plans.at(-1).order,data.order);
          assert.equal(data.order.difficulty,'tough');
        }
      }
      const auto=await preview(scope,{revision:1,action:'coach',proposal:JSON.stringify(order)});
      assert.equal(auto.comparison.plans.length,4);
      await assert.rejects(preview(scope,{revision:1,action:'coach',proposal:JSON.stringify(draft.order)}),bad);
      await assert.rejects(preview(scope,{action:'quote',...draft,revision:0}),stale);
      assert.equal(log.length,1);
    });

    await t.test('strict request shapes reject extra fields and string coercions before saving',async()=>{
      const turn={action:'step',confirm:true,revision:1,order};
      for(const input of [null,[],{}, {...turn,revision:'1'},{...turn,confirm:1},{...turn,revision:1.2},
        {...turn,action:'refresh'},{...turn,action:'constructor'},{...turn,month:0},{...turn,projectId:13},
        {...turn,order:{...order,price:'100'}},{...turn,order:{...order,cash:100}},{...turn,order:{area:0}},
        {action:'rewind',confirm:true,revision:1,month:'0'},{action:'fork',confirm:true,revision:1,id:0,month:0}]){
        await assert.rejects(write(scope,input),bad);
      }
      for(const q of [{view:'map',month:'01'},{view:'map',month:'2'},{view:'setup',vertical:['realty']},
        {view:'history',csv:true},{view:'report',csv:'on'},{view:'__proto__'},{projectId:11}]){
        await assert.rejects(read(scope,q),bad);
      }
      await assert.rejects(preview(scope,{action:'quote',revision:1,order,proposal:'x'}),bad);
      assert.equal(log.length,1);
    });

    const played=await write(scope,{revision:1,confirm:true,action:'step',order:started.order});
    assert.equal(played.state.month,1);
    clean(played);
    game.archive=[{id:2,month:1,turns:12,goal:'profit',vertical:'services',difficulty:'even',profit:0,
      cash:100,sales:1,leads:3,reason:'replay',won:null,sameSetup:false,headline:'PRIVATE_HEAD',name:'PRIVATE_ARCHIVE'}];
    for(const view of ['state','history','report','milestones','map'])clean(await read(scope,{view}));
    const report=await read(scope,{view:'report',csv:'true'});
    clean(report);
    assert.match(report.csv,/Monthly profit/);
    assert.equal((await read(scope,{view:'report',csv:false})).csv,undefined);
    const history=await read(scope,{view:'history'});
    assert.equal(history.archive[0].id,2);
    assert.equal(history.history[0].order.price,started.order.price);
    assert.equal((await read(scope,{view:'map'})).timeline.length,2);
    assert.deepEqual((await read(scope,{view:'map',month:'0'})).timeline.map(r=>r.month),[0]);
    assert.ok((await read(scope,{view:'milestones'})).milestones.earned>0);
    assert.equal(log.length,2);
    for(const cmd of [{action:'fork',id:2,month:1},{action:'rewind',month:0},{action:'replay'}]){
      await write(scope,{revision:game.revision,confirm:true,...cmd});
    }
    assert.deepEqual(log.slice(-3),[
      {action:'fork',payload:{id:2,month:1}},{action:'rewind',payload:0},{action:'replay',payload:null},
    ]);
  });
