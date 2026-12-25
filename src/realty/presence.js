// Presence of the realty connections (flexmls, spark) per project for GET /api/v1/connectors. Booleans only.
import { q } from '../db.js';

export async function realtyPresence(workspaceId) {
  const rows = await q("SELECT project_id, kind FROM project_connections WHERE workspace_id = ? AND kind IN ('flexmls','spark')", [workspaceId]);
  const byProject = {};
  for (const r of rows) (byProject[r.project_id] ||= { flexmls: false, spark: false })[r.kind] = true;
  return { projects: byProject, env_fallback: { flexmls: !!process.env.FLEXMLS_MCP_TOKEN, spark: !!process.env.SPARK_ACCESS_TOKEN }, note: 'env fallback applies to the internal workspace only.' };
}
