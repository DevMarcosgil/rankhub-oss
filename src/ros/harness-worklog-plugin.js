import { harnessPage, ownerPageScope } from './harness-page.js';
// Harness Wave 2 surfaces (flag HARNESS_WORKLOG, default off — nothing mounts while off):
//   ROS:     GET /ros/work-log/ai-activity?project=N — the Today "AI activity" panel as its own
//            page, fed by the src/ros/work-log.js projection (aiActivityPanel).
//   Classic: GET /harness/work-log?project=N — the same panel data on a minimal Classic page.
// Both are owner-session surfaces scoped workspace+project; another workspace's log is never
// reachable because every read goes through the scoped projection.
import { config } from '../config.js';
import { aiActivityPanel } from './work-log.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderAiActivityPanel(panel, { classic = false } = {}) {
  const rows = panel.entries.map((e) => `<tr><td data-field="When">${esc(e.created_at)}</td><td data-field="Tool">${esc(e.tool)}</td><td data-field="State">${esc(e.state)}</td><td data-field="Summary">${esc(e.summary)}</td><td data-field="Role">${esc(e.role_label)}</td><td data-field="Cost">$${Number(e.cost_usd || 0).toFixed(2)}</td></tr>`).join('');
  const roles = panel.role_rollup.map((r) => `<li>${esc(r.role_label)}: ${r.entries} entries, $${Number(r.cost_usd || 0).toFixed(2)} this month</li>`).join('');
  return `<section class="ai-activity-panel"><h2>AI activity</h2>
<p>What AIs did in this business — the append-only work log (Harness Wave 2). Chain verified: ${panel.chain_ok ? 'yes' : 'NO'}.</p>
<table><thead><tr><th>When</th><th>Tool</th><th>State</th><th>Summary</th><th>Role</th><th>Cost</th></tr></thead><tbody>${rows || '<tr><td colspan="6">No AI activity recorded yet.</td></tr>'}</tbody></table>
<h3>Per-role rollup (this month)</h3><ul>${roles || '<li>No role data yet.</li>'}</ul>
${classic ? '' : ''}</section>`;
}


export function registerHarnessWorklogRosRoutes(app) {
  app.get('/ros/work-log/ai-activity', async (req, reply) => {
    if (!config.harness?.worklog) return reply.code(404).send({ error: 'not_found' });
    const workspaceId = req.packScope?.workspaceId; const projectId = req.packScope?.projectId;
    if (!workspaceId || !projectId) return reply.code(404).send({ error: 'project_not_found' });
    const panel = await aiActivityPanel({ workspaceId, projectId });
    return reply.type('text/html').send(harnessPage(projectId, 'AI activity', renderAiActivityPanel(panel), { ros: true }));
  });
}

export function registerHarnessWorklogClassicRoutes(app) {
  app.get('/harness/work-log', async (req, reply) => {
    if (!config.harness?.worklog) return reply.code(404).send({ error: 'not_found' });
    const scope = await ownerPageScope(req, config.harness.worklog);
    if (!scope) return reply.code(404).send({ error: 'project_not_found' });
    const { workspaceId, projectId } = scope;
    const panel = await aiActivityPanel({ workspaceId, projectId });
    return reply.type('text/html').send(harnessPage(projectId, 'AI work log', renderAiActivityPanel(panel, { classic: true })));
  });
}
