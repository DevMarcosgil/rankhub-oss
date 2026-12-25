// Database side of the publish gate: gathers the other queued/published posts of the workspace so
// prePublishQA can spot identical text across profiles and cadence overruns. Kept apart from qa.js so the
// gate itself stays pure and testable.
import { q, one } from '../db.js';

/** @returns {{ siblings: {channel, profile, text}[], todayCounts: Record<string, number> }} */
export async function qaContextFor({ projectId = 0, workspaceId, excludeId = 0 } = {}, draft = {}) {
  void draft;
  if (!workspaceId) return { siblings: [], todayCounts: {} };
  const rows = await q(
    'SELECT s.id, s.project_id, s.channel, s.body, s.status, s.scheduled_at, s.published_at FROM social_posts s JOIN projects p ON p.id = s.project_id WHERE p.workspace_id = ? AND s.status IN ("draft","scheduled","published") AND s.created_at >= (NOW() - INTERVAL 14 DAY) AND s.id <> ? ORDER BY s.id DESC LIMIT 400',
    [workspaceId, Number(excludeId) || 0],
  );
  const siblings = rows.map((r) => ({ channel: r.channel, profile: `project:${r.project_id}`, text: r.body }));
  const today = new Date().toISOString().slice(0, 10);
  const todayCounts = {};
  for (const r of rows) {
    if (Number(r.project_id) !== Number(projectId)) continue;
    if (!['scheduled', 'published'].includes(r.status)) continue;
    const when = r.published_at || r.scheduled_at;
    if (when && new Date(when).toISOString().slice(0, 10) === today) todayCounts[r.channel] = (todayCounts[r.channel] || 0) + 1;
  }
  // The project the draft is for, so the gate checks licence claims against what THIS project may state (BUG-006 /
  // r12: 900100 is the realty licence, never Acme Roofing's). Only a project of this workspace is loaded; the
  // gate is project-aware on every path that uses this context, scheduled publish included (PR #120 residual).
  const project = Number(projectId) ? await projectFor(projectId, workspaceId) : null;
  return project ? { siblings, todayCounts, project } : { siblings, todayCounts };
}

// ---- r12-seo ----
export async function projectFor(projectId, workspaceId) {
  return one('SELECT id, workspace_id, name, domain, settings, location_code, location_name FROM projects WHERE id = ? AND workspace_id = ? LIMIT 1', [Number(projectId), workspaceId]);
}
