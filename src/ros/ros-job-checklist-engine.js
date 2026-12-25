/**
 * RankHub ROS — Job-Site Pre-Start & Closeout Checklist Engine
 * Node 22 ESM | Zero external dependencies
 */

export const DEFAULT_JOB_CHECKLIST_ITEMS = Object.freeze([
  { id: 'before_photos', phase: 'start', label: 'Before photos taken and attached' },
  { id: 'materials_verified', phase: 'start', label: 'Materials & safety gear checked on site' },
  { id: 'magnet_cleanup', phase: 'closeout', label: 'Yard, gutters & driveway swept clean' },
  { id: 'after_photos', phase: 'closeout', label: 'Final after photos saved to job' },
  { id: 'customer_walkthrough', phase: 'closeout', label: 'Customer walkthrough done & invoice ready' },
]);

export function buildJobChecklistViewModel({ jobId = null, projectId = null, completedIds = [] } = {}) {
  const doneSet = new Set(Array.isArray(completedIds) ? completedIds.map(String) : []);
  const items = DEFAULT_JOB_CHECKLIST_ITEMS.map((item) => ({
    ...item,
    done: doneSet.has(item.id),
  }));
  const completedCount = items.filter((i) => i.done).length;

  return {
    job_id: Number(jobId || 0) || null,
    project_id: Number(projectId || 0) || null,
    items,
    completed_count: completedCount,
    total_count: items.length,
    all_done: completedCount === items.length,
    progress_label: `${completedCount} of ${items.length} done`,
  };
}

export function validateChecklistTogglePayload(input = {}) {
  const jobId = Number(input.job_id);
  const project = Number(input.project);
  const itemId = String(input.item_id || '').trim();
  const validItem = DEFAULT_JOB_CHECKLIST_ITEMS.some((i) => i.id === itemId);

  if (!Number.isInteger(jobId) || jobId <= 0) return { valid: false, error: 'Valid job is required.' };
  if (!Number.isInteger(project) || project <= 0) return { valid: false, error: 'Valid business (project) is required.' };
  if (!validItem) return { valid: false, error: 'Unknown checklist item.' };

  return {
    valid: true,
    error: null,
    payload: {
      job_id: jobId,
      project,
      item_id: itemId,
      done: input.done === true || input.done === 'true' || input.done === 1 || input.done === '1',
    },
  };
}
