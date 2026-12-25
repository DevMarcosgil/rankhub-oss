// A learner can continue the same short game in a browser or a scoped client.
// The route authorizes the workspace, project, learner and destination. Request
// data never selects a different user or changes sharing or operational records.
import { fail } from '../crm/store.js';
import { courseFor, courses, personal, record } from '../learn/session.js';
import { assignments, career, paths, topics } from '../learn/fieldwork.js';
import { challenges } from '../learn/challenges/catalog.js';
import { comingSoon } from '../learn/coming-soon.js';
import { lessons } from '../learn/lessons.js';
import { workbookTitles } from '../learn/downloads.js';

const allowed={
  start:['workshop'], restart:['replace','workshop'], replay:[], choose:['choice'], answer:['lesson','choice'],
  plan:['play','vertical','baseline','target','days','note'], review:['actual','decision','evidence'],
  discardPlan:['discard'],
};
const code=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,64}$/.test(value);
function fields(input,keys) {
  if(!input || typeof input!=='object' || Array.isArray(input) ||
    Object.keys(input).some(k=>!keys.includes(k)) ||
    keys.some(k=>k in input&&!Object.hasOwn(input,k))) fail(400,'Use only the listed training fields.');
}
function requireScope(scope) {
  if(![scope?.workspaceId,scope?.projectId,scope?.userId].every(id=>Number.isSafeInteger(id)&&id>0))
    fail(403,'A learner and business are required.');
}
function selection(query) {
  fields(query,['track','path']);
  if(query.path!==undefined && (typeof query.path!=='string'||!Object.hasOwn(paths,query.path)))
    fail(400,'Choose a listed learning path.');
  const track=query.track===undefined?null:courseFor(query.track).id;
  return {track,path:query.path??(track==='realty'?'realty':track==='shop'?'seller':'services')};
}
function measure(n) {
  if(!Number.isFinite(n)||n<0||n>10000000||!/^\d+(?:\.\d{1,2})?$/.test(String(n)))
    fail(400,'Use a number from 0 through 10000000 with at most two decimal places.');
  return n;
}
function shortLine(text) {
  if(typeof text!=='string'||!text.trim()||text.length>240||/[\x00-\x1f\x7f\u2028\u2029]/.test(text))
    fail(400,'Use one private line of up to 240 characters.');
  return text.trim();
}

// Explicitly translate JSON booleans to the browser command vocabulary.
// No key from the raw request is passed along without validation.
export function trainingAction(body) {
  const action=body?.action;
  if(typeof action!=='string'||!Object.hasOwn(allowed,action))
    fail(400,'Choose a personal training action. Manage team access, sharing and bookmarks in the browser.');
  fields(body,['track','revision','action','confirm',...allowed[action]]);
  const course=courseFor(body.track);
  if(body.confirm!==true)fail(400,'Confirm this training action explicitly.');
  if(!Number.isSafeInteger(body.revision)||body.revision<0||body.revision>0xffffffff)
    fail(400,'Supply the current integer training revision.');
  const input={action,revision:body.revision};
  if(action==='restart' || action==='discardPlan') {
    if((action==='restart'?body.replace:body.discard)!==true)
      fail(400,'Confirm replacement of the run or removal of the exercise separately.');
    input.confirm='yes';
  }
  if(action==='start'||action==='restart') {
    if(body.workshop!==undefined && typeof body.workshop!=='boolean')fail(400,'Workshop must be a boolean.');
    if(body.workshop)input.workshop='yes';
  }
  if(action==='choose'||action==='answer') {
    if(!code(body.choice))fail(400,'Use a listed choice ID.');
    input.choice=body.choice;
    if(action==='answer') {
      const lesson=lessons[course.id].find(l=>l.id===body.lesson);
      if(!lesson?.choices.some(c=>c.id===input.choice))fail(400,'Choose a listed lesson and answer.');
      input.lesson=lesson.id;
    }
  }
  if(action==='plan') {
    const play=assignments(course.id,body.vertical).find(p=>p.id===body.play&&p.vertical===body.vertical);
    if(!play)fail(400,'Choose an exercise and its listed vertical.');
    const baseline=measure(body.baseline),target=measure(body.target);
    if(play.whole&&(!Number.isInteger(baseline)||!Number.isInteger(target)))fail(400,'Use whole counts for this exercise.');
    if(play.direction==='up'?baseline>=target:baseline<=target)fail(400,'Choose a target in the indicated direction.');
    if(!Number.isInteger(body.days)||body.days<1||body.days>91)fail(400,'Use 1 through 91 days.');
    Object.assign(input,{play:play.id,vertical:play.vertical,baseline,target,days:body.days,note:shortLine(body.note)});
  }
  if(action==='review') {
    if(!['repeat','adjust','stop'].includes(body.decision))fail(400,'Choose repeat, adjust or stop.');
    Object.assign(input,{actual:measure(body.actual),decision:body.decision,evidence:shortLine(body.evidence)});
  }
  return {course,input};
}

const home=s=>(s.learnPath==='/ros/learn'?'/ros/learn':'/ros/grow/learn')+'?project='+s.projectId;
function browserLinks(scope) {
  const url=home(scope);
  return {home:url,challenges:url+'&tab=challenges',comingSoon:url+'#coming-soon',print:url+'&tab=print',collection:url+'&download=collection',calendar:url+'&download=calendar',
    offlineGame:url+'&download=field',
    ...(scope.canManageTeam?{team:url+'&tab=team',instructor:url+'&download=instructor',seller:url+'&download=seller'}:{})};
}
function courseLinks(url) {
  return {play:url,study:url+'&tab=study',history:url+'&tab=history',apply:url+'&tab=apply',print:url+'&tab=print',
    sharing:url+'&tab=history#sharing',shelf:url+'&tab=print#shelf',
    a4:url+'&download=a4',letter:url+'&download=letter',report:url+'&download=report'};
}
function actions(scope,s) {
  if(scope.canWrite===false)return [];
  const list=s.playing?['choose','restart']:s.result?['replay','start']:['start'];
  list.push('answer');
  if(s.sessions)list.push(...(s.plan?['review','discardPlan']:['plan']));
  return list;
}
function summary(scope,course,s,path) {
  const {id,title,subtitle,skill,unit,rounds}=course;
  const {revision,mastered,total,complete,sessions,wins,best,playing,steps,due}=s;
  return {id,track:id,title,subtitle,skill,unit,rounds,topic:topics[id],workbook:workbookTitles[id],
    revision,mastered,total,complete,sessions,wins,best,playing,steps,due,
    actions:actions(scope,s),href:home(scope)+'&track='+id+'&path='+path,
    lessons:lessons[id].map(({id,title})=>({id,title}))};
}

// Only fixed catalog copy and coded/quantitative results cross this boundary.
// Exercise text, Drive bookmarks and the raw journal are kept in the browser.
function exercise(track,row) {
  if(!row)return null;
  const play=assignments(track,row.vertical).find(p=>p.id===row.play&&p.vertical===row.vertical);
  if(!play)return null;
  const {vertical,metric,whole,direction}=play;
  const result={play:play.id,vertical,metric,whole,direction,baseline:row.baseline/100,target:row.target/100,
    started:row.started,due:row.due};
  if(['repeat','adjust','stop'].includes(row.decision))
    Object.assign(result,{actual:row.actual/100,decision:row.decision,hit:row.hit,day:row.day});
  return result;
}
function study(track,checks) {
  const attempts={};
  const material=lessons[track].map(l=>{
    const {id,title,objective,explanation,example,question,task}=l;
    const check=checks[id],choice=l.choices.find(c=>c.id===check?.choice);
    if(choice)attempts[id]={choice:choice.id,attempts:check.attempts,passed:!!check.passed,
      correct:choice.id===l.answer,feedback:choice.why};
    return {id,title,objective,explanation,example,question,task,choices:l.choices.map(({id,label})=>({id,label})),
      ...(attempts[id]?.passed?{answer:l.answer}:{})};
  });
  return {lessons:material,checks:attempts};
}
const decisions=journal=>journal.filter(entry=>code(entry.key)).map(entry=>({round:entry.round,choice:entry.key}));
function detail(scope,course,s,path) {
  const profile=summary(scope,course,s,path);
  const exercises=assignments(course.id,path).map(({id,vertical,title,description,metric,whole,direction})=>
    ({id,play:id,vertical,title,description,metric,whole,direction}));
  const last=s.journal.at(-1)?.feedback;
  const result=s.result;
  return {...profile,...study(course.id,s.checks),links:courseLinks(profile.href),
    // course.view is the engine's public presentation. Internal state and
    // unrevealed market data are deliberately excluded by each engine.
    seed:s.seed,game:s.game,sample:s.game?null:{seed:17,...course.view(course.start(17))},
    moves:decisions(s.journal),
    lastFeedback:last?{title:last.title,text:last.text,lesson:last.lesson}:null,
    result:result?{won:result.won,score:result.score,title:result.title,text:result.text,lessons:result.lessons}:null,
    history:s.history.slice(0,5).map(({day,seed,score,won,journal})=>({day,seed,score,won,moves:decisions(journal)})),
    exercises,plan:exercise(course.id,s.plan),reviews:s.reviews.slice(0,5).map(r=>exercise(course.id,r)).filter(Boolean),
  };
}

export function trainingCatalog(scope,query,records) {
  const {track,path}=selection(query);
  const routes=Object.entries(paths).map(([id,p])=>({...career(records,id),name:p.name,href:home(scope)+'&tab=path&path='+id}));
  const byId=new Map(records.map(s=>[s.track,s]));
  return {schemaVersion:1,canWrite:scope.canWrite!==false,
    ...(!track ? {comingSoon,challenges} : {}),
    courses:courses.map(c=>summary(scope,c,byId.get(c.id),path)),
    paths:routes,path:routes.find(p=>p.id===path),links:browserLinks(scope),
    selected:track?detail(scope,courseFor(track),byId.get(track),path):null,
    guide:{
      practice:'Use business_challenges for short games. Coming soon lists future concepts. Select a track for lessons, practice choices and a fictional sample. Start with workshop true for case 17. Use only enabled choices from the current game.',
      changes:'Each command needs track, action, the latest integer revision and confirm true. Restart also needs replace true. Discarding an exercise needs discard true.',
      exercises:'Finish one game to plan a private exercise. Use the displayed metric units. Keep identifying or confidential information out of notes and evidence.',
      browser:'Open links while signed in. Team settings, sharing and Drive bookmarks stay in the browser.',
    }};
}

export async function trainingRead(scope,query={}) {
  requireScope(scope);
  selection(query);
  return trainingCatalog(scope,query,await personal(scope));
}

export async function trainingWrite(scope,body) {
  requireScope(scope);
  if(scope.canWrite===false)fail(403,'This training session is read only.');
  const {course,input}=trainingAction(body);
  // Never invoke the assignment branch, even for workspace owners.
  const saved=await record(scope,course,input,false);
  const path=saved.plan?.vertical??input.vertical??(course.id==='realty'?'realty':course.id==='shop'?'seller':'services');
  return detail(scope,course,saved,path);
}
