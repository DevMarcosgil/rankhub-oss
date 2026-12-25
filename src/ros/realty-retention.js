import { randomUUID } from 'node:crypto';
import { txRetry } from '../crm/store.js';

// Called only with the project's row locked. A fresh revision invalidates outstanding
// previews and any in-flight refresh. The separately managed Spark connection survives.
export async function disconnectRealty(db, scope, version) {
  const params = [scope.workspaceId, scope.projectId];
  await db.run('DELETE FROM ros_realty_feed WHERE workspace_id=? AND project_id=?', params);
  await db.run('DELETE FROM ros_realty_stock WHERE workspace_id=? AND project_id=?', params);
  await db.run('DELETE FROM ros_realty_observations WHERE workspace_id=? AND project_id=?', params);
  await db.run(`UPDATE ros_realty_sources SET version=?,source_label=NULL,authorized_by=NULL,authorized_at=NULL,
    expires_on=NULL,names_licensed=0,coverage_json=NULL WHERE workspace_id=? AND project_id=?`, [version, ...params]);
}

// Operator maintenance. Never triggered on a GET. CSV-only imports retain their existing policy.
export function purgeExpiredSpark(scope, apply = false) {
  return txRetry(async db => {
    const params = [scope.workspaceId, scope.projectId];
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', params)) return false;
    const expired = await db.get(`SELECT s.project_id FROM ros_realty_sources s
      JOIN ros_realty_feed f ON f.workspace_id=s.workspace_id AND f.project_id=s.project_id
      WHERE s.workspace_id=? AND s.project_id=? AND s.expires_on<UTC_DATE() AND f.last_success IS NOT NULL FOR UPDATE`, params);
    if (!expired) return false;
    if (apply === true) await disconnectRealty(db, scope, randomUUID());
    return true;
  });
}
