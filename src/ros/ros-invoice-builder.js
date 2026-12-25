/**
 * RankHub ROS — Customer Invoice Builder & Plain-English Payment Reminder Engine
 * Node 22 ESM | Zero external dependencies | Zero accounting jargon
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';
import { validateProposalBranding } from './ros-branding-guard.js';

export function buildPrintableInvoiceViewModel({
  project = {},
  companyProfile = {},
  customer = {},
  invoice = {},
  lineItems = [],
  payments = [],
} = {}) {
  const branding = validateProposalBranding({
    project,
    companyProfile,
    proposal: { title: invoice.title || '', notes: invoice.notes || '' },
  });

  const items = (Array.isArray(lineItems) ? lineItems : []).map((li) => {
    const qty = Number(li.qty ?? 1);
    const unitCents = Number.isInteger(li.unit_cents) ? li.unit_cents : null;
    const lineCents = unitCents !== null && Number.isFinite(qty) && qty > 0 ? Math.round(qty * unitCents) : null;
    return {
      description: sanitizeContractorCopy(li.description || 'Work performed'),
      qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
      line_cents: lineCents,
      line_display: formatNullHonestMoney(lineCents),
    };
  });

  const totalCents = Number.isInteger(invoice.total_cents)
    ? invoice.total_cents
    : items.reduce((s, i) => s + (Number(i.line_cents) || 0), 0);

  const paidCents = Array.isArray(payments) && payments.length > 0
    ? payments.reduce((s, p) => s + (Number(p.amount_cents) || 0), 0)
    : (Number.isInteger(invoice.paid_cents) ? invoice.paid_cents : 0);

  const balanceDueCents = Math.max(0, totalCents - paidCents);
  const isPaid = totalCents > 0 && balanceDueCents === 0;

  return {
    project_id: branding.safe_header.project_id,
    branding_ok: branding.ok,
    header: branding.safe_header,
    invoice_number: sanitizeContractorCopy(invoice.invoice_number || (invoice.id ? `Invoice #${invoice.id}` : 'Invoice')), // F1/B4: fallback label, not a counter-style number
    due_date: invoice.due_date || null,
    status_label: isPaid ? 'Paid in Full' : (balanceDueCents > 0 ? 'Balance Due' : 'Draft'),
    customer: {
      name: sanitizeContractorCopy(customer.name || invoice.customer_name || 'Customer'),
      phone: sanitizeContractorCopy(customer.phone || ''),
      email: sanitizeContractorCopy(customer.email || ''),
      address: sanitizeContractorCopy(customer.address || ''),
    },
    line_items: items,
    total_cents: totalCents,
    total_display: formatNullHonestMoney(totalCents > 0 ? totalCents : null),
    paid_cents: paidCents,
    paid_display: formatNullHonestMoney(paidCents, { emptyLabel: '$0.00' }),
    balance_due_cents: balanceDueCents,
    balance_due_display: formatNullHonestMoney(balanceDueCents, { emptyLabel: '$0.00' }),
    is_paid: isPaid,
    notes: sanitizeContractorCopy(invoice.notes || ''),
  };
}

export function buildPaymentReminderMessage({
  companyName = 'Your Contractor',
  customerName = '',
  invoiceNumber = 'your invoice',
  balanceDueCents = 0,
  payUrl = '',
} = {}) {
  const first = sanitizeContractorCopy(customerName).split(/\s+/)[0] || 'there';
  const biz = sanitizeContractorCopy(companyName) || 'our team';
  const inv = sanitizeContractorCopy(invoiceNumber) || 'your invoice';
  const amt = formatNullHonestMoney(balanceDueCents, { emptyLabel: '$0.00' });
  const link = String(payUrl || '').trim();
  const text = `Hi ${first}, friendly reminder from ${biz}: ${inv} has a balance of ${amt}.${link ? ` Pay easily online here: ${link}` : ''} Thank you for your business!`;
  return {
    sms_text: text,
    email_subject: `Invoice ${inv} from ${biz} (${amt} due)`,
    email_body: text,
  };
}
