import { activeWorkerSql } from './active-worker.js';
import { fail } from '../crm/store.js';
import { businessDay, fromBusinessTime } from '../field/store.js';
import { afterDays, numberOf } from './hiring-model.js';

// One rubric per opening, fixed before any interviews. No composite score,
// recommendation, sorting by performance or automatic employment decisions.
export const skills = {
  service:['Field service','Use a mock work order to explain site safety, sequence the work and close out a service visit.'],
  estimating:['Estimating','Scope a fictional repair, check the quantities and explain one change to the estimate.'],
  dispatch:['Dispatch','Replan a fictional route after a delay and explain the change to the crew and customer.'],
  sales:['Sales and support','Clarify a sample request, identify a suitable next step and summarize what was promised.'],
  finance:['Office and billing','Reconcile a sample invoice with a work order, flag a mismatch and prepare a handoff.'],
  leadership:['Crew leadership','Plan a shift, allocate coverage and demonstrate when to stop or escalate an issue.'],
};
export const rubric = {
  accuracy:'Completes the task accurately and checks the result',
  process:'Follows the procedure and recognizes when to ask for help',
  handoff:'Explains the outcome and next step to a teammate',
};
export const reasons = {
  sample:'Work sample accuracy', process:'Procedure and judgment', handoff:'Communication and handoff',
};
export const stages = {
  applied:'Awaiting sample', scored:'Sample reviewed', offered:'Offer outstanding', accepted:'Start agreed',
  active:'Onboarding', passed:'Not selected', withdrawn:'Withdrew', declined:'Declined', exited:'Assignment ended',
};
const training = [
  ['setup',0,'Confirm payroll setup, least-privilege access and equipment'],
  ['safety',0,'Review safety, data handling and stop-work rules'],
  ['practice',7,'Observe the role task and verify the result together'],
  ['handoff',7,'Test an independent handoff with the designated backup'],
  ['review30',30,'Review the first month of hours, support needs and quality'],
  ['review60',60,'Check productivity, rework and progress toward the role goal'],
  ['review90',90,'Review responsibilities, agree on the next skill and set a development goal'],
];
const fields = {
  open:['skill','budget','risk'], stop:[], admit:[], score:Object.keys(rubric), offer:['reason'],
  accept:['start'], decline:[], pass:['reason'], withdraw:[], remove:[], assign:['worker','backup'],
  learn:['skill','due'],advance:['skill','level'],repeat:['skill','due'],
  backup:['backup'], signoff:['step'], retrain:['step'], exit:['confirmed'],
};
export const workforceAction = action => typeof action==='string' && Object.hasOwn(fields,action);
const parse = value => typeof value==='string' ? JSON.parse(value) : value;
const yes = value => value===1 || value==='1';
const params = (s,p) => [s.workspaceId,s.projectId,p.id];
const invalid = message => fail(400,message);
const conflict = message => fail(409,message);
const terminal = ['passed','withdrawn','declined','exited'];
const maxId = Number.MAX_SAFE_INTEGER;
const threshold = 12;
const idOf = (value,label,min=1) => numberOf(value,label,min,maxId);
const columns = "id,stage,ratings,reason,DATE_FORMAT(start_day,'%Y-%m-%d') start,worker_id,backup_id,owner_backup_id,training";

function milestones(person,today) {
  let unverified = false;
  return training.map(([key,days,title])=>{
    const due=afterDays(person.start,days);
    const eligible=days>=30 ? due : person.start;
    const signed=person.training[key] || null;
    const canSign=!unverified && !signed && today>=eligible;
    if (!signed) unverified=true;
    return {key,title,due,signed,canSign,overdue:!signed && due<today};
  });
}

async function totals(db,scope,plan) {
  const counts=Object.fromEntries(Object.keys(stages).map(k=>[k,0]));
  const groups=await db.all(`SELECT stage,COUNT(*) n FROM ros_hiring_applicants
    WHERE workspace_id=? AND project_id=? AND plan_id=? GROUP BY stage`,params(scope,plan));
  for (const row of groups) counts[row.stage]=Number(row.n);
  const available=plan.forecast.inputs.count-counts.offered-counts.accepted-counts.active;
  const pending=counts.applied+counts.scored+counts.offered+counts.accepted;
  return {counts,available,pending};
}

// Compare only closed time on actual project work. No notes, customer names,
// pay rates, job identifiers or hours from before the agreed start leave SQL.
async function progress(db,scope,people,today) {
  const active=people.filter(p=>p.stage==='active' && p.start<=today);
  if (!active.length) return;
  const first=active.map(p=>p.start).sort()[0];
  const last=afterDays(active.map(p=>p.start).sort().at(-1),90);
  const records=await db.all(`SELECT e.worker_id,e.started_at,e.minutes FROM field_time_entries e
    JOIN field_jobs j ON j.workspace_id=e.workspace_id AND j.project_id=e.project_id AND j.id=e.job_id
    LEFT JOIN crm_contacts c ON c.workspace_id=j.workspace_id AND c.project_id=j.project_id AND c.id=j.contact_id
    WHERE e.workspace_id=? AND e.project_id=? AND e.worker_id IN (?)
      AND e.started_at>=? AND e.started_at<? AND e.ended_at IS NOT NULL AND e.ended_at<=UTC_TIMESTAMP()
      AND e.minutes>0 AND j.deleted_at IS NULL AND j.archived_at IS NULL AND COALESCE(c.is_sample,0)=0`,
  [scope.workspaceId,scope.projectId,active.map(p=>p.worker_id),fromBusinessTime(first,'00:00'),fromBusinessTime(last,'00:00')]);
  const byWorker=new Map(active.map(p=>[p.worker_id,p]));
  for (const row of records) {
    const person=byWorker.get(row.worker_id);
    const day=businessDay(new Date(row.started_at)).date;
    const index=Math.floor((Date.parse(day)-Date.parse(person.start))/(30*86400000));
    if (index<0 || index>=3) continue;
    person.minutes+=Number(row.minutes);
    person.periods[index].minutes+=Number(row.minutes);
  }
}

export async function readWorkforce(db,scope,plan,query,today) {
  if (plan?.choice!=='hire') return null;
  const {inputs,options,observed}=plan.forecast;
  const gap=Math.max(options.hire.total.gap,options.hire.total.downsideGap);
  const start=observed.months[inputs.lead].month+'-01';
  const expired=observed.months.at(-1).month<today.slice(0,7);
  const base={skill:plan.skill || null,start,gap,expired,stopped:!!plan.stopped};
  if (!plan.skill) return base;
  const amounts=await totals(db,scope,plan);
  const group=['recruit','team','archive'].includes(query.group) ? query.group : 'all';
  const filters={
    all:Object.keys(stages), recruit:['applied','scored','offered'], team:['accepted','active'], archive:terminal,
  };
  const count=filters[group].reduce((n,k)=>n+amounts.counts[k],0);
  const pages=Math.max(1,Math.ceil(count/threshold));
  const page=Math.min(pages,idOf(query.roster??1,'People page'));
  const people=await db.all(`SELECT ${columns} FROM ros_hiring_applicants
    WHERE workspace_id=? AND project_id=? AND plan_id=? AND stage IN (?)
    ORDER BY id DESC LIMIT ? OFFSET ?`,[...params(scope,plan),filters[group],threshold,(page-1)*threshold]);
  const workers=people.some(p=>['accepted','active'].includes(p.stage)) ? await db.all(`SELECT w.id,w.name,w.user_id FROM field_workers w
    WHERE w.workspace_id=? AND w.project_id=? AND ${activeWorkerSql('w')} ORDER BY w.name,w.id`,[scope.workspaceId,scope.projectId]) : [];
  const lookup=new Map(workers.map(w=>[w.id,w]));
  const monthly=Math.round(options.hire.added/inputs.count);
  for (const p of people) {
    p.ratings=parse(p.ratings);
    if (p.stage!=='active') continue;
    p.training=parse(p.training);
    const worker=lookup.get(p.worker_id);
    const backup=lookup.get(p.backup_id);
    const currentOwner=p.owner_backup_id===scope.userId;
    p.name=worker?.name || null;
    p.backup=currentOwner?'Owner':backup?.name || null;
    p.covered=!!(worker && p.backup && !(worker.user_id && worker.user_id===(currentOwner?scope.userId:backup?.user_id)));
    p.steps=milestones(p,today);
    p.ready=p.covered && !!p.training.handoff;
    p.minutes=0;
    p.periods=[0,1,2].map(i=>({
      from:afterDays(p.start,i*30),to:afterDays(p.start,i*30+29),minutes:0,
      target:i ? monthly : Math.round(monthly*inputs.ramp/100),
    }));
  }
  await progress(db,scope,people,today);
  return {...base,...amounts,group,count,page,pages,people,workers:workers.map(({id,name})=>({id,name}))};
}

async function activeWorker(db,scope,id) {
  const worker=await db.get(`SELECT w.id,w.user_id FROM field_workers w
    WHERE w.workspace_id=? AND w.project_id=? AND w.id=? AND ${activeWorkerSql('w')} FOR UPDATE`,[scope.workspaceId,scope.projectId,id]);
  if (!worker) fail(404,'Active worker not found for this business.');
  return worker;
}
async function coverage(db,scope,workerId,backupId,ownerId) {
  const worker=await activeWorker(db,scope,workerId);
  if (workerId===backupId) invalid('Choose a different person for backup.');
  if (!backupId && ownerId!==scope.userId) conflict('Confirm a current backup for this role.');
  const backupUser=backupId ? (await activeWorker(db,scope,backupId)).user_id : ownerId;
  if (worker.user_id && worker.user_id===backupUser) invalid('The same team member cannot be their own backup.');
}

export async function workforceEvent(db,scope,plan,body) {
  const key=body.action;
  const today=businessDay().date;
  const ids=params(scope,plan);
  const personal=!['open','stop','admit'].includes(key);
  const allowed=new Set(['project','plan','action','version','_csrf',...fields[key]]);
  if (personal) allowed.add('applicant');
  if (Object.keys(body).some(k=>!allowed.has(k))) invalid('Use only the supplied fields. Do not enter personal details.');
  if (plan.choice!=='hire') conflict('Choose hiring in the staffing decision first.');
  const current=plan.forecast.observed.months.at(-1).month>=today.slice(0,7);
  if (['open','admit','offer'].includes(key) && !current) conflict('The forecast has expired. Make a new comparison.');
  if (key==='open') {
    if (plan.skill || plan.outcome) conflict('This review cannot open another requisition.');
    const {total}=plan.forecast.options.hire;
    if (typeof body.skill!=='string' || !Object.hasOwn(skills,body.skill)) invalid('Choose a role skill.');
    if (!yes(body.budget)) invalid('Confirm the cost and headcount before opening.');
    if ((total.gap || total.downsideGap) && !yes(body.risk)) invalid('Review the cash reserve shortfall before approving.');
    return {skill:body.skill,why:'Budget approved for '+plan.forecast.inputs.count+' · '+skills[body.skill][0]};
  }
  if (!plan.skill) conflict('Approve the opening first.');
  if (['admit','offer','score','accept','stop'].includes(key) && (plan.stopped || plan.outcome)) conflict('Recruiting has closed.');
  if (key==='stop') {
    if ((await totals(db,scope,plan)).pending) conflict('Resolve applicants, offers and accepted starts before closing recruiting.');
    return {why:'Recruiting closed'};
  }
  if (key==='admit') {
    if (!(await totals(db,scope,plan)).available) conflict('All approved positions are committed.');
    const row=await db.run(`INSERT INTO ros_hiring_applicants (workspace_id,project_id,plan_id,stage)
      VALUES (?,?,?,'applied')`,ids);
    return {applicant:row.insertId,why:'Applicant reference created'};
  }

  const id=idOf(body.applicant,'Applicant');
  const args=[...ids,id];
  const p=await db.get(`SELECT ${columns} FROM ros_hiring_applicants
    WHERE workspace_id=? AND project_id=? AND plan_id=? AND id=? FOR UPDATE`,args);
  if (!p) fail(404,'Reference not found.');
  const requireStage=(...options)=>{
    if (!options.includes(p.stage)) conflict('This action is unavailable at the current stage. Refresh the forecast.');
  };
  const reason=()=>{
    if (typeof body.reason!=='string' || !Object.hasOwn(reasons,body.reason)) invalid('Select a job-related factor.');
    return body.reason;
  };
  p.training=parse(p.training);
  p.ratings=parse(p.ratings);
  let why;
  switch (key) {
    case 'score':
      requireStage('applied','scored');
      p.ratings=Object.fromEntries(Object.keys(rubric).map(k=>[k,numberOf(body[k],'Work sample score',1,4)]));
      p.stage='scored';
      why='Work sample reviewed';
      break;
    case 'offer':
      requireStage('scored');
      if (!(await totals(db,scope,plan)).available) conflict('All approved positions are committed.');
      p.reason=reason(); p.stage='offered';
      why='Offer recorded by owner';
      break;
    case 'pass':
      requireStage('scored');
      p.reason=reason(); p.stage='passed';
      why='Owner did not select applicant';
      break;
    case 'decline':
      requireStage('offered');
      p.stage='declined';
      why='Offer declined';
      break;
    case 'withdraw':
      requireStage('applied','scored','offered','accepted');
      p.stage='withdrawn';
      why='Withdrawal recorded';
      break;
    case 'remove':
      requireStage(...terminal);
      await db.run(`DELETE FROM ros_hiring_applicants WHERE workspace_id=? AND project_id=? AND plan_id=? AND id=?`,args);
      return {why:'Closed scorecard removed'};
    case 'accept': {
      requireStage('offered');
      const start=body.start;
      if (typeof start!=='string' || !/^20\d\d-\d\d-\d\d$/.test(start) || !Number.isFinite(Date.parse(start)) ||
          afterDays(start,0)!==start || start<afterDays(today,-366) || start>afterDays(today,366)) invalid('Enter an agreed start date within a year of today.');
      p.stage='accepted'; p.start=start;
      why='Acceptance recorded';
      break;
    }
    case 'assign':
    case 'backup': {
      requireStage(key==='assign'?'accepted':'active');
      const worker=key==='assign' ? idOf(body.worker,'Worker') : p.worker_id;
      const backup=idOf(body.backup,'Backup',0) || null;
      if (key==='backup' && backup===p.backup_id && (backup || p.owner_backup_id===scope.userId)) conflict('This backup is already assigned.');
      const owner=backup?null:scope.userId;
      await coverage(db,scope,worker,backup,owner);
      p.stage='active'; p.worker_id=worker; p.backup_id=backup; p.owner_backup_id=owner;
      // Drop the interview record before linking to an identifiable Field worker.
      p.ratings=null; p.reason=null;
      p.training=key==='assign' ? {} : p.training;
      delete p.training.handoff;
      why=key==='assign'?'Onboarding assigned':'Backup changed · retest handoff';
      break;
    }
    case 'signoff':
    case 'retrain': {
      requireStage('active');
      const steps=milestones(p,today);
      const step=steps.find(s=>s.key===body.step);
      if (!step) invalid('Select a training milestone.');
      if (key==='signoff') {
        if (!step.canSign) conflict('Complete earlier steps and wait for the review period before signing.');
        await coverage(db,scope,p.worker_id,p.backup_id,p.owner_backup_id);
        p.training[step.key]={by:scope.userId,date:today};
      } else {
        if (!step.signed) conflict('Only a verified step can be reopened.');
        for (const item of steps.slice(steps.indexOf(step))) delete p.training[item.key];
      }
      why=(key==='signoff'?'Verified · ':'Training reopened · ')+step.title;
      break;
    }
    case 'learn':
    case 'advance':
    case 'repeat': {
      requireStage('active');
      if (!p.training.handoff) conflict('Verify primary role handoff before cross-training.');
      await coverage(db,scope,p.worker_id,p.backup_id,p.owner_backup_id);
      const skill=body.skill;
      if (typeof skill!=='string' || !Object.hasOwn(skills,skill) || skill===plan.skill) invalid('Select a different skill to practice.');
      const growth=p.training.growth ||= {};
      if (key==='advance') {
        const level=numberOf(body.level,'Skill level',1,3);
        if (!growth[skill] || growth[skill].history.length+1!==level) conflict('Observe each step in order.');
        growth[skill].history.push({by:scope.userId,date:today});
        why=levels[level]+' · '+skills[skill][0];
      } else {
        if ((key==='repeat')!==!!growth[skill]) conflict('Review the existing skill goals before continuing.');
        const due=body.due;
        if (typeof due!=='string' || !/^20\d\d-\d\d-\d\d$/.test(due) || !Number.isFinite(Date.parse(due)) ||
            afterDays(due,0)!==due || due<today || due>afterDays(today,366)) invalid('Set a target date within the coming year.');
        growth[skill]={due,history:[]};
        why=(key==='learn'?'Cross-training agreed':'Cross-training restarted')+' · '+skills[skill][0]+' · '+due;
      }
      break;
    }

    case 'exit':
      requireStage('active');
      if (!yes(body.confirmed)) invalid('Confirm this assignment has ended.');
      p.stage='exited'; p.worker_id=null; p.backup_id=null; p.owner_backup_id=null;
      p.training=null; p.start=null;
      why='Assignment ended · Field access unchanged';
      break;
    default: invalid('Unsupported hiring action.');
  }
  const encode=value=>value==null?null:JSON.stringify(value);
  try {
    await db.run(`UPDATE ros_hiring_applicants SET stage=?,ratings=?,reason=?,start_day=?,worker_id=?,backup_id=?,owner_backup_id=?,training=?
      WHERE workspace_id=? AND project_id=? AND plan_id=? AND id=?`,
    [p.stage,encode(p.ratings),p.reason,p.start,p.worker_id,p.backup_id,p.owner_backup_id,encode(p.training),...args]);
  } catch (e) {
    if (e.errno===1062) conflict('This worker already has an active onboarding assignment in this business.');
    throw e;
  }
  return {applicant:id,why};
}

// Preserve the original JSON keys for onboarding clients. Here ready means a
// recorded handoff with valid links. Current credentials, role requirements
// and backup qualifications are evaluated separately in the training matrix.
export async function coverageSummary(db,scope,today) {
  const rows=await db.all(`SELECT a.plan_id,p.role_name,e.details,a.training,
      DATE_FORMAT(a.start_day,'%Y-%m-%d') start,a.owner_backup_id,
      w.id worker,w.user_id login,b.id backup,b.user_id backup_login
    FROM ros_hiring_applicants a
    JOIN ros_hiring_plans p ON p.workspace_id=a.workspace_id AND p.project_id=a.project_id AND p.id=a.plan_id
    JOIN ros_hiring_events e ON e.workspace_id=a.workspace_id AND e.project_id=a.project_id AND e.plan_id=a.plan_id AND e.kind='open'
    LEFT JOIN field_workers w ON w.workspace_id=a.workspace_id AND w.project_id=a.project_id AND w.id=a.worker_id AND ${activeWorkerSql('w')}
    LEFT JOIN field_workers b ON b.workspace_id=a.workspace_id AND b.project_id=a.project_id AND b.id=a.backup_id AND ${activeWorkerSql('b')}
    WHERE a.workspace_id=? AND a.project_id=? AND a.stage='active' ORDER BY a.plan_id DESC`,[scope.workspaceId,scope.projectId]);
  const summary={active:rows.length,ready:0,ownerBackup:0,uncovered:0,overdue:0,skills:{},roles:[]};
  const roles=new Map();
  for (const row of rows) {
    const id=row.plan_id;
    if (!roles.has(id)) roles.set(id,{plan:id,role:row.role_name,active:0,ready:0,overdue:0});
    const role=roles.get(id);
    role.active++;
    const primary=parse(row.details).skill;
    const state=parse(row.training);
    const owner=row.owner_backup_id===scope.userId;
    const valid=row.worker && (owner || row.backup) && !(row.login && row.login===(owner?scope.userId:row.backup_login));
    if (!valid) summary.uncovered++;
    else if (owner) summary.ownerBackup++;
    const ready=!!(valid && state.handoff);
    if (ready) { role.ready++; summary.ready++; }
    const growth=Object.entries(state.growth || {});
    if (milestones({start:row.start,training:state},today).some(step=>step.overdue) ||
        growth.some(([,goal])=>goal.due<today && goal.history.length<3)) {
      role.overdue++;
      summary.overdue++;
    }
    for (const [key,goal] of [[primary,null],...growth]) {
      const stat=summary.skills[key] ||= {independent:0,trainers:0,learning:0};
      if (ready && (!goal || goal.history.length>=2)) stat.independent++;
      else stat.learning++;
      if (ready && goal?.history.length===3) stat.trainers++;
    }
  }
  summary.roles=[...roles.values()];
  return summary;
}

export const levels=['Plan agreed','Practiced with a coach','Demonstrated independently','Can train a teammate'];
