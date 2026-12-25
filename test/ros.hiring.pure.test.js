import test from 'node:test';
import assert from 'node:assert/strict';
import { buildForecast, calendar, overtime, readAssumptions, milestones } from '../src/ros/hiring-model.js';

const base = {
  role_name:'Service technician', jobs:18, hours:20, carry:0, crew:30, cash:'50000', reserve:15000, receivables:0,
  overhead:4500, revenue:85, variable:17, lag:0, count:1, wage:24, burden:25, benefits:200,
  tools:1500, weekly:40, utilization:80, ramp:50, lead:1, contract:55, contract_hours:140,
};
const months = calendar('2026-12-12');
const live = { date:'2026-12-12', months, signed:7, completed:18, observedWeeks:7 };
const plan = changes => buildForecast(readAssumptions({ ...base, ...changes }), live);

test('twelve complete calendar months with full pay during ramp and a fixed lead time', () => {
  const { options, pick } = plan({});
  assert.equal(months[0].month, '2027-01');
  assert.equal(months.at(-1).month, '2027-12');
  assert.equal(pick, 'hire');
  const hire = options.hire;
  assert.equal(hire.rows[0].labor, 0);
  assert.equal(hire.rows[1].labor, 540000);
  assert.equal(hire.rows[1].setup, 150000);
  assert.equal(hire.rows[2].setup, 0);
  assert.equal(hire.rows[1].extra, 4160);
  assert.equal(hire.rows[2].extra, 8320);
  assert.equal(hire.rows[0].served, 7800);
  assert.equal(hire.rows[0].backlog, 13800);
  assert.equal(hire.rows[1].demand, 35400);
  assert.equal(hire.rows[0].revenue, 1105000);
  assert.equal(hire.breakEvenMinutes, 4765);
  assert.equal(options.contract.rows[0].labor, 770000);
  assert.equal(options.defer.total.labor, 0);
  assert.ok(hire.total.net > options.contract.total.net);
  // Both volumes fill the same capacity. Collections slow even when the margin holds.
  assert.equal(hire.total.downsideNet, hire.total.net);
  assert.ok(hire.rows[0].downsideCash < hire.rows[0].cash);
  assert.ok(plan({ jobs:12 }).options.hire.total.downsideNet < plan({ jobs:12 }).options.hire.total.net);
  assert.equal(hire.total.delta, hire.total.net - options.defer.total.net);
});

test('cash floor before payment and delayed collection prevent profitable but unfunded commitments', () => {
  const { pick, options } = plan({ cash:16000, lag:2 });
  const hire = options.hire;
  assert.ok(hire.total.delta > 0);
  assert.ok(hire.total.gap > 0);
  assert.equal(pick, 'defer');
  assert.equal(hire.rows[0].receipts, 0);
  assert.equal(hire.rows[2].receipts, hire.rows[0].revenue);
  assert.equal(hire.rows.at(-1).cash, 1600000 + hire.total.net - hire.total.outstanding);
  assert.ok(hire.total.low <= hire.rows[1].cash);
});

test('one-off work fits a subcontractor, seasonality overrides and signed work stay separate', () => {
  const evidence = { ...live, months: months.map((m, index) => ({ ...m, booked:index ? 0 : 12000 })) };
  const { options, pick } = buildForecast(readAssumptions({ ...base, jobs:0, jobs_2:1, carry:10, crew:0, overhead:0 }), evidence);
  assert.equal(pick, 'contract');
  assert.equal(options.contract.rows[0].incoming, 12600);
  assert.equal(options.contract.rows[1].incoming, 1200);
  assert.equal(options.contract.rows[2].incoming, 0);
  assert.equal(options.contract.rows[0].extra, 8400);
  assert.equal(options.contract.rows[1].extra, 5400);
  assert.equal(options.contract.rows[2].labor, 0);
  assert.equal(plan({ jobs:0 }).pick, 'defer');
  assert.equal(plan({ jobs:0 }).options.hire.total.delta < 0, true);
  assert.equal(plan({ variable:86 }).options.hire.breakEvenMinutes, null);
});

test('rejects missing values, disguised numbers, negative cash costs and excessive assumptions', () => {
  for (const bad of [{ cash:'' }, { jobs:'4e2' }, { wage:'-1' }, { wage:'22.555' }, { weekly:90 },
    { utilization:0 }, { count:0 }, { lead:12 }, { burden:250 }, { jobs_12:-1 }, { hours:[1] }, { role_name:'  ' }]) {
    assert.throws(() => plan(bad), error => error.statusCode === 400);
  }
  assert.equal(readAssumptions({ ...base, wage:'15.05' }).wage, 1505);
});

test('weekly overtime is per person, excludes missing weeks from averages and flags increased pressure', () => {
  const weeks = Array.from({ length:8 }, (_, index) => 'w' + index);
  const result = overtime(weeks, [
    { week:'w1', worker:1, minutes:2460 }, { week:'w7', worker:1, minutes:1200 },
    { week:'w7', worker:1, minutes:1500 }, { week:'w7', worker:2, minutes:900 },
  ]);
  assert.equal(result.observedWeeks, 2);
  assert.equal(result.weeks[0].minutes, null);
  assert.equal(result.weeks[7].overtime, 300);
  assert.equal(result.priorAverage, 60);
  assert.equal(result.latestAverage, 300);
  assert.equal(overtime(weeks, []).latestAverage, null);
});

test('plan milestones have distinct responsibilities and valid date arithmetic', () => {
  for (const choice of ['defer','hire','contract']) {
    const steps = milestones(choice, '2028-02-28', '2028-02-29');
    assert.ok(steps.length >= 3);
    assert.ok(steps.every(step => step.title && /^20\d\d-\d\d-\d\d$/.test(step.due)));
    assert.ok(steps.some(step => step.due === '2028-02-29'));
  }
});

test('a smaller team or later start can clear the checks without modifying the owner’s selected forecast', () => {
  const forecast = plan({ count:6, jobs:17, lead:2 });
  assert.equal(forecast.inputs.count,6);
  assert.ok(forecast.staffing.best);
  assert.ok(forecast.staffing.best.count < 6);
  assert.ok(forecast.staffing.best.lead >= 2);
  assert.ok(forecast.staffing.best.low >= forecast.inputs.reserve);
  assert.ok(forecast.staffing.best.downsideLow >= forecast.inputs.reserve);
  assert.ok(forecast.staffing.best.net > forecast.options.hire.total.net);
  assert.equal(forecast.staffing.monthsCovered.length,0);
  assert.equal(plan({}).staffing.monthsCovered.length,10);
  assert.equal(plan({}).staffing.jobsToCover,11);
  assert.equal(plan({ cash:1000 }).staffing.best,null);
  const noWork = buildForecast(readAssumptions(base), { ...live, signed:0, completed:0 });
  assert.equal(noWork.staffing.best,null);
});

test('late season demand moves the recommended start beyond earliest availability', () => {
  const late = plan({ jobs:0, lead:0, jobs_8:18, jobs_9:18, jobs_10:18, jobs_11:18, jobs_12:18, cash:120000, overhead:1000 });
  assert.ok(late.staffing.best.lead >= 6);
  assert.ok(late.staffing.best.start >= '2027-07');
  assert.ok(late.staffing.best.delta > 0);
  assert.equal(plan({ jobs:0 }).staffing.best,null);
});
