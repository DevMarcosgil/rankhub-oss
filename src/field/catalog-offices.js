import { one } from '../db.js';
import { fail } from '../crm/store.js';

export async function jobOffice(scope, jobId, db = { get: one }) {
  if (!jobId) return null;
  const row = await db.get('SELECT location_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [jobId, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Job not found.');
  return row.location_id ?? null;
}

// Existing documents keep their stored lines and prices. Draft writes and issue recheck the job's current office.
export async function checkFieldLines(db, scope, jobId, lines) {
  const ids = [...new Set(lines.map(line => Number(line.catalog_id)).filter(id => id > 0))];
  if (!ids.length) return;
  const row = await db.get(`SELECT name FROM field_catalog WHERE workspace_id=? AND project_id=?
    AND id IN (${ids.map(() => '?').join(',')}) AND location_id IS NOT NULL AND NOT (location_id <=> ?) LIMIT 1`,
    [scope.workspaceId, scope.projectId, ...ids, await jobOffice(scope, jobId, db)]);
  if (row) fail(400, `"${row.name}" belongs to a different office. Choose a catalog item for this job.`);
}

export const checkProposalOptions = (db, scope, jobId, options) =>
  checkFieldLines(db, scope, jobId, options.flatMap(option => [...(option.lines || []), ...(option.unquantified || [])]));
