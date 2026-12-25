import { stepOfJob } from '../journey.js';
import { toCsv } from '../util/csv.js';
import { estimateDetail } from './production-review-estimates.js';

const dimensions = ['crew','rep','source','type'];
const views = ['all','stalled','blocked','late','completed','unplanned','overrun'];
const fields = ['days','staleDays','view','page',...dimensions];
const pageSize = 25;
// Keep the full export out of JSON and MCP, even on an unfiltered request.
const exportRows = new WeakMap();
const bad = message => { throw Object.assign(new Error(message), { statusCode:400, crm:true }); };

export function productionFilters(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !fields.includes(k))) bad('Check the production filters.');
  const number = (key, fallback, max) => {
    const value = input[key] === undefined ? fallback : input[key];
    if (!['string','number'].includes(typeof value) || !/^[1-9]\d*$/.test(value) || Number(value)>max) {
      bad('Choose a valid '+key+' value.');
    }
    return Number(value);
  };
  const days = number('days',30,365);
  if (![7,30,90,180,365].includes(days)) bad('Choose a reporting period.');
  const view = input.view === undefined ? 'all' : input.view;
  if (!views.includes(view)) bad('Choose a job list.');
  const filters = { days, staleDays:number('staleDays',14,365), page:number('page',1,1000000), view };
  for (const key of dimensions) {
    const value = input[key] === undefined ? '' : input[key];
    if (typeof value !== 'string' || value.length>160 || /[\u0000-\u001f\u007f]/.test(value)) {
      bad('Choose a valid '+key+'.');
    }
    filters[key] = value.trim();
  }
  return filters;
}

const dayMs = 86400000;
// UTC here is only an ordinal for a calendar date already expressed in Eastern time.
const shift = (date,n) => new Date(Date.parse(date)+n*dayMs).toISOString().slice(0,10);
const daysBetween = (a,b) => a && b && b>=a ? (Date.parse(b)-Date.parse(a))/dayMs : null;
const median = list => {
  const values = list.filter(Number.isFinite).sort((a,b)=>a-b);
  const mid = Math.floor(values.length/2);
  return !values.length ? null : values.length%2 ? values[mid] : (values[mid-1]+values[mid])/2;
};
const sum = values => values.reduce((n,v)=>n+v,0);
const text = value => String(value ?? '').trim();
const count = value => Number(value) || 0;

function cohort(job) {
  const step = stepOfJob({status:job.stage},{statusStep:job.step});
  if (['done','invoiced','paid','review_asked','review_received'].includes(step)) return 'completed';
  if (['won','scheduled','in_progress'].includes(step)) return 'active';
  if (step || job.kind==='lost') return null;
  if (job.kind==='done') return 'completed';
  if (job.kind==='won' || ['Pre-production','Post-production'].includes(job.stage)) return 'active';
  return null;
}

function detail(job,completed,asOf,staleDays) {
  const stageDays = !completed && Number.isFinite(job.stageDays) ? job.stageDays : null;
  const contract = job.contract || null;
  const start = job.start || null;
  const end = job.end && (!start || job.end>=start) ? job.end : null;
  const finished = completed ? job.finished : null;
  const openTasks = count(job.openTasks);
  const blockers = count(job.blockers);
  const lateTasks = count(job.lateTasks);
  return {
    id:Number(job.id), code:text(job.code), stage:text(job.stage), crew:text(job.crew),
    type:text(job.type), rep:text(job.rep), source:text(job.source),
    completed, stageDays, contract, start, end, finished,
    cycleDays:daysBetween(contract,finished),
    onTime:completed && end ? finished<=end : null,
    openTasks, blockers, lateTasks, minutes:count(job.minutes)>0 ? Number(job.minutes) : null,
    ...estimateDetail(job.estimate,count(job.minutes)),
    stalled:stageDays!==null && stageDays>=staleDays,
    blocked:!completed && blockers>0, late:!completed && lateTasks>0,
    unplanned:!completed && !start, overrun:!completed && !!end && end<asOf,
  };
}

function delivery(completed,previous,days) {
  const cycles = completed.map(j=>j.cycleDays).filter(Number.isFinite);
  const logged = completed.map(j=>j.minutes).filter(Number.isFinite);
  return {
    completed:completed.length, previous:previous.length, perDay:completed.length/days,
    cycleDays:median(cycles), cycleTracked:cycles.length,
    timeTracked:logged.length, minutes:logged.length ? sum(logged) : null,
    onTime:completed.filter(j=>j.onTime).length, endTracked:completed.filter(j=>j.onTime!==null).length,
  };
}

function workload(active) {
  const ages = active.map(j=>j.stageDays).filter(Number.isFinite);
  const stats = {
    active:active.length, stageTracked:ages.length, medianDays:median(ages),
    oldestDays:ages.length ? ages.reduce((a,b)=>Math.max(a,b)) : null,
    openTasks:sum(active.map(j=>j.openTasks)), lateTasks:sum(active.map(j=>j.lateTasks)),
  };
  for (const key of ['stalled','blocked','late','unplanned','overrun']) stats[key] = active.filter(j=>j[key]).length;
  return stats;
}

function by(rows,key) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row[key])) groups.set(row[key],[]);
    groups.get(row[key]).push(row);
  }
  return groups;
}

// Compare recorded time with other finished work, never a bid or a budget.
// Sort once per type and skip the subject's index when selecting the median.
function compareLabor(active,completed) {
  const groups = by(completed.filter(j=>j.type && j.minutes!==null),'type');
  const position = new Map();
  for (const group of groups.values()) {
    group.sort((a,b)=>a.minutes-b.minutes);
    group.forEach((row,i)=>position.set(row,i));
  }
  for (const row of [...active,...completed]) {
    const group = groups.get(row.type)||[];
    const skip = position.get(row);
    const n = group.length-(skip===undefined ? 0 : 1);
    const at = i => group[skip!==undefined && i>=skip ? i+1 : i].minutes;
    row.laborSample = n;
    row.referenceMinutes = n<3 ? null : (at(Math.floor((n-1)/2))+at(Math.floor(n/2)))/2;
    row.laborDeltaMinutes = row.minutes===null || row.referenceMinutes===null ? null : row.minutes-row.referenceMinutes;
  }
}

// Surface active work before closed jobs, then blockers, missed build dates,
// overdue tasks and longest stage age. Keep every page stable on ties.
function priority(a,b) {
  return a.completed-b.completed || b.blocked-a.blocked || b.overrun-a.overrun || b.late-a.late ||
    (b.stageDays??-1)-(a.stageDays??-1) || (b.finished||'').localeCompare(a.finished||'') || a.id-b.id;
}

export function productionSummary(jobs,filters,asOf) {
  const {days,staleDays,view} = filters;
  const from = shift(asOf,1-days);
  const priorFrom = shift(from,-days);
  const choices = Object.fromEntries(dimensions.map(k=>[k,new Set()]));
  const active = [], completed = [], previous = [];
  let undated = 0;
  for (const job of jobs) {
    const status = cohort(job);
    if (!status) continue;
    const closed = status==='completed';
    if (closed && job.finished && job.finished<priorFrom) continue;
    const row = detail(job,closed,asOf,staleDays);
    for (const k of dimensions) if (row[k]) choices[k].add(row[k]);
    if (dimensions.some(k=>filters[k] && row[k]!==filters[k])) continue;
    if (!closed) active.push(row);
    else if (!row.finished || row.finished>asOf) undated++;
    else if (row.finished<from) previous.push(row);
    else completed.push(row);
  }
  const options = {};
  for (const key of dimensions) {
    if (filters[key]) choices[key].add(filters[key]);
    options[key] = [...choices[key]].sort((a,b)=>a.localeCompare(b));
  }
  compareLabor(active,completed);
  const current = [...active,...completed];
  const summary = { ...workload(active), ...delivery(completed,previous,days), undated,
    estimatedJobs:current.filter(row=>row.estimatedMinutes!==null).length,
    estimateCompared:current.filter(row=>row.estimateDeltaMinutes!==null).length,
  };
  const stages = [...by(active,'stage')].map(([label,rows])=>({label,...workload(rows)}))
    .sort((a,b)=>b.stalled-a.stalled || b.active-a.active || a.label.localeCompare(b.label));
  const open = by(active,'crew'), done = by(completed,'crew'), prior = by(previous,'crew');
  const crews = [...new Set([...open.keys(),...done.keys(),...prior.keys()])].map(label=>({
    label, ...workload(open.get(label)||[]), ...delivery(done.get(label)||[],prior.get(label)||[],days),
  })).sort((a,b)=>b.completed-a.completed || b.active-a.active || a.label.localeCompare(b.label));
  const dates = by(completed,'finished');
  const daily = Array.from({length:days},(_,i)=>{
    const date = shift(from,i);
    return {date,count:dates.get(date)?.length||0};
  });
  // A view narrows only the action list. The same crew and date context
  // stays visible while moving between completed jobs and today's exceptions.
  const matched = current.filter(row=>view==='all' || row[view]).sort(priority);
  const total = matched.length;
  const pages = Math.max(1,Math.ceil(total/pageSize));
  const page = Math.min(filters.page,pages);
  const rows = matched.slice((page-1)*pageSize,page*pageSize);
  const report = { asOf, from, priorFrom, filters:{...filters,page}, summary, stages, crews, daily, options, total, page, pages, pageSize, rows };
  exportRows.set(report,matched);
  return report;
}

export function productionCsv(report) {
  const rows = exportRows.get(report);
  if (!rows) throw new TypeError('Export the original production review.');
  const columns = [
    ['code','Job code'],['stage','Stage'],['crew','Crew'],['rep','Sales rep'],['source','Lead source'],['type','Job type'],
    ['stageDays','Days in stage'],['contract','Contract'],['start','Build start'],['end','Build end'],['finished','Completed'],
    ['cycleDays','Contract to completion days'],['minutes','Logged labor minutes'],
    ['laborSample','Other tracked jobs'],['referenceMinutes','Historical median minutes'],['laborDeltaMinutes','Minutes vs median'],
    ['estimateState','Internal estimate status'],['estimateId','Estimate ID'],
    ['estimateLines','Item lines'],['estimatedLines','Verified lines'],
    ['estimatedMinutes','Locked estimate minutes'],['estimateDeltaMinutes','Minutes vs locked estimate'],
    ['openTasks','Open tasks'],
    ['lateTasks','Overdue tasks'],['blockers','Open blockers'],['stalled','Stalled'],['overrun','Past build end'],
    ['unplanned','Missing start'],['onTime','Completed by build end'],
  ];
  return toCsv(columns.map(([key,label])=>({key,label})), rows);
}
