/**
 * RankHub ROS — App 7: Money & Books Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Collapses 21 Payments tabs -> 4 plain-English tabs, retires the red Books theme,
 * replaces A/R Aging & GP AFTER LABOR with contractor-plain words,
 * and adds 1-tap Record Payment + Start My Books setup.
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';
import { isOpenInvoice } from '../books/open-ar-shared.js';
import { buildStartMyBooksCard } from './ros-contractor-workflows.js';

export const MONEY_HUB_TABS = Object.freeze([
  { key: 'invoices', label: 'Unpaid Invoices' },
  { key: 'payments', label: 'Payments In' },
  { key: 'costs', label: 'Job Costs' },
  { key: 'books', label: 'Books & Profit' },
]);

export const PAYMENT_METHODS = Object.freeze(['check', 'cash', 'card', 'bank_transfer', 'other']);

export function validateRecordPaymentPayload(input = {}) {
  const invoiceId = Number(input.invoice_id);
  const project = Number(input.project);
  const amountCents = Number(input.amount_cents);
  const method = String(input.method || 'check').trim().toLowerCase();

  if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
    return { valid: false, error: 'Pick an invoice to record a payment on.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!/^\d+$/.test(String(input.amount_cents)) || !Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return { valid: false, error: 'Enter a payment amount greater than $0.00.' };
  }
  if (input.request_id != null && (typeof input.request_id !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.request_id))) {
    return { valid: false, error: 'Refresh the invoice to get a valid payment key.' };
  }
  if (String(input.note || '').trim().length > 120) {
    return { valid: false, error: 'Use 120 characters or fewer for the payment reference.' };
  }
  if (!PAYMENT_METHODS.includes(method)) {
    return { valid: false, error: 'Pick a valid payment method (Check, Cash, Card, or Bank Transfer).' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      invoice_id: invoiceId,
      project,
      amount_cents: amountCents,
      method,
      note: sanitizeContractorCopy(input.note || '').slice(0, 300),
    },
  };
}

export function buildMoneyHubViewModel({
  invoices = [],
  payments = [],
  expenses = [],
  hasAccounts = false,
  accountCount = 0,
  activeTab = 'invoices',
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const safeTab = MONEY_HUB_TABS.some((t) => t.key === activeTab) ? activeTab : 'invoices';

  const projectFilter = (item) => {
    if (!safeProjectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === safeProjectId;
  };

  const scopedInvoices = (Array.isArray(invoices) ? invoices : []).filter(projectFilter);
  const scopedPayments = (Array.isArray(payments) ? payments : []).filter(projectFilter);
  const scopedExpenses = (Array.isArray(expenses) ? expenses : []).filter(projectFilter);

  const unpaidInvoices = scopedInvoices
    .filter((i) => isOpenInvoice(i.status, i.balance_cents))
    .map((i) => ({
      id: i.id ?? null,
      number: sanitizeContractorCopy(i.invoice_number || (i.id ? `Invoice #${i.id}` : 'Invoice')), // F1/B4: fallback label, not a counter-style number
      customer_name: sanitizeContractorCopy(i.customer_name || 'Customer'),
      balance_cents: Number(i.balance_cents) || 0,
      balance_display: formatNullHonestMoney(Number(i.balance_cents) || 0),
      status: sanitizeContractorCopy(i.status || 'sent'),
      due_date: i.due_date || null,
      source: i.source || 'crm',
      can_record_crm_payment: i.source !== 'field_ar' && i.can_record_crm_payment !== false,
      field_job_id: i.field_job_id ?? null,
    }));

  const unpaidTotalCents = unpaidInvoices.reduce((s, i) => s + i.balance_cents, 0);
  const collectedTotalCents = scopedPayments.reduce((s, p) => s + (Number(p.amount_cents) || 0), 0);
  const costsTotalCents = scopedExpenses.reduce((s, e) => s + (Number(e.amount_cents) || 0), 0);
  const jobProfitCents = collectedTotalCents - costsTotalCents;

  return {
    project_id: safeProjectId,
    active_tab: safeTab,
    uses_red_books_theme: false,
    stays_in_ros: true,
    tabs: MONEY_HUB_TABS.map((t) => ({
      ...t,
      active: t.key === safeTab,
      badge_count: t.key === 'invoices' ? unpaidInvoices.length : (t.key === 'payments' ? scopedPayments.length : (t.key === 'costs' ? scopedExpenses.length : null)),
    })),
    kpis: [
      { id: 'unpaid', label: 'Unpaid Invoices', value: formatNullHonestMoney(unpaidTotalCents, { emptyLabel: '$0.00' }) },
      { id: 'collected', label: 'Money Collected', value: formatNullHonestMoney(collectedTotalCents, { emptyLabel: '$0.00' }) },
      { id: 'costs', label: 'Job Costs', value: formatNullHonestMoney(costsTotalCents, { emptyLabel: '$0.00' }) },
      { id: 'profit', label: 'Job Profit', value: formatNullHonestMoney(jobProfitCents, { emptyLabel: '$0.00' }) },
    ],
    unpaid_invoices: unpaidInvoices,
    start_my_books: buildStartMyBooksCard({ projectId: safeProjectId, hasAccounts, accountCount }),
  };
}
