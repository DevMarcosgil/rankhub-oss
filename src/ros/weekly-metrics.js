// Weekly operating measures. Counts use whole numbers. Other measures use
// hundredths (cents for USD, basis points for rates, hundredths of a day/hour).
const metric = (label,unit,seat,direction,source) => ({ label,unit,seat,direction,source });
export const metrics = Object.freeze({
  contacts:metric('New contacts','count','Marketing','at_least','New CRM contacts by creation date. Includes imports. Excludes merged, archived, deleted and sample contacts.'),
  won:metric('Deals won','count','Sales','at_least','Won opportunities by closing date. Reopened and archived deals are excluded.'),
  booked:metric('Won deal value','usd','Sales','at_least','Sum of amounts on won deals. A missing or zero amount leaves the week unpriced. This is booked value before collections.'),
  close_rate:metric('Close rate','percent','Sales','at_least','Won deals divided by won plus lost deals by close date. Abandoned opportunities are excluded.'),
  completed:metric('Jobs completed','count','Production','at_least','Active Field job records by completion date. Canceled jobs are excluded.'),
  cycle:metric('Contract to completion','days','Production','at_most','Average calendar days from contract date to completion. Every completed job needs valid dates.'),
  margin:metric('Job margin','percent','Finance','at_least','Completed job prices less recorded materials, subcontract and employee labor, as a percentage of those prices. Each job needs a price and cost entries. Excludes overhead and separate timecard costs.'),
  hours:metric('Hours logged','hours','Operations','at_least','Stopped Field time entries by start date, net of breaks. No entries means unknown.'),
  overtime:metric('Hours above 40','hours','Operations','at_most','Sum of time above 40 hours for each worker. A workload indicator only. Payroll rules can differ.'),
  tasks:metric('Tasks completed','count','Office','at_least','CRM tasks with a completion timestamp. Excludes skipped and sample tasks.'),
  reviews:metric('Reviews received','count','Marketing','at_least','CRM reviews by review date. Excludes spam and unscored records.'),
  five_star:metric('Five-star share','percent','Marketing','at_least','Five-star reviews divided by all scored CRM reviews in the week.'),
});

export const directions = { at_least:'At least', at_most:'At most' };
export const results = { unset:'No goal', hit:'Met', miss:'Missed', missing:'Missing', tracking:'In progress' };
export const units = { count:'whole number', usd:'USD', percent:'%', days:'days', hours:'hours' };
const invalid = message => { throw Object.assign(new Error(message),{ crm:true, statusCode:400 }); };
const iso = n => new Date(n).toISOString().slice(0,10);
export const offset = (date,n) => iso(Date.parse(date)+n*86400000);

export function periods(today) {
  const monday = offset(today, -((new Date(today).getUTCDay()+6)%7));
  const range = weeks => ({ start:offset(monday,-weeks*7), end:offset(monday,6-weeks*7) });
  return { current:range(0), weeks:Array.from({ length:13 },(_,i) => range(i+1)) };
}

export function target(key,value) {
  if (!Object.hasOwn(metrics,key) || !['string','number'].includes(typeof value)) invalid('Enter a numeric value.');
  const unit = metrics[key].unit;
  const raw = String(value).trim();
  if (!/^-?\d{1,12}(?:\.\d{1,2})?$/.test(raw) || (unit==='count' && raw.includes('.'))) {
    invalid(unit==='count' ? 'Enter a whole number.' : 'Enter a number with up to two decimals.');
  }
  if (Number(raw) < 0 && key!=='margin') invalid('Negative values are only available for job margin.');
  if (unit==='percent' && Number(raw)>100) invalid('The percentage cannot exceed 100.');
  const [integer, decimals=''] = raw.replace('-','').split('.');
  const n = unit==='count' ? Number(integer) : Number(integer)*100 + Number(decimals.padEnd(2,'0'));
  return Number(raw)<0 ? -n : n;
}

export function compare(actual,goal,partial = false) {
  if (actual==null) return 'missing';
  if (!goal) return 'unset';
  if (partial) return 'tracking';
  return (goal.direction === 'at_least' ? actual >= goal.threshold : actual <= goal.threshold) ? 'hit' : 'miss';
}

export function streak(values) {
  let count = 0;
  for (const value of values) {
    if (value!=='miss') break;
    count++;
  }
  return count;
}

function measurement(value,reason='') {
  if (value == null) return { value:null, reason:reason || 'No source history for this week.' };
  if (!Number.isSafeInteger(value)) return { value:null, reason:'Check source values before scoring.' };
  return { value, reason };
}

// A source with prior activity can establish a count of zero. An average,
// share or time total needs evidence in that week, even if the app is active.
export function compute({ contacts,deals:d,jobs:j,reviews:r,tasks,time:t }) {
  const knownClosed = d && d.won + d.lost;
  const estimate = d?.assumed ? d.assumed + ' closing dates were estimated by CRM.' : '';
  const complete = j?.completed;
  return {
    contacts:measurement(contacts?.count),
    won:measurement(d?.won,estimate),
    booked:d?.unpriced ? measurement(null,'Check amounts on all won deals.') : measurement(d ? d.amount ?? 0 : null,estimate),
    close_rate:knownClosed ? measurement(Math.round(d.won*10000/knownClosed),estimate) : measurement(null,'No won or lost deals.'),
    completed:measurement(complete),
    cycle:complete && j.paired===complete ? measurement(Math.round(j.cycle*100/complete))
      : measurement(null,complete ? 'Check contract dates on all completed jobs.' : 'No completed jobs.'),
    margin:complete && j.priced===complete && j.price>0 && Number.isSafeInteger(j.price) && Number.isSafeInteger(j.cost)
      ? measurement(Math.round((j.price-j.cost)/j.price*10000)) : measurement(null,complete ? 'Check prices and costs on all completed jobs.' : 'No completed jobs.'),
    hours:t?.minutes>0 ? measurement(Math.round(t.minutes * 100/60)) : measurement(null,'No stopped time entries.'),
    overtime:t?.minutes>0 ? measurement(Math.round(t.extra * 100/60)) : measurement(null,'No stopped time entries.'),
    tasks:measurement(tasks?.count),
    reviews:measurement(r?.count),
    five_star:r?.count ? measurement(Math.round(r.stars*10000/r.count)) : measurement(null,'No scored reviews.'),
  };
}

export function describe(key,value) {
  if (value==null) return '—';
  const unit = metrics[key].unit;
  if (unit==='usd') return (value/100).toLocaleString('en-US',{ style:'currency', currency:'USD' });
  if (unit==='count') return value.toLocaleString('en-US');
  return (value/100).toLocaleString('en-US') + (unit==='percent' ? '%' : unit==='hours' ? ' h' : ' d');
}
export const decimal = (key,n) => n==null ? '' : metrics[key].unit==='count' ? String(n) : (n/100).toFixed(2);
