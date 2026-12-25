import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildPrintableProposalViewModel,
  buildShareableProposalMessage,
  computeProposalOptionTotals,
} from '../src/ros/ros-proposal-builder.js';
import {
  buildPaymentReminderMessage,
  buildPrintableInvoiceViewModel,
} from '../src/ros/ros-invoice-builder.js';

test('Proposal Builder computes option totals, enforces $0 guardrail, and blocks unbranded sends', () => {
  const unpriced = computeProposalOptionTotals({
    title: 'Good',
    line_items: [{ description: 'Ridge vent', qty: 1, unit_cents: null }],
  });
  assert.equal(unpriced.can_approve, false);
  assert.equal(unpriced.total_display, 'Not priced');

  const priced = computeProposalOptionTotals({
    title: 'Better',
    tax_rate: 0.06,
    deposit_pct: 50,
    line_items: [{ description: 'Shingle repair', qty: 1, unit_cents: 100000 }],
  });
  assert.equal(priced.can_approve, true);
  assert.equal(priced.subtotal_display, '$1,000.00');
  assert.equal(priced.tax_display, '$60.00');
  assert.equal(priced.total_display, '$1,060.00');
  assert.equal(priced.deposit_display, '$530.00');

  const doc = buildPrintableProposalViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    companyProfile: { project_id: 22, name: 'Bluegrass Test Services LLC', phone: '859-555-0100' },
    customer: { name: 'Jane Doe' },
    job: { id: 1, title: 'Roof Repair' },
    options: [{ title: 'Standard', line_items: [{ description: 'Repair', qty: 1, unit_cents: 100000 }] }],
  });
  assert.equal(doc.can_send_to_customer, true);

  const sms = buildShareableProposalMessage({
    companyName: 'Bluegrass Test Services LLC',
    customerName: 'Jane Doe',
    jobTitle: 'Roof Repair',
    shareUrl: 'https://ops.example.com/p/123',
  });
  assert.match(sms.sms_text, /Hi Jane/);
  assert.match(sms.sms_text, /Bluegrass Test Services LLC/);
});

test('Invoice Builder reconciles paid/balance due cleanly and generates plain-English reminders', () => {
  const inv = buildPrintableInvoiceViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    companyProfile: { project_id: 22, name: 'Bluegrass Test Services LLC', phone: '859-555-0100' },
    customer: { name: 'Jane Doe' },
    invoice: { id: 204, total_cents: 150000 },
    payments: [{ amount_cents: 50000 }],
  });
  assert.equal(inv.total_display, '$1,500.00');
  assert.equal(inv.paid_display, '$500.00');
  assert.equal(inv.balance_due_display, '$1,000.00');
  assert.equal(inv.status_label, 'Balance Due');

  const rem = buildPaymentReminderMessage({
    companyName: 'Bluegrass Test Services LLC',
    customerName: 'Jane Doe',
    invoiceNumber: 'INV-204',
    balanceDueCents: 100000,
  });
  assert.match(rem.sms_text, /\$1,000\.00/);
  assert.match(rem.sms_text, /INV-204/);
});
