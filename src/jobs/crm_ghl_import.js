// crm_ghl_import: GoHighLevel -> native CRM (src/crm/ghl-import.js). Queued only by the owner's button on
// CRM > Pipelines (or the API with run + action). READ-ONLY toward GHL. Runs in the web process's in-process
// worker (node-cron) or the */15 /jobs/tick backstop; the lease heartbeat keeps a long import alive.
import { registerJob, enqueue } from '../jobs.js';
import { runGhlImport } from '../crm/ghl-import.js';

export const GHL_IMPORT_JOB = 'crm_ghl_import';
export const ghlImportDeps = { run: (opts) => runGhlImport(opts) };

export async function queueGhlImport(workspaceId, { actorId = null, dryRun = false, allContacts = false, workflows = true } = {}) {
  // One queued import per workspace and mode: a double click does not start a second run.
  return enqueue(GHL_IMPORT_JOB, { key: `ghl-import:${dryRun ? 'dry' : 'apply'}:${allContacts ? 'all' : 'linked'}${workflows ? ':wf' : ''}`, actorId, dryRun, allContacts, workflows }, { workspaceId, dedupe: true });
}

registerJob(GHL_IMPORT_JOB, async (job, ctx = {}) => {
  const { actorId = null, dryRun = false, allContacts = false, workflows = true } = job.payload || {};
  const report = await ghlImportDeps.run({ workspaceId: job.workspace_id, actorId, dryRun, allContacts, workflows, log: (m) => ctx.log?.('info', m) });
  return { done: true, result: report };
});
