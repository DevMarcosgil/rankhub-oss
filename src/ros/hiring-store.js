import { readTraining, saveTraining, trainingAction } from './training-matrix.js';
import { coverageSummary, readWorkforce, workforceAction, workforceEvent } from './hiring-workforce.js';
import { txRetry, fail, str } from '../crm/store.js';
import { businessDay, fromBusinessTime, weekOf } from '../field/store.js';
import { stepOfJob } from '../journey.js';
import { afterDays, buildForecast, calendar, choices, milestones, numberOf, overtime, readAssumptions } from './hiring-model.js';

const ids = s => [s.workspaceId, s.projectId];
const maxId = Number.MAX_SAFE_INTEGER;
const oneDay = (date, label) => {
  const value = str(date, { label, min:10, max:10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || afterDays(value,0) !== value) {
    fail(400, 'Enter a valid ' + label + '.');
  }
  return value;
};

// Historical periods use the same Eastern business clock as Field time reports.
// Aggregate only the selected project. Never copy names or customer/job IDs into a forecast.
async function evidence(db, scope, hours = null) {
  const params = ids(scope);
  const date = businessDay().date;
  const months = calendar(date);
  const [year,month] = date.split('-').map(Number);
  const completedFrom = new Date(Date.UTC(year, month-4, 1)).toISOString().slice(0,7);
  const thisWeek = weekOf(date).start;
  const weeks = Array.from({ length:8 }, (_, i) => afterDays(thisWeek, (i-8)*7));
  const project = await db.get('SELECT name FROM projects WHERE workspace_id=? AND id=?', params);
  if (!project) fail(404,'Business not found.');
  const worker = await db.get('SELECT COUNT(*) n FROM field_workers WHERE workspace_id=? AND project_id=? AND active=1', params);
  const time = await db.all(`SELECT e.worker_id, e.started_at, e.minutes FROM field_time_entries e
    JOIN field_workers w ON w.workspace_id=e.workspace_id AND w.project_id=e.project_id AND w.id=e.worker_id
    JOIN field_jobs j ON j.workspace_id=e.workspace_id AND j.project_id=e.project_id AND j.id=e.job_id
    LEFT JOIN crm_contacts c ON c.workspace_id=j.workspace_id AND c.project_id=j.project_id AND c.id=j.contact_id
    WHERE e.workspace_id=? AND e.project_id=? AND e.ended_at IS NOT NULL AND e.minutes>0
      AND e.started_at>=? AND e.started_at<? AND j.deleted_at IS NULL AND j.archived_at IS NULL AND COALESCE(c.is_sample,0)=0`,
  [...params, fromBusinessTime(weeks[0],'00:00'),fromBusinessTime(thisWeek,'00:00')]);
  const dates = new Map(weeks.flatMap(week => weekOf(week).days.map(day => [day,week])));
  const stats = overtime(weeks, time.map(row => ({
    minutes:Number(row.minutes), worker:row.worker_id, week:dates.get(businessDay(new Date(row.started_at)).date),
  })));
  const jobs = await db.all(`SELECT j.status, DATE_FORMAT(j.date_build_start,'%Y-%m') scheduled,
      DATE_FORMAT(j.date_completed,'%Y-%m') finished, COALESCE(t.minutes,0) minutes,
      (SELECT s.journey_step FROM field_statuses s WHERE s.workspace_id=j.workspace_id AND s.project_id=j.project_id
        AND s.workflow_id=j.workflow_id AND s.label=j.status AND s.archived_at IS NULL ORDER BY s.sort,s.id LIMIT 1) step
    FROM field_jobs j
    LEFT JOIN crm_contacts c ON c.workspace_id=j.workspace_id AND c.project_id=j.project_id AND c.id=j.contact_id
    LEFT JOIN (SELECT workspace_id, project_id, job_id, SUM(minutes) minutes FROM field_time_entries
      WHERE workspace_id=? AND project_id=? AND ended_at IS NOT NULL AND minutes>0 GROUP BY workspace_id,project_id,job_id) t
      ON t.workspace_id=j.workspace_id AND t.project_id=j.project_id AND t.job_id=j.id
    WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL AND COALESCE(c.is_sample,0)=0`,
  [...params,...params]);
  const live = { project:project.name, date, months, active:Number(worker.n), ...stats,
    signed:0, bids:0, undated:0, early:0, beyond:0, completed:0, tracked:0, averageJobMinutes:null, exhausted:0 };
  let minutes = 0;
  for (const job of jobs) {
    const step = stepOfJob(job, { statusStep:job.step });
    if (['done','invoiced','paid','review_asked','review_received'].includes(step)) {
      if (job.finished >= completedFrom && job.finished < date.slice(0,7)) {
        live.completed++;
        if (Number(job.minutes) > 0) {
          live.tracked++;
          minutes += Number(job.minutes);
        }
      }
      continue;
    }
    if (step === 'bid_sent') live.bids++;
    if (!['won','scheduled','in_progress'].includes(step)) continue;
    live.signed++;
    if (!job.scheduled) { live.undated++; continue; }
    if (job.scheduled < months[0].month) { live.early++; continue; }
    const m = months.find(row => row.month === job.scheduled);
    if (!m) { live.beyond++; continue; }
    m.signed++;
    if (hours != null) {
      const remaining = Math.max(0, hours * 60 - Number(job.minutes));
      m.booked += remaining;
      if (!remaining) live.exhausted++;
    }
  }
  if (live.tracked) live.averageJobMinutes = Math.round(minutes/live.tracked);
  return live;
}

async function loadPlan(db, scope, id, lock = false) {
  const params = [...ids(scope),id];
  const row = await db.get(`SELECT id,role_name,created_at,forecast FROM ros_hiring_plans
    WHERE workspace_id=? AND project_id=? AND id=?` + (lock ? ' FOR UPDATE' : ''),params);
  if (!row) fail(404,'Forecast not found.');
  const events = await db.all(`SELECT sequence_no, kind, details, created_at, actor_id FROM ros_hiring_events
    WHERE workspace_id=? AND project_id=? AND plan_id=? ORDER BY sequence_no`,params);
  const plan = { ...row, forecast:JSON.parse(row.forecast), version:0, choice:null, steps:[], history:[] };
  for (const event of events) {
    const detail = JSON.parse(event.details);
    if (event.kind === 'decide') Object.assign(plan, detail);
    if (event.kind === 'milestone') plan.steps[detail.index].done = detail.done;
    if (event.kind === 'outcome') plan.outcome = detail;
    if (event.kind === 'open') plan.skill = detail.skill;
    if (event.kind === 'stop') plan.stopped = true;
    plan.version = event.sequence_no;
    plan.history.push({ at:event.created_at, kind:event.kind, by:event.actor_id, note:detail.why, applicant:detail.applicant });
  }
  return plan;
}

export function readHiring(scope, query) {
  return txRetry(async db => {
    const before = query.before == null ? maxId : numberOf(query.before, 'Page', 1, maxId);
    const recent = await db.all(`SELECT p.id,p.role_name,p.created_at,
        EXISTS(SELECT 1 FROM ros_hiring_events o WHERE o.workspace_id=p.workspace_id AND o.project_id=p.project_id
          AND o.plan_id=p.id AND o.kind='outcome') reviewed,
        (SELECT e.kind FROM ros_hiring_events e WHERE e.workspace_id=p.workspace_id AND e.project_id=p.project_id
          AND e.plan_id=p.id ORDER BY e.sequence_no DESC LIMIT 1) last_event
      FROM ros_hiring_plans p WHERE p.workspace_id=? AND p.project_id=? AND p.id<? ORDER BY p.id DESC LIMIT 13`,
    [...ids(scope),before]);
    const more = recent.length > 12;
    if (more) recent.pop();
    const id = query.plan != null ? numberOf(query.plan,'Forecast',1,maxId) : recent[0]?.id;
    const plan = id ? await loadPlan(db,scope,id) : null;
    const live = await evidence(db,scope,plan?.forecast.inputs.hours);
    const detailed = !['csv','guide'].includes(query.format);
    const workforce = detailed ? await readWorkforce(db,scope,plan,query,live.date) : null;
    const coverage = detailed ? await coverageSummary(db,scope,live.date) : null;
    const training = detailed ? await readTraining(db,scope,query,live.date) : null;
    return { live, recent, more, plan, workforce, coverage, training };
  });
}

async function forecast(db, scope, body) {
  const token = str(body.request_id, { label:'Form ID', min:36, max:36 });
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(token)) fail(400,'Reload this form before saving.');
  const inputs = readAssumptions(body);
  const params = ids(scope);
  const project = await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', params);
  if (!project) fail(404, 'Business not found.');
  const previous = await db.get('SELECT id, forecast FROM ros_hiring_plans WHERE workspace_id=? AND project_id=? AND request_id=?',
    [...params,token]);
  if (previous) {
    if (JSON.stringify(JSON.parse(previous.forecast).inputs) !== JSON.stringify(inputs)) {
      fail(409,'This form already saved a different forecast. Start a new comparison.');
    }
    return previous.id;
  }
  const observed = await evidence(db,scope,inputs.hours);
  if (body.starts != null && body.starts !== observed.months[0].month) fail(409,'The forecast period changed. Reload before saving.');
  const estimate = buildForecast(inputs, observed);
  const row = await db.run(`INSERT INTO ros_hiring_plans (workspace_id,project_id,created_by,request_id,role_name,forecast)
    VALUES (?,?,?,?,?,?)`,[...params,scope.userId,token,inputs.role_name,JSON.stringify(estimate)]);
  return row.insertId;
}

function nextEvent(plan, body) {
  const today = businessDay().date;
  const why = () => str(body.why, { min:1,max:800,label:'Reason or outcome' });
  if (plan.outcome) fail(409,'This review is closed. Save a new forecast to continue.');
  if (body.action === 'decide') {
    if (plan.choice) fail(409,'A decision was already recorded. Save a new comparison to change direction.');
    const choice = str(body.choice, { max:20 });
    if (!Object.hasOwn(choices,choice)) fail(400,'Choose a staffing option.');
    const review = oneDay(body.review,'review date');
    if (review < today || review > afterDays(today,366)) fail(400,'Choose a review date within the coming year.');
    const start = plan.forecast.observed.months[plan.forecast.inputs.lead].month + '-01';
    if (plan.forecast.observed.months[0].month <= today.slice(0,7)) fail(409,'Start a new forecast. This one has already begun.');
    return { choice,why:why(),review,steps:milestones(choice,today,review,start) };
  }
  if (!plan.choice) fail(409,'Record your staffing decision first.');
  if (body.action === 'milestone') {
    const index = numberOf(body.index,'Step',0,plan.steps.length-1);
    const done = !!numberOf(body.done,'Completion',0,1);
    if (plan.steps[index].done === done) fail(409,'This step has already changed.');
    return { index,done,why:(done ? 'Completed · ' : 'Reopened · ') + plan.steps[index].title };
  }
  if (body.action === 'outcome') {
    if (plan.skill && !plan.stopped) fail(409,'Close recruiting before closing this forecast. Training can continue afterwards.');
    const month = numberOf(body.month,'Month',0,12);
    const row = plan.forecast.options[plan.choice].rows[month-1];
    if (row && row.month >= today.slice(0,7)) fail(400,'Record actuals only for a completed month.');
    const cash = numberOf(body.actual_cash,'Actual cash',0,100000000,true);
    const hours = numberOf(body.actual_hours,'Actual delivery hours',0,1000000);
    return { month, cash, hours, why:why(), variance:row ? cash-row.cash : null, timeVariance:row ? hours*60-row.served : null };
  }
  fail(400,'Unknown action.');
}

export function saveHiring(scope, body) {
  return txRetry(async db => {
    if (trainingAction(body.action)) return saveTraining(db,scope,body);
    if (body.action === 'forecast') return { id:await forecast(db,scope,body), version:0 };
    const id = numberOf(body.plan,'Forecast',1,maxId);
    const plan = await loadPlan(db,scope,id,true);
    if (numberOf(body.version,'Version',0,2147483646) !== plan.version) fail(409,'The decision has changed. Reload to review it.');
    const event = workforceAction(body.action)
      ? await workforceEvent(db,scope,plan,body)
      : nextEvent(plan,body);
    const version = plan.version+1;
    await db.run(`INSERT INTO ros_hiring_events (workspace_id,project_id,plan_id,actor_id,sequence_no,kind,details)
      VALUES (?,?,?,?,?,?,?)`,[...ids(scope),id,scope.userId,version,body.action,JSON.stringify(event)]);
    return { id,version,applicant:event.applicant };
  });
}
