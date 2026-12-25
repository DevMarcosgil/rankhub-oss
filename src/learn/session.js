import { randomBytes } from 'node:crypto';
import { q, one } from '../db.js';
import { fail,txRetry } from '../crm/store.js';
import { runway } from './runway.js';
import { roof } from './roof.js';
import { studio } from './studio.js';
import { realty } from './realty.js';
import { shop } from './shop.js';
import { agency } from './agency.js';
import { dispatch } from './dispatch.js';
import { districts } from './districts.js';
import { applyExercise, assignments, draftFor } from './fieldwork.js';
import { lessons } from './lessons.js';

export const courses=[runway,agency,roof,dispatch,districts,realty,studio,shop];
const idWhere='workspace_id=? AND project_id=? AND user_id=? AND track=?';
const date=()=>new Date().toISOString().slice(0,10);
const blank=()=>({version:1,run:null,checks:{},sessions:0,wins:0,best:0,history:[],books:[]});
const data=row=>row?(typeof row.progress==='string'?JSON.parse(row.progress):row.progress):blank();
export function courseFor(id){
  const course=courses.find(c=>c.id===id);
  if(!course)fail(400,'Choose a training track.');
  return course;
}
function summary(course,row){
  const d=data(row),checks=lessons[course.id].filter(l=>d.checks[l.id]?.passed).length;
  const complete=checks===lessons[course.id].length&&d.sessions>0;
  return {track:course.id,revision:row?.revision??0,mastered:checks,total:lessons[course.id].length,complete,
    sessions:d.sessions,wins:d.wins,best:d.best,playing:!!d.run&&!d.run.result,steps:d.run?.journal.length||0,
    due:row?.due||'',shared:!!row?.sharing};
}
export function snapshot(course,row){
  const d=data(row),run=d.run;
  return {...summary(course,row),history:d.history,checks:d.checks,journal:run?.journal||[],seed:run?.seed??null,
    game:run?course.view(run.state):null,result:run?.result||null,books:d.books,plan:d.plan||null,reviews:d.reviews||[]};
}
// Only the signed-in owner can carry their own optional exercise into the editable
// strategy form. A missing, withdrawn or unrelated plan leaves the form blank.
export async function practiceDraft(scope, source, vertical, play) {
  if(!scope.canManageTeam || !courses.some(c=>c.id===source) ||
    !assignments(source,vertical).some(p=>p.vertical===vertical && p.id===play)) return null;
  const row=await one('SELECT progress FROM ros_learning_records WHERE workspace_id=? AND project_id=? AND user_id=? AND track=?',
    [scope.workspaceId,scope.projectId,scope.userId,source]);
  const draft=draftFor(data(row).plan,vertical,play,date());
  return draft?{...draft,source}:null;
}

export async function personal(s){
  const rows=await q(`SELECT track,revision,progress,sharing,DATE_FORMAT(target_day,'%Y-%m-%d') due
    FROM ros_learning_records WHERE workspace_id=? AND project_id=? AND user_id=? AND track NOT IN ('market','market-pilot') AND track NOT LIKE 'quick-%'`,[s.workspaceId,s.projectId,s.userId]);
  return courses.map(c=>snapshot(c,rows.find(r=>r.track===c.id)));
}
// Only summary metrics are returned to the owner. A private run, answers,
// Drive bookmarks and the decision journal never cross learner accounts.
export async function cohort(s){
  const rows=await q(`SELECT r.user_id,r.track,r.revision,r.progress,r.sharing,DATE_FORMAT(r.target_day,'%Y-%m-%d') due,u.name
    FROM ros_learning_records r JOIN users u ON u.workspace_id=r.workspace_id AND u.id=r.user_id
    WHERE r.workspace_id=? AND r.project_id=? AND r.track NOT IN ('market','market-pilot') AND r.track NOT LIKE 'quick-%' AND r.sharing=1 AND u.deactivated_at IS NULL
    ORDER BY r.target_day IS NULL,r.target_day,u.name,u.id,r.track`,[s.workspaceId,s.projectId]);
  return rows.map(r=>({...summary(courseFor(r.track),r),member:r.user_id,name:r.name||'Learner #'+r.user_id}));
}
function changeRun(course,d,input){
  const {action}=input;
  if(['start','restart','replay'].includes(action)){
    const active=d.run&&!d.run.result;
    if(action==='restart'&&(!active||input.confirm!=='yes'))fail(400,'Confirm before replacing an unfinished run.');
    if(active&&action!=='restart')fail(409,'Finish or restart the current run first.');
    if(action==='replay'&&!d.run?.result)fail(409,'Finish a run to replay its scenario.');
    const seed=action==='replay'?d.run.seed:input.workshop==='yes'?17:randomBytes(4).readUInt32BE(0);
    d.run={seed,state:course.start(seed),journal:[],result:null};
    return;
  }
  if(['plan','discardPlan','review'].includes(action))return applyExercise(d,course.id,input,date());
  if(action==='answer'){
    const lesson=lessons[course.id].find(l=>l.id===input.lesson);
    if(!lesson?.choices.find(c=>c.id===input.choice))fail(400,'Choose one of the listed answers.');
    const old=d.checks[lesson.id];
    d.checks[lesson.id]={attempts:(old?.attempts||0)+1,choice:input.choice,passed:!!old?.passed||lesson.answer===input.choice};
    return;
  }
  if(action==='bookmark'){
    const label=typeof input.label==='string'?input.label.trim():'';
    const url=typeof input.link==='string'&&input.link.length<=500?input.link.trim():'';
    const file=url.match(/^https:\/\/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]{12,140})\/view(?:\?[^\s#]*)?$/);
    if(!file||!label||label.length>80)fail(400,'Provide a title and a standard Google Drive file link ending in /view.');
    if(d.books.some(b=>b.file===file[1]))fail(409,'This file is already in your shelf.');
    if(d.books.length>=12)fail(400,'Remove a bookmark before adding another.');
    d.books.push({file:file[1],label});
    return;
  }
  if(action==='remove'){
    const i=d.books.findIndex(b=>b.file===input.file);
    if(i<0)fail(404,'Bookmark not found.');
    d.books.splice(i,1);
    return;
  }
  if(action!=='choose')fail(400,'Unknown training action.');
  const run=d.run;
  if(!run||run.result)fail(409,'Start a new practice run.');
  const prior=course.view(run.state),pick=prior.choices.find(c=>c.id===input.choice);
  if(!pick||pick.disabled)fail(400,'Choose an available action.');
  const {state,feedback}=course.act(run.state,pick.id);
  const view=course.view(state);
  run.journal.push({round:prior.round,heading:prior.heading,key:pick.id,choice:pick.label,feedback,metrics:view.metrics,
    ...(view.districts?{districts:view.districts}:{}),});
  run.state=state;
  if(!view.choices.length){
    run.result=course.finish(state);
    d.sessions++; d.wins+=Number(run.result.won);
    d.best=Math.max(d.best,run.result.score);
    d.history.unshift({day:date(),seed:run.seed,score:run.result.score,won:run.result.won,title:run.result.title,journal:run.journal});
    d.history=d.history.slice(0,5);
  }
}
export async function record(s,course,input,owner){
  const assign=input.action==='assign';
  if(assign&&!owner)fail(403,'Owner access required.');
  if(!['string','number'].includes(typeof input.revision)||!/^\d{1,10}$/.test(String(input.revision)))fail(400,'Reload training before saving.');
  if(assign&&(!['string','number'].includes(typeof input.member)||!(/^[1-9]\d{0,9}$/).test(String(input.member))))fail(400,'Choose a participant.');
  const user=assign?Number(input.member):s.userId;
  const ids=[s.workspaceId,s.projectId,user,course.id];
  return txRetry(async db=>{
    if(!assign)await db.run(`INSERT INTO ros_learning_records(workspace_id,project_id,user_id,track,progress)
      VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE revision=revision`,[...ids,JSON.stringify(blank())]);
    const row=await db.get(`SELECT progress,revision,sharing,DATE_FORMAT(target_day,'%Y-%m-%d') due
      FROM ros_learning_records WHERE ${idWhere} FOR UPDATE`,ids);
    if(assign&&(!row?.sharing||!await db.get('SELECT id FROM users WHERE workspace_id=? AND id=? AND deactivated_at IS NULL',[s.workspaceId,user])))
      fail(404,'Shared progress not found.');
    if(row.revision!==Number(input.revision))fail(409,'Progress changed in another session. Reload and check the latest step.');
    const d=data(row);
    if(assign){
      const day=input.due;
      if(day!==''&&(typeof day!=='string'||!/^20\d\d-\d\d-\d\d$/.test(day)||!Number.isFinite(Date.parse(day))||
        new Date(day).toISOString().slice(0,10)!==day||day<date()))fail(400,'Pick today or a future calendar date.');
      row.due=day;
    }else if(input.action==='share'){
      if(!['yes','no'].includes(input.share))fail(400,'Choose whether to share.');
      row.sharing=Number(input.share==='yes');
      if(!row.sharing)row.due=null;
    }else changeRun(course,d,input);
    await db.run(`UPDATE ros_learning_records SET progress=?,revision=revision+1,sharing=?,target_day=? WHERE ${idWhere}`,
      [JSON.stringify(d),row.sharing,row.due||null,...ids]);
    row.revision++; row.progress=d;
    return assign?{saved:true}:snapshot(course,row);
  });
}
