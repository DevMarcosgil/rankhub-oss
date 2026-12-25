// src/field/performance-rules.js — lane F (2026-10-30): pure rules for the performance pages. No database, no clock
// unless `now` is passed in. performance.js feeds these rows read from our own jobs; every figure keeps the formula
// written below so the page can show it next to the number.
//
// Qualified (our definition, there is no stage history to read an appointment from): a job is qualified when a bid
// has been submitted for it (status Bid Submitted or later), or when it was lost after a price was set on it.
// A job still on Needs Bid, or lost with no price, is unqualified. The page says so beside every ratio that uses it.

const DAY = 86400000;
const iso = d => d.toISOString().slice(0, 10);
const utc = (y, m, d) => new Date(Date.UTC(y, m, d));
const startOfDay = now => utc(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
export const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);

// ---------- date ranges ----------
export const RANGE_PRESETS = [
  ['today', 'Today'], ['last_7_days', 'Last 7 days'], ['last_4_weeks', 'Last 4 weeks'], ['last_3_months', 'Last 3 months'],
  ['last_12_months', 'Last 12 months'], ['month_to_date', 'Month to date'], ['quarter_to_date', 'Quarter to date'], ['year_to_date', 'Year to date'],
].map(([key, label]) => ({ key, label }));
export const DEFAULT_RANGE = 'last_3_months';

// { key, label, from, to } as YYYY-MM-DD, both ends inclusive. An unknown key falls back to the default.
export function resolveRange(key, now = new Date()) {
  const k = RANGE_PRESETS.some(p => p.key === key) ? key : DEFAULT_RANGE;
  const t = startOfDay(now);
  const y = t.getUTCFullYear(); const m = t.getUTCMonth();
  let from = t;
  if (k === 'last_7_days') from = new Date(t.getTime() - 6 * DAY);
  else if (k === 'last_4_weeks') from = new Date(t.getTime() - 27 * DAY);
  else if (k === 'last_3_months') from = utc(y, m - 3, t.getUTCDate());
  else if (k === 'last_12_months') from = utc(y - 1, m, t.getUTCDate());
  else if (k === 'month_to_date') from = utc(y, m, 1);
  else if (k === 'quarter_to_date') from = utc(y, m - (m % 3), 1);
  else if (k === 'year_to_date') from = utc(y, 0, 1);
  return { key: k, label: RANGE_PRESETS.find(p => p.key === k).label, from: iso(from), to: iso(t) };
}
export const inRange = (day, range) => !!day && day >= range.from && day <= range.to;

// Sunday-to-Saturday weeks covering the range. items: [{ on: 'YYYY-MM-DD', cents }]. Returns [{ label, from, to, jobs, cents }].
export function weekBuckets(range, items) {
  const a = new Date(`${range.from}T00:00:00Z`); const b = new Date(`${range.to}T00:00:00Z`);
  const out = [];
  for (let s = new Date(a.getTime() - a.getUTCDay() * DAY); s <= b; s = new Date(s.getTime() + 7 * DAY)) {
    const e = new Date(s.getTime() + 6 * DAY);
    out.push({ from: iso(s), to: iso(e), label: `${iso(s).slice(5)} to ${iso(e).slice(5)}`, jobs: 0, cents: 0 });
  }
  for (const it of items) {
    if (!inRange(it.on, range)) continue;
    const w = out.find(x => it.on >= x.from && it.on <= x.to);
    if (w) { w.jobs += 1; w.cents += Number(it.cents || 0); }
  }
  return out;
}

// ---------- formulas shown beside the numbers (our wording) ----------
export const FORMULAS = {
  avg_job: 'Value of won jobs divided by the number of won jobs.',
  speed_to_lead: 'Leads only: jobs created in the range that started in an open status of their workflow, such as Needs Bid. Average hours from when the job was created to its first status change. Leads not moved yet count as waiting. Jobs that started past the lead stage, such as a won deal made in Sold, are left out of both, and so is property work (a job on a property, or on the Maintenance and Turn boards).',
  days_to_complete: 'Average days from the date a job was received to its completed date, over jobs in the range that have both dates.',
  close_rate: 'Won jobs divided by won plus lost plus unqualified jobs.',
  qualified_rate: 'Qualified jobs divided by all jobs that are won, lost, qualified or unqualified.',
  qualified_close_rate: 'Won jobs divided by won plus lost jobs.',
  qualified: 'A job is qualified once a bid is submitted for it, or when it was lost after a price was set.',
  pipeline_value: 'Sum of the job value (price plus signed change orders) of every active job, grouped by its current status.',
  lost_date: 'A lost job counts on the day it was received, because the job keeps no lost date.',
};

// ---------- qualified / unqualified ----------
export function stateOf(job) {
  if (job.won) return 'won';
  if (job.lost) return Number(job.price_cents || 0) > 0 ? 'lost_qualified' : 'unqualified';
  return job.status === 'Bid Submitted' ? 'qualified' : 'new';
}
export const isQualified = job => ['won', 'qualified', 'lost_qualified'].includes(stateOf(job));

// Workflow ratios for one list of jobs.
export function workflowRatios(list) {
  const won = list.filter(j => j.won).length; const lost = list.filter(j => j.lost).length;
  const unq = list.filter(j => stateOf(j) === 'unqualified').length;
  const qual = list.filter(isQualified).length;
  return {
    leads: list.length, qualified: qual, won, lost, unqualified: unq,
    close_rate_pct: pct(won, won + lost + unq),
    qualified_rate_pct: pct(qual, list.filter(j => j.won || j.lost || isQualified(j) || stateOf(j) === 'unqualified').length),
    qualified_close_rate_pct: pct(won, won + lost),
  };
}

// ---------- days to complete ----------
export function daysToComplete(list) {
  const days = [];
  for (const j of list) {
    if (!j.received_on || !j.completed_on) continue;
    const d = (new Date(`${j.completed_on}T00:00:00Z`) - new Date(`${j.received_on}T00:00:00Z`)) / DAY;
    if (Number.isFinite(d) && d >= 0) days.push(d);
  }
  return days.length ? { avg_days: Math.round((days.reduce((a, b) => a + b, 0) / days.length) * 10) / 10, jobs: days.length } : { avg_days: null, jobs: 0 };
}

// ---------- speed to lead (Roofr L5, RX-w2-07) ----------
// The status a job started in: the 'from' side of its first status line ("Status: A → B"; sheet lines start
// "From the Roofing Books: "), else its current status (it never moved, or the line cannot be read).
const FROM_STATUS = /^(?:From the Roofing Books: )?Status: (.*?) → /;
export function startStatus(firstSaid, current) {
  const m = FROM_STATUS.exec(String(firstSaid ?? ''));
  if (!m) return String(current ?? '');
  return m[1] === '(blank)' ? '' : m[1];
}
// A lead status is one of kind 'open' (boards.js: open = lead or quote; the other kinds are won, lost and done). The
// caller finds the kind by label, then by status key (a renamed custom status); a label with neither (a project whose
// board was never opened) falls back to the quote statuses passed in.
export const isLeadStatus = (label, kind, quoteStatuses) => (kind ? kind === 'open' : quoteStatuses.includes(label));

// Hours from created_at to the first 'status' Job Log line, over jobs that started as a lead (lead: true). A lead
// that has not moved is counted as waiting, not averaged. A job that did not start as a lead (made in Sold by a won
// deal, imported finished, then moved on by the crew) or sits on a property board is in neither count. lead undefined
// counts the job.
export function speedToLead(list) {
  const hours = []; let waiting = 0;
  for (const j of list) {
    if (!j.created_at || j.lead === false) continue;
    if (!j.first_move_at) { waiting += 1; continue; }
    const h = (new Date(j.first_move_at) - new Date(j.created_at)) / 3600000;
    if (Number.isFinite(h) && h >= 0) hours.push(h);
  }
  return { avg_hours: hours.length ? Math.round((hours.reduce((a, b) => a + b, 0) / hours.length) * 10) / 10 : null, jobs: hours.length, waiting };
}

// ---------- lead source share bar ----------
export function leadShares(sources) {
  const total = sources.reduce((a, s) => a + Number(s.leads || 0), 0);
  return sources.filter(s => s.leads > 0).map(s => ({ lead_source: s.lead_source, leads: s.leads, share_pct: pct(s.leads, total) }));
}

// ---------- lost reasons: a fixed list shown even at zero, plus any reason the workspace added ----------
export const DEFAULT_LOST_REASONS = ['No reply', 'Chose another contractor', 'Price', 'Timing', 'Seasonal', 'Material not offered', 'Other'];
export function reasonRows(lostJobs, defaults = DEFAULT_LOST_REASONS) {
  const m = new Map(defaults.map(r => [r, { lost_reason: r, jobs: 0, price_cents: 0 }]));
  for (const j of lostJobs) {
    const r = j.lost_reason || '(no reason recorded)';
    const row = m.get(r) || { lost_reason: r, jobs: 0, price_cents: 0 };
    row.jobs += 1; row.price_cents += Number(j.price_cents || 0); m.set(r, row);
  }
  const total = lostJobs.length;
  return [...m.values()].map(r => ({ ...r, share_pct: pct(r.jobs, total) }))
    .sort((a, b) => b.jobs - a.jobs || b.price_cents - a.price_cents || a.lost_reason.localeCompare(b.lost_reason, 'en'));
}

// ---------- pipeline: active jobs by current status ----------
export const INACTIVE_STATUSES = ['Paid', 'Canceled'];
export function pipelineStages(jobs, order) {
  const active = jobs.filter(j => !INACTIVE_STATUSES.includes(j.status) && j.status);
  const names = [...order.filter(s => !INACTIVE_STATUSES.includes(s)), ...new Set(active.map(j => j.status).filter(s => !order.includes(s)))];
  const stages = names.map(name => {
    const list = active.filter(j => j.status === name);
    return { stage: name, jobs: list.length, value_cents: list.reduce((a, j) => a + Number(j.contract_cents || 0), 0) };
  });
  return { stages, total_jobs: active.length, total_value_cents: stages.reduce((a, s) => a + s.value_cents, 0) };
}

// ---------- sort ----------
export function sortRows(rows, key, dir = 'desc') {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[key]; const y = b[key];
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === 'string' ? x.localeCompare(y, 'en') : x - y) * sign;
  });
}
