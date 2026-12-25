// Social login routes (GHL-264/265/267, Batch S): GET /social/login/<provider>?project=N starts the flow for a
// signed-in user on their own project; the callback exchanges the code and either saves the connection or shows
// the pick page (Facebook Pages / LinkedIn authors). State and the pick stash ride in signed session tokens
// (10 minutes); tokens from the networks are saved sealed and never rendered.
import { currentUser, signSession, readSession } from '../auth.js';
import { one } from '../db.js';
import { config } from '../config.js';
import * as login from '../social/login.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export default async function socialLoginRoutes(app) {
  const guard = async (req, reply) => {
    if (!config.crm?.socialLogin) { reply.code(404).send({ error: 'not_found' }); return null; }
    const auth = await currentUser(req).catch(() => null);
    if (!auth?.user) { reply.code(401).send({ error: 'Sign in first' }); return null; }
    return { id: auth.user.id, workspace_id: auth.workspace.id };
  };
  app.get('/social/login/:provider', async (req, reply) => {
    const user = await guard(req, reply); if (!user) return reply;
    const provider = String(req.params.provider);
    if (!login.PROVIDERS[provider]) { reply.code(404); return { error: 'Unknown network' }; }
    const project = await one('SELECT id FROM projects WHERE id=? AND workspace_id=?', [Number(req.query.project) || 0, user.workspace_id]);
    if (!project) { reply.code(404); return { error: 'Project not found' }; }
    const state = signSession({ p: provider, w: user.workspace_id, pr: Number(project.id), u: user.id, exp: Date.now() + 10 * 60000 });
    try { return reply.redirect(login.dialogUrl(provider, state)); } catch (e) { reply.code(e.statusCode || 400); return { error: e.message }; }
  });
  app.get('/social/login/:provider/callback', async (req, reply) => {
    const user = await guard(req, reply); if (!user) return reply;
    const provider = String(req.params.provider);
    const st = readSession(String(req.query.state || ''));
    if (!st || st.p !== provider || Number(st.u) !== Number(user.id) || Number(st.exp) < Date.now()) { reply.code(400); return { error: 'This login link has expired. Start again from the planner.' }; }
    const scope = { workspaceId: Number(st.w), projectId: Number(st.pr), userId: user.id };
    try {
      const r = await login.completeLogin(scope, provider, String(req.query.code || ''));
      if (r.done) return reply.type('text/html').send(`<!doctype html><html lang="en"><body><h1>Connected</h1><p>${esc(r.done.page || r.done.author || provider)} is connected for this project. <a href="/social/planner?project=${scope.projectId}&tab=accounts">Back to the planner</a></p></body></html>`);
      const stash = signSession({ stash: r.pick.stash, p: provider, w: scope.workspaceId, pr: scope.projectId, u: user.id, exp: Date.now() + 10 * 60000 });
      const options = r.pick.pages.map((p) => `<label style="display:block;margin:6px 0"><input type="radio" name="pick" value="${esc(p.id)}" required> ${esc(p.name)}${p.igName ? ` (Instagram @${esc(p.igName)})` : ''}</label>`).join('');
      return reply.type('text/html').send(`<!doctype html><html lang="en"><body><h1>Choose what to connect</h1><form method="post" action="/social/login/${esc(provider)}/pick"><input type="hidden" name="stash" value="${esc(stash)}">${options}<button>Connect</button></form></body></html>`);
    } catch (e) { reply.code(e.statusCode || 400); return { error: e.message }; }
  });
  app.post('/social/login/:provider/pick', async (req, reply) => {
    const user = await guard(req, reply); if (!user) return reply;
    const provider = String(req.params.provider);
    const st = readSession(String(req.body?.stash || ''));
    if (!st || st.p !== provider || Number(st.u) !== Number(user.id) || Number(st.exp) < Date.now()) { reply.code(400); return { error: 'This choice has expired. Start again from the planner.' }; }
    const scope = { workspaceId: Number(st.w), projectId: Number(st.pr), userId: user.id };
    try {
      const r = await login.completePick(scope, provider, st.stash || {}, String(req.body?.pick || ''));
      return reply.type('text/html').send(`<!doctype html><html lang="en"><body><h1>Connected</h1><p>${esc(r.page || r.author || provider)} is connected for this project. <a href="/social/planner?project=${scope.projectId}&tab=accounts">Back to the planner</a></p></body></html>`);
    } catch (e) { reply.code(e.statusCode || 400); return { error: e.message }; }
  });
}
