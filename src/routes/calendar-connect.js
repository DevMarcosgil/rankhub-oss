// Connect an Outlook / Office 365 calendar (GHL parity wave 2, lane 18; GHL-060): sign in with Microsoft, then the person's
// busy time is read and bookings are written to their calendar (src/crm/calendar-connections.js). Needs the owner's Microsoft
// app keys (MS_CLIENT_ID, MS_CLIENT_SECRET); without them /connect/microsoft says so and nothing leaves the server.
import { config } from '../config.js';
import { one } from '../db.js';
import { currentUser } from '../auth.js';
import { outlookConnectUrl, readOutlookState, connectOutlook } from '../crm/calendar-connections.js';

const redirectUri = () => `${config.appUrl}/connect/microsoft/callback`;

export default async function calendarConnectRoutes(app) {
  async function auth(req, reply) {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    return req.auth;
  }
  const setup = (projectId) => `/crm/calendar-setup?project=${projectId}&tab=connections`;

  app.get('/connect/microsoft', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const project = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [Number(req.query.project) || 0, a.workspace.id]);
    if (!project) return reply.code(400).send('Choose a project first. Calendar connections belong to a project.');
    try { return reply.redirect(outlookConnectUrl({ workspaceId: a.workspace.id, projectId: project.id, userId: a.user.id }, redirectUri())); }
    catch (e) { if (!e.crm) throw e; return reply.redirect(`${setup(project.id)}&error=${encodeURIComponent(e.message)}`); }
  });

  app.get('/connect/microsoft/callback', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    let st;
    try { st = readOutlookState(req.query.state); } catch (e) { if (!e.crm) throw e; return reply.code(400).send(e.message); }
    if (st.workspaceId !== a.workspace.id || st.userId !== a.user.id) return reply.code(400).send('This sign-in does not match your account. Start again from Calendar setup.');
    const project = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [st.projectId, a.workspace.id]);
    if (!project) return reply.code(400).send('That project is not in this workspace.');
    if (req.query.error) return reply.redirect(`${setup(project.id)}&error=${encodeURIComponent('Microsoft sign-in was cancelled.')}`);
    try {
      await connectOutlook({ workspaceId: a.workspace.id, projectId: project.id, userId: a.user.id }, { code: String(req.query.code || ''), redirectUri: redirectUri() });
      return reply.redirect(`${setup(project.id)}&saved=connect-outlook`);
    } catch (e) {
      if (!e.crm) { app.log.error({ err: e }, 'microsoft calendar connect failed'); return reply.redirect(`${setup(project.id)}&error=${encodeURIComponent('Outlook could not be connected.')}`); }
      return reply.redirect(`${setup(project.id)}&error=${encodeURIComponent(e.message)}`);
    }
  });
}
