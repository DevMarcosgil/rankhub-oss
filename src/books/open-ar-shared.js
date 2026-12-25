// src/books/open-ar-shared.js — the ONE definition of an open invoice, shared by every surface
// (Books open-items, Classic Today, ROS Today, ROS Money). Before this, each Today used its own
// status set, so the same book showed three different open-A/R answers. Pure: no imports, no db.
export const OPEN_INVOICE_STATUSES = ['issued', 'partial'];
export const CLOSED_INVOICE_STATUSES = ['draft', 'void', 'canceled', 'cancelled', 'paid'];
export function isOpenInvoice(status, balanceCents) {
  const st = String(status || '').toLowerCase();
  if (CLOSED_INVOICE_STATUSES.includes(st)) return false;
  return Number(balanceCents || 0) > 0;
}
export function openInvoiceTotal(rows) {
  const open = (rows || []).filter((r) => isOpenInvoice(r.status, r.balance_cents));
  return { count: open.length, balance_cents: open.reduce((s, r) => s + Number(r.balance_cents || 0), 0), rows: open };
}
