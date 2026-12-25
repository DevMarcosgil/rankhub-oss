// crm_contact_summary job (KW Wave 1, F3): generates one contact's AI
// summary in the background (src/crm/contact-summary.js). One queued job per
// contact; a second request while one is already queued dedupes into it.
// If the workspace's AI is off or unconfigured the job fails with that
// reason and no summary is saved — the failure is the honest result.
import { registerJob, enqueue } from '../jobs.js';
import { generateContactSummary } from '../crm/contact-summary.js';

export const SUMMARY_JOB = 'crm_contact_summary';

export async function queueContactSummary(scope, contactId) {
  return enqueue(SUMMARY_JOB, {
    key: `summary:${scope.workspaceId}:${scope.projectId}:${Number(contactId)}`,
    workspaceId: scope.workspaceId, projectId: scope.projectId, contactId: Number(contactId), by: scope.userId ?? null,
  }, { workspaceId: scope.workspaceId, dedupe: true });
}

registerJob(SUMMARY_JOB, async (job) => {
  const p = job.payload || {};
  const scope = { workspaceId: Number(p.workspaceId ?? job.workspace_id), projectId: Number(p.projectId), userId: p.by ?? null, role: 'system' };
  const out = await generateContactSummary(scope, p.contactId, { by: p.by ?? null });
  return { done: true, result: { summary_id: out.id, contact_id: out.contact_id } };
});
