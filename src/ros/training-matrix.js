// Owner-assessed capability and renewal tracking for the entire Field roster.
// This module does not grant access, dispatch work or verify external credentials.
import { activeWorkerSql } from './active-worker.js';
import { trainingCalendar } from './training-calendar.js';
import { fail, txRetry } from '../crm/store.js';
import { businessDay } from '../field/store.js';
import { afterDays, numberOf } from './hiring-model.js';
import { skills as hiringSkills } from './hiring-workforce.js';

export const capabilities={
  ...hiringSkills,
  safety:['Safety and escalation','Walk through a pre-task review. Identify stop conditions and demonstrate how to report a concern.'],
  documentation:['Job documentation','Demonstrate a clear job note and a photo handoff that protects customer privacy.'],
  quality:['Quality control','Inspect a sample completion record. Identify missing checks and agree on corrections.'],
  inventory:['Inventory and supplies','Check a sample pick list and reconcile materials used with the closing count.'],
  planning:['Operations planning','Rebalance a week of jobs after a crew absence without exceeding dispatch or spending limits.'],
  coaching:['Staff development','Demonstrate a coaching conversation with a clear follow-up and an observable goal.'],
};
export const roleTemplates={
  service:['Service technician','service'],
  estimating:['Estimator','estimating'],
  dispatch:['Dispatcher','dispatch'],
  sales:['Sales and support','sales'],
  finance:['Office and billing','finance'],
  leadership:['Crew lead','leadership','safety'],
  inspector:['Quality lead','quality','documentation'],
  warehouse:['Stock coordinator','inventory'],
  operations:['Operations manager','planning','leadership'],
  trainer:['Trainer','coaching'],
};
export const credentials={
  license:'Trade or professional license',
  safety:'Workplace safety training',
  first_aid:'First aid',
  equipment:'Equipment authorization',
  manufacturer:'Manufacturer training',
  access:'Site access training',
  driving:'Driving authorization',
  fall_protection:'Fall protection training',
  compliance:'Compliance training',
};
export const checks={issuer:'Confirmed with issuer',registry:'Verified in registry',document:'Reviewed original document'};
export const assessments={demonstration:'Observed demonstration',prior:'Reviewed previous sign-off',exam:'Reviewed practical assessment'};
export const proficiency=['Unverified','Supervised practice','Independent','Trainer'];
export const filters={all:'All active workers',attention:'Needs attention',unassigned:'No role',skills:'Skill gaps',backup:'Backup gaps',renewals:'Renewals and missing credentials',coaching:'Open training goals'};
export const actions={
  team_unassign:'Role removed',team_role:'Role and coverage set',team_verify:'Skill verified',team_reset:'Skill reopened',team_goal:'Training goal set',
  team_certificate:'Credential reviewed',team_revoke:'Credential revoked',team_cancel:'Training goal closed',
};
const inputs={
  team_unassign:['confirmed'],team_role:['role','backup','extra','required'], team_verify:['skill','level','basis'], team_reset:['skill','confirmed'],
  team_goal:['skill','target','due','coach'], team_certificate:['kind','verified','expires','permanent','basis'],
  team_revoke:['kind','confirmed'],team_cancel:['skill','confirmed'],
};
export const trainingAction=key=>typeof key==='string' && Object.hasOwn(actions,key);
const read=value=>typeof value==='string'?JSON.parse(value):value;
const pair=s=>[s.workspaceId,s.projectId];
const id=(v,label,min=1)=>numberOf(v,label,min,Number.MAX_SAFE_INTEGER);
const keyOf=(value,source,label)=>{
  if (typeof value!=='string' || !Object.hasOwn(source,value)) fail(400,'Choose a valid '+label+'.');
  return value;
};
function selection(raw,keys) {
  const list=raw==null?[]:Array.isArray(raw)?raw:[raw];
  if (list.length>Object.keys(keys).length) fail(400,'Check the selected requirements.');
  return [...new Set(list.map(value=>keyOf(value,keys,'requirement')))];
}
const yes=v=>v===1 || v==='1';
function calendarDate(v,min,max,label) {
  if (typeof v!=='string' || !/^(19|20|21)\d\d-\d\d-\d\d$/.test(v) || !Number.isFinite(Date.parse(v)) ||
      afterDays(v,0)!==v || v<min || v>max) fail(400,'Check the '+label+' date.');
  return v;
}

function summarize(team) {
  const metrics={workers:team.length,unassessed:0,trained:0,trainees:0,expired:0,dueSoon:0,missingCredentials:0,
    ready:0,missingBackup:0,missingSkills:0,overdueGoals:0};
  const bySkill=Object.fromEntries(Object.entries(capabilities).map(([key,[label]])=>[key,{key,label,independent:0,trainers:0,required:0,gap:0}]));
  const roles=new Map();
  for (const person of team) {
    metrics.overdueGoals+=person.overdue;
    for (const item of Object.values(person.certificates)) {
      if (item.status==='expired') metrics.expired++;
      if (item.status==='due') metrics.dueSoon++;
    }
    for (const [key,level] of Object.entries(person.levels)) {
      if (level>=2) bySkill[key].independent++;
      if (level===3) bySkill[key].trainers++;
    }
    const key=person.role;
    if (!key) {metrics.unassessed++;continue;}
    if (!roles.has(key)) roles.set(key,{key,label:roleTemplates[key][0],workers:0,ready:0,missingBackup:0,missingSkills:0,missingCredentials:0});
    const role=roles.get(key);
    role.workers++;
    if (!person.missingSkills.length) metrics.trained++;
    else metrics.trainees++;
    for (const k of person.skills) bySkill[k].required++;
    for (const k of person.missingSkills) bySkill[k].gap++;
    const flags={ready:person.ready,missingBackup:!person.covered,missingSkills:person.missingSkills.length,missingCredentials:person.missingCredentials.length};
    for (const [field,active] of Object.entries(flags)) {
      if (active) {metrics[field]++; role[field]++;}
    }
  }
  return {...metrics,roles:[...roles.values()].sort((a,b)=>a.key.localeCompare(b.key)),skills:Object.values(bySkill)};
}

function gaps(person,requirements) {
  const missingSkills=requirements.skills.filter(k=>(person.levels[k]||0)<2);
  const missingCredentials=requirements.required.filter(k=>!['current','due'].includes(person.certificates[k]?.status));
  return {missingSkills,missingCredentials};
}
function analyze(rows,today) {
  const team=rows.map(row=>{
    const saved=read(row.profile) || {};
    const training=read(row.training);
    const primary=read(row.opening)?.skill;
    const role=saved.assignment?saved.assignment.role:primary || null;
    const extra=saved.assignment?.extra || [];
    const skills=role ? [...new Set([...roleTemplates[role].slice(1),...extra])] : [];
    const required=saved.assignment?.required || [];
    const backup=saved.assignment ? saved.assignment.backup : row.backup_id;
    const levels={};
    // Never copy ratings or infer skill from employment. New hires can carry
    // observed sign-offs forward. Explicit roster assessments take precedence.
    if (training && primary) {
      levels[primary]=training.handoff?2:training.practice?1:0;
      if (training.handoff) {
        for (const [key,goal] of Object.entries(training.growth || {})) levels[key]=goal.history.length;
      }
    }
    const observations=saved.observations || {};
    for (const [key,item] of Object.entries(observations)) levels[key]=item.level;
    const goals=saved.goals || {};
    let overdue=0;
    for (const [key,goal] of Object.entries(goals)) {
      goal.complete=(levels[key] || 0)>=goal.target;
      if (!goal.complete && goal.due<today) overdue++;
    }
    const certificates=saved.certificates || {};
    for (const item of Object.values(certificates)) {
      item.status=item.revoked?'revoked':!item.expires?'current':item.expires<today?'expired':item.expires<=afterDays(today,30)?'due':'current';
    }
    return {id:row.id,name:row.name,account:row.user_id,version:row.revision || 0,role,backup,extra,required,skills,
      primary,opening:row.plan_id,levels,observations,certificates,goals,overdue};
  });
  const workers=new Map(team.map(person=>[person.id,person]));
  for (const p of team) {
    Object.assign(p,gaps(p,p));
    p.qualified=!!p.role && !p.missingSkills.length && !p.missingCredentials.length;
    const backup=workers.get(p.backup);
    const distinct=backup && backup.id!==p.id && !(p.account && p.account===backup.account);
    p.backupName=distinct ? backup.name : null;
    p.backupGaps=distinct ? gaps(backup,p) : null;
    p.covered=!!(p.role && distinct && !p.backupGaps.missingSkills.length && !p.backupGaps.missingCredentials.length);
    p.ready=p.qualified && p.covered;
    p.renewals=Object.values(p.certificates).filter(c=>['expired','due'].includes(c.status)).length;
    p.openGoals=Object.values(p.goals).filter(g=>!g.complete).length;
    for (const goal of Object.values(p.goals)) goal.coachName=workers.get(goal.coach)?.name || (goal.coach?'Inactive coach':'Owner');
  }
  return team;
}

async function readRows(db,scope,today,worker=null) {
  const rows=await db.all(`SELECT w.id,w.name,w.user_id,r.revision,r.profile,a.training,a.plan_id,a.backup_id,e.details opening
    FROM field_workers w
    LEFT JOIN ros_training_profiles r ON r.workspace_id=w.workspace_id AND r.project_id=w.project_id AND r.worker_id=w.id
    LEFT JOIN ros_hiring_applicants a ON a.workspace_id=w.workspace_id AND a.project_id=w.project_id AND a.worker_id=w.id AND a.stage='active'
    LEFT JOIN ros_hiring_events e ON e.workspace_id=w.workspace_id AND e.project_id=w.project_id AND e.plan_id=a.plan_id AND e.kind='open'
    WHERE w.workspace_id=? AND w.project_id=? AND ${activeWorkerSql('w')}`+(worker?' AND w.id=?':'')+' ORDER BY w.name,w.id',
  worker?[...pair(scope),worker]:pair(scope));
  return analyze(rows,today);
}

// Server-side use only. Caller must enforce owner and project authorization.
export async function readTrainingSummary(scope) {
  return txRetry(async db=>summarize(await readRows(db,scope,businessDay().date)));
}

// Both callers check the same direct owner, project and hiring permissions first.
export function calendarForTeam(scope) {
  const today=businessDay().date;
  return txRetry(async db=>trainingCalendar(scope,await readRows(db,scope,today),today));
}

export function coverageForResources(scope) {
  return txRetry(async db=>{
    const team=await readRows(db,scope,businessDay().date);
    const cards=new Map();
    for (const p of team) {
      const key=p.account?'member:'+p.account:'worker:'+p.id;
      // Multiple worker rows for one account cannot establish a unique assignment.
      if(cards.has(key)) { cards.set(key,{label:'Check duplicate worker links'}); continue; }
      const note=p.missingCredentials.length?'Check credentials':p.missingSkills.length?'Check skills':
        !p.covered?'Check backup':'Qualified with backup';
      cards.set(key,{id:p.id,label:p.role ? roleTemplates[p.role][0]+' · '+note:'No role assigned'});
    }
    return cards;
  });
}

export async function readTraining(db,scope,query,today) {
  const team=await readRows(db,scope,today);
  const group=keyOf(query.team ?? 'all',filters,'team filter');
  const q=query.find??'';
  if (typeof q!=='string' || q.length>100) fail(400,'Enter a shorter worker name.');
  const match=p=>({
    all:true,attention:!p.ready || p.renewals || p.overdue,unassigned:!p.role,skills:p.missingSkills.length,
    backup:p.role && !p.covered,renewals:p.renewals || p.missingCredentials.length,coaching:p.openGoals,
  })[group];
  const filtered=team.filter(p=>match(p) && p.name.toLowerCase().includes(q.trim().toLowerCase()));
  const size=20;
  const pages=Math.max(1,Math.ceil(filtered.length/size));
  const page=Math.min(id(query.teamPage??1,'Team page'),pages);
  const list=filtered.slice((page-1)*size,page*size).map(p=>({
    id:p.id,name:p.name,role:p.role,ready:p.ready,missingSkills:p.missingSkills.length,missingCredentials:p.missingCredentials.length,
    covered:p.covered,renewals:p.renewals,overdue:p.overdue,openGoals:p.openGoals,
  }));
  const worker=query.worker!=null?id(query.worker,'Worker'):null;
  const selected=worker ? team.find(p=>p.id===worker) : null;
  if (worker && !selected) fail(404,'Active worker not found for this business.');
  if (selected) {
    const events=await db.all(`SELECT revision,action_key,actor_id,details,created_at FROM ros_training_events
      WHERE workspace_id=? AND project_id=? AND worker_id=? ORDER BY revision DESC LIMIT 50`,[...pair(scope),worker]);
    selected.history=events.map(e=>({revision:e.revision,key:e.action_key,by:e.actor_id,details:read(e.details),at:e.created_at}));
  }
  const choices=!worker?[]:team.filter(p=>p.id!==worker && !(selected.account && p.account===selected.account)).map(p=>{
    const missing=gaps(p,selected);
    const eligible=!!selected.role && !missing.missingSkills.length && !missing.missingCredentials.length;
    return {id:p.id,name:p.name,eligible};
  });
  const renewals=filtered.flatMap(p=>Object.entries(p.certificates)
    .filter(([,item])=>['expired','due'].includes(item.status))
    .map(([kind,item])=>({id:p.id,name:p.name,kind,expires:item.expires,status:item.status})))
    .sort((a,b)=>a.expires.localeCompare(b.expires));
  if (selected) delete selected.account;
  return {renewals:renewals.slice(0,10),expanded:query.team!=null || query.find!=null,summary:summarize(team),list,page,pages,total:filtered.length,group,find:q,selected,choices};
}

async function activeWorker(db,scope,worker) {
  const record=await db.get(`SELECT w.id,w.user_id FROM field_workers w
    WHERE w.workspace_id=? AND w.project_id=? AND w.id=? AND ${activeWorkerSql('w')} FOR UPDATE`,[...pair(scope),worker]);
  if (!record) fail(404,'Active worker not found for this business.');
  return record;
}
async function checkPeer(db,scope,worker,chosen) {
  if (!chosen) return;
  const peer=await activeWorker(db,scope,chosen);
  if (peer.id===worker.id || (worker.user_id && peer.user_id===worker.user_id)) fail(400,'Choose a different active teammate.');
}

export async function saveTraining(db,scope,body) {
  const key=body.action;
  const allowed=new Set(['action','project','worker','version','_csrf',...inputs[key]]);
  if (Object.keys(body).some(k=>!allowed.has(k))) fail(400,'Use only the supplied fields. Keep personal records outside RankHub.');
  const worker=id(body.worker,'Worker');
  const who=await activeWorker(db,scope,worker);
  const args=[...pair(scope),worker];
  const row=await db.get(`SELECT revision,profile FROM ros_training_profiles
    WHERE workspace_id=? AND project_id=? AND worker_id=? FOR UPDATE`,args);
  const version=numberOf(body.version,'Version',0,2147483646);
  if ((row?.revision || 0)!==version) fail(409,'The training record changed. Reload before making another update.');
  const profile=read(row?.profile) || {};
  const today=businessDay().date;
  const certificates=profile.certificates ||= {};
  const observations=profile.observations ||= {};
  const goals=profile.goals ||= {};
  const confirmed=()=>{if (!yes(body.confirmed)) fail(400,'Confirm this change before continuing.');};
  const observation={by:scope.userId,date:today};
  let details;
  if (key==='team_role') {
    const role=keyOf(body.role,roleTemplates,'role');
    const backup=id(body.backup,'Backup',0) || null;
    await checkPeer(db,scope,who,backup);
    const extra=selection(body.extra,capabilities).filter(k=>!roleTemplates[role].slice(1).includes(k));
    profile.assignment={role,backup,extra,required:selection(body.required,credentials)};
    details=profile.assignment;
  } else if (key==='team_unassign') {
    confirmed();
    profile.assignment={role:null,backup:null,extra:[],required:[]};
    details={};
  } else if (key==='team_certificate' || key==='team_revoke') {
    const kind=keyOf(body.kind,credentials,'credential');
    if (key==='team_revoke') {
      confirmed();
      if (!certificates[kind] || certificates[kind].revoked) fail(409,'No current record to revoke.');
      certificates[kind].revoked=today;
    } else {
      const basis=keyOf(body.basis,checks,'verification method');
      const verified=calendarDate(body.verified,'1900-01-01',today,'verification');
      const permanent=yes(body.permanent);
      if (permanent && body.expires) fail(400,'Choose an expiration date or confirm there is no expiry.');
      const expires=permanent?null:calendarDate(body.expires,verified,'2199-12-31','expiration');
      certificates[kind]={...observation,basis,verified,expires};
    }
    details={kind,...certificates[kind]};
  } else {
    const skill=keyOf(body.skill,capabilities,'skill');
    const [person]=await readRows(db,scope,today,worker);
    const current=person.levels[skill] || 0;
    if (key==='team_goal') {
      const coach=id(body.coach,'Coach',0) || null;
      if (coach) await checkPeer(db,scope,who,coach);
      else if (who.user_id===scope.userId) fail(400,'Assign another person to coach your development.');
      const target=numberOf(body.target,'Target level',1,3);
      if (target<=current) fail(409,'Choose a target above the demonstrated level.');
      const due=calendarDate(body.due,today,afterDays(today,366),'goal');
      goals[skill]={...observation,coach,target,due};
      details={skill,...goals[skill]};
    } else if (key==='team_cancel') {
      confirmed();
      if (!goals[skill]) fail(409,'This goal is no longer active.');
      delete goals[skill];
      details={skill};
    } else if (key==='team_reset') {
      confirmed();
      if (!current) fail(409,'No verified skill level to reopen.');
      observations[skill]={...observation,level:0};
      details={skill};
    } else {
      const basis=keyOf(body.basis,assessments,'assessment method');
      const level=numberOf(body.level,'Demonstrated level',1,3);
      if (level<=current || (goals[skill] && current+1!==level)) fail(409,'Verify the next level in order. Reopen the skill to correct an assessment.');
      observations[skill]={...observation,basis,level};
      details={skill,...observations[skill]};
    }
  }
  const revision=version+1;
  await db.run(`INSERT INTO ros_training_profiles (workspace_id,project_id,worker_id,revision,profile)
    VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE revision=VALUES(revision),profile=VALUES(profile)`,
  [...args,revision,JSON.stringify(profile)]);
  await db.run(`INSERT INTO ros_training_events (workspace_id,project_id,worker_id,revision,actor_id,action_key,details)
    VALUES (?,?,?,?,?,?,?)`,[...args,revision,scope.userId,key,JSON.stringify(details)]);
  return {worker,version:revision};
}
