/**
 * RankHub ROS — Weather-Delay 1-Tap Batch Reschedule Engine (App 3: Schedule)
 * Node 22 ESM | Zero external dependencies
 *
 * Moves a rain-out day's scheduled jobs to a new date and generates
 * plain-English homeowner text updates for each affected customer.
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export function validateWeatherDelayPayload(input = {}) {
  const project = Number(input.project);
  const fromDate = String(input.from_date || '').trim();
  const toDate = String(input.to_date || '').trim();
  const reason = sanitizeContractorCopy(input.reason || 'rain/weather').slice(0, 120);

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
    return { valid: false, error: 'Pick valid original and new dates (YYYY-MM-DD).' };
  }
  if (fromDate === toDate) {
    return { valid: false, error: 'Pick a different date to move the jobs to.' };
  }

  return {
    valid: true,
    error: null,
    payload: { project, from_date: fromDate, to_date: toDate, reason },
  };
}

export function buildWeatherDelayBatch({
  events = [],
  fromDate = '',
  toDate = '',
  companyName = 'Your Contractor',
  reason = 'weather',
  projectId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const biz = sanitizeContractorCopy(companyName) || 'our team';
  const cleanReason = sanitizeContractorCopy(reason) || 'weather';

  const affected = (Array.isArray(events) ? events : [])
    .filter((ev) => {
      if (safeProjectId && ev?.project_id !== undefined && Number(ev.project_id) !== safeProjectId) {
        return false;
      }
      return String(ev?.date || ev?.start_at || '').startsWith(String(fromDate));
    })
    .map((ev) => {
      const first = sanitizeContractorCopy(ev.customer_name || '').split(/\s+/)[0] || 'there';
      const sms = `Hi ${first}, this is ${biz}. Due to ${cleanReason}, we are moving your scheduled visit from ${fromDate} to ${toDate} for safety and quality. Reply if that new day doesn't work for you.`;
      return {
        event_id: ev.id ?? null,
        job_id: ev.job_id ?? null,
        customer_name: sanitizeContractorCopy(ev.customer_name || 'Customer'),
        phone: sanitizeContractorCopy(ev.phone || ''),
        from_date: fromDate,
        to_date: toDate,
        sms_text: sms,
      };
    });

  return {
    project_id: safeProjectId,
    from_date: fromDate,
    to_date: toDate,
    affected_count: affected.length,
    items: affected,
  };
}
