// Private practice only. The route verifies API permissions. The learning
// store rechecks owner/project access and serializes every confirmed change.
import { createHash } from 'node:crypto';
import { fail } from '../crm/store.js';
import { marketSources } from '../learn/market-sources.js';
import { getMarket, saveMarket } from '../learn/market-store.js';
import { advise, advisorBrief, adviseOrder } from '../learn/market-advisor.js';
import { quote } from '../learn/market-engine.js';
import { compare } from '../learn/market-compare.js';
import { hiringOutlook } from '../learn/market-hiring.js';
import { channelOutlook } from '../learn/market-channels.js';
import { strategyOutlook } from '../learn/market-strategy.js';
import { territoryOutlook } from '../learn/market-opportunities.js';
import { marketMilestones } from '../learn/market-milestones.js';
import { marketReport, marketReportCsv } from '../learn/market-report.js';

const views={state:[],setup:['vertical'],history:[],map:['month'],report:['csv'],milestones:[]};
const previews={
  quote:['order'],compare:['order'],hiring:['order'],outlook:['order','settings'],channels:['order','settings'],territories:['order'],
  coach:['order','proposal'],advise:['vertical','stamp','proposal'],
};
const writes={start:['vertical','stamp','settings'],step:['order'],fork:['id','month'],rewind:['month'],replay:[]};
const orders=['area','ads','prospect','seo','hire','train','vans','stock','price','focus','difficulty'];
const business=['cash','staff','vans','stock','seo'];
const outcomes=['profit','cash','sales','leads'];
const isObject=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const pick=(row,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]));
const invalid=()=>fail(400,'Check the market request fields and types.');
function fields(value,allowed){
  if(!isObject(value)||Object.keys(value).some(k=>!allowed.includes(k)||value[k]===undefined))invalid();
}
function variant(table,key){
  if(typeof key!=='string'||!Object.hasOwn(table,key))invalid();
  return table[key];
}
function integer(value,min,max){
  if(!Number.isSafeInteger(value)||value<min||value>max)invalid();
  return value;
}
function vertical(value){
  if(!['services','realty'].includes(value))invalid();
  return value;
}
function body(input,table){
  if(!isObject(input))invalid();
  const extras=variant(table,input.action);
  fields(input,['action','revision',...(table===writes?['confirm']:[]),...extras]);
  integer(input.revision,0,0xffffffff-1);
  if(table===writes && input.confirm!==true)fail(400,'Confirm changes to the practice campaign.');
  if(extras.includes('vertical')){
    vertical(input.vertical);
    if(typeof input.stamp!=='string'||!/^[0-9a-f]{64}$/.test(input.stamp))invalid();
  }
  if(extras.includes('id'))integer(input.id,1,0xffffffff);
  if(extras.includes('month'))integer(input.month,0,48);
  if(extras.includes('proposal') && (typeof input.proposal!=='string'||!input.proposal.length||input.proposal.length>4096))invalid();
  if(extras.includes('order') && (input.action!=='coach'||input.order!==undefined)){
    fields(input.order,orders);
    if(!orders.every(k=>k==='difficulty'||Object.hasOwn(input.order,k)))invalid();
  }
  if(input.settings!==undefined && !isObject(input.settings))invalid();
  if((input.action==='outlook'||input.action==='channels') && input.settings!==undefined){
    fields(input.settings,['months','reserve','goal']);
    const {months,reserve,goal}=input.settings;
    if(months!==undefined && ![3,6,12].includes(months))invalid();
    if(reserve!==undefined)integer(reserve,0,1000000);
    if(goal!==undefined && !['profit','reach','resilience'].includes(goal))invalid();
  }
}
function base(scope,game){
  const api='/api/v1/projects/'+scope.projectId+'/market-campaign';
  return {revision:game.revision,links:{api,preview:api+'/preview',campaign:'/ros/grow/learn?project='+scope.projectId+'&tab=market'}};
}
async function current(scope,input){
  const game=await getMarket(scope);
  if(input.revision!==game.revision)fail(409,'Reload the campaign before continuing.');
  return game;
}
function requireState(game,playing=false){
  if(!game.state)fail(409,'Start a campaign first.');
  if(playing && game.state.result)fail(409,'Replay the completed campaign before planning a new month.');
  return game.state;
}

// Only editable numeric and fixed-choice settings cross the API boundary.
// Names, locations and source notes remain in the native owner interface.
function settings(setup){
  return {goal:setup.goal,difficulty:setup.difficulty,turns:setup.turns,
    player:pick(setup.player,business),
    rivals:setup.rivals.map((r,index)=>({index,...pick(r,business),style:r.style})),
    areas:setup.areas.map(({demand,competition},index)=>({index,demand,competition}))};
}
async function fresh(scope,industry,expected){
  const setup=await marketSources(scope,industry);
  const stamp=createHash('sha256').update(JSON.stringify([scope.workspaceId,scope.projectId,scope.userId,setup])).digest('hex');
  if(expected!==undefined && stamp!==expected)fail(409,'The source snapshot changed. Request a fresh setup and review it before starting.');
  return {setup,stamp};
}
function draft(scope,game,{setup,stamp}){
  return {...base(scope,game),stamp,vertical:setup.vertical,settings:settings(setup),brief:advisorBrief(setup)};
}

function summary(game){
  return {
    history:game.history.map(h=>({
      ...pick(h,['month','difficulty',...outcomes,'monthlyProfit','monthlySales','shares','areaSales']),
      order:pick(h.order,orders),
    })),
    archive:game.archive.map(a=>pick(a,['id','month','turns','goal','difficulty','vertical','won','sameSetup','reason',...outcomes])),
  };
}

function suggested(s){
  return {area:s.players[0].last?.order.area??0,ads:0,prospect:12,seo:4,hire:0,train:0,
    vans:0,stock:0,price:100,focus:'local',difficulty:s.difficulty};
}

function position(scope,game){
  const s=game.state;
  const common={...base(scope,game),...summary(game)};
  if(!s)return {...common,state:null,order:null,brief:null};
  const players=s.players.map((p,index)=>({
    index,...pick(p,[...business,'style','profit','sales','leads','bookings','skill','reputation','revenue','costs','pendingCash','repeat','referrals']),
    pending:p.pending.map(row=>pick(row,['due','area','count','rate'])),
    last:p.last?{...pick(p.last,['leads','bookings','sales','revenue','costs','profit','capacity','missed',
      'subcontracted','search','paid','outreach','repeat','referrals','outlay','fixed']),order:pick(p.last.order,orders)}:null,
  }));
  const state={
    setup:{vertical:s.setup.vertical,...settings(s.setup)},month:s.month,difficulty:s.difficulty,players,
    areas:s.areas.map((a,index)=>({index,...pick(a,['demand','competition','shares','sales','booked','visitors','activity'])})),
    goals:s.goals.map(({id,met})=>({id,met})),result:s.result?{won:s.result.won}:null,
  };
  return {...common,state,order:s.result?null:suggested(s),brief:advisorBrief(s.setup,s)};
}

export async function marketRead(scope,query={}){
  if(!isObject(query))invalid();
  const view=query.view===undefined?'state':query.view;
  fields(query,['view',...variant(views,view)]);
  if(query.vertical!==undefined)vertical(query.vertical);
  if(query.csv!==undefined && ![true,false,'true','false'].includes(query.csv))invalid();
  let month=query.month;
  if(month!==undefined){
    if(typeof month==='string' && /^(0|[1-9]\d?)$/.test(month))month=Number(month);
    integer(month,0,48);
  }
  const game=await getMarket(scope);
  if(view==='state')return position(scope,game);
  if(view==='setup')return draft(scope,game,await fresh(scope,query.vertical));
  const common=base(scope,game);
  if(view==='history')return {...common,...summary(game)};
  const state=requireState(game);
  if(view==='report'){
    const report=marketReport(game);
    if(!report)fail(409,'Play a month before requesting the board report.');
    return {...common,report,...(query.csv===true||query.csv==='true'?{csv:marketReportCsv(report)}:{})};
  }
  if(month>state.month)fail(400,'Choose a month already played.');
  const {timeline,...milestones}=marketMilestones(state,game.history);
  if(view==='map')return {...common,timeline:month===undefined?timeline:[timeline[month]]};
  return {...common,milestones};
}

export async function marketPreview(scope,input){
  body(input,previews);
  const game=await current(scope,input);
  if(input.action==='advise'){
    const {setup,stamp}=await fresh(scope,input.vertical,input.stamp);
    return draft(scope,game,{stamp,setup:advise(setup,input.proposal).setup});
  }
  const s=requireState(game,true);
  const baseline=quote(s,input.order??suggested(s));
  const result={...base(scope,game),order:baseline.order,quote:baseline};
  if(input.action==='outlook')return {...result,outlook:await strategyOutlook(s,baseline.order,input.settings)};
  if(input.action==='channels')return {...result,channels:await channelOutlook(s,baseline.order,input.settings)};
  if(input.action==='territories')return {...result,opportunities:territoryOutlook(s,baseline.order)};
  if(input.action==='hiring')return {...result,hiring:hiringOutlook(s,baseline.order)};
  if(input.action==='compare')return {...result,comparison:compare(s,baseline.order)};
  if(input.action==='coach'){
    const proposal=adviseOrder(s,input.proposal);
    const plan=quote(s,{...proposal,difficulty:baseline.order.difficulty});
    return {...result,order:plan.order,quote:plan,comparison:compare(s,baseline.order,plan.order)};
  }
  return result;
}

export async function marketWrite(scope,input){
  body(input,writes);
  const game=await current(scope,input);
  let payload=null;
  if(input.action==='start'){
    const {setup}=await fresh(scope,input.vertical,input.stamp);
    payload=input.settings===undefined?setup:advise(setup,JSON.stringify(input.settings)).setup;
  }else{
    const s=requireState(game,input.action==='step');
    if(input.action==='step')payload=quote(s,input.order).order;
    if(input.action==='rewind')payload=input.month;
    if(input.action==='fork')payload={id:input.id,month:input.month};
  }
  // saveMarket checks the revision again under lock, including first saves.
  return position(scope,await saveMarket(scope,input.revision,input.action,payload));
}
