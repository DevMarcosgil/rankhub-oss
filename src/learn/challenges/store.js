// Each game is independent of the eight teaching tracks and their shared
// progress. One private resumable run, plus five compact debriefs per game.
import { randomInt } from 'node:crypto';
import { one,q } from '../../db.js';
import { fail,txRetry } from '../../crm/store.js';
import { challenges } from './catalog.js';
import { debriefFor } from './debrief.js';
import { management } from './management.js';
import { realty } from './realty.js';
import { services } from './services.js';

const engines={...services,...realty,...management};
const metadata=id=>{
  const game=challenges.find(c=>c.id===id);
  if(!game)fail(400,'Choose a listed challenge.');
  return game;
};
const key=id=>'quick-'+id;
function ids(s){
  const values=[s?.workspaceId,s?.projectId,s?.userId];
  if(!values.every(n=>Number.isSafeInteger(n)&&n>0))fail(403,'Sign in and choose a business.');
  return values;
}
const parse=row=>row?(typeof row.progress==='string'?JSON.parse(row.progress):row.progress):
  ({version:1,run:null,sessions:0,wins:0,best:0,history:[]});
function describe(scope,game,row){
  const data=parse(row);
  const playing=!!data.run&&!data.run.finished;
  return {...game,revision:row?.revision??0,playing,steps:data.run?.journal.length||0,
    sessions:data.sessions,wins:data.wins,best:data.best,
    href:scope.learnPath+'?project='+scope.projectId+'&tab=challenges&game='+game.id};
}
export async function challengeList(scope){
  const rows=await q(`SELECT track,revision,progress FROM ros_learning_records
    WHERE workspace_id=? AND project_id=? AND user_id=? AND track LIKE 'quick-%'`,ids(scope));
  const games=challenges.map(game=>describe(scope,game,rows.find(r=>r.track===key(game.id))));
  return {games,won:games.filter(g=>g.wins>0).length,started:games.filter(g=>g.playing).length,
    sessions:games.reduce((n,g)=>n+g.sessions,0),canWrite:scope.canWrite};
}
function detail(scope,game,row){
  const data=parse(row), {run,history}=data;
  const board=run?engines[game.id].view(run.state):null;
  const actions=scope.canWrite?(run?run.finished?['replay','start']:['choose','restart']:['start']):[];
  const previous=run&&history[run.finished?1:0];
  // The hidden scenario and RNG stay server-side. Only a same-case comparison
  // exposes the learner's previous moves.
  const entry=describe(scope,game,row);
  return {...entry,board,actions,journal:run?.journal||[],
    debrief:board?.result?debriefFor(entry,entry.revision):null,
    history:history.map(({day,score,won})=>({day,score,won})),
    comparison:previous?.seed===run?.seed&&previous ? {score:previous.score,choices:previous.choices}:null};
}
export async function challengeRead(scope,query={}){
  if(Object.keys(query).some(k=>k!=='game'))fail(400,'Use game to select a challenge.');
  if(!Object.hasOwn(query,'game'))return challengeList(scope);
  const game=metadata(query.game);
  const row=await one('SELECT revision,progress FROM ros_learning_records WHERE workspace_id=? AND project_id=? AND user_id=? AND track=?',[...ids(scope),key(game.id)]);
  return detail(scope,game,row);
}
function checkCommand(input){
  const {game,action,confirm,revision,choice,workshop,replace}=input;
  const optional=new Map([['start',['workshop']],['restart',['workshop','replace']],['replay',[]],['choose',['choice']]]);
  if(!optional.has(action)||confirm!==true||!Number.isSafeInteger(revision)||revision<0||revision>=0xffffffff||
    Object.keys(input).some(k=>!['game','action','confirm','revision',...optional.get(action)].includes(k))||
    (workshop!==undefined&&typeof workshop!=='boolean')||(action==='restart'&&replace!==true)||
    (action==='choose'&&(typeof choice!=='string'||!/^[\w-]{1,64}$/.test(choice))))
    fail(400,'Check the action and current revision. Confirm before saving or replacing a game.');
  return metadata(game);
}
function advance(game,data,input){
  const {action,workshop}=input;
  const engine=engines[game.id], prior=data.run;
  if(action!=='choose'){
    if(action==='restart'&&(!prior||prior.finished))fail(409,'There is no unfinished case to restart.');
    if(action==='replay'&&!prior?.finished)fail(409,'Finish this case before replaying it.');
    if(action==='start'&&prior&&!prior.finished)fail(409,'Resume this case or confirm a restart.');
    const seed=action==='replay'?prior.seed:workshop?17:randomInt(0x100000000);
    data.run={seed,state:engine.start(seed),finished:false,journal:[]};
    return;
  }
  if(!prior||prior.finished)fail(409,'Start a case before choosing a move.');
  const before=engine.view(prior.state);
  const chosen=before.choices.find(c=>c.id===input.choice);
  if(!chosen)fail(400,'Choose an available move for this decision.');
  const state=engine.step(prior.state,chosen.id);
  const {result}=engine.view(state);
  prior.journal.push({title:before.title,choice:chosen.id,label:chosen.label,feedback:state.feedback});
  prior.state=state;
  if(!result)return;
  prior.finished=true;
  data.sessions++;
  data.wins+=Number(result.won);
  data.best=Math.max(data.best,result.score);
  data.history.unshift({seed:prior.seed,day:new Date().toISOString().slice(0,10),score:result.score,won:result.won,
    choices:prior.journal.map(j=>({choice:j.choice,label:j.label}))});
  data.history=data.history.slice(0,5);
}
export async function challengeWrite(scope,input){
  if(!scope.canWrite)fail(403,'Write access is required to play.');
  const game=checkCommand(input),params=[...ids(scope),key(game.id)];
  return txRetry(async db=>{
    await db.run(`INSERT INTO ros_learning_records(workspace_id,project_id,user_id,track,progress)
      VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE revision=revision`,[...params,JSON.stringify(parse(null))]);
    const row=await db.get('SELECT progress,revision FROM ros_learning_records WHERE workspace_id=? AND project_id=? AND user_id=? AND track=? FOR UPDATE',params);
    if(row.revision!==input.revision)fail(409,'Progress changed in another session. Review the latest decision.');
    const data=parse(row);
    advance(game,data,input);
    const progress=JSON.stringify(data);
    if(Buffer.byteLength(progress)>192*1024)fail(409,'This case exceeded the save limit. Your previous decision is still saved.');
    await db.run('UPDATE ros_learning_records SET progress=?,revision=revision+1 WHERE workspace_id=? AND project_id=? AND user_id=? AND track=?',[progress,...params]);
    return detail(scope,game,{revision:row.revision+1,progress:data});
  });
}
