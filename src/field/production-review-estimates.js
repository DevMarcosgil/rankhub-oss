import { itemTotals, normalizeItem, QUANTITY_SOURCES, r2 } from './estimating-math.js';

const parse = value => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};
const positive = value => Number.isFinite(value) && value>0;

// Only the captured prices and quantities belong to this estimate. Today's
// catalog, trade rates, and the job's sales price cannot supply missing time.
function verifiedHours(line) {
  const item = parse(line.data);
  const totals = parse(line.lineTotals);
  if (item?.kind!=='item' || item.credit || item.provisional || item.paid_when_incurred ||
      item.pwi_item_id || item.pwi_relation || !QUANTITY_SOURCES.includes(item.quantity_source) ||
      !positive(item.labor_hours_per_unit) || item.labor_hours_per_unit>10000 ||
      !positive(totals?.quantity) || !positive(totals?.hours)) return null;
  const quantities = parse(line.quantities);
  if (item.quantity_source==='typed' ? !positive(item.quantity) : !quantities) return null;
  const computed = itemTotals(normalizeItem(item),quantities||{},{waste_mode:line.wasteMode});
  if (computed.quantity!==totals.quantity || computed.hours!==totals.hours) return null;
  return computed.hours;
}

// A job can have many estimate families or parallel revisions. A single
// current leaf is required. Never revert to a locked parent of a newer draft.
export function laborPlans(lines) {
  const plans = new Map();
  const sums = new Map();
  for (const line of lines) {
    const id = Number(line.jobId);
    const unique = Number(line.candidates)===1;
    const locked = unique && Number(line.locked)===1;
    if (!plans.has(id)) {
      plans.set(id,{
        estimateState:!unique ? 'ambiguous' : locked ? 'incomplete' : 'draft',
        estimateId:unique ? Number(line.estimateId) : null,
        estimateLines:locked ? 0 : null, estimatedLines:locked ? 0 : null, estimatedMinutes:null,
      });
      if (locked) sums.set(id,{hours:0,expected:Number(line.planHours)});
    }
    if (!locked || line.itemId==null) continue;
    const plan = plans.get(id);
    plan.estimateLines++;
    const hours = verifiedHours(line);
    if (hours!==null) {
      plan.estimatedLines++;
      sums.get(id).hours+=hours;
    }
  }
  for (const [id,sum] of sums) {
    const plan = plans.get(id);
    if (!plan.estimateLines || plan.estimateLines!==plan.estimatedLines ||
        !positive(sum.expected) || r2(sum.hours)!==sum.expected ||
        !Number.isSafeInteger(Math.round(sum.hours*6000))) continue;
    plan.estimateState = 'locked';
    plan.estimatedMinutes = r2(sum.expected*60);
  }
  return plans;
}

export function estimateDetail(plan,minutes) {
  const estimatedMinutes = plan?.estimatedMinutes ?? null;
  return {
    estimateState:plan?.estimateState ?? 'none', estimateId:plan?.estimateId ?? null,
    estimateLines:plan?.estimateLines ?? null, estimatedLines:plan?.estimatedLines ?? null,
    estimatedMinutes,
    estimateDeltaMinutes:estimatedMinutes===null || !positive(minutes) ? null : r2(minutes-estimatedMinutes),
  };
}
