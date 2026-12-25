import test from 'node:test';
import assert from 'node:assert/strict';
import { productionFilters, productionSummary, productionCsv } from '../src/field/production-review-model.js';
import { parseCsv } from '../src/util/csv.js';

const date = '2026-03-10';
const review = (jobs, filters = {}) => productionSummary(jobs, productionFilters(filters), date);
const job = (id, input = {}) => ({ id, stage:'Sold', crew:'West', code:'J'+id, ...input });

test('production accepts only supported scalar filters', () => {
  for (const bad of [null, [], {days:8}, {view:'toString'}, {staleDays:0}, {staleDays:366},
    {source:['one','two']}, {type:'X'.repeat(161)}, {crew:{}}, {page:'1.2'}, {page:1000001},
    {days:true}, {project:24}, {page:'1e2'}, {rep:'a\nb'}, {view:['blocked']}]) {
    assert.throws(() => productionFilters(bad), { statusCode:400 });
  }
  assert.equal(productionFilters({}).days,30);
  assert.equal(productionFilters({crew:' West '}).crew,'West');
  assert.equal(productionFilters({staleDays:'365'}).staleDays,365);
});

test('active snapshot spans old contracts, status mappings and unknown dates, separate from closed cohorts', () => {
  const jobs = [
    job(1,{stage:'Scheduled',stageDays:14,contract:'2024-10-01',start:'2026-02-01',end:'2026-03-09',blockers:2,openTasks:4,lateTasks:2}),
    job(2,{stage:'Custom work',kind:'won',stageDays:null}),
    job(3,{stage:'Bid Submitted'}), job(4,{stage:'Canceled'}), job(5,{stage:'Custom lead',kind:'open'}),
    job(6,{stage:'Custom sale',step:'won',crew:'East',stageDays:3,start:'2026-03-10',end:'2026-03-10'}),
    job(7,{stage:'Paid'}), job(8,{stage:'Closed stage',kind:'done',finished:'2026-04-04'}),
  ];
  const r = review(jobs);
  assert.equal(r.summary.active,3);
  assert.equal(r.summary.completed,0);
  assert.equal(r.summary.undated,2);
  assert.equal(r.summary.stageTracked,2);
  assert.equal(r.summary.stalled,1);
  assert.equal(r.summary.overrun,1);
  assert.equal(r.summary.unplanned,1);
  assert.equal(r.summary.blocked,1);
  assert.equal(r.summary.late,1);
  assert.equal(r.stages.find(s=>s.label==='Scheduled').oldestDays,14);
  assert.equal(r.stages.find(s=>s.label==='Custom work').oldestDays,null);
  assert.equal(r.rows[0].id,1);
  assert.equal(r.rows[0].minutes,null);
  for (const view of ['late','blocked','stalled','overrun']) {
    const report = review(jobs,{view});
    assert.deepEqual(report.rows.map(row=>row.id),[1]);
    assert.equal(report.summary.active,3);
  }
  assert.equal(review(jobs,{view:'unplanned'}).rows[0].id,2);
  assert.equal(review(jobs,{view:'stalled',staleDays:15}).total,0);
});

test('calendar windows include both endpoints across DST, exclude inverted cycles and report coverage', () => {
  const r = review([
    job(1,{stage:'Completed',contract:'2026-03-06',finished:date,minutes:180}),
    job(2,{stage:'Invoiced',contract:'2026-03-04',finished:'2026-03-04',minutes:90}),
    job(3,{stage:'Custom done',step:'done',contract:'2026-03-10',finished:'2026-03-09',crew:'East'}),
    job(4,{stage:'Paid',finished:'2026-03-03'}),
    job(5,{stage:'Paid',finished:'2026-02-25'}),
    job(6,{stage:'Paid',finished:'2026-02-24'}),
  ], {days:7});
  assert.equal(r.from,'2026-03-04');
  assert.equal(r.priorFrom,'2026-02-25');
  assert.equal(r.summary.completed,3);
  assert.equal(r.summary.previous,2);
  assert.equal(r.summary.cycleTracked,2);
  assert.equal(r.summary.cycleDays,2);
  assert.equal(r.summary.timeTracked,2);
  assert.equal(r.summary.minutes,270);
  assert.equal(r.total,3);
  assert.equal(r.crews.find(c=>c.label==='West').perDay,2/7);
  assert.equal(r.crews.find(c=>c.label==='East').cycleDays,null);
  assert.equal(r.daily.length,7);
  assert.equal(r.daily.at(-1).count,1);
});

test('dimension filters apply to metrics, drilldown and all CSV pages without customer fields', () => {
  const jobs = Array.from({length:61},(_,i)=>job(i+1,{rep:'A',type:'Repair',source:'Ad',crew:'=West',
    code:'@J'+i,address:'Secret',description:'Private',stageDays:60-i}));
  jobs.push(job(100,{rep:'Other',type:'Repair',source:'Ad',crew:'=West'}));
  const r = review(jobs,{crew:'=West',rep:'A',type:'Repair',source:'Ad',view:'stalled',page:2});
  assert.equal(r.summary.active,61);
  assert.deepEqual(r.options.rep,['A','Other']);
  assert.equal(r.page,2);
  assert.equal(r.total,47);
  assert.equal(r.rows.length,47-r.pageSize);
  assert.ok(r.rows.length>0);
  assert.doesNotMatch(JSON.stringify(r), /Secret|Private|@J0"/);
  const csv = productionCsv(r);
  const cells = parseCsv(csv);
  assert.equal(cells.length,48);
  assert.ok(cells[1].includes("'=West"));
  assert.ok(cells[1].includes("'@J0"));
  assert.doesNotMatch(csv,/Secret|Private/);
  const rep = cells[0].indexOf('Sales rep');
  assert.ok(rep>=0);
  assert.ok(cells.slice(1).every(row=>row.length===cells[0].length && row[rep]==='A'));
  assert.equal(review(jobs,{crew:'Missing'}).total,0);
});

test('labor reference uses at least three other tracked jobs of the same type, period and filters', () => {
  const finished = (id,minutes,extra={})=>job(id,{stage:'Completed',type:'Repair',finished:date,minutes,...extra});
  const jobs = [job(1,{minutes:300,type:'Repair'}),finished(2,60),finished(3,120),finished(4,240),
    finished(5,10000,{type:'Other'}),finished(6,10000,{finished:'2026-01-01'}),finished(7,10000,{rep:'Pat',crew:'East'}),
    finished(8,null),job(9,{minutes:300})];
  const report = review(jobs,{crew:'West'});
  const active = report.rows.find(j=>j.id===1);
  assert.equal(active.laborSample,3);
  assert.equal(active.referenceMinutes,120);
  assert.equal(active.laborDeltaMinutes,180);
  assert.equal(report.rows.find(j=>j.id===8).laborDeltaMinutes,null);
  assert.equal(report.rows.find(j=>j.id===9).referenceMinutes,null);
  assert.equal(report.rows.find(j=>j.id===2).laborSample,2);
  assert.equal(report.rows.find(j=>j.id===2).referenceMinutes,null);
  jobs.push(finished(10,90));
  const view = review(jobs,{crew:'West',view:'completed'});
  assert.equal(view.rows.find(j=>j.id===2).referenceMinutes,120);
  assert.equal(view.rows.find(j=>j.id===2).laborDeltaMinutes,-60);
  assert.equal(view.rows.find(j=>j.id===4).referenceMinutes,90);
  assert.equal(view.rows.find(j=>j.id===10).referenceMinutes,120);
  const withFour = review(jobs,{crew:'West'}).rows.find(j=>j.id===1);
  assert.equal(withFour.referenceMinutes,105);
  assert.equal(withFour.laborSample,4);
  assert.match(productionCsv(view),/Other tracked jobs,Historical median minutes,Minutes vs median/);
});

test('locked internal labor requires one current plan, complete lines and matching recomputed quantities and hours',async () => {
  const {laborPlans} = await import('../src/field/production-review-estimates.js');
  const line = (itemId,change={})=>({
    jobId:1,estimateId:12,candidates:1,locked:1,itemId,planHours:6,
    data:{kind:'item',quantity_source:'typed',quantity:2,labor_hours_per_unit:1.5},
    lineTotals:{hours:3,quantity:2},...change,
  });
  const first = line(1);
  const plan = second=>laborPlans([first,second]).get(1);
  const valid = plan(line(2));
  assert.deepEqual(valid,{estimateState:'locked',estimateId:12,estimateLines:2,estimatedLines:2,estimatedMinutes:360});
  const area = line(2,{data:{...first.data,quantity_source:'Walls',quantity:null},quantities:{Walls:2}});
  assert.equal(plan(area).estimatedMinutes,360);
  const withWaste = line(2,{data:{...first.data,quantity:1.6,waste_pct:25},wasteMode:'quantity'});
  assert.equal(plan(withWaste).estimatedMinutes,360);
  for (const patch of [{credit:true},{provisional:true},{paid_when_incurred:true},{quantity:0},{quantity:null},
    {quantity:3},{labor_hours_per_unit:0},{labor_hours_per_unit:null},{labor_hours_per_unit:2},{quantity_source:'missing'}]) {
    const partial = plan(line(2,{data:{...first.data,...patch}}));
    assert.equal(partial.estimateState,'incomplete');
    assert.equal(partial.estimatedLines,1);
    assert.equal(partial.estimatedMinutes,null);
  }
  assert.equal(plan({...area,quantities:null}).estimateState,'incomplete');
  assert.equal(plan(line(2,{lineTotals:null})).estimatedMinutes,null);
  assert.equal(laborPlans([line(1)]).get(1).estimatedMinutes,null);
  assert.equal(laborPlans([line(null)]).get(1).estimatedMinutes,null);
  assert.equal(laborPlans([line(null,{locked:0})]).get(1).estimateState,'draft');
  assert.equal(laborPlans([line(null,{candidates:2})]).get(1).estimateState,'ambiguous');
  const report = review([job(1,{minutes:420,estimate:valid}),job(2,{estimate:valid}),job(3,{minutes:120})]);
  assert.equal(report.summary.estimatedJobs,2);
  assert.equal(report.summary.estimateCompared,1);
  assert.equal(report.rows[0].estimateDeltaMinutes,60);
  assert.equal(report.rows[1].estimateDeltaMinutes,null);
  assert.equal(report.rows[2].estimateState,'none');
  assert.equal(report.rows[2].estimateDeltaMinutes,null);
  assert.match(productionCsv(report),/Locked estimate minutes,Minutes vs locked estimate/);
});
