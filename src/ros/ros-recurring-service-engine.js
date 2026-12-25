/**
 * RankHub ROS — Recurring Service Plans & Preventive Maintenance Engine
 * Node 22 ESM | Zero external dependencies | Quarterly/Semi-Annual/Annual plans
 */

import {
  formatNullHonestMoney,
  sanitizeContractorCopy,
} from './ros-universal-schema.js';

export const RECURRING_CADENCES = Object.freeze(['monthly', 'quarterly', 'semi_annual', 'annual']);

export function validateRecurringPlanPayload(input = {}) {
  const project = Number(input.project);
  const customerId = Number(input.customer_id);
  const title = sanitizeContractorCopy(input.title || '').slice(0, 120);
  const cadence = String(input.cadence || 'annual').trim().toLowerCase();
  const nextDueDate = String(input.next_due_date || '').trim();
  const priceCents = input.price_cents === null || input.price_cents === undefined || input.price_cents === ''
    ? null
    : Number(input.price_cents);

  if (!Number.isSafeInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!Number.isSafeInteger(customerId) || customerId <= 0) {
    return { valid: false, error: 'Pick a customer for this recurring plan.' };
  }
  if (title.length < 3) {
    return { valid: false, error: 'Enter a plan name (e.g., Fall Gutter Cleaning).' };
  }
  if (!RECURRING_CADENCES.includes(cadence)) {
    return { valid: false, error: 'Choose Monthly, Quarterly, Semi-Annual, or Annual.' };
  }
  const parsedDate = new Date(nextDueDate + 'T00:00:00Z');
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(nextDueDate) || !Number.isFinite(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== nextDueDate) {
    return { valid: false, error: 'Pick a valid next visit date (YYYY-MM-DD).' };
  }
  if (priceCents !== null && (!/^\d+$/.test(String(input.price_cents)) || !Number.isSafeInteger(priceCents) || priceCents <= 0)) {
    return { valid: false, error: 'Price must be blank (Not priced) or a valid positive dollar amount.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      customer_id: customerId,
      title,
      cadence,
      next_due_date: nextDueDate,
      price_cents: priceCents && priceCents > 0 ? priceCents : null,
      active: true,
    },
  };
}

export function buildDueRecurringVisits({ plans = [], throughDate = null, projectId = null } = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const cutoff = /^\d{4}-\d{2}-\d{2}$/.test(String(throughDate || ''))
    ? String(throughDate)
    : new Date().toISOString().slice(0, 10);

  const due = (Array.isArray(plans) ? plans : [])
    .filter((p) => {
      if (safeProjectId && p?.project_id !== undefined && Number(p.project_id) !== safeProjectId) return false;
      if (p.active === false) return false;
      return Boolean(p.next_due_date) && String(p.next_due_date) <= cutoff;
    })
    .map((p) => ({
      id: p.id ?? null,
      title: sanitizeContractorCopy(p.title || 'Maintenance Visit'),
      customer_name: sanitizeContractorCopy(p.customer_name || 'Customer'),
      cadence: sanitizeContractorCopy(p.cadence || 'annual'),
      next_due_date: p.next_due_date,
      price_display: formatNullHonestMoney(p.price_cents ?? null),
    }));

  return {
    project_id: safeProjectId,
    through_date: cutoff,
    due_count: due.length,
    items: due,
  };
}
