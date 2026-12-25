// src/field/cc-photo-checklists.js
// CompanyCam Parity — Wave 2: Smart Photo Checklists & Required-Shot Gates
// Covers Roof Inspection (12-point), Tear-Off & Decking Proof, Final Closeout, and Facility Maintenance (DC-82/DC-85).

import crypto from 'node:crypto';
import { redactSensitiveText } from './cc-annotations-studio.js';

export const BUILTIN_CHECKLIST_TEMPLATES = Object.freeze({
  roof_inspection_12pt: {
    key: 'roof_inspection_12pt',
    title: 'Roof Inspection — 12-Point Photo Checklist',
    trade: 'roofing',
    items: [
      { key: 'front_elevation', label: 'Front elevation & street view', required: true, minPhotos: 1 },
      { key: 'rear_elevation', label: 'Rear elevation', required: true, minPhotos: 1 },
      { key: 'left_right_elevations', label: 'Left & right elevations', required: true, minPhotos: 2 },
      { key: 'drip_edge_eaves', label: 'Drip edge, eaves & starter course', required: true, minPhotos: 1 },
      { key: 'gutters_downspouts', label: 'Gutters & downspouts condition', required: true, minPhotos: 1 },
      { key: 'ridge_cap_vents', label: 'Ridge cap & ridge/box vents', required: true, minPhotos: 1 },
      { key: 'pipe_boots_penetrations', label: 'Pipe boots & roof penetrations', required: true, minPhotos: 1 },
      { key: 'chimney_flashing', label: 'Chimney & wall flashing', required: false, minPhotos: 1 },
      { key: 'valleys', label: 'Valleys & transitions', required: true, minPhotos: 1 },
      { key: 'test_square_slope', label: 'Slope overview / damage closeups', required: true, minPhotos: 2 },
      { key: 'attic_decking', label: 'Attic interior / decking moisture check', required: false, minPhotos: 1 },
      { key: 'property_protection', label: 'Landscaping / driveway pre-work condition', required: true, minPhotos: 1 },
    ],
  },
  tear_off_decking_proof: {
    key: 'tear_off_decking_proof',
    title: 'Tear-Off & Decking Proof',
    trade: 'roofing',
    items: [
      { key: 'bare_decking', label: 'Bare decking exposed across slopes', required: true, minPhotos: 2 },
      { key: 'rotted_wood_closeup', label: 'Rotted/damaged decking closeup (if any)', required: false, minPhotos: 1 },
      { key: 'ice_water_shield', label: 'Ice & water shield in valleys & eaves', required: true, minPhotos: 2 },
      { key: 'synthetic_underlayment', label: 'Full synthetic underlayment coverage', required: true, minPhotos: 2 },
      { key: 'flashing_install', label: 'New step/counter flashing & pipe boots', required: true, minPhotos: 2 },
    ],
  },
  final_closeout: {
    key: 'final_closeout',
    title: 'Job Final Closeout & Cleanup Gate',
    trade: 'general',
    items: [
      { key: 'completed_overview', label: 'Completed work wide shots (all sides)', required: true, minPhotos: 2 },
      { key: 'detail_finish', label: 'Detail finish shots (flashings, seams, trim)', required: true, minPhotos: 2 },
      { key: 'magnet_sweep_cleanup', label: 'Yard, driveway & magnet sweep cleanup proof', required: true, minPhotos: 1 },
      { key: 'dumpster_haul_clear', label: 'Debris removed & site clear', required: true, minPhotos: 1 },
    ],
  },
  facility_maintenance_dc82_dc85: {
    key: 'facility_maintenance_dc82_dc85',
    title: 'Facility Maintenance Inspection (DC-82 / DC-85)',
    trade: 'facility',
    items: [
      { key: 'exterior_envelope', label: 'Exterior walls, siding & foundation', required: true, minPhotos: 2 },
      { key: 'roof_drainage', label: 'Roof surface, gutters & downspouts', required: true, minPhotos: 2 },
      { key: 'hvac_filters_units', label: 'HVAC units, filters & condensate lines', required: true, minPhotos: 2 },
      { key: 'electrical_panels', label: 'Electrical panels & emergency lighting', required: true, minPhotos: 1 },
      { key: 'safety_egress', label: 'Exits, signage, fire extinguishers & walkways', required: true, minPhotos: 2 },
      { key: 'deficiencies_found', label: 'Any deficiencies needing coordinator review', required: false, minPhotos: 1 },
    ],
  },
});

export function createChecklistFromTemplate(templateKey, { jobId, assignedUserId = null, nowIso = new Date().toISOString() }) {
  if (!jobId) throw new Error('jobId is required');
  const tpl = BUILTIN_CHECKLIST_TEMPLATES[templateKey];
  if (!tpl) throw new Error(`Unknown checklist template: ${templateKey}`);

  return {
    id: 'chk_' + crypto.randomBytes(6).toString('hex'),
    jobId: String(jobId),
    templateKey: tpl.key,
    title: tpl.title,
    trade: tpl.trade,
    assignedUserId: assignedUserId ? String(assignedUserId) : null,
    items: tpl.items.map((it) => ({
      key: it.key,
      label: it.label,
      required: Boolean(it.required),
      minPhotos: Math.max(1, Number(it.minPhotos) || 1),
      photoIds: [],
      note: '',
      markedNotApplicable: false,
      completedAt: null,
    })),
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

export function attachPhotoToChecklistItem(checklist, itemKey, photoId, { note = null, nowIso = new Date().toISOString() } = {}) {
  if (!photoId) throw new Error('photoId is required');
  const item = checklist.items.find((i) => i.key === itemKey);
  if (!item) throw new Error(`Checklist item not found: ${itemKey}`);

  const pid = String(photoId);
  if (!item.photoIds.includes(pid)) {
    item.photoIds.push(pid);
  }
  item.markedNotApplicable = false;
  if (typeof note === 'string') {
    item.note = redactSensitiveText(note).text;
  }
  if (item.photoIds.length >= item.minPhotos && !item.completedAt) {
    item.completedAt = nowIso;
  }
  checklist.updatedAt = nowIso;
  return evaluateChecklistGate(checklist);
}

export function markChecklistItemNotApplicable(checklist, itemKey, reason = '', nowIso = new Date().toISOString()) {
  const item = checklist.items.find((i) => i.key === itemKey);
  if (!item) throw new Error(`Checklist item not found: ${itemKey}`);
  if (item.required && !String(reason || '').trim()) {
    throw new Error('A reason is required to waive a required checklist item as N/A');
  }
  item.markedNotApplicable = true;
  item.note = redactSensitiveText(reason || 'Marked N/A').text;
  item.completedAt = nowIso;
  checklist.updatedAt = nowIso;
  return evaluateChecklistGate(checklist);
}

export function evaluateChecklistGate(checklist) {
  let totalItems = checklist.items.length;
  let completedItems = 0;
  let requiredTotal = 0;
  let requiredSatisfied = 0;
  const missingRequired = [];

  for (const it of checklist.items) {
    const satisfied = it.markedNotApplicable || it.photoIds.length >= it.minPhotos;
    if (satisfied) completedItems += 1;
    if (it.required) {
      requiredTotal += 1;
      if (satisfied) {
        requiredSatisfied += 1;
      } else {
        missingRequired.push({
          key: it.key,
          label: it.label,
          have: it.photoIds.length,
          need: it.minPhotos,
        });
      }
    }
  }

  const completionPct = totalItems > 0 ? Math.round((completedItems / totalItems) * 100) : 100;
  const requiredPct = requiredTotal > 0 ? Math.round((requiredSatisfied / requiredTotal) * 100) : 100;

  return {
    checklistId: checklist.id,
    jobId: checklist.jobId,
    totalItems,
    completedItems,
    completionPct,
    requiredTotal,
    requiredSatisfied,
    requiredPct,
    gatePassed: missingRequired.length === 0,
    missingRequired,
  };
}
