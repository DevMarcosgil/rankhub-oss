/**
 * RankHub ROS — Simple Mileage Log Validator (/books/mileage-new)
 * Node 22 ESM | Zero external dependencies | Zero invented tax rates
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';

export function validateMileageEntryPayload(input = {}) {
  const project = Number(input.project);
  const miles = Number(input.miles);
  const fromPlace = sanitizeContractorCopy(input.from_place || '').slice(0, 120);
  const toPlace = sanitizeContractorCopy(input.to_place || '').slice(0, 120);
  const jobId = input.job_id ? Number(input.job_id) : null;

  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  if (!Number.isFinite(miles) || miles <= 0 || miles > 2000) {
    return { valid: false, error: 'Enter miles driven between 0.1 and 2,000.' };
  }
  if (!fromPlace || !toPlace) {
    return { valid: false, error: 'Enter where you started and where you drove to.' };
  }

  return {
    valid: true,
    error: null,
    payload: {
      project,
      job_id: Number.isInteger(jobId) && jobId > 0 ? jobId : null,
      miles: Math.round(miles * 10) / 10,
      from_place: fromPlace,
      to_place: toPlace,
      note: sanitizeContractorCopy(input.note || '').slice(0, 200),
    },
  };
}
