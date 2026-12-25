// Harness coverage (2026-12-19): the Weekly Owner Scorecard (/ros/grow/scorecard) was a
// session-only page — an agent could read every number it is composed of through Books and
// Field tools but could never read the scorecard itself. This route exposes the page's own
// service (src/ros/weekly-scorecard.js loadWeekly) read-only over /api/v1, owner keys only:
// the page's guard is directOwner (a session check); the API equivalent is the key's user
// being the workspace owner and not an act-as/support context. Writes (goals, corrections,
// follow-up actions) stay on the page — they are the owner's planning surface.
import { loadWeekly } from '../ros/weekly-scorecard.js';

export function scorecardRoutes(app, { ownProject, sendError }) {
  app.get('/api/v1/projects/:id/scorecard', async (req, reply) => {
    const { user, workspace } = req.auth;
    if (!user || user.role !== 'owner' || req.auth.acting || req.auth.support || req.auth.impersonator) {
      return sendError(reply, 403, 'owner_required', 'The owner scorecard is owner-only: use a key belonging to the workspace owner.');
    }
    const project = await ownProject(req, req.params.id);
    if (!project) return sendError(reply, 404, 'project_not_found', 'No such project in this workspace.');
    try {
      const data = await loadWeekly({ workspaceId: workspace.id, projectId: project.id });
      return { project: { id: project.id, name: project.name }, scorecard: data };
    } catch (e) {
      const status = Number.isInteger(e?.statusCode) && e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : 500;
      return sendError(reply, status, 'scorecard_failed', status === 500 ? 'The scorecard could not be read.' : e.message);
    }
  });
}
