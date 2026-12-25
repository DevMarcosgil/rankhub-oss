// Financial amounts stay in integer cents, productive time in minutes.
// This is a planning estimate. No contact, applicant, payroll or ledger writes.
const bad = message => { throw Object.assign(new Error(message), { statusCode:400, crm:true }); };
const text = (value, label) => {
  if (!['string','number'].includes(typeof value)) bad(label + ' is required.');
  const trimmed = String(value).trim();
  if (!trimmed) bad(label + ' is required.');
  return trimmed;
};
export const choices = { defer:'Keep the current team', contract:'Subcontract', hire:'Hire employees' };

export const sections = [
  {
    title:'Work to cover',
    help:'Include the owner in team hours. New work is additional to signed jobs already dated in Field. Enter only the hours of older or undated work you expect to carry into month one.',
    fields:[
      ['jobs','Additional jobs won each month',0,10000],
      ['hours','Delivery hours per job',1,1000],
      ['carry','Older or undated hours to carry',0,500000,0],
      ['crew','Current team’s productive hours per week',0,50000],
    ],
  }, {
    title:'Cash and pricing',
    help:'Use the opening balance at the start of the first month. Include current payroll, owner pay, debt and other recurring cash commitments in fixed costs. Allow for materials and travel in direct cost.',
    fields:[
      ['cash','Cash available at start',0,100000000,null,'$'],
      ['reserve','Minimum cash to protect',0,100000000,null,'$'],
      ['receivables','Existing invoices expected in month one',0,100000000,0,'$'],
      ['overhead','Current fixed costs per month',0,100000000,null,'$'],
      ['revenue','Revenue per delivery hour',1,10000,null,'$'],
      ['variable','Direct cost per hour excluding labor',0,10000,null,'$'],
      ['lag','Months to collect new invoices',0,3,1],
    ],
  }, {
    title:'New employee costs',
    help:'Enter the role’s paid hours and the share available for delivery. For an office hire, use the equivalent field hours their support would free up. Pay starts in full during training.',
    fields:[
      ['count','Positions to fill',1,1000,1],
      ['lead','Full months before starting',0,11,1],
      ['weekly','Paid hours per person per week',1,80,40],
      ['utilization','Productive share of paid hours',1,100,75,'%'],
      ['ramp','First month share of normal output',0,100,50,'%'],
      ['wage','Hourly pay per person',1,10000,null,'$'],
      ['burden','Payroll taxes and other pay costs',0,200,null,'%'],
      ['benefits','Benefits and overhead per person per month',0,1000000,null,'$'],
      ['tools','One-time setup cost per person',0,1000000,null,'$'],
    ],
  }, {
    title:'Subcontractor quote',
    help:'Use a comparable labor-only quote. Other direct costs are already included above. This option assumes immediate availability and payment for hours used.',
    fields:[
      ['contract','Cost per productive hour',1,10000,null,'$'],
      ['contract_hours','Available hours per month',0,500000],
    ],
  },
];
const fields = sections.flatMap(section => section.fields);
export function numberOf(value, label, min, max, money = false) {
  const v = text(value, label);
  if (v.length > 14 || !(money ? /^\d+(?:\.\d{1,2})?$/ : /^\d+$/).test(v) ||
      Number(v) < min || Number(v) > max) {
    bad(label + ' must be between ' + min + ' and ' + max + (money ? ' with up to two decimals.' : ' in whole numbers.'));
  }
  if (!money) return Number(v);
  const [whole, cents = ''] = v.split('.');
  return Number(whole) * 100 + Number(cents.padEnd(2,'0'));
}

export function readAssumptions(input) {
  const name = text(input.role_name, 'Role');
  if (name.length > 80 || /[\r\n]/.test(name)) bad('Use a role name of 80 characters or fewer.');
  const out = { role_name:name };
  for (const [key, label, min, max, , unit] of fields) out[key] = numberOf(input[key], label, min, max, unit === '$');
  out.season = Array.from({ length:12 }, (_, i) => {
    const count = input['jobs_' + (i+1)];
    return count == null || count === '' ? null : numberOf(count, 'Seasonal jobs', 0, 10000);
  });
  return out;
}

export function prefill(previous, live) {
  const saved = previous?.inputs;
  const values = { role_name:saved?.role_name || '' };
  for (const [key, , , , initial, unit] of fields) {
    values[key] = saved ? (unit === '$' ? (saved[key]/100).toFixed(2) : saved[key]) : initial ?? '';
  }
  if (!saved) {
    if (live.active) values.crew = Math.min(50000, live.active * 30);
    if (live.completed) values.jobs = Math.min(10000, Math.round(live.completed/3));
    if (live.averageJobMinutes) values.hours = Math.min(1000, Math.ceil(live.averageJobMinutes / 60));
  }
  for (const [index, row] of live.months.entries()) {
    const old = previous?.observed.months.findIndex(m => m.month === row.month);
    values['jobs_' + (index+1)] = saved?.season[old] ?? '';
  }
  return values;
}

const day = date => date.toISOString().slice(0,10);
export const afterDays = (date, n) => day(new Date(Date.parse(date) + n * 86400000));
export function calendar(date) {
  const [year, month] = date.slice(0,7).split('-').map(Number);
  return Array.from({ length:12 }, (_, i) => ({
    month:day(new Date(Date.UTC(year, month + i, 1))).slice(0,7), signed:0, booked:0,
  }));
}

// A missing week is unknown. Only compare weeks with stopped time entries.
export function overtime(starts, records) {
  const weeks = starts.map(week => {
    const workers = new Map();
    for (const row of records) {
      if (row.week === week) workers.set(row.worker, (workers.get(row.worker) || 0) + row.minutes);
    }
    const values = [...workers.values()];
    return {
      week, workers:values.length,
      minutes:values.length ? values.reduce((sum, m) => sum + m, 0) : null,
      overtime:values.length ? values.reduce((sum, m) => sum + Math.max(0, m-2400), 0) : null,
    };
  });
  const avg = rows => {
    const seen = rows.filter(r => r.workers);
    return seen.length ? Math.round(seen.reduce((sum,r) => sum + r.overtime,0) / seen.length) : null;
  };
  return { weeks, observedWeeks:weeks.filter(r => r.workers).length,
    latestAverage:avg(weeks.slice(-4)), priorAverage:avg(weeks.slice(0,4)) };
}

const monthlyMinutes = weekly => weekly * 260; // 60 × 52 / 12
function cost(minutes, cents) {
  const amount = Math.round(minutes * cents / 60);
  if (!Number.isSafeInteger(amount)) bad('These assumptions exceed the reporting range.');
  return amount;
}

function simulate(p, months, choice, stress = false) {
  const employee = choice === 'hire';
  const partner = choice === 'contract';
  const baseMinutes = monthlyMinutes(p.crew);
  const added = employee ? Math.round(monthlyMinutes(p.weekly * p.count) * p.utilization / 100)
    : partner ? p.contract_hours * 60 : 0;
  const monthlyLabor = employee ? p.count * (
    Math.round(monthlyMinutes(p.weekly) * p.wage * (100 + p.burden) / 6000) + p.benefits
  ) : 0;
  const rate = p.revenue - p.variable;
  const breakEvenMinutes = employee && rate > 0 ? Math.ceil(monthlyLabor * 60 / rate) : null;
  const delay = p.lag + (stress ? 1 : 0);
  let cash = p.cash, low = cash, backlog = 0;
  const rows = [];
  for (const [i, m] of months.entries()) {
    const extraCapacity = !employee ? added : i < p.lead ? 0 : i === p.lead ? Math.round(added * p.ramp / 100) : added;
    // Stress only new work. A lower win rate never changes signed orders.
    const expected = (p.season[i] ?? p.jobs) * p.hours * 60;
    const incoming = m.booked + (i === 0 ? p.carry * 60 : 0) + (stress ? Math.round(expected * 0.75) : expected);
    const demand = incoming + backlog;
    const extra = Math.min(extraCapacity, Math.max(0, demand - baseMinutes));
    const served = Math.min(demand, baseMinutes) + extra;
    backlog = demand - served;
    const revenue = cost(served, p.revenue);
    const labor = partner ? cost(extra, p.contract) : i >= p.lead ? monthlyLabor : 0;
    const setup = employee && i === p.lead ? p.tools * p.count : 0;
    const out = labor + setup + cost(served, p.variable) + p.overhead;
    const receipts = (i ? 0 : p.receivables) + (delay ? rows[i-delay]?.revenue || 0 : revenue);
    low = Math.min(low, cash - out);
    cash += receipts - out;
    if (![cash, demand, out, low].every(Number.isSafeInteger)) bad('These assumptions exceed the reporting range.');
    rows.push({ month:m.month, booked:m.booked, incoming, demand, capacity:baseMinutes+extraCapacity, served,
      extra, backlog, revenue, receipts, labor, setup, out, cash, net:revenue-out, low:cash-receipts });
  }
  const sum = key => rows.reduce((n, r) => n + r[key], 0);
  const total = {
    revenue:sum('revenue'), net:sum('net'), labor:sum('labor'), setup:sum('setup'), extra:sum('extra'),
    backlog, low, cash, gap:Math.max(0, p.reserve - low), outstanding:sum('revenue') - sum('receipts') + p.receivables,
  };
  total.margin = total.revenue ? Math.round(total.net / total.revenue * 1000) / 10 : null;
  return { added, monthlyLabor, breakEvenMinutes, rows, total };
}

function compare(p, observed, key, baseline, shortage) {
  const option = simulate(p, observed.months, key);
  const stress = simulate(p, observed.months, key, true);
  const t = option.total;
  Object.assign(t, { downsideNet:stress.total.net, downsideLow:stress.total.low, downsideGap:stress.total.gap });
  option.rows.forEach((row,i) => { row.downsideCash = stress.rows[i].cash; row.downsideNet = stress.rows[i].net; });
  // Only incremental work counts. Work the original crew catches up on
  // within the year does not inflate the gain from an expansion.
  t.delta = baseline ? t.net - baseline.total.net : 0;
  t.downsideDelta = baseline ? t.downsideNet - baseline.total.downsideNet : 0;
  const reasons = [];
  if (t.gap || t.downsideGap) reasons.push('Cash falls below the reserve.');
  if (t.net < 0 || t.downsideNet < 0) reasons.push('Costs exceed revenue in at least one case.');
  if (baseline && (t.delta <= 0 || t.downsideDelta <= 0)) reasons.push('The gain over waiting disappears in at least one case.');
  if (key === 'hire') {
    if (shortage < 3) reasons.push('Fewer than three months exceed current capacity.');
    if (!option.breakEvenMinutes || option.breakEvenMinutes > option.added) reasons.push('Even full utilization cannot cover loaded pay.');
    if (!observed.signed && !observed.completed) reasons.push('No signed or recently completed work supports a payroll commitment.');
  }
  option.reasons = reasons;
  return option;
}

// Try later starts and smaller teams without silently changing the owner's
// assumptions. Bound work per request, including for thousand-person plans.
function sizing(p, observed, options, shortage) {
  const counts = new Set(Array.from({ length:Math.min(25,p.count) }, (_,i) => i+1));
  if (p.count > 25) {
    for (let i=1; i<=25; i++) counts.add(25 + Math.ceil((p.count - 25) * i / 25));
  }
  const hire = options.hire;
  const jobsToCover = hire.breakEvenMinutes && hire.breakEvenMinutes <= hire.added
    ? Math.ceil((monthlyMinutes(p.crew) + hire.breakEvenMinutes) / (60 * p.hours)) : null;
  const monthsCovered = hire.rows.filter(r => r.extra && r.extra >= hire.breakEvenMinutes && hire.breakEvenMinutes != null).map(r => r.month);
  let best = null, tested = 0;
  for (const count of counts) {
    for (let lead = p.lead; lead < 12; lead++) {
      const candidate = count === p.count && lead === p.lead ? hire
        : compare({ ...p, count, lead }, observed, 'hire', options.defer, shortage);
      tested++;
      if (candidate.reasons.length) continue;
      const { net, delta, low, downsideLow } = candidate.total;
      if (!best || net > best.net) {
        best = { count, lead, start:observed.months[lead].month, net, delta, low, downsideLow };
      }
    }
  }
  return { jobsToCover, monthsCovered, best, tested };
}

export function buildForecast(p, observed) {
  const existing = compare(p, observed, 'defer');
  const pressure = existing.rows.filter(row => row.incoming > row.capacity).map(row => row.month);
  const options = {
    defer:existing,
    contract:compare(p, observed, 'contract', existing, pressure.length),
    hire:compare(p, observed, 'hire', existing, pressure.length),
  };
  let pick = 'defer';
  for (const [key, option] of Object.entries(options)) {
    if (!option.reasons.length && option.total.net > options[pick].total.net) pick = key;
  }
  const staffing = sizing(p,observed,options,pressure.length);
  const caution = [];
  if (!observed.signed && !observed.completed) caution.push('No signed or recently completed work. Validate demand before committing.');
  if (observed.observedWeeks < 6) caution.push('Fewer than six complete weeks have time records. Check staffing hours.');
  if (observed.undated || observed.early) caution.push('Check which earlier or undated jobs will carry into the first month.');
  if (options[pick].total.backlog) caution.push('Some work is still waiting after month twelve. Check customer deadlines.');
  if (pick === 'defer' && options.defer.reasons.length) caution.push('Waiting also carries risk. Revisit pricing, expenses and collections.');
  if (observed.latestAverage > 0 && observed.priorAverage != null && observed.latestAverage > observed.priorAverage) {
    caution.push('Weekly hours above 40 are rising. Review individual workloads and include any overtime premiums.');
  }
  return { inputs:p, observed, options, pressure, pick, caution, staffing };
}

export function milestones(choice, today, review, start = today) {
  const items = {
    hire:[
      [0, 'Confirm payroll reserve, scope and measurable goals'],
      [3, 'Check licenses, insurance, payroll registration and benefits'],
      [7, 'Use a consistent interview scorecard and confirm references'],
      [14, 'Review terms and prepare the offer and onboarding plan'],
    ],
    contract:[
      [0, 'Verify classification, licensing and insurance'],
      [3, 'Agree on scope, rate, quality standards and payment dates'],
      [7, 'Inspect the first delivery and confirm capacity'],
    ],
    defer:[
      [0, 'Review scheduling, overdue jobs and workload limits'],
      [7, 'Check prices and collections before adding fixed costs'],
      [14, 'Recalculate demand with the latest signed work'],
    ],
  }[choice].map(([offset,title]) => ({ title, due:afterDays(today, offset), done:false }));
  if (choice === 'hire') {
    for (const [offset, title] of [[0,'Set up access and safety training'], [30,'Review training progress and hours'],
      [60,'Compare productive hours with the plan'], [90,'Review quality, retention and actual labor costs']]) {
      items.push({ title, due:afterDays(start, offset), done:false });
    }
  }
  items.push({ title:'Review actual cash and delivery hours against this forecast', due:review, done:false });
  return items.sort((a,b) => a.due.localeCompare(b.due));
}
