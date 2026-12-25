// src/field/job-autosave.js — "Changes auto-saved" on the job page Overview form (Roofr L5, RX-w1-31).
// One request saves the fields the user just edited, through the SAME store call as the "Save job" button (updateJob:
// same validation, same Job Log line, same revision rule, same price-edit gate, same assigned-only rule). Nothing here
// moves a job: status, workflow, Sales Rep and Crew change the board, the people list and automations, so they stay with
// the Save button and the top-of-page status control. A request that names one of them is refused and writes nothing.
import { fail } from '../crm/store.js';
import { requirePerm, requirePriceEdit } from './team.js';
import { DATE_FIELDS, updateJob } from './store.js';

// The only fields an autosave may carry. Anything else in the body is ignored.
export const AUTOSAVE_FIELDS = ['company', 'type', 'address', 'lead_source', 'squares', 'estimated_minutes', 'price', 'description', ...DATE_FIELDS];
// Fields that move a job or fire a trigger: refused, not ignored, so a caller learns they were not saved.
export const EXPLICIT_ONLY = ['status', 'workflow_id', 'sales_rep', 'crew', 'contact_id', 'customer_name', 'customer_email', 'customer_phone'];

export async function autosaveJob(scope, jobId, body = {}) {
  await requirePerm(scope, 'jobs.edit', 'Changing a job');
  const named = EXPLICIT_ONLY.filter(k => Object.hasOwn(body, k));
  if (named.length) fail(400, `${named.join(', ')} is saved with the Save job button or its own control, not by auto-save.`);
  if (body.revision == null || String(body.revision).trim() === '') fail(400, 'The page has no revision to save against. Reload it.');
  const input = {};
  for (const k of AUTOSAVE_FIELDS) if (Object.hasOwn(body, k)) input[k] = body[k];
  if (!Object.keys(input).length) fail(400, 'Nothing to save.');
  await requirePriceEdit(scope, input);
  const row = await updateJob(scope, { ...input, job_id: jobId, revision: body.revision, source: 'app' });
  return { revision: Number(row.revision), saved: Object.keys(input) };
}
