import { fail, idOf, str, txRetry } from '../crm/store.js';
import { strategyCatalog,paths } from './strategy-catalog.js';
import { utcToday } from './realty-import.js';

const text=(value,label,max=240)=>str(value,{label,min:1,max});
const ids=(s,v)=>[s.workspaceId,s.projectId,v];
const decode=x=>typeof x==='string'?JSON.parse(x):x;
const scope='workspace_id=? AND project_id=? AND vertical=?';
function number(value,label,max=10000000) {
  const raw=text(value,label,16);
  if(!/^\d+(\.\d{1,2})?$/.test(raw)||Number(raw)>max) fail(400,'Check '+label+' and use at most two decimal places.');
  const [units,decimal='']=raw.split('.');
  return Number(units)*100+Number(decimal.padEnd(2,'0'));
}
function resources(input){
  const cash=number(input.cash,'USD');
  const hours=number(input.hours,'hours',100000);
  return {cash,hours};
}
export async function readSeason(db,s,vertical) {
  const tracks=strategyCatalog(vertical);
  const tasks=tracks.flatMap(t=>t.plays);
  const args=ids(s,vertical);
  const row=await db.get(`SELECT revision,season,aim,cash_cents,hours_hundredths,DATE_FORMAT(opened,'%Y-%m-%d') started
    FROM strategy_seasons WHERE ${scope}`,args);
  const season=row?.season||0;
  const rawEarned=(await db.all(`SELECT DISTINCT play FROM strategy_moves WHERE ${scope} AND earned=1`,args)).map(x=>x.play);
  const earned=[];
  for(const p of tasks) if(rawEarned.includes(p.id)&&p.needs.every(n=>earned.includes(n))) earned.push(p.id);
  const entries=await db.all(`SELECT id,play,season,market,area_id,reserved_cents,reserved_hours,objective,resolution,
    earned,DATE_FORMAT(due,'%Y-%m-%d') dueOn,DATE_FORMAT(closed_at,'%Y-%m-%d') finished
    FROM strategy_moves WHERE ${scope} AND season=? ORDER BY id DESC`,[...args,season]);
  const moves=entries.map(x=>({
    id:x.id,play:x.play,title:tasks.find(p=>p.id===x.play)?.title||x.play,market:x.market,area:x.area_id,
    cash:Number(x.reserved_cents),hours:x.reserved_hours,objective:decode(x.objective),result:decode(x.resolution),
    earned:!!x.earned,due:x.dueOn,finished:x.finished,overdue:!x.finished&&x.dueOn<utcToday(),
  }));
  const active=moves.filter(m=>!m.finished);
  const available=tasks.filter(p=>p.needs.every(n=>earned.includes(n))&&!active.some(a=>a.play===p.id)).map(p=>p.id);
  const used=k=>moves.reduce((n,m)=>n+(m.result||m)[k],0);
  const cash=Number(row?.cash_cents||0),hours=row?.hours_hundredths||0;
  const victories=Object.keys(paths).filter(k=>tracks.filter(t=>t.aim===k).some(t=>earned.includes(t.key+'-5')));
  return {vertical,season,revision:row?.revision||0,started:row?.started,aim:row?.aim||'growth',tracks,earned,available,active,
    victories,cash,hours,cashLeft:cash-used('cash'),hoursLeft:hours-used('hours'),closed:moves.filter(m=>m.finished)};
}
export const getSeason=(s,v)=>txRetry(db=>readSeason(db,s,v));

async function allocate(db,args,view,b){
  const {cash,hours}=resources(b);
  if(!hours||typeof b.aim!=='string'||!Object.hasOwn(paths,b.aim)) fail(400,'Set your objective and available hours.');
  const next=b.action==='next';
  if(next&&(!view.season||view.active.length||!view.closed.length)) fail(409,'Review every commitment before opening the next season.');
  const reason=view.season?text(b.reason,'Reason for budget or season change'):'Opening allocation';
  if(!next&&(cash<view.cash-view.cashLeft||hours<view.hours-view.hoursLeft)) fail(409,'Cover existing commitments before reducing a limit.');
  const season=next?view.season+1:view.season||1;
  await db.run(`INSERT INTO strategy_seasons(workspace_id,project_id,vertical,revision,season,aim,cash_cents,hours_hundredths,opened)
    VALUES (?,?,?,?,?,?,?,?,UTC_DATE()) ON DUPLICATE KEY UPDATE revision=VALUES(revision),
    opened=IF(season=VALUES(season),opened,UTC_DATE()),season=VALUES(season),aim=VALUES(aim),
    cash_cents=VALUES(cash_cents),hours_hundredths=VALUES(hours_hundredths)`,
    [...args,view.revision+1,season,b.aim,cash,hours]);
  return {cash,hours,reason,season,aim:b.aim};
}

async function queue(db,args,view,b) {
  const track=view.tracks.find(t=>t.plays.some(p=>p.id===b.play));
  const task=track?.plays.find(p=>p.id===b.play);
  if(!task) fail(400,'Choose a decision for this industry.');
  if(!view.available.includes(task.id)) fail(409,'Finish the prerequisite or the open turn first.');
  if(view.active.length>=3) fail(409,'Review one of the three active decisions first.');
  if(view.closed.length>=150) fail(409,'Complete the season before starting another decision.');
  const {cash,hours}=resources(b);
  if(!hours) fail(400,'Reserve time for this decision.');
  if(cash>view.cashLeft||hours>view.hoursLeft) fail(409,'There is not enough uncommitted cash or time in this season.');
  const baseline=number(b.baseline,'baseline'),target=number(b.target,'target');
  if(task.whole&&(baseline%100||target%100)) fail(400,'Use whole numbers for counts.');
  if((task.direction==='up'?baseline>=target:baseline<=target)||(task.metric.includes('percent')&&Math.max(baseline,target)>10000))
    fail(400,'Set an improvement in the indicated direction. Percentages cannot exceed 100.');
  const days=idOf(b.days,'Review days');
  if(days>91) fail(400,'Choose a review date within 91 days.');
  let area=null, market='Business-wide';
  if(view.vertical==='realty') market=str(b.market,{label:'Market',max:90})||market;
  else if(b.area) {
    area=idOf(b.area,'Territory');
    const a=await db.get('SELECT name FROM strategy_areas WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL',[args[0],args[1],area]);
    if(!a) fail(404,'Territory not found.');
    market=a.name;
  }
  const objective={owner:text(b.owner,'Accountable person',80),note:text(b.note,'Plan'),baseline,target,
    metric:task.metric,whole:task.whole,direction:task.direction,role:track.role};
  const insert=await db.run(`INSERT INTO strategy_moves(workspace_id,project_id,vertical,season,play,area_id,market,
    reserved_cents,reserved_hours,objective,due) VALUES (?,?,?,?,?,?,?,?,?,?,DATE_ADD(UTC_DATE(),INTERVAL ? DAY))`,
    [...args,view.season,task.id,area,market,cash,hours,JSON.stringify(objective),days]);
  return {id:insert.insertId,play:task.id,cash,hours};
}

async function resolve(db,args,view,b) {
  const id=idOf(b.id,'Move');
  const edit=b.action==='correct';
  const move=(edit?view.closed:view.active).find(m=>m.id===id);
  if(!move) fail(409,'That decision is no longer available. Refresh the board.');
  const {cash,hours}=resources(b);
  const stop=edit?move.result.stopped:b.action==='stop';
  const actual=stop?null:number(b.actual,'result');
  if(move.objective.metric.includes('percent')&&actual>10000) fail(400,'Enter a percentage from zero to 100.');
  const {target,direction}=move.objective;
  const met=!stop&&(direction==='up'?actual>=target:actual<=target);
  const task=view.tracks.flatMap(t=>t.plays).find(t=>t.id===move.play);
  if(task?.whole&&actual!=null&&actual%100) fail(400,'Use a whole number for this result.');
  const earned=!!task&&met&&cash<=move.cash&&hours<=move.hours&&task.needs.every(n=>view.earned.includes(n));
  const result={cash,hours,actual,met,stopped:stop,evidence:text(b.evidence,'Evidence or stop reason')};
  // Never leave a dependent milestone earned on the strength of a corrected prerequisite.
  if(edit&&move.earned&&!earned){
    const other=await db.get(`SELECT id FROM strategy_moves WHERE ${scope} AND play=? AND earned=1 AND id<>? LIMIT 1`,[...args,move.play,id]);
    const affected=new Set([move.play]);
    for(const p of view.tracks.flatMap(t=>t.plays)) if(p.needs.some(n=>affected.has(n))) affected.add(p.id);
    affected.delete(move.play);
    if(!other&&affected.size){
      if(view.active.some(m=>affected.has(m.play))) fail(409,'Resolve dependent moves before correcting their prerequisite.');
      await db.run(`UPDATE strategy_moves SET earned=0 WHERE ${scope} AND season=? AND play IN (?)`,[...args,view.season,[...affected]]);
    }
  }
  await db.run(`UPDATE strategy_moves SET resolution=?,earned=?,closed_at=COALESCE(closed_at,UTC_TIMESTAMP(3))
    WHERE ${scope} AND season=? AND id=?`,[JSON.stringify(result),earned?1:0,...args,view.season,id]);
  return {id,result,earned,...(edit?{previous:move.result,reason:text(b.reason,'Correction reason')}:{})};
}

export function takeAction(s,v,b) {
  return txRetry(async db=>{
    const args=ids(s,v);
    if(!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',args.slice(0,2))) fail(404,'Business not found.');
    const view=await readSeason(db,s,v);
    if(String(view.revision)!==text(b.revision,'Version',12)) fail(409,'This plan changed in another tab. Refresh to see the latest.');
    let detail;
    if(['allocate','next'].includes(b.action)) detail=await allocate(db,args,view,b);
    else {
      if(!view.season) fail(409,'Allocate the first season before choosing a move.');
      if(b.action==='queue') detail=await queue(db,args,view,b);
      else if(['resolve','stop','correct'].includes(b.action)) detail=await resolve(db,args,view,b);
      else fail(400,'Unknown action.');
      await db.run(`UPDATE strategy_seasons SET revision=revision+1 WHERE ${scope}`,args);
    }
    const revision=view.revision+1;
    await db.run(`INSERT INTO strategy_events(workspace_id,project_id,vertical,revision,actor_id,season,action,detail)
      VALUES (?,?,?,?,?,?,?,?)`,[...args,revision,s.userId,detail.season||view.season,b.action,JSON.stringify(detail)]);
    return {revision,id:detail.id};
  });
}
