import { one, q } from './db.js';
import { config } from './config.js';
import { seal, unseal } from './vault.js';
import { currentContext } from './context.js';

export async function ownedProject(workspaceId, projectId) {
  const row = projectId
    ? await one('SELECT id, workspace_id, name, domain FROM projects WHERE id=? AND workspace_id=?', [projectId, workspaceId])
    : await one('SELECT id, workspace_id, name, domain FROM projects WHERE workspace_id=? ORDER BY id LIMIT 1', [workspaceId]);
  if (projectId && !row) throw Object.assign(new Error('Project not found'), { statusCode: 404 });
  return row;
}

export async function hydrateScope(scope) {
  const workspace = await one('SELECT id, plan FROM workspaces WHERE id=?', [scope.workspaceId]);
  if (!workspace) throw Object.assign(new Error('Workspace not found'), { statusCode: 403 });
  const project = await ownedProject(workspace.id, scope.projectId);
  const connections = {};
  if (project) {
    const rows = await q('SELECT kind, encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=?', [workspace.id, project.id]);
    for (const row of rows) connections[row.kind] = unseal(row.encrypted_config, `${workspace.id}:${project.id}:${row.kind}`);
  }
  return { workspacePlan: workspace.plan, projectId: project?.id || null, connections };
}

export async function saveProjectConnection(workspaceId, projectId, kind, values) {
  if (!['meta', 'ghl', 'wordpress', 'flexmls', 'spark', 'instagram', 'linkedin', 'tiktok', 'x', 'pinterest', 'youtube', 'threads', 'bluesky', 'adsmeta', 'adsgoogle', 'twilio', 'slack', 'whatsapp', 'goodleap'].includes(kind)) throw Object.assign(new Error('Unknown connection'), { statusCode: 400 });
  await ownedProject(workspaceId, projectId);
  const encrypted = seal(values, `${workspaceId}:${projectId}:${kind}`);
  await q('INSERT INTO project_connections (workspace_id,project_id,kind,encrypted_config) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE encrypted_config=VALUES(encrypted_config)', [workspaceId, projectId, kind, JSON.stringify(encrypted)]);
}

export function connectionFor(kind) {
  const scope = currentContext();
  if (scope.connections?.[kind]) return scope.connections[kind];
  // Environment credentials belong to the operator, never a customer's workspace.
  if (scope.workspaceId && scope.workspacePlan !== 'internal') return null;
  if (!scope.workspaceId && config.isProd()) return null;
  if (kind === 'meta') return config.meta.pageToken ? { token: config.meta.pageToken, pageId: process.env.META_PAGE_ID || '' } : null;
  if (kind === 'ghl') return config.ghl.pit ? { token: config.ghl.pit, locationId: config.ghl.locationId } : null;
  // ---- realty-flexmls ---- (internal workspace / dev only, per the guard above)
  if (kind === 'flexmls') return process.env.FLEXMLS_MCP_TOKEN ? { token: process.env.FLEXMLS_MCP_TOKEN } : null;
  if (kind === 'spark') return process.env.SPARK_ACCESS_TOKEN ? { token: process.env.SPARK_ACCESS_TOKEN } : null;
  // ---- end realty-flexmls ----
  return null;
}
