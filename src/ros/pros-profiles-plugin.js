// Public business profile editor (ROS): /ros/settings/profile — the ROS twin of Classic
// /settings/profile (parity rule: same fields, same per-project public toggle, owner only).
// The public page itself is src/routes/pros-public.js over src/profiles.js (migration 813);
// this page only edits the row. No env flag: the gate is the profile's own public_enabled switch.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { one } from '../db.js';
import { getProjectProfile, saveProjectProfile } from '../profiles.js';
import { config } from '../config.js';

export function registerProsProfileRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/profile?project=' + req.packScope.projectId;

  async function page(req, reply) {
    const projectId = req.packScope.projectId;
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/settings/profile', backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    const project = await one('SELECT id, name, domain FROM projects WHERE id = ? AND workspace_id = ?', [projectId, req.packScope.workspaceId]);
    if (!project) return reply.code(404).send({ error: 'project_not_found' });
    const profile = await getProjectProfile(req.packScope.workspaceId, projectId);
    return reply.view('ros/page-settings-profile.ejs', {
      ...shell, projectId, project,
      profile: profile || { tagline: '', description: '', services: [], service_area: '', phone: '', public_enabled: false },
      publicUrl: `${config.appUrl}/pros/${String(project.domain || '').toLowerCase().replace(/^www\./, '')}/`,
      saved: req.query.saved === '1',
    });
  }

  app.get('/ros/settings/profile', { preHandler: owner }, page);

  app.post('/ros/settings/profile', { preHandler: owner }, async (req, reply) => {
    const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [req.packScope.projectId, req.packScope.workspaceId]);
    if (!project) return reply.code(404).send({ error: 'project_not_found' });
    await saveProjectProfile(req.packScope.workspaceId, project.id, req.body || {});
    return reply.redirect(base(req) + '&saved=1', 303);
  });
}
