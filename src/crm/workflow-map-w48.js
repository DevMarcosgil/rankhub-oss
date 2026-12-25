// src/crm/workflow-map-w48.js - GHL parity W4.7 lane H (D-A3-023): one map of every workflow and the links between them (flag CRM_WORKFLOW_MAP).
// Named "Add to workflow" and "Remove from workflow" steps come from the draft. Read only: it changes nothing.
// Workflows in a folder the person cannot see are left out (listWorkflows), and so are links to them. Every query carries workspace and project.
import { q } from '../db.js';
import { listWorkflows } from './workflows.js';
import { config } from '../config.js';
import { removeScope, w43On } from './workflow-w43.js';
import { namedWorkflowTargets } from './workflow-map-layout.js';

export const workflowMapOn = () => config.crm?.workflowMap === true;

// Pure: nodes (with in and out counts) and edges from the workflow rows and their parsed drafts. Links to a workflow that is gone or hidden
// are kept as edges with to_missing so the owner sees the break.
export function buildMap(workflows, drafts) {
  const byId = new Map(workflows.map((w) => [Number(w.id), w]));
  const edges = [], incoming = new Map(), outgoing = new Map();
  for (const w of workflows) {
    const steps = Array.isArray(drafts.get(Number(w.id))?.steps) ? drafts.get(Number(w.id)).steps : [];
    steps.forEach((s, i) => {
      if (!s || (s.type !== 'add_to_workflow' && s.type !== 'remove_from_workflow')) return;
      const id = Number(w.id);
      const opts = s.config || {};
      const removal = s.type === 'remove_from_workflow' ? removeScope(opts, w43On('workflowRemoveMany')) : undefined;
      for (const to of namedWorkflowTargets(s.type, opts, id, removal)) {
        edges.push({ from: id, to, kind: s.type === 'add_to_workflow' ? 'add' : 'remove', step: i + 1, disabled: !!s.disabled, to_missing: !byId.has(to) });
        outgoing.set(id, (outgoing.get(id) || 0) + 1);
        if (id !== to && byId.has(to)) incoming.set(to, (incoming.get(to) || 0) + 1);
      }
    });
  }
  const nodes = workflows.map((w) => ({
    id: Number(w.id), name: w.name, folder: w.folder || '', status: w.status, trigger_type: w.trigger_type || '', enrolled: Number(w.enrolled || 0),
    out: outgoing.get(Number(w.id)) || 0, in: incoming.get(Number(w.id)) || 0,
  }));
  return { nodes, edges };
}
// Pure: search by name or folder, status filter, and "linked only". The filter picks nodes; an edge stays when either end is a node that stays,
// so a filtered view still shows what feeds the workflow and what it changes. `linked` names the far ends that the filter hid.
export function filterMap(map, { search = '', status = '', linkedOnly = false } = {}) {
  const needle = String(search || '').trim().toLowerCase();
  const nodes = map.nodes.filter((n) => (!needle || `${n.name} ${n.folder}`.toLowerCase().includes(needle)) && (!status || n.status === status) && (!linkedOnly || n.in + n.out > 0));
  const keep = new Set(nodes.map((n) => n.id));
  const edges = map.edges.filter((e) => keep.has(e.from) || keep.has(e.to));
  const far = new Set(edges.flatMap((e) => [e.from, e.to]).filter((id) => !keep.has(id)));
  return { nodes, edges, linked: map.nodes.filter((n) => far.has(n.id)).map((n) => ({ id: n.id, name: n.name })) };
}
export async function workflowMap(scope, filters = {}) {
  const list = await listWorkflows(scope);
  const ids = list.map((w) => Number(w.id));
  const drafts = new Map();
  if (ids.length) {
    const rows = await q(`SELECT id, draft_definition FROM crm_workflows WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
    for (const r of rows) { try { drafts.set(Number(r.id), typeof r.draft_definition === 'string' ? JSON.parse(r.draft_definition) : r.draft_definition || {}); } catch { drafts.set(Number(r.id), {}); } }
  }
  const full = buildMap(list, drafts);
  const map = filterMap(full, filters);
  return { ...map, total: full.nodes.length, shown: map.nodes.length };
}
