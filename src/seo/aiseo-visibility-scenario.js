// AISEO-186 / AISEO-194. Pure analysis for the operator's browser workflow.
// Measurements are supplied by the caller. This module does not probe, publish or send.
const DAY = 86_400_000;
const label = v => typeof v === 'string' ? v.trim().slice(0, 180) : '';
const key = v => label(v).toLowerCase();
const numeric = v => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || !/^\d+(?:\.\d+)?$/.test(v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const percent = v => { const n = numeric(v); return n != null && n >= 0 && n <= 100 ? n : null; };
const count = v => { const n = numeric(v); return Number.isSafeInteger(n) && n >= 0 ? n : null; };
const sum = (a,b) => a != null && b != null && Number.isSafeInteger(a+b) ? a+b : null;
const round = (n,digits=1) => Number(n.toFixed(digits));
function stamp(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  return typeof v === 'string' && /^\d{4}-\d\d-\d\d(?:T.+)?$/.test(v.trim()) ? Date.parse(v) : NaN;
}
const action = (id, title, step) => ({ id, title, step });

// The rates must be comparable: same metric (e.g. brand-mention answer %),
// same prompt cohort/window, and enough fresh observations per expected engine.
// Score = normalized inverse HHI of those rates; not share of traffic or revenue.
export function engineDiversification(surfaces = [], {
  expectedEngines, now = new Date(), maxAgeDays = 35, minSample = 10,
} = {}) {
  const time = stamp(now);
  const freshDays = Number.isFinite(maxAgeDays) && maxAgeDays > 0 ? maxAgeDays : 35;
  const sampleFloor = Number.isSafeInteger(minSample) && minSample > 0 ? minSample : 10;
  const byEngine = new Map(), duplicates = new Set();
  for (const raw of Array.isArray(surfaces) ? surfaces : []) {
    const engine = key(raw?.engine);
    if (!engine) continue;
    if (byEngine.has(engine)) duplicates.add(engine);
    else byEngine.set(engine,raw);
  }
  const configured = Array.isArray(expectedEngines) && expectedEngines.some(v=>key(v));
  const ids = [...new Set((configured ? expectedEngines : [...byEngine.keys()]).map(key).filter(Boolean))];
  const rows = ids.map(engine => {
    const raw = byEngine.get(engine);
    const ratePct = percent(raw?.ratePct), sampleSize = count(raw?.sampleSize);
    const source = label(raw?.source), metric = key(raw?.metric), cohort = key(raw?.cohort);
    const at = stamp(raw?.asOf);
    let status = 'measured';
    if (!raw) status = 'missing';
    else if (duplicates.has(engine)) status = 'duplicate';
    else if (ratePct == null || sampleSize == null || !source || !metric || !cohort || !Number.isFinite(at) || !Number.isFinite(time)) status = 'unverified';
    else if (at > time) status = 'future';
    else if (time-at > freshDays*DAY) status = 'stale';
    else if (sampleSize < sampleFloor) status = 'thin';
    return {
      engine, label: label(raw?.label) || engine, ratePct, sampleSize, source:source || null,
      metric:metric || null, cohort:cohort || null, asOf:Number.isFinite(at) && Math.abs(at) <= 8.64e15 ? new Date(at).toISOString() : null,
      status, contributionPct:null,
    };
  });
  const usable = rows.filter(r=>r.status==='measured');
  const comparable = new Set(usable.map(r=>JSON.stringify([r.metric,r.cohort]))).size <= 1;
  let score = null, dominant = null, status = 'insufficient';
  if (!configured || ids.length < 2 || usable.length !== ids.length) status = 'insufficient';
  else if (!comparable) status = 'incomparable';
  else {
    const total = usable.reduce((a,r)=>a+r.ratePct,0);
    if (total === 0) status = 'no_visibility';
    else {
      const weights = usable.map(r=>r.ratePct/total);
      for (let i=0;i<usable.length;i++) usable[i].contributionPct = round(weights[i]*100);
      const hhi = weights.reduce((acc,w)=>acc+w*w,0);
      score = Math.max(0,Math.min(100,round(100*(1-hhi)/(1-1/usable.length))));
      const high = Math.max(...weights);
      const dominantIndex = weights.indexOf(high);
      dominant = { engine:usable[dominantIndex].engine, sharePct:round(high*100), flagged: high >= .6 };
      status = 'scored';
    }
  }
  const actions = [];
  if (!configured || ids.length < 2) actions.push(action('select-engines','Set the comparison panel','Choose at least two expected engines and use the same prompt set, dates and mention rule on every engine.'));
  if (usable.length < rows.length) actions.push(action('fill-coverage','Fill missing engine evidence','Open AI Visibility, rerun the same panel on engines marked missing, thin or stale, and record the source and observation date.'));
  if (!comparable) actions.push(action('align-evidence','Align the measurements','Use one common prompt cohort and metric. Keep citations, map listings, voice tests and browser checks separate unless the benchmark truly matches.'));
  if (status === 'no_visibility') actions.push(action('inspect-zero','Investigate zero mentions','Open the saved answers. Pick one evidenced fix, such as clarifying a service page or verifying a listing fact, then rerun the same panel.'));
  if (dominant?.flagged) actions.push(action('reduce-dependence','Reduce dependence on one engine','Open the lowest-rate engine’s saved answers, check which source it actually cites, draft one update to the corresponding page or listing, and rerun the panel.'));
  if (dominant && !dominant.flagged) actions.push(action('maintain-panel','Keep comparison evidence current','Recheck the same prompt panel next month and compare per-engine rates before making changes.'));
  return {
    status, score, dominant, rows, measuredEngines:usable.length, expectedEngines:ids.length,
    minSample:sampleFloor, maxAgeDays:freshDays, actions,
    method:'Normalized inverse concentration of comparable per-engine rates: 100 × (1 − sum(weight²)) / (1 − 1/n), where weight = engine rate / sum of engine rates. Dominance flag at 60% of those rates. This is not market share or traffic.',
  };
}

// Optional values remain null unless provided. For estimated leads lost, assume no
// substitution and the same historical conversion rate *within the affected cohort*.
export function trafficLossScenario(baseline = {}, { lossPct = 80 } = {}) {
  const b = baseline || {};
  const loss = percent(lossPct);
  const affectedVisits = count(b.affectedVisits), unaffectedVisits = count(b.unaffectedVisits);
  const affectedLeads = count(b.affectedLeads), unaffectedLeads = count(b.unaffectedLeads);
  const unit = b.unit === 'clicks' ? 'clicks' : b.unit === undefined || b.unit === 'sessions' ? 'sessions' : null;
  const source = label(b.source) || null, period = label(b.period) || null;
  const errors = [];
  if (loss == null) errors.push('Enter a loss percentage between 0 and 100.');
  if (!unit) errors.push('Use a single baseline unit: sessions or clicks.');
  const present = v => v != null && !(typeof v === 'string' && !v.trim());
  for (const [name,value] of [['affectedVisits',affectedVisits],['unaffectedVisits',unaffectedVisits],['affectedLeads',affectedLeads],['unaffectedLeads',unaffectedLeads]]) {
    if (present(b[name]) && value == null) errors.push(name + ' must be a nonnegative whole count.');
  }
  if (affectedLeads != null && affectedVisits != null && affectedLeads > affectedVisits) errors.push('Affected leads cannot exceed affected visits in this one-lead-per-visit model.');
  if (unaffectedLeads != null && unaffectedVisits != null && unaffectedLeads > unaffectedVisits) errors.push('Unaffected leads cannot exceed unaffected visits in this one-lead-per-visit model.');
  const calculable = !errors.length && affectedVisits != null;
  const lostVisits = calculable ? Math.round(affectedVisits*(loss/100)) : null;
  const remainingAffectedVisits = lostVisits == null ? null : affectedVisits-lostVisits;
  const affectedLeadRatePct = calculable && affectedVisits > 0 && affectedLeads != null ? round(100*affectedLeads/affectedVisits,2) : null;
  const lostLeads = calculable && affectedLeads != null ? Math.round(affectedLeads*(loss/100)) : null;
  const remainingAffectedLeads = lostLeads == null ? null : affectedLeads-lostLeads;
  const actions = [];
  if (affectedVisits == null || !source || !period) actions.push(action('enter-quarter','Build the baseline','Open Analytics and pick the last complete quarter. Enter one defined affected search cohort and its source/date range; leave missing counts empty.'));
  if (affectedLeads == null) actions.push(action('match-conversions','Match leads to the same visits','Open conversion reporting for that exact cohort and period. Do not mix sitewide leads with a search-click baseline.'));
  if (calculable) {
    actions.push(action('protect-funnel','Pick a mitigation to test','Open the landing pages that depend on affected search; choose one owned-channel, referral, or second-engine improvement to draft and measure, without publishing automatically.'));
    actions.push(action('repeat-quarterly','Run the drill again next quarter','Save the baseline and assumptions. Compare 20%, 50%, and 80% manually, report which pages and lead sources change first, then update the plan with the new quarter’s actuals.'));
  }
  return {
    status: errors.length ? 'invalid' : calculable ? 'modeled' : 'missing_baseline', lossPct:loss, unit, source, period, errors,
    affectedVisits, unaffectedVisits, affectedLeads, unaffectedLeads, affectedLeadRatePct,
    totalBaselineVisits:sum(affectedVisits,unaffectedVisits), totalBaselineLeads:sum(affectedLeads,unaffectedLeads),
    lostVisits, lostLeads, remainingAffectedVisits, remainingAffectedLeads,
    projectedTotalVisits:sum(remainingAffectedVisits,unaffectedVisits), projectedTotalLeads:sum(remainingAffectedLeads,unaffectedLeads),
    actions,
    method:'What-if, not forecast. Reduce only the defined affected cohort by the entered percentage; hold unaffected counts fixed. Lead changes are proportional to affected historical leads at constant conversion. Use comparable periods and units; leave unknowns blank.',
  };
}
