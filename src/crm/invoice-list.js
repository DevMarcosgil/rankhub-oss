// Invoice list for the Payments page (Roofr walk rows RX-w4-01..06, lane K): seven working statuses worked out from the
// invoice itself, search, column sort, 30-per-page paging and a CSV of the filtered or ticked invoices.
// The statuses are derived here and nowhere else, so the chip, the filter and the CSV can never disagree:
//   draft            a draft that is missing a due date or has no lines
//   ready_to_send    a draft with a due date and at least one line (it moves by itself the moment both exist)
//   pending_payment  issued, nothing paid yet, not past due
//   partial_payment  issued, part paid, not past due
//   past_due         issued or part paid, a balance left, due date before today
//   paid / voided    as stored
// Money is integer cents (BigInt for every sum). The page filters in memory over the project's invoices (at most 5,000),
// which keeps one source of truth for status and sort; nothing here writes.
import { q } from '../db.js';
import { toCsv } from '../util/csv.js';

export const PER_PAGE = 30;
export const MAX_ROWS = 5000;
export const STATUS_LIST = [
  ['draft', 'Draft'], ['ready_to_send', 'Ready to send'], ['pending_payment', 'Awaiting payment'], ['partial_payment', 'Part paid'],
  ['past_due', 'Past due'], ['paid', 'Paid'], ['voided', 'Voided'],
];
export const STATUS_KEYS = STATUS_LIST.map(([k]) => k);
export const STATUS_LABEL = Object.fromEntries(STATUS_LIST);
export const SORT_KEYS = ['number', 'status', 'due', 'total', 'balance', 'customer', 'address', 'issued'];

const dayOf = (v) => (v == null || v === '' ? '' : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const big = (v) => BigInt(v ?? 0);
export const balanceOf = (r) => { if (String(r.status) === 'void') return 0n; const b = big(r.total_cents) - big(r.paid_cents) - big(r.credited_cents); return b < 0n ? 0n : b; };

export function derivedStatus(r, today) {
  const s = String(r.status);
  if (s === 'void') return 'voided';
  if (s === 'paid') return 'paid';
  if (s === 'draft') return dayOf(r.due_date) && Number(r.line_count) > 0 ? 'ready_to_send' : 'draft';
  const due = dayOf(r.due_date);
  if (due && due < today && balanceOf(r) > 0n) return 'past_due';
  return s === 'partial' ? 'partial_payment' : 'pending_payment';
}

// "past_due,paid" -> ['past_due','paid']; unknown words are dropped, repeats collapsed.
export function parseStatuses(v) {
  const out = [];
  for (const w of String(v ?? '').split(',')) { const k = w.trim(); if (STATUS_KEYS.includes(k) && !out.includes(k)) out.push(k); }
  return out;
}
export const cleanText = (v) => String(v ?? '').trim().slice(0, 60);
export function parseSort(v) {
  const [key, dir] = String(v ?? '').split(':');
  return SORT_KEYS.includes(key) ? { key, dir: dir === 'asc' ? 'asc' : 'desc' } : { key: 'issued', dir: 'desc' };
}

export function matchesSearch(r, text) {
  const n = cleanText(text).toLowerCase();
  if (!n) return true;
  return [r.number, r.job_address, r.contact_name, r.title].some((f) => String(f ?? '').toLowerCase().includes(n));
}

const sortValue = (r, key, today) => {
  switch (key) {
    case 'number': return String(r.number || '');
    case 'status': return STATUS_KEYS.indexOf(derivedStatus(r, today));
    case 'due': return dayOf(r.due_date) || null;
    case 'total': return big(r.total_cents);
    case 'balance': return balanceOf(r);
    case 'customer': return String(r.contact_name || '').toLowerCase();
    case 'address': return r.job_address ? String(r.job_address).toLowerCase() : null;
    default: return dayOf(r.issue_date) || dayOf(r.created_at) || null;
  }
};
export function sortRows(rows, sort, today) {
  const mul = sort.dir === 'asc' ? 1 : -1;
  return rows.map((r, i) => ({ r, i, v: sortValue(r, sort.key, today) })).sort((a, b) => {
    if (a.v === null || b.v === null) { if (a.v === b.v) return Number(big(b.r.id) - big(a.r.id)) || a.i - b.i; return a.v === null ? 1 : -1; } // empty values go last either way
    const c = a.v < b.v ? -1 : a.v > b.v ? 1 : 0;
    return c ? c * mul : Number(big(b.r.id) - big(a.r.id)) || a.i - b.i;
  }).map((x) => x.r);
}

export function paginate(rows, page, perPage = PER_PAGE) {
  const pages = Math.max(1, Math.ceil(rows.length / perPage));
  const p = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), pages);
  return { rows: rows.slice((p - 1) * perPage, p * perPage), page: p, pages, total: rows.length, perPage };
}

// Filter, sort, page. Returns the page of rows (each with `shown_status`, `balance_cents`) and totals over the whole filtered set.
export function queryInvoices(all, { statuses = [], search = '', sort = 'issued:desc', page = 1, today }) {
  const sorter = typeof sort === 'string' ? parseSort(sort) : sort;
  const want = Array.isArray(statuses) ? statuses : parseStatuses(statuses);
  const withStatus = all.map((r) => ({ ...r, shown_status: derivedStatus(r, today), balance_cents: balanceOf(r).toString() }));
  const counts = Object.fromEntries(STATUS_KEYS.map((k) => [k, 0]));
  for (const r of withStatus) counts[r.shown_status] += 1;
  const matched = withStatus.filter((r) => (!want.length || want.includes(r.shown_status)) && matchesSearch(r, search));
  const ordered = sortRows(matched, sorter, today);
  const pg = paginate(ordered, page);
  let total = 0n; let balance = 0n;
  for (const r of ordered) { if (r.shown_status === 'voided') continue; total += big(r.total_cents); balance += big(r.balance_cents); }
  return { ...pg, sort: sorter, statuses: want, search: cleanText(search), counts, all_count: all.length, matched: ordered, total_cents: total.toString(), balance_cents: balance.toString() };
}

export const dollars = (c) => { const n = big(c); const neg = n < 0n; const a = neg ? -n : n; return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`; };

// CSV of the filtered invoices (every match, not only the page) or of the ticked ones when ids are given.
export function invoiceCsv(all, { statuses = [], search = '', ids = null, today }) {
  const pick = ids && ids.length ? new Set(ids.map(String)) : null;
  const res = queryInvoices(pick ? all.filter((r) => pick.has(String(r.id))) : all, { statuses: pick ? [] : statuses, search: pick ? '' : search, sort: 'number:asc', page: 1, today });
  const rows = res.matched.map((r) => ({
    number: r.number || `Draft #${r.id}`, status: STATUS_LABEL[r.shown_status], customer: r.contact_name || '', address: r.job_address || '', title: r.title || '',
    issued: dayOf(r.issue_date), due: dayOf(r.due_date), total: dollars(r.total_cents), paid: dollars(r.paid_cents), credited: dollars(r.credited_cents), balance: dollars(r.balance_cents),
  }));
  const cols = [['number', 'Invoice'], ['status', 'Status'], ['customer', 'Customer'], ['address', 'Job address'], ['title', 'Title'], ['issued', 'Issued'], ['due', 'Due'], ['total', 'Total'], ['paid', 'Paid'], ['credited', 'Credits'], ['balance', 'Balance due']];
  return { csv: toCsv(cols.map(([key, label]) => ({ key, label })), rows), count: rows.length };
}

export async function loadInvoiceRows(scope) {
  return q(`SELECT d.id, d.number, d.title, d.status, d.total_cents, d.paid_cents, d.credited_cents, d.due_date, d.issue_date, d.created_at, d.contact_id, d.field_job_id,
      c.name AS contact_name, j.address AS job_address, (SELECT COUNT(*) FROM crm_document_lines l WHERE l.document_id=d.id AND l.workspace_id=d.workspace_id) AS line_count
    FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id
    LEFT JOIN field_jobs j ON j.id=d.field_job_id AND j.workspace_id=d.workspace_id
    WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' ORDER BY d.id DESC LIMIT ${MAX_ROWS}`, [scope.workspaceId, scope.projectId]);
}
export const todayOf = () => new Date().toISOString().slice(0, 10);

// What the Payments page passes in: the query-string words invs, invq, invsort, invpage.
export async function invoiceList(scope, b = {}, today = todayOf()) {
  const all = await loadInvoiceRows(scope);
  const res = queryInvoices(all, { statuses: parseStatuses(b.invs), search: b.invq, sort: b.invsort, page: b.invpage, today });
  delete res.matched;
  return res;
}
export async function invoiceExport(scope, b = {}, today = todayOf()) {
  const ids = String(b.ids ?? '').split(',').map((s) => s.trim()).filter((s) => /^\d{1,18}$/.test(s)).slice(0, 500);
  return invoiceCsv(await loadInvoiceRows(scope), { statuses: parseStatuses(b.invs), search: b.invq, ids, today });
}
