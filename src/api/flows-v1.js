// Harness coverage (2026-12-19): RankHub Flows (the n8n-parity workflow engine,
// src/flows + src/routes/flows-plugin.js) had a full session API under /api/flows but no
// /api/v1 or MCP surface — an agent could not list, read or draft-edit the workspace's
// automations. These routes expose the plugin's own store (src/flows/flow-store.js,
// workspace_id + project_id scoped on every method) to API keys:
//   - list + read are plain reads;
//   - the draft route edits name/description/trigger/graph through updateWorkflow and
//     NEVER touches status: publishing/activating a flow stays an owner action in the UI
//     (activation arms the dispatcher — the seat rule: agents draft, owners activate).
// Registered only while RANKHUB_FLOWS is on, mirroring the plugin's own mount gate.
import { createFlowStore } from '../flows/flow-store.js';
import { getPool } from '../db.js';

let store = null;
const flows = () => (store ??= createFlowStore({ pool: getPool() }));

const parseJson = (v) => {
  if (typeof v !== 'string') return v ?? null;
  try { return JSON.parse(v); } catch { return v; }
};
const present = (row, { full = false } = {}) => {
  if (!row) return null;
  const out = {
    id: row.id, name: row.name, slug: row.slug, description: row.description,
    status: row.status, trigger_kind: row.trigger_kind, trigger_event_key: row.trigger_event_key,
    schedule_cron: row.schedule_cron, external_live_enabled: !!row.external_live_enabled,
    version: row.version_num, created_at: row.created_at, updated_at: row.updated_at,
  };
  if (full) {
    out.graph = parseJson(row.graph_json);
    out.settings = parseJson(row.settings_json);
    out.pin_data = parseJson(row.pin_data_json);
  }
  return out;
};

export function flowsV1Routes(app, { ownProject, sendError }) {
  const scopeOf = (req, project) => ({ workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user?.id ?? null });
  const projectOr404 = async (req, reply) => {
    const project = await ownProject(req, req.params.id);
    if (!project) { sendError(reply, 404, 'project_not_found', 'No such project in this workspace.'); return null; }
    return project;
  };

  app.get('/api/v1/projects/:id/flows', async (req, reply) => {
    const project = await projectOr404(req, reply);
    if (!project) return reply;
    const rows = await flows().listWorkflows(scopeOf(req, project));
    return { project: project.id, count: rows.length, flows: rows.map((r) => present(r)) };
  });

  app.get('/api/v1/projects/:id/flows/:flowId', async (req, reply) => {
    const project = await projectOr404(req, reply);
    if (!project) return reply;
    const row = await flows().getWorkflow(scopeOf(req, project), req.params.flowId);
    if (!row) return sendError(reply, 404, 'flow_not_found', 'No such flow in this project.');
    return { project: project.id, flow: present(row, { full: true }) };
  });

  app.post('/api/v1/projects/:id/flows/:flowId/draft', { config: { permission: 'write' } }, async (req, reply) => {
    const project = await projectOr404(req, reply);
    if (!project) return reply;
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = {};
    for (const k of ['name', 'description', 'trigger_kind', 'trigger_event_key', 'schedule_cron']) {
      if (b[k] !== undefined) patch[k] = b[k];
    }
    if (b.graph !== undefined) patch.graph = b.graph;
    if (Object.keys(patch).length === 0) {
      return sendError(reply, 400, 'empty_draft', 'Send at least one of name, description, trigger_kind, trigger_event_key, schedule_cron, graph. Status is never changed here: publishing stays an owner action in the Flows UI.');
    }
    const updated = await flows().updateWorkflow(scopeOf(req, project), req.params.flowId, patch);
    if (!updated) return sendError(reply, 404, 'flow_not_found', 'No such flow in this project.');
    return { project: project.id, flow: present(updated, { full: true }) };
  });
}
