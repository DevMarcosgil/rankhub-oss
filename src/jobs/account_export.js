// account_export job (migration 261): builds one workspace's data ZIP in the background (src/account-export.js) and tells the owner.
// A build that fails is recorded on the export row and ends the job: it is not retried by itself (the owner asks again), so a
// broken table can never loop. A crash in the middle leaves the row 'running'; the job lease expiry re-queues it and it rebuilds.
import { registerJob } from '../jobs.js';
import { runExport } from '../account-export.js';

registerJob('account_export', async (job) => {
  const id = Number(job.payload?.exportId);
  if (!id) return { done: true, result: { error: 'no export id' } };
  return { done: true, result: await runExport(id, Number(job.workspace_id)) };
});
