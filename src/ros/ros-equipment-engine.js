/**
 * RankHub ROS — Equipment & Vehicles Log (/books/fixed-assets)
 * Node 22 ESM | Zero external dependencies | Plain-English contractor asset cards
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export const EQUIPMENT_KINDS = Object.freeze(['truck', 'trailer', 'ladder', 'tool', 'machine', 'other']);

export function validateEquipmentLogPayload(input = {}) {
  const project = Number(input.project);
  const name = sanitizeContractorCopy(input.name || '').slice(0, 100);
  const kind = EQUIPMENT_KINDS.includes(String(input.kind || '').toLowerCase())
    ? String(input.kind).toLowerCase()
    : 'tool';
  const nextServiceDate = input.next_service_date ? String(input.next_service_date).trim() : null;

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (name.length < 2) {
    return { valid: false, error: 'Enter the truck, trailer, or tool name.' };
  }
  if (nextServiceDate && !/^\d{4}-\d{2}-\d{2}$/.test(nextServiceDate)) {
    return { valid: false, error: 'Service date must be YYYY-MM-DD.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      name,
      kind,
      assigned_to: sanitizeContractorCopy(input.assigned_to || 'Shop').slice(0, 80),
      next_service_date: nextServiceDate,
      note: sanitizeContractorCopy(input.note || '').slice(0, 250),
    },
  };
}

export function buildEquipmentHubViewModel({ items = [], todayIso = null, projectId = null } = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(todayIso || ''))
    ? String(todayIso)
    : new Date().toISOString().slice(0, 10);

  const cards = (Array.isArray(items) ? items : [])
    .filter((i) => !safeProjectId || i?.project_id === undefined || Number(i.project_id) === safeProjectId)
    .map((i) => {
      const serviceDue = Boolean(i.next_service_date) && String(i.next_service_date) <= today;
      return {
        id: i.id ?? null,
        name: sanitizeContractorCopy(i.name || 'Equipment'),
        kind: sanitizeContractorCopy(i.kind || 'tool'),
        assigned_to: sanitizeContractorCopy(i.assigned_to || 'Shop'),
        next_service_date: i.next_service_date || null,
        service_due: serviceDue,
        status_label: serviceDue ? 'Service Due' : 'Ready',
      };
    });

  return {
    project_id: safeProjectId,
    title: 'Equipment & Vehicles',
    total_count: cards.length,
    service_due_count: cards.filter((c) => c.service_due).length,
    cards,
  };
}
