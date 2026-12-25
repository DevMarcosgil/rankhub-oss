// src/books/forecast.js — Books PR 7a: the cash forecast (spec "Flows" Forecast; "Routes and screens" /books/forecast
// "13-week and 12-month cash forecast with editable assumptions"; books_forecast_assumptions).
//   Opening = the cash-basis balance through today of every bank-type asset account (checking, savings, cash) plus
//   Undeposited Funds. Cards are liabilities and stay out.
//   Flows, each { kind, date, ref, party, cents } (BigInt, + in / - out), any date before today moved to today:
//     posted     lines on those cash accounts already entered with a date after today, net per entry;
//     ar         open A/R items with a positive balance (open invoices and job A/R lines: agings.arAging as of the
//                window end) on due + ar_slip_days, times collect_pct_bp (half-up);
//     ap         open A/P items with a positive balance (job bills, unpaid company expenses: agings.apAging) on their
//                due date, or on their bill date when ap_pay_on = 'early';
//     recurring  occurrences of active scheduled and reminder entries from next_on (books_recurring), when
//                include_recurring: a bill on date + due days (vendor terms when blank; its date when 'early'), an
//                expense on its date, a journal by its net on the cash accounts. Unscheduled entries are never forecast.
//   Sales tax periods are not here (spec open question 3). Week N = today + 7(N-1) .. +6; month 1 = today .. month end,
//   then 11 whole months. Every bucket lists its sources. Deterministic for a given today. Read-only except the
//   assumptions (txRetry; audit books.forecast.assumptions).
import { q, one } from '../db.js';
import { txRetry, fail, activity } from '../crm/store.js';
import { sums } from './reports.js';
import { natural } from './charts.js';
import { addDays } from './financials.js';
import * as agings from './agings.js';
import * as recurring from './recurring.js';
import { DEFAULT_TERMS_DAYS } from './vendors.js';

export const DEFAULTS = Object.freeze({ horizon_weeks: 13, collect_pct_bp: 9000, ar_slip_days: 7, ap_pay_on: 'due', include_recurring: 1 });
export const PAY_ON = ['due', 'early'];
export const MAX_WEEKS = 52;
const W = (s) => [s.workspaceId, s.projectId];
const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const day = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);
const later = (a, b) => (a > b ? a : b);
const lastDay = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);
const isCash = (a) => (a.type === 'asset' && !!Number(a.is_bank)) || a.detail_type === 'undeposited_funds';
const ORDER = { opening: 0, posted: 1, ar: 2, ap: 3, recurring: 4 };

export const collected = (balance, bp) => (big(balance) * BigInt(bp) + 5000n) / 10000n;

export async function assumptions(scope) {
  const r = await one('SELECT * FROM books_forecast_assumptions WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  if (!r) return { ...DEFAULTS, saved: false };
  return { horizon_weeks: Number(r.horizon_weeks), collect_pct_bp: Number(r.collect_pct_bp), ar_slip_days: Number(r.ar_slip_days), ap_pay_on: PAY_ON.includes(r.ap_pay_on) ? r.ap_pay_on : 'due', include_recurring: Number(r.include_recurring) ? 1 : 0, saved: true };
}
export async function saveAssumptions(scope, input) {
  const int = (v, lo, hi, label) => { const s = String(last(v) ?? '').trim(); if (!/^\d{1,4}$/.test(s) || Number(s) < lo || Number(s) > hi) fail(400, `${label} is a whole number from ${lo} to ${hi}`); return Number(s); };
  const weeks = int(input.horizon_weeks, 1, MAX_WEEKS, 'Weeks');
  const pct = String(last(input.collect_pct) ?? '').trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(pct)) fail(400, 'Expected to collect is a percent like 90 or 87.5');
  const [w, f = ''] = pct.split('.');
  const bp = Number(w) * 100 + Number(`${f}00`.slice(0, 2));
  if (bp > 10000) fail(400, 'Expected to collect is 0 to 100 percent');
  const slip = int(input.ar_slip_days, 0, 365, 'Days late');
  const payOn = String(last(input.ap_pay_on) ?? '');
  if (!PAY_ON.includes(payOn)) fail(400, 'Bills are paid on their due date or early');
  const inc = /^(1|true|on|yes)$/i.test(String(last(input.include_recurring) ?? '')) ? 1 : 0;
  return txRetry(async (db) => {
    await db.run(`INSERT INTO books_forecast_assumptions (project_id, workspace_id, horizon_weeks, collect_pct_bp, ar_slip_days, ap_pay_on, include_recurring, updated_by) VALUES (?,?,?,?,?,?,?,?)
      ON DUPLICATE KEY UPDATE horizon_weeks=VALUES(horizon_weeks), collect_pct_bp=VALUES(collect_pct_bp), ar_slip_days=VALUES(ar_slip_days), ap_pay_on=VALUES(ap_pay_on), include_recurring=VALUES(include_recurring), updated_by=VALUES(updated_by)`,
    [scope.projectId, scope.workspaceId, weeks, bp, slip, payOn, inc, scope.userId ?? null]);
    await activity(db, scope, 'books.forecast.assumptions', null, `${weeks} weeks, collect ${pct}%, ${slip} days late, bills ${payOn}, recurring ${inc ? 'in' : 'out'}`);
    return { horizon_weeks: weeks, collect_pct_bp: bp, ar_slip_days: slip, ap_pay_on: payOn, include_recurring: inc };
  });
}

export function weeklyBuckets(today, weeks) {
  return Array.from({ length: weeks }, (_, i) => ({ label: `Week ${i + 1}`, from: addDays(today, 7 * i), to: addDays(today, 7 * i + 6) }));
}
export function monthlyBuckets(today, months = 12) {
  const y = Number(today.slice(0, 4)); const m = Number(today.slice(5, 7));
  return Array.from({ length: months }, (_, i) => {
    const ym = new Date(Date.UTC(y, m - 1 + i, 1)).toISOString().slice(0, 7);
    return { label: ym, from: i === 0 ? today : `${ym}-01`, to: lastDay(ym) };
  });
}
export function fill(buckets, flows, opening) {
  let run = opening;
  return buckets.map((b) => {
    const sources = flows.filter((f) => f.date >= b.from && f.date <= b.to)
      .sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : ORDER[x.kind] - ORDER[y.kind] || String(x.ref).localeCompare(String(y.ref))));
    const inflow = sources.filter((f) => f.cents > 0n).reduce((s, f) => s + f.cents, 0n);
    const outflow = sources.filter((f) => f.cents < 0n).reduce((s, f) => s - f.cents, 0n);
    const open = run;
    run += inflow - outflow;
    return { ...b, opening_cents: open, inflow_cents: inflow, outflow_cents: outflow, net_cents: inflow - outflow, closing_cents: run, sources };
  });
}

export async function forecast(scope, { today, assumptions: given = null } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(today ?? '')) || new Date(`${today}T12:00:00Z`).toISOString().slice(0, 10) !== today) fail(400, 'As of looks like 2026-03-31');
  const a = given || await assumptions(scope);
  const weeks = weeklyBuckets(today, Math.min(MAX_WEEKS, Math.max(1, Number(a.horizon_weeks) || DEFAULTS.horizon_weeks)));
  const months = monthlyBuckets(today);
  const end = later(weeks[weeks.length - 1].to, months[months.length - 1].to);
  const accts = await q('SELECT id, number, name, type, detail_type, is_bank FROM books_accounts WHERE workspace_id=? AND project_id=?', W(scope));
  const cashIds = new Set(accts.filter(isCash).map((x) => Number(x.id)));
  const opening = (await sums(scope, { basis: 'cash', to: today })).filter((r) => cashIds.has(r.id))
    .map((r) => ({ kind: 'opening', date: today, ref: `${r.number} ${r.name}`, party: '', cents: natural(r.type, r.dr, r.cr) })).filter((x) => x.cents !== 0n);
  const openingCents = opening.reduce((s, x) => s + x.cents, 0n);
  const flows = [];
  const posted = await q(`SELECT bj.id, bj.entry_date, bj.source_kind, bj.source_id, bj.memo, COALESCE(SUM(l.debit_cents),0) - COALESCE(SUM(l.credit_cents),0) AS net
    FROM books_journal_lines l JOIN books_journal bj ON bj.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.basis IN ('cash','both') AND ((a.type='asset' AND a.is_bank=1) OR a.detail_type='undeposited_funds')
      AND bj.entry_date > ? AND bj.entry_date <= ?
    GROUP BY bj.id, bj.entry_date, bj.source_kind, bj.source_id, bj.memo ORDER BY bj.entry_date, bj.id`, [...W(scope), today, end]);
  for (const p of posted) if (big(p.net) !== 0n) flows.push({ kind: 'posted', date: day(p.entry_date), ref: `${p.source_kind} #${p.source_id}`, party: p.memo || '', cents: big(p.net) });
  for (const i of (await agings.arAging(scope, { asOf: end })).items) {
    if (i.balance <= 0n) continue;
    const c = collected(i.balance, a.collect_pct_bp);
    if (c !== 0n) flows.push({ kind: 'ar', date: later(today, addDays(i.due, a.ar_slip_days)), ref: i.ref, party: i.party, cents: c });
  }
  for (const i of (await agings.apAging(scope, { asOf: end })).items) {
    if (i.balance <= 0n) continue;
    flows.push({ kind: 'ap', date: later(today, a.ap_pay_on === 'early' ? i.date : i.due), ref: i.ref, party: i.party, cents: -i.balance });
  }
  if (Number(a.include_recurring)) {
    const recs = await q("SELECT * FROM books_recurring WHERE workspace_id=? AND project_id=? AND active=1 AND mode IN ('scheduled','reminder') AND next_on IS NOT NULL ORDER BY id", W(scope));
    const terms = new Map((await q('SELECT id, terms_days FROM books_vendors WHERE workspace_id=? AND project_id=?', W(scope))).map((v) => [Number(v.id), Number(v.terms_days)]));
    for (const r of recs) {
      const t = JSON.parse(r.template);
      for (const on of recurring.datesBetween(r, day(r.next_on), end)) {
        let cents; let when = on;
        if (r.kind === 'journal') cents = t.lines.filter((l) => cashIds.has(Number(l.account_id))).reduce((s, l) => s + BigInt(l.debit) - BigInt(l.credit), 0n);
        else {
          // An expense paid from a card (any non-cash account) credits that account, not cash; 0 is the default bank.
          const paid = Number(t.paid_bank_account_id || 0);
          cents = r.kind === 'expense' && paid && !cashIds.has(paid) ? 0n : -BigInt(t.amount_cents);
          if (r.kind === 'bill' && a.ap_pay_on === 'due') when = addDays(on, t.due_days ?? terms.get(Number(t.vendor_id)) ?? DEFAULT_TERMS_DAYS);
        }
        if (cents !== 0n) flows.push({ kind: 'recurring', date: later(today, when), ref: r.name, party: t.supplier || '', cents });
      }
    }
  }
  const weekly = fill(weeks, flows, openingCents);
  const monthly = fill(months, flows, openingCents);
  const after = flows.filter((f) => f.date > end);
  const low = weekly.reduce((m, b) => (m == null || b.closing_cents < m.closing_cents ? b : m), null);
  return {
    today, end, assumptions: a, opening: { cents: openingCents, sources: opening }, weekly, monthly,
    lowest: { label: low.label, closing_cents: low.closing_cents }, later: { count: after.length, cents: after.reduce((s, f) => s + f.cents, 0n) },
  };
}
