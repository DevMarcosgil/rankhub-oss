// Team-wide material order list (Roofr walk rows RX-w4-22 and RX-w4-25, lane K): every order across jobs with status, job
// address, supplier(s), total and the supplier's own order number; search, status filter, sort, paging; and a guarded delete.
// Reads the order tables only; nothing here edits src/field/order.js. A login limited to its assigned jobs sees only those.
//
// Delete rule (our own):
//   draft                      deleted at once
//   sent, confirmed            deleted only after the person ticks "the supplier was not told it is cancelled"
//   delivered, invoiced        refused (delivered stays on file; invoiced orders already posted bills to Books)
import { q } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { filterByJob, requireJobAccess } from './job-access.js';
import { writeLog } from './store.js';
import { paginate, cleanText } from '../crm/invoice-list.js';

export const PER_PAGE = 30;
export const STATUS_LABELS = { draft: 'Draft', sent: 'Sent', confirmed: 'Confirmed', delivered: 'Delivered', invoiced: 'Invoiced' };
export const STATUS_KEYS = Object.keys(STATUS_LABELS);
export const SORT_KEYS = ['status', 'order', 'address', 'supplier', 'total', 'created'];

// "12.500" -> 12500n thousandths. Anything that is not a plain decimal is 0.
export function milliOf(v) {
  const s = String(v ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) return 0n;
  const neg = s.startsWith('-'); const [w, f = ''] = s.replace('-', '').split('.');
  const m = BigInt(w) * 1000n + BigInt((f + '000').slice(0, 3));
  return neg ? -m : m;
}
// quantity x unit cost in cents, rounded half up on the whole line; a line with no cost counts 0 and is flagged.
export function lineCents(qty, unitCostCents) {
  if (unitCostCents == null || unitCostCents === '') return null;
  const n = milliOf(qty) * BigInt(unitCostCents);
  return n < 0n ? -((-n * 2n + 1000n) / 2000n) : (n * 2n + 1000n) / 2000n;
}
export function orderTotal(lines) {
  let total = 0n; let unpriced = 0;
  for (const l of lines) { const c = lineCents(l.qty, l.unit_cost_cents); if (c == null) unpriced += 1; else total += c; }
  return { total_cents: total.toString(), unpriced };
}

export function parseStatuses(v) {
  const out = [];
  for (const w of String(v ?? '').split(',')) { const k = w.trim(); if (STATUS_KEYS.includes(k) && !out.includes(k)) out.push(k); }
  return out;
}
export function parseSort(v) {
  const [key, dir] = String(v ?? '').split(':');
  return SORT_KEYS.includes(key) ? { key, dir: dir === 'asc' ? 'asc' : 'desc' } : { key: 'created', dir: 'desc' };
}
const dayOf = (v) => (v == null ? '' : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const sortValue = (r, key) => {
  switch (key) {
    case 'status': return STATUS_KEYS.indexOf(r.status);
    case 'order': return String(r.supplier_ref || '').toLowerCase() || null;
    case 'address': return r.job_address ? String(r.job_address).toLowerCase() : null;
    case 'supplier': return r.suppliers.length ? r.suppliers.join(', ').toLowerCase() : null;
    case 'total': return BigInt(r.total_cents);
    default: return dayOf(r.created_at) || null;
  }
};
export function matches(r, text) {
  const n = cleanText(text).toLowerCase();
  if (!n) return true;
  return [r.job_address, r.job_code, r.supplier_ref, r.suppliers.join(' '), String(r.id)].some((f) => String(f ?? '').toLowerCase().includes(n));
}
export function queryOrders(rows, { statuses = [], search = '', sort = 'created:desc', page = 1 }) {
  const sorter = typeof sort === 'string' ? parseSort(sort) : sort;
  const want = Array.isArray(statuses) ? statuses : parseStatuses(statuses);
  const counts = Object.fromEntries(STATUS_KEYS.map((k) => [k, 0]));
  for (const r of rows) if (r.status in counts) counts[r.status] += 1;
  const mul = sorter.dir === 'asc' ? 1 : -1;
  const kept = rows.filter((r) => (!want.length || want.includes(r.status)) && matches(r, search));
  kept.sort((a, b) => {
    const x = sortValue(a, sorter.key); const y = sortValue(b, sorter.key);
    if (x === null || y === null) { if (x === y) return Number(BigInt(b.id) - BigInt(a.id)); return x === null ? 1 : -1; }
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c ? c * mul : Number(BigInt(b.id) - BigInt(a.id));
  });
  let total = 0n; for (const r of kept) total += BigInt(r.total_cents);
  return { ...paginate(kept, page, PER_PAGE), sort: sorter, statuses: want, search: cleanText(search), counts, all_count: rows.length, total_cents: total.toString() };
}

// RX-w4-25: the sentence the delete confirm shows for a sent order. Deleting the row does not call a supplier.
export const SENT_DELETE_GUARD = "If the order has 'Sent' status, deletion will not cancel the order";
export function deleteGuard(status) {
  if (status === 'draft') return { allowed: true, needs_confirm: false };
  if (status === 'sent' || status === 'confirmed') return { allowed: true, needs_confirm: true, warning: `${SENT_DELETE_GUARD}. Deleting it here does not cancel it with the supplier; tell them yourself.` };
  if (status === 'delivered') return { allowed: false, reason: 'A delivered order stays on file as the record of what arrived.' };
  return { allowed: false, reason: 'An invoiced order already posted its bills to Books, so it cannot be deleted here.' };
}

export async function loadOrders(scope) {
  const rows = await q(`SELECT o.id, o.job_id, o.proposal_id, o.status, o.supplier_ref, o.created_at, j.address AS job_address, j.job_code
    FROM field_material_orders o LEFT JOIN field_jobs j ON j.id=o.job_id AND j.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? ORDER BY o.id DESC LIMIT 2000`, [scope.workspaceId, scope.projectId]);
  const seen = await filterByJob(scope, rows, 'job_id');
  const ids = seen.map((r) => r.id);
  const lines = ids.length ? await q('SELECT order_id, supplier, qty, unit_cost_cents FROM field_material_order_lines WHERE workspace_id=? AND order_id IN (?)', [scope.workspaceId, ids]) : [];
  const by = new Map();
  for (const l of lines) { if (!by.has(String(l.order_id))) by.set(String(l.order_id), []); by.get(String(l.order_id)).push(l); }
  return seen.map((r) => {
    const ls = by.get(String(r.id)) || [];
    const suppliers = [...new Set(ls.map((l) => String(l.supplier || '').trim()).filter(Boolean))].sort();
    return { ...r, supplier_ref: r.supplier_ref || '', suppliers, line_count: ls.length, ...orderTotal(ls), guard: deleteGuard(r.status) };
  });
}
export async function listOrders(scope, b = {}) {
  const res = queryOrders(await loadOrders(scope), { statuses: parseStatuses(b.os), search: b.oq, sort: b.osort, page: b.opage });
  return res;
}

export async function deleteOrder(scope, input) {
  const id = idOf(input.order_id, 'Order');
  return tx(async (db) => {
    const o = await db.get('SELECT id, job_id, status FROM field_material_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!o) fail(404, 'Material order not found');
    await requireJobAccess(scope, o.job_id, 'Material order not found');
    const g = deleteGuard(o.status);
    if (!g.allowed) fail(409, g.reason);
    if (g.needs_confirm && !['1', 'true', 'on', true, 1].includes(input.confirm_sent)) fail(409, g.warning + ' Tick the box to delete it anyway.');
    await db.run('DELETE FROM field_material_order_lines WHERE order_id=? AND workspace_id=?', [o.id, scope.workspaceId]);
    await db.run('DELETE FROM field_material_orders WHERE id=? AND workspace_id=? AND project_id=?', [o.id, scope.workspaceId, scope.projectId]);
    await writeLog(db, scope, o.job_id, 'update_job', `Material order #${o.id} (${o.status}) deleted`);
    return { id: Number(o.id), deleted: true, was: o.status };
  });
}
