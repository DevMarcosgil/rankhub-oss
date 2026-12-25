import { createHash } from 'node:crypto';
import { txRetry, fail, str } from '../crm/store.js';
import { businessDay } from '../field/store.js';
import { compare, describe, directions, metrics, offset, periods, streak, target } from './weekly-metrics.js';
import { sourceWeeks } from './weekly-sources.js';

const scopeArgs = s => [s.workspaceId,s.projectId];
const text = (v,label,max=500) => str(v,{ label,max,min:1 });
const columns = "metric_key,DATE_FORMAT(week_start,'%Y-%m-%d') week_label,sequence_no,kind,details,actor_id,created_at";
function eventRows(db,scope,key=null) {
  return db.all(`SELECT ${columns} FROM ros_weekly_scorecard_events WHERE workspace_id=? AND project_id=?`+
    (key ? ' AND metric_key=?' : '')+' ORDER BY metric_key, sequence_no', [...scopeArgs(scope),...(key?[key]:[])]);
}

function state(rows) {
  const goals = new Map(), actuals = new Map(), actions = new Map(), history = [];
  for (const event of rows) {
    const week = event.week_label;
    const payload = JSON.parse(event.details);
    switch (event.kind) {
      case 'goal':
        goals.set(week,payload);
        break;
      case 'pause':
        goals.set(week,null);
        break;
      case 'actual':
        actuals.set(week,payload);
        break;
      case 'reset':
        actuals.delete(week);
        break;
      case 'followup':
        actions.set(week,{ ...payload, done:false });
        break;
      case 'reopen':
      case 'resolve':
        Object.assign(actions.get(week),{ done:event.kind==='resolve',resolution:payload.note });
        break;
    }
    history.push({ week,kind:event.kind,detail:payload,at:event.created_at,by:event.actor_id });
  }
  const effective = [...goals.keys()].sort().reverse();
  const goalFor = week => goals.get(effective.find(start=>start<=week)) ?? null;
  return { goalFor,actuals,actions,history:history.reverse(),version:rows.at(-1)?.sequence_no || 0 };
}

function buildMetric(key, data, ranges, sources, today) {
  const record = state(data);
  const cells = ranges.map(({ start:week },i) => {
    const reading = sources[i][key];
    const manual = record.actuals.get(week) || null;
    const actual = manual?.value ?? reading.value;
    const goal = record.goalFor(week);
    return { week,goal,manual,actual,observed:reading.value,reason:reading.reason,
      result:compare(actual,goal,i===0),action:record.actions.get(week)||null };
  });
  const current = cells.shift();
  const statuses = cells.map(cell => cell.result);
  const hits = statuses.filter(x=>x==='hit').length;
  const misses = statuses.filter(x=>x==='miss').length;
  const actions = [];
  for (const [week,action] of record.actions) {
    if (!action.done) actions.push({ ...action,key,week,overdue:action.due<today });
  }
  return { key,...metrics[key],version:record.version,current,cells,hits,misses,streak:streak(statuses),
    history:record.history,actions };
}

// Freeze a short meeting record independently of the live source history.
// A digest binds the signed-in owner's review to exactly what was shown.
function meeting(items, events, week) {
  const values = items.map(m => {
    const { actual, goal, result, manual, action } = m.cells[0];
    return { key:m.key, actual, goal, result, entered:!!manual,
      followup:action ? { owner:action.owner, due:action.due, done:action.done } : null };
  });
  const fingerprint = createHash('sha256').update(JSON.stringify({ week, values })).digest('hex');
  const archive = events.filter(e => e.kind==='review').reverse().map(row=>JSON.parse(row.details));
  const saved = archive.find(record=>record.week===week) || null;
  return { week,fingerprint,items:values,archive,saved,changed:!!saved && saved.fingerprint!==fingerprint };
}

async function loadIn(db,scope) {
    const name = await db.get('SELECT name FROM projects WHERE workspace_id=? AND id=?',scopeArgs(scope));
    if (!name) fail(404,'Business not found.');
    const today = businessDay().date;
    const { current,weeks } = periods(today);
    const ranges = [current,...weeks];
    const sources = await sourceWeeks(db,scope,ranges,today);
    const events = await eventRows(db,scope);
    const items = Object.keys(metrics).map(key => buildMetric(key,events.filter(e=>e.metric_key===key),ranges,sources,today));
    const actions = items.flatMap(m=>m.actions).sort((a,b)=>a.due.localeCompare(b.due));
    const attention = items.filter(m => m.cells[0].result==='miss')
      .sort((a,b)=>b.streak-a.streak).map(m=>m.key);
    const summary = {
      hits:items.filter(m=>m.cells[0].result==='hit').length,
      misses:attention.length, missing:items.filter(m=>m.cells[0].result==='missing').length,
      unset:items.filter(m=>m.cells[0].result==='unset').length,
      configured:items.filter(m=>m.current.goal).length, overdue:actions.filter(a=>a.overdue).length,
    };
    const review = meeting(items,events,weeks[0].start);
    return { project:name.name,today,current,weeks,metrics:items,actions,attention,summary,review };
}

export const loadWeekly = scope => txRetry(db=>loadIn(db,scope));

async function saveReview(db,scope,body) {
  const view = await loadIn(db,scope);
  const { week,items,fingerprint,saved } = view.review;
  if (body.week!==week) fail(400,'Review the latest completed week.');
  if (saved) fail(409,'This meeting is already recorded.');
  if (body.fingerprint!==fingerprint) fail(409,'The figures changed. Check the latest numbers before recording this review.');
  if (!view.summary.hits && !view.summary.misses) fail(409,'Record at least one actual and goal before reviewing this week.');
  const note = text(body.note,'Meeting decision',800);
  const sequence = Number(week.replaceAll('-',''));
  await db.run(`INSERT INTO ros_weekly_scorecard_events
    (workspace_id,project_id,metric_key,week_start,sequence_no,kind,details,actor_id)
    VALUES (?,?,'weekly_review',?,?,'review',?,?)`,
  [...scopeArgs(scope),week,sequence,JSON.stringify({ week,items,fingerprint,note }),scope.userId]);
  return { week,reviewed:true };
}

function checkedDue(input,today) {
  const day = text(input,'Due date',10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) || offset(day,0)!==day ||
      day<today || day>offset(today,366)) fail(400,'Choose a due date within the coming year.');
  return day;
}

function change(body,key,week,record,today) {
  const { current,weeks } = periods(today);
  const active = [current,...weeks].some(p=>p.start===week);
  const previous = record.actions.get(week);
  const closing = body.action==='resolve' || body.action==='reopen';
  if (!active && !(closing && previous)) fail(400,'Choose a week in the current reporting period.');
  const owner = () => text(body.owner,'Responsible person',80);
  const why = () => text(body.why,'Explanation');
  switch (body.action) {
    case 'goal': {
      const direction = text(body.direction,'Goal direction',12);
      if (!Object.hasOwn(directions,direction)) fail(400,'Choose a goal direction.');
      return { owner:owner(),threshold:target(key,body.target),direction };
    }
    case 'pause':
      if (!record.goalFor(week)) fail(409,'That week already has no goal.');
      return { why:why() };
    case 'actual':
      return { value:target(key,body.value),why:why() };
    case 'reset':
      if (!record.actuals.has(week)) fail(409,'Already using the source record.');
      return { why:why() };
    case 'followup':
      if (previous?.done) fail(409,'Reopen the follow-up before changing it.');
      return { owner:owner(),note:text(body.note,'Corrective action'),due:checkedDue(body.due,today) };
    case 'resolve':
    case 'reopen':
      if (!previous || previous.done === (body.action==='resolve')) fail(409,'Review the latest follow-up status.');
      return { note:text(body.note,'Progress note') };
    default:fail(400,'Choose a scorecard action.');
  }
}

// Lock the owning project before reading the event stream, including the
// first write. A second tab with stale figures cannot silently overwrite them.
export function updateWeekly(scope,body) {
  if (body.action==='review') {
    return txRetry(async db => {
      const project = await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',scopeArgs(scope));
      if (!project) fail(404,'Business not found.');
      return saveReview(db,scope,body);
    });
  }
  const key = text(body.metric,'Measure',24);
  const week = text(body.week,'Week',10);
  if (!Object.hasOwn(metrics,key)) fail(400,'Choose a scorecard measure.');
  if (!['string','number'].includes(typeof body.version) || !/^(0|[1-9]\d{0,8})$/.test(String(body.version))) {
    fail(400,'Reload to get the current version.');
  }
  return txRetry(async db => {
    const project = await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',scopeArgs(scope));
    if (!project) fail(404,'Business not found.');
    const record = state(await eventRows(db,scope,key));
    if (Number(body.version)!==record.version) fail(409,'This measure changed. Check the latest entry before saving.');
    const details = change(body,key,week,record,businessDay().date);
    const version = record.version+1;
    await db.run(`INSERT INTO ros_weekly_scorecard_events
      (workspace_id,project_id,metric_key,week_start,sequence_no,kind,details,actor_id)
      VALUES (?,?,?,?,?,?,?,?)`,[...scopeArgs(scope),key,week,version,body.action,JSON.stringify(details),scope.userId]);
    return { metric:key,week,version };
  });
}

export function eventText(key,event) {
  const { kind, detail:d } = event;
  if (kind==='goal') return d.owner+' · '+directions[d.direction]+' '+describe(key,d.threshold);
  if (kind==='pause') return 'Goal paused · '+d.why;
  if (kind==='actual') return 'Owner entry · '+describe(key,d.value)+' · '+d.why;
  if (kind==='reset') return 'Source restored · '+d.why;
  if (kind==='followup') return 'Due '+d.due+' · '+d.owner+' · '+d.note;
  return (kind==='resolve' ? 'Closed' : 'Reopened')+' · '+d.note;
}
