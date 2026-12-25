// An owner's field measurements have their own revision and retention window.
// Game rows are read for the prompt only. A replay cannot change an experiment.
import { one } from '../db.js';
import { fail, txRetry } from '../crm/store.js';
import { pilotReview } from './pilot-review.js';
import { pilotIdeas } from './market-pilot.js';

const query=`SELECT p.id, m.user_id AS actor, r.revision, r.progress,
    g.revision AS gameRevision, JSON_EXTRACT(g.progress,'$.state') AS game
  FROM projects p
  JOIN workspaces w ON w.id=p.workspace_id AND w.delete_requested_at IS NULL
  LEFT JOIN users u ON u.workspace_id=p.workspace_id AND u.id=? AND u.role='owner' AND u.deactivated_at IS NULL
  LEFT JOIN workspace_members m ON m.workspace_id=p.workspace_id AND m.user_id=u.id AND m.role='owner'
  LEFT JOIN ros_learning_records g ON g.workspace_id=p.workspace_id AND g.project_id=p.id
    AND g.user_id=m.user_id AND g.track='market'
  LEFT JOIN ros_learning_records r ON r.workspace_id=p.workspace_id AND r.project_id=p.id
    AND r.user_id=m.user_id AND r.track='market-pilot'
  WHERE p.workspace_id=? AND p.id=?`;
const fields={
  start:['gameRevision','idea','baseline','target','budgetCents','hoursLimit','startDay'],
  record:['week','count','spendCents','minutes','done'],finish:['decision'],
};
const object=v=>v!==null && typeof v==='object' && !Array.isArray(v);
const parse=v=>typeof v==='string'?JSON.parse(v):v;
const date=ms=>new Date(ms).toISOString().slice(0,10);
export const pilotDay=(start,days)=>date(Date.parse(start)+86400000*days);
const conflict=message=>fail(409,message);

function access(scope){
  const ids=[scope?.userId,scope?.workspaceId,scope?.projectId];
  if(scope?.role!=='owner'||scope.canManageTeam!==true||!ids.every(id=>Number.isSafeInteger(id)&&id>0))
    fail(403,'Active owner access required.');
  return ids;
}

function validate(input){
  const {action,revision,confirm}=input||{};
  if(!object(input)||typeof action!=='string'||!Object.hasOwn(fields,action)||
    Object.keys(input).some(k=>!['revision','action','confirm',...fields[action]].includes(k)))
    fail(400,'Check the experiment fields.');
  if(confirm!==true)fail(400,'Confirm the update to your private experiment.');
  function integer(value,min,max,name){
    if(!Number.isSafeInteger(value)||value<min||value>max)
      fail(400,'Enter a whole number from '+min+' to '+max+' for '+name+'.');
  }
  integer(revision,0,0xfffffffe,'the experiment revision');
  if(action==='start'){
    integer(input.gameRevision,0,0xfffffffe,'the campaign revision');
    if(typeof input.idea!=='string')fail(400,'Choose an experiment.');
    integer(input.baseline,0,999999,'the previous 30 days');
    integer(input.target,input.baseline+1,1000000,'your higher target');
    integer(input.budgetCents,0,100000000,'budget in cents');
    integer(input.hoursLimit,0,720,'hours available');
    const day=input.startDay;
    if(Object.hasOwn(input,'startDay')&&(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||
      !Number.isFinite(Date.parse(day))||pilotDay(day,0)!==day))fail(400,'Choose a valid UTC start date.');
  }else if(action==='record'){
    integer(input.week,1,4,'week');
    integer(input.count,0,1000000,'the weekly result');
    integer(input.spendCents,0,100000000,'weekly spend in cents');
    integer(input.minutes,0,input.week===4?12960:10080,'minutes spent');
    if(typeof input.done!=='boolean')fail(400,'Indicate whether the task is complete.');
  }else if(!['adopt','adjust','stop'].includes(input.decision))fail(400,'Choose a decision.');
}

function load(row){
  if(!row)fail(404,'Business not found.');
  if(!row.actor)fail(403,'Active owner access required.');
  const doc=row.revision==null?{version:1,active:null,history:[]}:parse(row.progress);
  if(doc?.version!==1||!Array.isArray(doc.history)||doc.history.length>12||
     [doc.active,...doc.history].some(c=>c!==null&&(!Array.isArray(c?.entries)||c.entries.length!==4||!c.idea?.id)))
    conflict('This experiment needs a newer version of the tracker.');
  const game=parse(row.game);
  return {doc,revision:row.revision??0,gameRevision:row.gameRevision??0,vertical:game?.setup?.vertical??null,
    month:game?.month??0,today:date(Date.now()),ideas:pilotIdeas(game).map(({tools,...idea})=>idea)};
}

function cycle({entries,...data},today){
  const endDay=pilotDay(data.startDay,29);
  const weeks=entries.map((entry,i)=>{
    const startDay=pilotDay(data.startDay,i*7);
    return {week:i+1,startDay,endDay:i===3?endDay:pilotDay(startDay,6),open:!data.closedDay&&today>=startDay,entry};
  });
  const results=entries.filter(Boolean);
  const sum=key=>results.reduce((n,r)=>n+Number(r[key]),0);
  const count=sum('count'),spendCents=sum('spendCents'),minutes=sum('minutes');
  const totals={count,spendCents,minutes,done:sum('done'),recorded:results.length,
    delta:count-data.baseline,costPerResultCents:count?Math.round(spendCents/count):null,
    overBudget:spendCents>data.budgetCents,overHours:minutes>data.hoursLimit*60,
    met:count>=data.target,complete:results.length===4&&(data.closedDay||today)>=endDay};
  return {...data,endDay,weeks,totals};
}

function present({doc,...context},projectId){
  const href='/ros/grow/learn?project='+projectId+'&tab=market&mode=pilot';
  const active=doc.active?cycle(doc.active,context.today):null;
  const history=doc.history.map(c=>cycle(c,context.today));
  if(active)active.review=pilotReview(active,history,context.today);
  for(const c of history)c.review=pilotReview(c,history,context.today);
  return {...context,active,history,href,csvHref:active||history.length?href+'&download=pilot':null,
    calendarHref:active?href+'&download=calendar':null};
}

function apply(context,input){
  const {doc,ideas,vertical,month,today,revision,gameRevision}=context;
  if(revision!==input.revision)conflict('This tracker changed in another session. Review the latest results before saving.');
  if(input.action==='start'){
    if(doc.active)conflict('Finish the current experiment first.');
    if(gameRevision!==input.gameRevision)conflict('The campaign changed. Review the latest ideas before starting.');
    if(!ideas.length)conflict('Play one campaign month to unlock the experiments.');
    const idea=ideas.find(i=>i.id===input.idea);
    if(!idea)fail(400,'Choose an experiment for this business.');
    const {baseline,target,budgetCents,hoursLimit,startDay=today}=input;
    if(startDay>today||startDay<pilotDay(today,-29))conflict('Choose today or one of the preceding 29 days in UTC.');
    doc.active={id:revision+1,vertical,month,idea,startDay,baseline,target,budgetCents,hoursLimit,
      entries:[null,null,null,null],closedDay:null,decision:null};
    return;
  }
  if(!doc.active)conflict('Start an experiment first.');
  const {weeks,totals}=cycle(doc.active,today);
  if(input.action==='record'){
    const {week,count,spendCents,minutes,done}=input;
    if(!weeks[week-1].open)conflict('That week has not started yet.');
    doc.active.entries[week-1]={count,spendCents,minutes,done};
    return;
  }
  if(input.decision==='adopt'&&!totals.complete)conflict('Wait until day 30 and record all four weeks to adopt this change.');
  if(input.decision==='adjust'&&!totals.recorded)conflict('Record at least one week before choosing to adjust.');
  doc.history.unshift({...doc.active,decision:input.decision,closedDay:today});
  doc.history.length=Math.min(12,doc.history.length);
  doc.active=null;
}

export async function pilotRead(scope,params={}){
  const ids=access(scope);
  if(!object(params)||Object.keys(params).length)fail(400,'Read the tracker without query parameters.');
  return present(load(await one(query,ids)),scope.projectId);
}

export async function pilotWrite(scope,input){
  const ids=access(scope);
  validate(input);
  return txRetry(async db=>{
    // The project row serializes the first save even when no pilot exists yet.
    const row=await db.get(query+' FOR UPDATE',ids);
    const context=load(row);
    apply(context,input);
    const json=JSON.stringify(context.doc);
    const next=++context.revision;
    if(row.revision==null){
      await db.run(`INSERT INTO ros_learning_records(user_id,workspace_id,project_id,track,revision,progress,sharing,target_day)
        VALUES(?,?,?,'market-pilot',?,?,0,NULL)`,[...ids,next,json]);
    }else{
      const saved=await db.run(`UPDATE ros_learning_records SET revision=?,progress=?,sharing=0,target_day=NULL
        WHERE user_id=? AND workspace_id=? AND project_id=? AND track='market-pilot' AND revision=?`,
        [next,json,...ids,row.revision]);
      if(saved.affectedRows!==1)conflict('Reload the experiment before saving.');
    }
    return present(context,scope.projectId);
  });
}
