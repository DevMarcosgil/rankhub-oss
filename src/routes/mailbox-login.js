// Mailbox sign-in routes (D-A2-020, Batch R2): GET /mailbox/login/<provider>?project=N starts the one-click
// Gmail / Outlook flow for a signed-in user on their own project; the callback exchanges the code and saves the
// mailbox (tokens sealed on the row). State rides in a signed session token (10 minutes), like the social login.
import { currentUser, signSession, readSession } from '../auth.js';
import { one } from '../db.js';
import { config } from '../config.js';
import * as mo from '../crm/mailbox-oauth.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export default async function mailboxLoginRoutes(app) {
  const guard = async (req, reply) => {
    if (!config.crm?.mailboxOauth || !config.crm?.personalInbox) { reply.code(404).send({ error: 'not_found' }); return null; }
    const auth = await currentUser(req).catch(() => null);
    if (!auth?.user) { reply.code(401).send({ error: 'Sign in first' }); return null; }
    return { id: auth.user.id, workspace_id: auth.workspace.id };
  };
  app.get('/mailbox/login/:provider', async (req, reply) => {
    const user = await guard(req, reply); if (!user) return reply;
    const provider = String(req.params.provider);
    if (!mo.MAILBOX_PROVIDERS[provider]) { reply.code(404); return { error: 'Unknown provider' }; }
    const project = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [Number(req.query.project) || 0, user.workspace_id]);
    if (!project) { reply.code(404); return { error: 'Project not found' }; }
    const state = signSession({ p: provider, w: user.workspace_id, pr: Number(project.id), u: user.id, exp: Date.now() + 10 * 60000 });
    try { return reply.redirect(mo.mailboxDialogUrl(provider, state)); } catch (e) { reply.code(e.statusCode || 400); return { error: e.message }; }
  });
  app.get('/mailbox/login/:provider/callback', async (req, reply) => {
    const user = await guard(req, reply); if (!user) return reply;
    const provider = String(req.params.provider);
    const st = readSession(String(req.query.state || ''));
    if (!st || st.p !== provider || Number(st.u) !== Number(user.id) || Number(st.exp) < Date.now()) { reply.code(400); return { error: 'This sign-in link has expired. Start again from Conversations.' }; }
    const scope = { workspaceId: Number(st.w), projectId: Number(st.pr), userId: user.id };
    try {
      const r = await mo.completeMailboxLogin(scope, provider, String(req.query.code || ''));
      return reply.type('text/html').send(`<!doctype html><html lang="en"><body><h1>Mailbox connected</h1><p>${esc(r.address)} is connected. Mail to and from your contacts will appear in the inbox. <a href="/crm/conversations?project=${scope.projectId}&tab=settings">Back to Conversations settings</a></p></body></html>`);
    } catch (e) { reply.code(e.statusCode || 400); return { error: e.message }; }
  });
}
