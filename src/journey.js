// src/journey.js: one ordered customer journey per book; both boards map onto it. Pure (no database).
// Spec: docs/superpowers/specs/2026-10-04-one-journey-crm-field-design.md §1. The Field STATUSES array never changes:
// a step's fieldStatus is the built-in status label it stands for; custom statuses carry field_statuses.journey_step.
const S = (key, label, half, stageKind, fieldStatus = null) => Object.freeze({ key, label, half, stageKind, fieldStatus });

export const JOURNEYS = Object.freeze({
  roofing: Object.freeze([
    S('new_lead', 'New lead', 'crm', 'open'),
    S('contacted', 'Contacted', 'crm', 'open'),
    S('visit_scheduled', 'Visit scheduled', 'crm', 'open', 'Needs Bid'),
    S('bid_sent', 'Bid sent', 'crm', 'open', 'Bid Submitted'),
    S('won', 'Won', 'crm', 'won', 'Sold'),
    S('lost', 'Lost', 'crm', 'lost', 'Canceled'),
    S('scheduled', 'Scheduled', 'field', 'won', 'Scheduled'),
    S('in_progress', 'In progress', 'field', 'won', 'In Progress'),
    S('done', 'Done', 'field', 'won', 'Completed'),
    S('invoiced', 'Invoiced', 'field', 'won', 'Invoiced'),
    S('paid', 'Paid', 'field', 'won', 'Paid'),
    S('review_asked', 'Review asked', 'field', 'won'),
    S('review_received', 'Review received', 'field', 'won'),
  ]),
  realty: Object.freeze([
    S('new_lead', 'New lead', 'crm', 'open'),
    S('contacted', 'Contacted', 'crm', 'open'),
    S('consult', 'Consult', 'crm', 'open'),
    S('listed_or_showing', 'Listed / showing', 'crm', 'open'),
    S('under_contract', 'Under contract', 'crm', 'open'),
    S('closed', 'Closed', 'crm', 'won'),
    S('lost', 'Lost', 'crm', 'lost'),
    S('review_asked', 'Review asked', 'crm', 'won'),
    S('review_received', 'Review received', 'crm', 'won'),
  ]),
});
export const BOOKS = Object.freeze(Object.keys(JOURNEYS));
export const PIPELINE_NAME = 'Customer journey';
// Built-in Field status label → step (Needs Bid is visit_scheduled; Bid Submitted is bid_sent; Canceled is lost).
export const STEP_OF_STATUS = Object.freeze(Object.fromEntries(JOURNEYS.roofing.filter(s => s.fieldStatus).map(s => [s.fieldStatus, s.key])));

export const bookOf = (b) => (b === 'realty' ? 'realty' : 'roofing');
// Same test as src/routes/simple.js verticalFor; 'repair' follows the roofing journey.
export function bookForDomain(domain) {
  const d = String(domain || '').toLowerCase();
  if (/roof/.test(d)) return 'roofing';
  if (/realty|homes|estate/.test(d)) return 'realty';
  return 'roofing';
}
export const stepsOf = (book) => JOURNEYS[bookOf(book)];
export function stepInfo(step, book = 'roofing') { return stepsOf(book).find(s => s.key === step) || null; }
export const stepLabel = (step, book = 'roofing') => stepInfo(step, book)?.label || '';
export const stepHalf = (step, book = 'roofing') => stepInfo(step, book)?.half || null;
export function stepOfStage(stage) {
  const k = stage?.journey_step;
  return k && BOOKS.some(b => stepInfo(k, b)) ? k : null;
}
// review_asked / review_received are derived from the CRM tables, never stored on the job (spec §3).
export function stepOfJob(job, { statusStep, reviewAsked = false, reviewReceived = false } = {}) {
  const base = statusStep || STEP_OF_STATUS[job?.status] || null;
  if (base !== 'paid') return base;
  if (reviewReceived) return 'review_received';
  if (reviewAsked) return 'review_asked';
  return 'paid';
}
export const fieldStatusFor = (step) => stepInfo(step, 'roofing')?.fieldStatus || null;
const mainPath = (book) => stepsOf(book).filter(s => s.stageKind !== 'lost');
export function nextStep(step, book = 'roofing') {
  const path = mainPath(book);
  const i = path.findIndex(s => s.key === step);
  return i >= 0 && i < path.length - 1 ? path[i + 1].key : null;
}
// At or past the sale: a CRM drag to a pre-sale step never rewinds such a job (plan ruling 3).
export function isSoldStep(step, book = 'roofing') { return stepInfo(step, book)?.stageKind === 'won'; }
const ACTION_WORDS = { contacted: 'Mark contacted', visit_scheduled: 'Schedule visit', bid_sent: 'Mark bid sent', won: 'Won', closed: 'Closed', consult: 'Book consult' };
export function actionsFor(step, book = 'roofing') {
  const next = nextStep(step, book);
  if (!next) return [];
  const out = [{ step: next, label: ACTION_WORDS[next] || `Move to ${stepLabel(next, book)}` }];
  if (stepInfo(next, book)?.stageKind === 'won' && stepInfo(step, book)?.stageKind === 'open') out.push({ step: 'lost', label: 'Lost' });
  return out;
}
export function stepperOf(step, book = 'roofing') {
  const lost = step === 'lost';
  const path = mainPath(book);
  const at = lost ? -1 : path.findIndex(s => s.key === step);
  const steps = path.map((s, i) => ({ key: s.key, label: s.label, state: at < 0 ? 'todo' : i < at ? 'done' : i === at ? 'current' : 'todo' }));
  return { book: bookOf(book), current: step || null, lost, index: at, total: path.length, label: lost ? 'Lost' : at >= 0 ? path[at].label : 'Not started', steps };
}
