// Operator page: create the App Review demo workspace once, on the server that can reach the production database.
// Owner of the internal workspace only (the same gate as the app push key). Web only: the generated passwords are shown
// once in the POST response and are never logged (the request log keeps method and path; no body, no response), never put
// in a URL, flash or redirect, and never stored except as hashes. Not exposed over MCP/run_tool on purpose.
import { q } from '../db.js';
import * as demo from '../demo-seed.js';

export default async function demoWorkspaceRoutes(app) {
  const guard = (req, reply) => {
    if (demo.canSeedDemo(req.auth)) return false;
    reply.code(404).send({ error: 'not_found' });
    return true;
  };
  const render = async (req, reply, extra = {}) => {
    const projects = await q('SELECT id, name, domain FROM projects WHERE workspace_id = ?', [req.auth.workspace.id]);
    reply.header('Cache-Control', 'no-store');
    return reply.page('settings/demo-workspace.ejs', { title: 'Demo workspace', auth: req.auth, projects, project: projects[0] || null, embed: false,
      name: demo.DEMO_NAME, email: demo.DEFAULT_DEMO_EMAIL, error: '', result: null, existing: await demo.demoWorkspace(), ...extra });
  };
  app.get('/account/demo-workspace', async (req, reply) => (guard(req, reply) ? reply : render(req, reply)));
  app.post('/account/demo-workspace', async (req, reply) => {
    if (guard(req, reply)) return reply;
    try {
      const r = await demo.runDemoSeed(req.auth, { email: req.body?.email, confirm: req.body?.confirm });
      if (r.exists) return render(req, reply);
      return render(req, reply, { result: r, existing: null });
    } catch (e) {
      if (!e.demoSeed) throw e;
      reply.code(e.statusCode);
      return render(req, reply, { error: e.message, email: String(req.body?.email || demo.DEFAULT_DEMO_EMAIL).slice(0, 190) });
    }
  });
}
