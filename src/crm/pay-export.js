// CSV exports for the online payments lists (GHL parity wave 2, lane 17): transactions, orders, subscriptions. Money columns are
// dollars text built from integer cents; every cell goes through the shared formula guard (src/util/csv.js). At most 5,000 rows.
import { q } from '../db.js';
import { toCsv } from '../util/csv.js';
import { dollarsText } from './order-math.js';
import { unifiedTransactions } from './online-pay.js';
import { orderCost } from './pay-w62-math.js';

const d = (v) => (v == null ? '' : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
const cents = (c) => dollarsText(c ?? 0);
export const KINDS = ['transactions', 'orders', 'subscriptions'];

// W6.2 D-A6-036: what the goods of each order cost you (quantity times the cost entered on the product or its price). Blank when any
// item has no cost entered, so a partial cost never looks like a better margin. Keyed by order number.
async function orderCosts(scope, numbers) {
  const out = new Map();
  if (!numbers.length) return out;
  const lines = await q(`SELECT o.number, l.kind, l.quantity_milli, COALESCE(pr.cost_cents, p.cost_cents) AS unit_cost_cents
    FROM crm_orders o JOIN crm_order_lines l ON l.order_id=o.id AND l.workspace_id=o.workspace_id
    LEFT JOIN crm_products p ON p.id=l.product_id AND p.workspace_id=l.workspace_id AND p.project_id=o.project_id
    LEFT JOIN crm_prices pr ON pr.id=l.price_id AND pr.workspace_id=l.workspace_id AND pr.project_id=o.project_id
    WHERE o.workspace_id=? AND o.project_id=? AND o.number IN (${numbers.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...numbers]);
  const by = new Map();
  for (const l of lines) by.set(l.number, [...(by.get(l.number) || []), l]);
  for (const [n, ls] of by) { const c = orderCost(ls); out.set(n, c == null ? '' : dollarsText(c)); }
  return out;
}
export async function exportCsv(scope, kind, { withCost = false } = {}) {
  if (kind === 'transactions') {
    const all = await unifiedTransactions(scope, {});
    const costs = withCost ? await orderCosts(scope, [...new Set(all.map((t) => t.order_number).filter(Boolean))]) : new Map();
    const rows = all.map((t) => ({ cost: costs.get(t.order_number) ?? '', date: d(t.at), customer: t.contact_name || '', invoice: t.document_number || '', order: t.order_number || '', how: t.method, source: t.source, status: t.status, amount: cents(t.amount_cents), refunded: cents(t.refunded_cents), note: t.note || '' }));
    return toCsv([{ key: 'date', label: 'Date' }, { key: 'customer', label: 'Customer' }, { key: 'invoice', label: 'Invoice' }, { key: 'order', label: 'Order' }, { key: 'how', label: 'Method' }, { key: 'source', label: 'Source' }, { key: 'status', label: 'Status' }, { key: 'amount', label: 'Amount' }, { key: 'refunded', label: 'Refunded' }, ...(withCost ? [{ key: 'cost', label: 'Order cost' }] : []), { key: 'note', label: 'Note' }], rows);
  }
  if (kind === 'orders') {
    const rows = (await q('SELECT o.*, c.name AS contact_name FROM crm_orders o LEFT JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? ORDER BY o.id DESC LIMIT 5000', [scope.workspaceId, scope.projectId]))
      .map((o) => ({ number: o.number, date: d(o.created_at), customer: o.contact_name || '', status: o.status, fulfillment: o.fulfillment, delivery: o.delivery, subtotal: cents(o.subtotal_cents), discount: cents(o.discount_cents), shipping: cents(o.shipping_cents), fees: cents(o.fees_cents), tax: cents(o.tax_cents), total: cents(o.total_cents), coupon: o.coupon_code, tracking: o.tracking_number }));
    return toCsv(['number', 'date', 'customer', 'status', 'fulfillment', 'delivery', 'subtotal', 'discount', 'shipping', 'fees', 'tax', 'total', 'coupon', 'tracking'].map((k) => ({ key: k, label: k[0].toUpperCase() + k.slice(1) })), rows);
  }
  if (kind === 'subscriptions') {
    const rows = (await q('SELECT s.*, c.name AS contact_name FROM crm_pay_subscriptions s LEFT JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.id DESC LIMIT 5000', [scope.workspaceId, scope.projectId]))
      .map((s) => ({ customer: s.contact_name || '', plan: s.description, quantity: s.quantity, amount: cents(s.amount_cents), every: `${s.interval_count} ${s.interval_unit}`, status: s.status, next: d(s.current_period_end), paid_periods: s.periods_paid, started: d(s.started_at) }));
    return toCsv([{ key: 'customer', label: 'Customer' }, { key: 'plan', label: 'Plan' }, { key: 'quantity', label: 'Quantity' }, { key: 'amount', label: 'Amount each' }, { key: 'every', label: 'Every' }, { key: 'status', label: 'Status' }, { key: 'next', label: 'Next payment' }, { key: 'paid_periods', label: 'Paid periods' }, { key: 'started', label: 'Started' }], rows);
  }
  return null;
}
