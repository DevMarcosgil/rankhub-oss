// src/field/invoice-reminders.js — Jobber parity (Invoicing):
// Internal invoice reminders to the business ("Reminds you when it is time to invoice each job:
// after each visit, when job is complete, or monthly on a fixed day").
// Strictly internal office reminders — zero outbound customer sending.

export const INVOICE_REMINDER_MODES = Object.freeze(['off', 'after_visit', 'on_job_complete', 'monthly_day']);

export function normalizeInvoiceReminderRule(input = {}) {
  const mode = String(input.mode || 'off').trim().toLowerCase();
  const safeMode = INVOICE_REMINDER_MODES.includes(mode) ? mode : 'off';
  const rawDay = Math.floor(Number(input.monthly_day ?? input.monthlyDay ?? 1));
  const monthly_day = Number.isInteger(rawDay) ? Math.max(1, Math.min(28, rawDay)) : 1;
  return { mode: safeMode, monthly_day };
}

/**
 * Pure evaluator for Jobber-style internal "Time to invoice" reminders.
 * Returns { due: boolean, reason: string, periodKey?: string }.
 */
export function evaluateInvoiceReminder({
  rule,
  job,
  completedVisitCount = 0,
  invoicedVisitCount = 0,
  hasFinalInvoice = false,
  now = new Date(),
}) {
  const r = normalizeInvoiceReminderRule(rule);
  if (r.mode === 'off') return { due: false, reason: 'disabled' };
  if (hasFinalInvoice) return { due: false, reason: 'already_invoiced' };

  if (r.mode === 'after_visit') {
    if (completedVisitCount > invoicedVisitCount) {
      return {
        due: true,
        reason: 'visit_completed_uninvoiced',
        periodKey: `job:${job?.id || 0}:visit:${completedVisitCount}`,
      };
    }
    return { due: false, reason: 'no_uninvoiced_visits' };
  }

  if (r.mode === 'on_job_complete') {
    const stage = String(job?.stage || job?.status || '').toLowerCase();
    if (['completed', 'complete', 'done', 'closed'].includes(stage)) {
      return {
        due: true,
        reason: 'job_completed_uninvoiced',
        periodKey: `job:${job?.id || 0}:complete`,
      };
    }
    return { due: false, reason: 'job_not_complete' };
  }

  if (r.mode === 'monthly_day') {
    const dayOfMonth = now.getUTCDate();
    if (dayOfMonth >= r.monthly_day) {
      const ym = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
      return {
        due: true,
        reason: 'monthly_billing_day',
        periodKey: `job:${job?.id || 0}:month:${ym}`,
      };
    }
    return { due: false, reason: 'before_monthly_day' };
  }

  return { due: false, reason: 'unknown_mode' };
}
