import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { one } from '../db.js';
import { readUpload } from './media.js';
import { studioFor } from './studio.js';
import { brief, starters } from './brief.js';

const base = '/ros/grow/twin';
export function registerTwinStudio(app, routes, settingsOf) {
  async function privateOwner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'Only the owner can use this studio.' });
    if (String(req.packScope.projectId) !== req.query.project) return reply.code(404).send({ error: 'Choose a business first.' });
  }
  const read = { preHandler: privateOwner };
  const write = { preHandler: privateOwner, config: { permission: 'write' } };
  const redirect = (req, reply) => reply.redirect(base + '?project=' + req.packScope.projectId, 303);

  app.get('/ros/grow/twin', read, async (req, reply) => {
    const view = await studioFor(req.packScope).library(req.query);
    const projectId = req.packScope.projectId;
    const shell = buildRosNativeShellLocals(req, await settingsOf(projectId), {
      projectId, classicHref: '/seo/dashboard?project=' + projectId,
      backHref: '/ros/grow?project=' + projectId, backLabel: 'Grow',
    });
    return reply.view('ros/page-twin.ejs', { ...shell, projectId, view, starters, base });
  });
  app.get('/ros/grow/twin/brief', read, async (req, reply) => {
    const { workspaceId, projectId } = req.packScope;
    const project = await one('SELECT name FROM projects WHERE workspace_id=? AND id=?', [workspaceId, projectId]);
    if (!project) return reply.code(404).send({ error: 'Business not found.' });
    return reply.type('text/plain; charset=utf-8').header('Content-Disposition', 'attachment; filename="twin-brief.txt"')
      .send(brief(project.name, req.query.starter));
  });
  app.get('/ros/grow/twin/:id/:asset', read, (req, reply) => studioFor(req.packScope).asset(req, reply));
  app.post('/ros/grow/twin', write, async (req, reply) => {
    await studioFor(req.packScope).submit(req.body || {});
    return redirect(req, reply);
  });
  // Read bytes only after the session, project, role and CSRF header are verified.
  app.post('/ros/grow/twin/upload', { preHandler: privateOwner, config: { permission: 'write', rawMultipart: true } },
    async (req, reply) => {
      await studioFor(req.packScope).upload(await readUpload(req));
      return redirect(req, reply);
    });
  routes.push('GET ' + base, 'GET ' + base + '/brief', 'GET ' + base + '/:id/:asset', 'POST ' + base, 'POST ' + base + '/upload');
}
