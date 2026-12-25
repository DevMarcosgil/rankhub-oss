// List helpers for the Payments page (Lane 1 of the GHL parity plan): the abandoned checkouts list and the text filter the
// Invoices, Recurring, Products, Payment links, Subscriptions and Reviews lists share. Read only. Every query is scoped to the
// workspace and project like the code around it.
import { q } from '../db.js';

export const ABANDONED_VIEWS = [['', 'All'], ['unpaid', 'Still unpaid'], ['recovered', 'Paid later'], ['canceled', 'Canceled']];

// An abandoned checkout is an order the hourly sweep marked (crm_orders.abandoned_at, src/crm/pay-sweeps.js). It stays on this list
// after the customer pays later ("recovered") or the order is canceled, so the list shows what the sweep caught and how it ended.
export async function listAbandoned(scope, { view = '', limit = 200 } = {}) {
  const args = [scope.workspaceId, scope.projectId]; let w = '';
  if (view === 'unpaid') w = " AND o.status='pending'";
  else if (view === 'recovered') w = " AND o.status IN ('paid','refunded')";
  else if (view === 'canceled') w = " AND o.status='canceled'";
  const cap = Math.min(Math.max(Number(limit) || 200, 1), 500);
  return q(`SELECT o.id, o.number, o.status, o.delivery, o.total_cents, o.created_at, o.abandoned_at, o.paid_at, o.contact_id, o.link_id, c.name AS contact_name, c.email AS contact_email
    FROM crm_orders o LEFT JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.abandoned_at IS NOT NULL${w} ORDER BY o.abandoned_at DESC, o.id DESC LIMIT ${cap}`, args);
}
export async function abandonedTotals(scope) {
  const rows = await q("SELECT status, COUNT(*) AS n, COALESCE(SUM(total_cents), 0) AS cents FROM crm_orders WHERE workspace_id=? AND project_id=? AND abandoned_at IS NOT NULL GROUP BY status", [scope.workspaceId, scope.projectId]);
  const out = { unpaid: { n: 0, cents: 0 }, recovered: { n: 0, cents: 0 }, canceled: { n: 0, cents: 0 } };
  for (const r of rows) {
    const k = r.status === 'pending' ? 'unpaid' : r.status === 'canceled' ? 'canceled' : 'recovered';
    out[k].n += Number(r.n); out[k].cents += Number(r.cents);
  }
  return out;
}

// Keeps the rows where any named field contains the text (case-insensitive). Empty text keeps everything.
export function textFilter(rows, text, fields) {
  const needle = String(text ?? '').trim().toLowerCase().slice(0, 60);
  if (!needle) return rows;
  return rows.filter((r) => fields.some((f) => String(r[f] ?? '').toLowerCase().includes(needle)));
}
// Keeps the rows whose `field` equals the wanted value, but only when the value is one of the allowed ones (a typed-in value that is
// not on the list filters nothing, like the other filters on this page).
export function valueFilter(rows, field, wanted, allowed) {
  return allowed.includes(wanted) ? rows.filter((r) => String(r[field]) === wanted) : rows;
}
export const clean = (v) => String(v ?? '').trim().slice(0, 60);
