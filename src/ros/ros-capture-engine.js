/**
 * RankHub ROS — App 6: Capture, Photos & Sketch Pro Hub Engine
 * Node 22 ESM | Zero external dependencies
 *
 * Surfaces the 3 big field capture doors + Unattached Drafts Tray
 * with 1-tap Attach-to-Job so field photos never get stranded.
 */

import { sanitizeContractorCopy } from './ros-universal-schema.js';
import { buildUnattachedDraftsTray } from './ros-contractor-workflows.js';

export const CAPTURE_DOORS = Object.freeze([
  { id: 'camera', label: 'Take Job Photo', subtitle: 'Snap before, during, or after photos', href: '/field/camera', tone: 'primary' },
  { id: 'measure', label: 'Measure (Sketch Pro)', subtitle: 'Draw roof or exterior takeoff and price work', href: '/field/measure?shell=ros', tone: 'neutral' },
  { id: 'receipt', label: 'Snap a Receipt', subtitle: 'Save material receipts straight to job costs', href: '/books/receipts?new=1', tone: 'neutral' },
]);

export function validateAttachDraftPayload(input = {}) {
  const draftId = Number(input.draft_id);
  const jobId = Number(input.job_id);
  const project = Number(input.project);
  if (!Number.isInteger(draftId) || draftId <= 0) {
    return { valid: false, error: 'Pick a photo or scan to attach.' };
  }
  if (!Number.isInteger(jobId) || jobId <= 0) {
    return { valid: false, error: 'Pick the job this photo belongs to.' };
  }
  if (!Number.isInteger(project) || project <= 0) {
    return { valid: false, error: 'A valid business (project) is required.' };
  }
  return {
    valid: true,
    error: null,
    payload: { draft_id: draftId, job_id: jobId, project },
  };
}

export function buildCaptureHubViewModel({
  drafts = [],
  recentPhotos = [],
  jobs = [],
  projectId = null,
  tr = null, // i18n-es-residual: localizes ONLY the 'Job Photo' fallback label; captions stay user data
  focusJobId = null,
} = {}) {
  const safeProjectId = Number(projectId || 0) || null;
  const tray = buildUnattachedDraftsTray({ drafts, projectId: safeProjectId });

  const projectFilter = (item) => {
    if (!safeProjectId || item?.project_id === undefined || item?.project_id === null) return true;
    return Number(item.project_id) === safeProjectId;
  };

  const jobOptions = (Array.isArray(jobs) ? jobs : [])
    .filter(projectFilter)
    .filter((j) => !['archived', 'canceled', 'cancelled'].includes(String(j.stage || j.status || '').toLowerCase()))
    .map((j) => ({
      id: j.id ?? null,
      label: sanitizeContractorCopy(j.job_code ? `${j.job_code} — ${j.title || 'Job'}` : (j.title || 'Job')),
    }));

  const attachedPhotos = (Array.isArray(recentPhotos) ? recentPhotos : [])
    .filter(projectFilter)
    .slice(0, 12)
    .map((p) => ({
      id: p.id ?? null,
      label: sanitizeContractorCopy(p.label || p.caption || (tr ? tr('Job Photo') : 'Job Photo')),
      job_title: sanitizeContractorCopy(p.job_title || ''),
      thumb_url: p.thumb_url || '',
      href: p.job_id ? `/field/board?job=${encodeURIComponent(String(p.job_id))}` : '/field/photos',
    }));

  // F1/B19: arriving from a job (Photo Report / job hub) keeps that job in context — the
  // camera door opens with the job preselected and the drafts tray preselects it too.
  const focusOption = focusJobId ? jobOptions.find((j) => Number(j.id) === Number(focusJobId)) || null : null;
  const doors = CAPTURE_DOORS.map((d) => (focusOption && d.id === 'camera'
    ? { ...d, href: `${d.href}?job_id=${encodeURIComponent(String(focusOption.id))}`, subtitle: `${d.subtitle} — ${focusOption.label}` }
    : d));
  return {
    project_id: safeProjectId,
    focus_job: focusOption,
    doors,
    unattached_tray: tray,
    job_options: jobOptions,
    recent_photos: attachedPhotos,
    stays_in_ros: true,
  };
}
