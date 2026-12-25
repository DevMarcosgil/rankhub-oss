/**
 * RankHub ROS — Post-Job Maintenance & Seasonal Check-In Reminder Engine
 * Node 22 ESM | Zero external dependencies
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export const REMINDER_INTERVAL_MONTHS = Object.freeze([6, 12, 24]);

export function validateMaintenanceReminderPayload(input = {}) {
  const project = Number(input.project);
  const customerId = Number(input.customer_id);
  const jobId = input.job_id == null || input.job_id === '' ? null : Number(input.job_id);
  if (jobId !== null && (!Number.isSafeInteger(jobId) || jobId <= 0)) {
    return { valid: false, error: 'Choose a valid job.' };
  }
  const months = Number(input.interval_months ?? 12);
  const topic = sanitizeContractorCopy(input.topic || 'annual roof & gutter check').slice(0, 120);

  if (!Number.isSafeInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!Number.isSafeInteger(customerId) || customerId <= 0) {
    return { valid: false, error: 'Pick a customer for this follow-up reminder.' };
  }
  if (!REMINDER_INTERVAL_MONTHS.includes(months)) {
    return { valid: false, error: 'Choose 6, 12, or 24 months for the check-in reminder.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      customer_id: customerId,
      job_id: Number.isSafeInteger(jobId) && jobId > 0 ? jobId : null,
      interval_months: months,
      topic,
    },
  };
}

export function buildMaintenanceCheckinMessage({
  companyName = 'Your Contractor',
  customerName = '',
  topic = 'seasonal check-in',
} = {}) {
  const first = sanitizeContractorCopy(customerName).split(/\s+/)[0] || 'there';
  const biz = sanitizeContractorCopy(companyName) || 'our team';
  const cleanTopic = sanitizeContractorCopy(topic) || 'seasonal check-in';
  const text = `Hi ${first}, checking in from ${biz} — hope everything is holding up great! Let us know if you'd like us to swing by for your ${cleanTopic}.`;
  return {
    sms_text: text,
    email_subject: `Quick check-in from ${biz}`,
    email_body: text,
  };
}
