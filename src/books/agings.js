// src/books/agings.js — Books PR 3 party reports (spec report keys ar-aging, ap-aging, sales-by-customer,
// expenses-by-vendor|account). Read-only, BigInt cents.
// Agings read the ledger, not the source tables, so they tie to the Balance Sheet: every A/R (A/P) line up to the date
// is grouped into an open item by its source (an invoice with its payments and credit applications; a field A/R row
// with its payment; a bill with its payment; a company expense; any other entry with its own reversal). A zero item
// drops; a negative one (an overpayment, a vendor credit) stays. Due = the record's due date, else its document date,
// else the item's first entry date; buckets are report-builder's agingBucket (0-30 includes not yet due). A/R and A/P
// live on accrual lines only, so the agings have no cash basis.
import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { sums } from './reports.js';
import { agingBucket, AGING_BUCKETS } from '../field/report-builder.js';

export const BUCKETS = AGING_BUCKETS;
const big = (v) => (v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]));
const iso = (v) => (v == null || v === '' ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));
const basisOf = (b) => (b === 'cash' ? 'cash' : 'accrual');
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const utc = (d) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10)));
export const daysBetween = (from, to) => Math.round((utc(to) - utc(from)) / 86400000);
const marks = (xs) => xs.map(() => '?').join(',');
const checkDate = (d) => { if (!ISO.test(String(d)) || new Date(utc(String(d))).toISOString().slice(0, 10) !== String(d)) fail(400, 'Dates look like 2026-03-31'); };
const checkRange = (from, to) => { checkDate(from); checkDate(to); if (from > to) fail(400, 'The start date is after the end date'); };

const ITEM = {
  ar: `CASE WHEN bj.source_kind='invoice' THEN CONCAT('invoice:', bj.source_id)
    WHEN bj.source_kind='payment' THEN CONCAT('invoice:', COALESCE(mp.document_id, 0))
    WHEN bj.source_kind='credit' THEN CONCAT('invoice:', COALESCE(ca.invoice_id, 0))
    WHEN bj.source_kind IN ('ar','ar_payment') THEN CONCAT('ar:', bj.source_id)
    ELSE CONCAT(bj.source_kind, ':', IF(bj.reversal_of_id <> 0, bj.reversal_of_id, bj.id)) END`,
  ap: `CASE WHEN bj.source_kind IN ('bill','bill_payment') THEN CONCAT('ap:', bj.source_id)
    WHEN bj.source_kind IN ('expense','expense_payment') THEN CONCAT('expense:', bj.source_id)
    ELSE CONCAT(bj.source_kind, ':', IF(bj.reversal_of_id <> 0, bj.reversal_of_id, bj.id)) END`,
};
export async function openItemLines(scope, side, asOf) {
  if (!ITEM[side]) fail(400, 'Aging is ar or ap');
  checkDate(asOf);
  return q(`SELECT ${ITEM[side]} AS item, bj.entry_date, bj.source_kind, bj.reversal_of_id, bj.locked, l.debit_cents, l.credit_cents, l.contact_id, l.job_id
    FROM books_journal_lines l JOIN books_journal bj ON bj.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    LEFT JOIN crm_manual_payments mp ON bj.source_kind='payment' AND mp.id=bj.source_id AND mp.workspace_id=l.workspace_id
    LEFT JOIN crm_credit_applications ca ON bj.source_kind='credit' AND ca.id=bj.source_id AND ca.workspace_id=l.workspace_id
    WHERE l.workspace_id=? AND l.project_id=? AND a.detail_type=? AND l.basis IN ('accrual','both') AND bj.entry_date <= ?
    ORDER BY bj.entry_date, bj.id, l.id`, [scope.workspaceId, scope.projectId, side === 'ar' ? 'accounts_receivable' : 'accounts_payable', asOf]);
}
// A/R grows with debits, A/P with credits. An item's date is its record's own first live line (the invoice, A/R row,
// bill or expense entry, not a reversal, not a reversed entry: a record restated to a new date keeps its dead original
// in the item, netted to zero), the same entry open-items dates an undated row from. A payment dated before a repost
// does not date it. With no own live line, the first live line of any kind dates it; with no live line, the first line.
const isLive = (l) => !Number(l.reversal_of_id || 0) && !Number(l.locked || 0);
const OWN_KIND = { invoice: 'invoice', ar: 'ar', ap: 'bill', expense: 'expense' };
const isOwn = (l) => { const k = OWN_KIND[String(l.item).split(':')[0]]; return k != null && l.source_kind === k; };
export function groupItems(lines, side) {
  const by = new Map();
  for (const l of lines) {
    const it = by.get(l.item) || { item: l.item, date: iso(l.entry_date), live: 0, balance: 0n, contact_id: null, job_id: null };
    const rank = isLive(l) ? (isOwn(l) ? 2 : 1) : 0;
    if (rank > it.live) { it.date = iso(l.entry_date); it.live = rank; }
    const d = big(l.debit_cents) - big(l.credit_cents);
    it.balance += side === 'ar' ? d : -d;
    if (it.contact_id == null && l.contact_id != null) it.contact_id = Number(l.contact_id);
    if (it.job_id == null && l.job_id != null) it.job_id = Number(l.job_id);
    by.set(l.item, it);
  }
  return [...by.values()].filter((i) => i.balance !== 0n).map(({ live, ...i }) => i);
}
// items carry party, and due (or null = their date). Oldest first; parties alphabetical.
export function ageItems(items, asOf) {
  const out = items.map((i) => { const due = i.due || i.date; const days = daysBetween(due, asOf); return { ...i, due, days, bucket: agingBucket(days) }; });
  out.sort((a, b) => b.days - a.days || String(a.party).localeCompare(String(b.party)) || a.item.localeCompare(b.item));
  const zero = () => Object.fromEntries(BUCKETS.map((b) => [b, 0n]));
  const groups = new Map();
  for (const i of out) {
    const g = groups.get(i.party) || { party: i.party, buckets: zero(), total: 0n };
    g.buckets[i.bucket] += i.balance; g.total += i.balance;
    groups.set(i.party, g);
  }
  const totals = zero(); let total = 0n;
  for (const g of groups.values()) { for (const b of BUCKETS) totals[b] += g.buckets[b]; total += g.total; }
  return { items: out, parties: [...groups.values()].sort((a, b) => String(a.party).localeCompare(String(b.party))), totals, total };
}
const idsOf = (items, prefix) => [...new Set(items.filter((i) => i.item.startsWith(`${prefix}:`)).map((i) => Number(i.item.slice(prefix.length + 1))).filter((n) => n > 0))];
const refOf = (item) => { const [k, n] = item.split(':'); return `${k} #${n}`; };

export async function arAging(scope, { asOf }) {
  const items = groupItems(await openItemLines(scope, 'ar', asOf), 'ar');
  const docIds = idsOf(items, 'invoice'); const arIds = idsOf(items, 'ar');
  const docs = docIds.length ? await q(`SELECT id, number, issue_date, due_date, contact_id FROM crm_documents WHERE workspace_id=? AND id IN (${marks(docIds)})`, [scope.workspaceId, ...docIds]) : [];
  const ars = arIds.length ? await q(`SELECT r.id, r.invoice_no, r.invoice_date, r.due_date, j.contact_id FROM field_ar r JOIN field_jobs j ON j.id=r.job_id WHERE r.workspace_id=? AND r.id IN (${marks(arIds)})`, [scope.workspaceId, ...arIds]) : [];
  const docOf = new Map(docs.map((d) => [`invoice:${d.id}`, d])); const arOf = new Map(ars.map((r) => [`ar:${r.id}`, r]));
  for (const i of items) {
    const d = docOf.get(i.item); const r = arOf.get(i.item);
    if (d) { i.ref = d.number || `Invoice #${d.id}`; i.due = iso(d.due_date) || iso(d.issue_date); if (d.contact_id != null) i.contact_id = Number(d.contact_id); }
    else if (r) { i.ref = r.invoice_no || `A/R #${r.id}`; i.due = iso(r.due_date) || iso(r.invoice_date); if (r.contact_id != null) i.contact_id = Number(r.contact_id); }
    else i.ref = refOf(i.item);
  }
  const jobIds = [...new Set(items.filter((i) => i.contact_id == null && i.job_id != null).map((i) => i.job_id))];
  if (jobIds.length) {
    const jobs = new Map((await q(`SELECT id, contact_id FROM field_jobs WHERE workspace_id=? AND id IN (${marks(jobIds)})`, [scope.workspaceId, ...jobIds])).map((j) => [Number(j.id), j.contact_id == null ? null : Number(j.contact_id)]));
    for (const i of items) if (i.contact_id == null && i.job_id != null) i.contact_id = jobs.get(i.job_id) ?? null;
  }
  const cids = [...new Set(items.map((i) => i.contact_id).filter((x) => x != null))];
  const names = cids.length ? new Map((await q(`SELECT id, name FROM crm_contacts WHERE workspace_id=? AND id IN (${marks(cids)})`, [scope.workspaceId, ...cids])).map((c) => [Number(c.id), c.name])) : new Map();
  for (const i of items) i.party = (i.contact_id != null && names.get(i.contact_id)) || 'No customer';
  return { as_of: asOf, ...ageItems(items, asOf) };
}
export async function apAging(scope, { asOf }) {
  const items = groupItems(await openItemLines(scope, 'ap', asOf), 'ap');
  const apIds = idsOf(items, 'ap'); const exIds = idsOf(items, 'expense');
  const aps = apIds.length ? await q(`SELECT id, supplier, invoice_no, invoice_date, due_date FROM field_ap WHERE workspace_id=? AND id IN (${marks(apIds)})`, [scope.workspaceId, ...apIds]) : [];
  const exs = exIds.length ? await q(`SELECT id, supplier, invoice_no, invoice_date, due_date FROM field_company_expenses WHERE workspace_id=? AND id IN (${marks(exIds)})`, [scope.workspaceId, ...exIds]) : [];
  const src = new Map([...aps.map((r) => [`ap:${r.id}`, r]), ...exs.map((r) => [`expense:${r.id}`, r])]);
  for (const i of items) {
    const r = src.get(i.item);
    i.party = (r && r.supplier) || 'No vendor';
    i.ref = (r && r.invoice_no) || refOf(i.item);
    i.due = r ? iso(r.due_date) || iso(r.invoice_date) : null;
  }
  return { as_of: asOf, ...ageItems(items, asOf) };
}

// ---- by customer / vendor / account (accrual or cash) ----
export async function salesByCustomer(scope, { from, to, basis = 'accrual' }) {
  checkRange(from, to);
  const b = basisOf(basis);
  const rows = await q(`SELECT COALESCE(l.contact_id, fj.contact_id, 0) AS k, COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr
    FROM books_journal_lines l JOIN books_journal bj ON bj.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    LEFT JOIN field_jobs fj ON fj.id=l.job_id AND fj.workspace_id=l.workspace_id
    WHERE l.basis IN (?, 'both') AND l.workspace_id=? AND l.project_id=? AND a.type='income' AND bj.entry_date >= ? AND bj.entry_date <= ?
    GROUP BY k`, [b, scope.workspaceId, scope.projectId, from, to]);
  const ids = rows.map((r) => Number(r.k)).filter((k) => k > 0);
  const names = ids.length ? new Map((await q(`SELECT id, name FROM crm_contacts WHERE workspace_id=? AND id IN (${marks(ids)})`, [scope.workspaceId, ...ids])).map((c) => [Number(c.id), c.name])) : new Map();
  const out = rows.map((r) => ({ contact_id: Number(r.k) || null, customer: names.get(Number(r.k)) || 'No customer', cents: big(r.cr) - big(r.dr) })).filter((x) => x.cents !== 0n);
  out.sort((x, y) => (y.cents > x.cents ? 1 : y.cents < x.cents ? -1 : x.customer.localeCompare(y.customer)));
  return { from, to, basis: b, rows: out, total: out.reduce((s, x) => s + x.cents, 0n) };
}
const VENDOR = `CASE WHEN bj.source_kind IN ('bill','bill_payment') THEN ap.supplier WHEN bj.source_kind IN ('expense','expense_payment') THEN ce.supplier WHEN bj.source_kind='cost' THEN '(job costs)' ELSE '' END`;
export async function expensesByVendor(scope, { from, to, basis = 'accrual' }) {
  checkRange(from, to);
  const b = basisOf(basis);
  const rows = await q(`SELECT ${VENDOR} AS vendor, COALESCE(SUM(l.debit_cents),0) AS dr, COALESCE(SUM(l.credit_cents),0) AS cr
    FROM books_journal_lines l JOIN books_journal bj ON bj.id=l.journal_id JOIN books_accounts a ON a.id=l.account_id
    LEFT JOIN field_ap ap ON bj.source_kind IN ('bill','bill_payment') AND ap.id=bj.source_id AND ap.workspace_id=l.workspace_id
    LEFT JOIN field_company_expenses ce ON bj.source_kind IN ('expense','expense_payment') AND ce.id=bj.source_id AND ce.workspace_id=l.workspace_id
    WHERE l.basis IN (?, 'both') AND l.workspace_id=? AND l.project_id=? AND a.type='expense' AND bj.entry_date >= ? AND bj.entry_date <= ?
    GROUP BY vendor`, [b, scope.workspaceId, scope.projectId, from, to]);
  const out = rows.map((r) => ({ vendor: r.vendor === '(job costs)' ? 'Job costs (no vendor)' : r.vendor || 'No vendor', cents: big(r.dr) - big(r.cr) })).filter((x) => x.cents !== 0n);
  out.sort((x, y) => (y.cents > x.cents ? 1 : y.cents < x.cents ? -1 : x.vendor.localeCompare(y.vendor)));
  return { from, to, basis: b, rows: out, total: out.reduce((s, x) => s + x.cents, 0n) };
}
export async function expensesByAccount(scope, { from, to, basis = 'accrual' }) {
  checkRange(from, to);
  const b = basisOf(basis);
  const rows = (await sums(scope, { basis: b, from, to })).filter((r) => r.type === 'expense').map((r) => ({ id: r.id, number: r.number, name: r.name, cents: r.dr - r.cr })).filter((x) => x.cents !== 0n);
  const total = rows.reduce((s, x) => s + x.cents, 0n);
  for (const x of rows) x.pct = total === 0n ? null : Number((x.cents * 1000n) / total) / 10;
  return { from, to, basis: b, rows, total };
}
