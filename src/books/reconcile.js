// src/books/reconcile.js — Books vs Jobs (Marcos 2026-10-08: "it needs to balance itself with the Jobs section").
// Jobs side = the numbers the Jobs money pages show, taken from the same functions: Job Profit (field/store.js
// jobProfit: billed = field_ar amount, collected = field_ar paid, costs = Job Costing buckets, bills = A/P on the job)
// and Company Expenses (store.listCompanyExpenses). Books side = books_journal_lines on the accrual basis, grouped by
// job_id. That basis stays accrual when Books › Settings is Cash: "billed" is the A/R amount (an accrual), and the
// posting hooks record A/R and A/P on accrual lines. A cash read would drop those lines and this page would never
// balance. The setting does not rewrite entries; it only chooses which lines the reports read. A record-level pass (field_ar, field_costs, field_ap, field_company_expenses against the entries posted from
// each) names the cause of every difference and drives "Repost differences", which calls the existing posting hooks
// (hooks.arPosted / costPosted / billEntered / companyExpense: they restate only a difference, and the journal UNIQUE key
// backs that up) for the rows that differ and nothing else. Read-only apart from repost(). BigInt is not needed here:
// every figure is cents well inside Number's exact range.
import { q, one } from '../db.js';
import { tx } from '../crm/store.js';
import * as fstore from '../field/store.js';
import * as hooks from './hooks.js';

const n = (v) => Number(v == null || v === '' ? 0 : v);
const day = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

export const MEASURES = [
  { key: 'billed', label: 'Billed (A/R lines)' },
  { key: 'collected', label: 'Collected (payments)' },
  { key: 'costs', label: 'Job costs (Job Costing)' },
  { key: 'bills', label: 'Job bills (A/P on jobs)' },
];

// Per source row: what the Jobs record says it is worth for this measure, and where it posts.
const SOURCES = [
  { kind: 'ar', measure: 'billed', sql: "SELECT id, job_id, amount_cents AS jobs_cents, invoice_date AS on_date, created_at, amount_cents, paid_cents, NULL AS paid_at, '' AS source FROM field_ar WHERE workspace_id=? AND project_id=?" },
  { kind: 'ar_payment', measure: 'collected', sql: "SELECT id, job_id, COALESCE(paid_cents,0) AS jobs_cents, invoice_date AS on_date, created_at, amount_cents, paid_cents, NULL AS paid_at, '' AS source FROM field_ar WHERE workspace_id=? AND project_id=?" },
  { kind: 'cost', measure: 'costs', sql: 'SELECT id, job_id, (COALESCE(materials_cents,0)+COALESCE(sub_labor_cents,0)+COALESCE(employee_labor_cents,0)) AS jobs_cents, cost_date AS on_date, created_at, 0 AS amount_cents, 0 AS paid_cents, NULL AS paid_at, \'\' AS source FROM field_costs WHERE workspace_id=? AND project_id=?' },
  { kind: 'bill', measure: 'bills', sql: 'SELECT id, job_id, COALESCE(amount_cents,0) AS jobs_cents, invoice_date AS on_date, created_at, 0 AS amount_cents, 0 AS paid_cents, paid_at, source FROM field_ap WHERE workspace_id=? AND project_id=?' },
  { kind: 'expense', measure: 'company', sql: "SELECT id, NULL AS job_id, (CASE WHEN kind='credit' THEN -1 ELSE 1 END) * COALESCE(amount_cents,0) AS jobs_cents, invoice_date AS on_date, created_at, 0 AS amount_cents, 0 AS paid_cents, paid_at, source FROM field_company_expenses WHERE workspace_id=? AND project_id=?" },
];
const HOOK = {
  ar: (db, s, id) => hooks.arPosted(db, s, id),
  ar_payment: (db, s, id) => hooks.arPosted(db, s, id), // one hook posts the A/R line and its payment
  cost: (db, s, id) => hooks.costPosted(db, s, id),
  bill: (db, s, id) => hooks.billEntered(db, s, id),
  expense: (db, s, id) => hooks.companyExpense(db, s, id),
};

// A payment's money lands in Undeposited Funds, or in a bank account when "Payments go straight to Checking" is on.
const received = (r) => r.detail_type === 'undeposited_funds' || (Number(r.is_bank) === 1 && r.type === 'asset');
// Ledger side of one source row: the figure its entries net to for the measure (accrual + both lines, reversals
// included so a restated or removed row nets correctly).
async function booksByRecord(scope) {
  const rows = await q(`SELECT j.source_kind AS kind, j.source_id, a.type, a.detail_type, a.is_bank, SUM(l.debit_cents) AS dr, SUM(l.credit_cents) AS cr
    FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.basis IN ('accrual','both') AND j.source_kind IN ('ar','ar_payment','cost','bill','expense')
    GROUP BY j.source_kind, j.source_id, a.type, a.detail_type, a.is_bank`, [scope.workspaceId, scope.projectId]);
  const out = new Map();
  for (const r of rows) {
    const key = `${r.kind}:${r.source_id}`;
    const v = r.kind === 'ar' ? (r.type === 'income' ? n(r.cr) - n(r.dr) : 0)
      : r.kind === 'ar_payment' ? (received(r) ? n(r.dr) - n(r.cr) : 0)
        : (r.type === 'expense' ? n(r.dr) - n(r.cr) : 0);
    out.set(key, (out.get(key) || 0) + v);
  }
  return out;
}

// Ledger side by job: income (any entry), undeposited funds from payments, cost and bill expense lines. job 0 = no job.
async function booksByJob(scope) {
  const rows = await q(`SELECT COALESCE(l.job_id, 0) AS job_id, j.source_kind AS kind, a.type, a.detail_type, a.is_bank, SUM(l.debit_cents) AS dr, SUM(l.credit_cents) AS cr
    FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.basis IN ('accrual','both')
    GROUP BY COALESCE(l.job_id, 0), j.source_kind, a.type, a.detail_type, a.is_bank`, [scope.workspaceId, scope.projectId]);
  const jobs = new Map(); const other = new Map(); // other: Books-only entries (CRM invoices, payments, credits, manual) per job
  const get = (m, id) => { if (!m.has(id)) m.set(id, { billed: 0, collected: 0, costs: 0, bills: 0, company: 0, ar: 0 }); return m.get(id); };
  let arBalance = 0;
  for (const r of rows) {
    const b = get(jobs, n(r.job_id));
    const dr = n(r.dr); const cr = n(r.cr);
    if (r.type === 'income') b.billed += cr - dr;
    if (received(r) && (r.kind === 'ar_payment' || r.kind === 'payment')) b.collected += dr - cr;
    if (r.type === 'expense' && r.kind === 'cost') b.costs += dr - cr;
    if (r.type === 'expense' && r.kind === 'bill') b.bills += dr - cr;
    if (r.type === 'expense' && r.kind === 'expense') b.company += dr - cr;
    if (r.detail_type === 'accounts_receivable') { b.ar += dr - cr; arBalance += dr - cr; }
    if (['invoice', 'payment', 'credit', 'manual'].includes(r.kind) && (r.type === 'income' || received(r))) get(other, n(r.job_id));
  }
  // Which jobs carry Books-only entries (not posted from a Jobs line), for the cause text.
  const only = await q(`SELECT DISTINCT COALESCE(l.job_id, 0) AS job_id, j.source_kind AS kind FROM books_journal_lines l JOIN books_journal j ON j.id=l.journal_id
    WHERE l.workspace_id=? AND l.project_id=? AND j.source_kind IN ('invoice','payment','credit','manual')`, [scope.workspaceId, scope.projectId]);
  const onlyKinds = new Map();
  for (const r of only) { const k = n(r.job_id); if (!onlyKinds.has(k)) onlyKinds.set(k, new Set()); onlyKinds.get(k).add(r.kind); }
  return { jobs, arBalance, onlyKinds };
}

const KIND_WORD = { invoice: 'an invoice from Invoices & Estimates', payment: 'a payment on such an invoice', credit: 'a credit memo', manual: 'a manual journal entry' };

// Sources removed from Books (migration 173, src/books/exclusions.js): an explained difference, never reposted.
async function exclusionMap(scope) {
  const rows = await q('SELECT source_kind, source_id, reason FROM books_exclusions WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return new Map(rows.map((r) => [`${r.source_kind}:${n(r.source_id)}`, r.reason]));
}

// One pass over every Jobs money row: the ones whose ledger figure differs, each with its cause.
async function recordDifferences(scope, start) {
  const booked = await booksByRecord(scope);
  const excluded = await exclusionMap(scope);
  const out = [];
  for (const src of SOURCES) {
    const rows = await q(src.sql, [scope.workspaceId, scope.projectId]);
    for (const r of rows) {
      const want = n(r.jobs_cents);
      const have = booked.get(`${src.kind}:${r.id}`) || 0;
      if (want === have) continue;
      const date = day(r.on_date) || day(r.created_at);
      let preStart = false;
      if (have === 0 && start && date && date < start) {
        if (src.kind === 'ar' || src.kind === 'ar_payment') preStart = n(r.amount_cents) <= n(r.paid_cents); // an open balance posts whatever its date
        else if (src.kind === 'bill') preStart = !(r.paid_at && day(r.paid_at) >= start) && !(r.paid_at == null && r.source === 'app');
        else preStart = true;
      }
      let why;
      const removed = excluded.get(`${src.kind}:${n(r.id)}`);
      if (removed != null) { preStart = false; why = `Removed from Books: ${removed}`; }
      else if (preStart) why = `posted before the back-fill start (dated ${date}, start ${start}); the back-fill skips it`;
      else if (have !== 0) why = 'amount changed since it posted';
      else why = 'not posted to the ledger';
      if (r.job_id == null && src.kind !== 'expense') why += '; no job on the row';
      out.push({ kind: src.kind, measure: src.measure, id: n(r.id), job_id: r.job_id == null ? 0 : n(r.job_id), jobs_cents: want, books_cents: have, date, pre_start: preStart, excluded: removed != null, why });
    }
  }
  return out;
}

const usd = (c) => `$${(Math.abs(c) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const verdict = (diff) => (diff === 0 ? 'Balanced' : `Off by ${usd(diff)}`);
const WORD = { billed: 'billed', collected: 'collected', costs: 'job costs', bills: 'job bills', company: 'company expenses' };
// The chip (Books Home, Books vs Jobs, per job). One differing measure: "Off by $X". Several: each named with its
// sign, never one summed total (billed -$2,950 and collected -$2,950 on one job is not "Off by $5,900").
export function summarize(diffs) {
  const off = Object.entries(diffs).filter(([, d]) => d !== 0);
  if (!off.length) return 'Balanced';
  if (off.length === 1) return verdict(off[0][1]);
  return `${off.length} differences: ${off.map(([k, d]) => `${WORD[k] || k} ${d < 0 ? '-' : '+'}${usd(d)}`).join(', ')}`;
}

export async function reconcile(scope) {
  const cfg = await one('SELECT backfill_from FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const start = cfg?.backfill_from ? day(cfg.backfill_from) : null;
  const profit = await fstore.jobProfit(scope, { archived: true }); // the Job Profit rows and totals, archived jobs included
  const company = await fstore.listCompanyExpenses(scope, {});
  const { jobs: byJob, arBalance, onlyKinds } = await booksByJob(scope);
  const diffs = await recordDifferences(scope, start);
  const names = new Map((await q('SELECT id, job_code FROM field_jobs WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).map((r) => [n(r.id), r.job_code]));

  const jobsSide = new Map(profit.rows.map((r) => [n(r.id), { billed: n(r.billed_cents), collected: n(r.received_cents), costs: n(r.costs_cents), bills: n(r.ap_cents) }]));
  const ids = new Set([...jobsSide.keys(), ...[...byJob.keys()].filter((k) => k !== 0)]);
  const perJob = [];
  for (const id of ids) {
    const j = jobsSide.get(id) || { billed: 0, collected: 0, costs: 0, bills: 0 };
    const b = byJob.get(id) || { billed: 0, collected: 0, costs: 0, bills: 0 };
    const diff = {}; let off = 0;
    for (const m of MEASURES) { diff[m.key] = b[m.key] - j[m.key]; off += Math.abs(diff[m.key]); }
    const why = new Set();
    for (const d of diffs) if (d.job_id === id && d.measure !== 'company') why.add(`${d.kind === 'ar_payment' ? 'payment on A/R' : d.kind === 'ar' ? 'A/R line' : d.kind === 'cost' ? 'Job Costing line' : 'bill'} #${d.id}: ${d.why}`);
    if (!jobsSide.has(id)) why.add('job is in the trash or removed, but the ledger still has entries for it');
    if (off && onlyKinds.get(id)) for (const k of onlyKinds.get(id)) why.add(`the ledger has ${KIND_WORD[k]} on this job that is not a Jobs A/R line`);
    if (off && !why.size) why.add('unexplained: open the Journal for this job');
    if (!off && !jobsSide.has(id)) continue;
    perJob.push({ job_id: id, job_code: names.get(id) || `#${id}`, jobs: j, books: b, diff, off_cents: off, verdict: summarize(diff), why: [...why] });
  }
  perJob.sort((a, b) => b.off_cents - a.off_cents || String(a.job_code).localeCompare(String(b.job_code), 'en'));

  const none = byJob.get(0) || { billed: 0, collected: 0, costs: 0, bills: 0, company: 0, ar: 0 };
  const sumBooks = (k) => [...byJob.values()].reduce((a, r) => a + r[k], 0);
  const totalsJobs = { billed: n(profit.totals.billed_cents), collected: n(profit.totals.received_cents), costs: n(profit.totals.costs_cents), bills: n(profit.totals.ap_cents), company: n(company.total_cents) };
  const totalsBooks = { billed: sumBooks('billed'), collected: sumBooks('collected'), costs: sumBooks('costs'), bills: sumBooks('bills'), company: sumBooks('company') };
  const whyOf = (measure) => {
    const list = diffs.filter((d) => d.measure === measure);
    const out = new Set();
    for (const d of list) out.add(d.pre_start ? `${d.kind === 'ar_payment' ? 'payment on A/R' : d.kind === 'ar' ? 'A/R line' : d.kind} #${d.id} on ${names.get(d.job_id) || 'no job'}: ${d.why}` : `${d.kind} #${d.id}: ${d.why}`);
    return out;
  };
  const trashed = { billed: 0, collected: 0, costs: 0, bills: 0, company: 0 };
  for (const [id, b] of byJob) if (id !== 0 && !jobsSide.has(id)) for (const k of Object.keys(trashed)) trashed[k] += b[k];
  const measures = [
    ...MEASURES.map((m) => ({ key: m.key, label: m.label, jobs: totalsJobs[m.key], books: totalsBooks[m.key] })),
    { key: 'company', label: 'Company expenses (no job)', jobs: totalsJobs.company, books: totalsBooks.company },
  ].map((m) => {
    const diff = m.books - m.jobs;
    const why = whyOf(m.key);
    // Books higher than Jobs with no row to blame: entries posted from somewhere other than a Jobs line.
    const known = [...diffs.filter((d) => d.measure === m.key)].reduce((a, d) => a + (d.books_cents - d.jobs_cents), 0);
    const gone = trashed[m.key] || 0;
    if (gone) why.add('jobs in the trash or removed still have ledger entries ($' + (gone / 100).toFixed(2) + ')');
    const rest = diff - known - gone;
    if (rest !== 0 && (m.key === 'billed' || m.key === 'collected')) {
      const kinds = new Set(); for (const set of onlyKinds.values()) for (const k of set) kinds.add(k);
      const noJob = onlyKinds.get(0);
      why.add(`the ledger has $${(Math.abs(rest) / 100).toFixed(2)} ${rest > 0 ? 'more' : 'less'} from ${[...kinds].map((k) => KIND_WORD[k]).join(', ') || 'entries that are not Jobs lines'}${noJob ? ' (some with no job)' : ''}`);
    } else if (rest !== 0) why.add('unexplained: open the Journal');
    if (m.key === 'costs' && diff === 0) why.add('Job Costing posts Dr cost account, Cr Uncategorized Costs until a bill or bank line settles it');
    return { ...m, diff, verdict: verdict(diff), why: [...why] };
  });
  const off = measures.reduce((a, m) => a + Math.abs(m.diff), 0);
  const arJobs = totalsJobs.billed - totalsJobs.collected;
  const misdated = await misdatedEntries(scope);
  return {
    start, balanced: off === 0, off_cents: off, verdict: summarize(Object.fromEntries(measures.map((m) => [m.key, m.diff]))), measures, per_job: perJob, differences: diffs,
    no_job: none, ar: { jobs: arJobs, books: arBalance, diff: arBalance - arJobs },
    repostable: diffs.filter((d) => !d.pre_start && !d.excluded).length, pre_start: diffs.filter((d) => d.pre_start).length,
    excluded: diffs.filter((d) => d.excluded).length, misdated: misdated.length,
    job_profit_outstanding_cents: n(profit.totals.outstanding_cents),
  };
}

// Live Field entries whose date is not the date their record posts on now (hooks.rowDate): the undated import rows
// that went in on the import day before 2026-10-08. Repost re-dates them through the same hooks (restate reverses
// the old-dated entry and posts the next version on the right date, so nothing is double counted).
const REDATE_HOOK = { bill_payment: (db, s, id) => hooks.billPaid(db, s, id) };
export async function misdatedEntries(scope) {
  const live = await q(`SELECT id, source_kind, source_id, entry_date FROM books_journal WHERE workspace_id=? AND project_id=? AND reversal_of_id=0 AND locked=0
    AND source_kind IN ('cost','bill','bill_payment','ar','ar_payment','expense','expense_payment') ORDER BY id`, [scope.workspaceId, scope.projectId]);
  const reader = { get: one, all: q };
  const out = [];
  for (const e of live) {
    const want = await hooks.sourceDate(reader, scope, e.source_kind, e.source_id);
    if (want && want !== day(e.entry_date)) out.push({ id: n(e.id), kind: e.source_kind, source_id: n(e.source_id), have: day(e.entry_date), want });
  }
  return out;
}

// Re-run the existing hooks for only the rows that differ. A row dated before the back-fill start is left alone (its
// cause says so: fix its date, or the start). Idempotent: a restated row with nothing to change posts nothing.
export async function repost(scope) {
  const cfg = await one('SELECT backfill_from FROM books_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const start = cfg?.backfill_from ? day(cfg.backfill_from) : null;
  const diffs = await recordDifferences(scope, start);
  const todo = new Map();
  for (const d of diffs) if (!d.pre_start && !d.excluded) todo.set(`${d.kind === 'ar_payment' ? 'ar' : d.kind}:${d.id}`, d);
  const out = { reposted: 0, redated: 0, skipped_before_start: diffs.filter((d) => d.pre_start).length, skipped_removed: diffs.filter((d) => d.excluded).length, failed: 0, failures: [] };
  const run = async (kind, id, fn) => {
    try {
      const r = await tx((db) => fn(db, scope, id));
      return !!(r && r.id);
    } catch (e) {
      if (!e.crm) throw e;
      out.failed++; if (out.failures.length < 20) out.failures.push({ kind, id, message: e.message });
      return false;
    }
  };
  for (const d of todo.values()) {
    const kind = d.kind === 'ar_payment' ? 'ar' : d.kind;
    if (await run(kind, d.id, HOOK[kind])) out.reposted++;
  }
  // Then the wrong-dated entries (one pass per source: the A/R hook re-dates the line and its payment together).
  const seen = new Set();
  for (const m of await misdatedEntries(scope)) {
    const kind = m.kind === 'ar_payment' ? 'ar' : m.kind;
    if (seen.has(`${kind}:${m.source_id}`)) continue;
    seen.add(`${kind}:${m.source_id}`);
    if (await run(kind, m.source_id, REDATE_HOOK[kind] || HOOK[kind])) out.redated++;
  }
  return out;
}
