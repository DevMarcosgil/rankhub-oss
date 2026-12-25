// JobNimbus parity batch 6 (migration 109) routes outside the tool pages:
//   GET  /status            public status page (JN-269); ?format=json or Accept: application/json gives the facts
//   GET  /settings/features  -> /field/settings?tab=features   (JN-262, JN-263)
//   GET  /whats-new         -> /field/whats-new                 (JN-270)
//   GET  /help/mobile       -> /field/mobile                    (JN-220)
//   POST /account/workspace  switch to another workspace the user is a member of (JN-271). CSRF + Origin are
//                            checked by installSecurity for every POST; API keys never reach /account/*.
import { statusData, statusVm } from '../field/status.js';
import { switchWorkspace } from '../field/settings.js';
import { setSessionCookie } from '../auth.js';
import { wantsJson } from '../security.js';

export default async function jn109Routes(app) {
  app.get('/status', async (req, reply) => {
    const data = await statusData();
    reply.code(data.db ? 200 : 503);
    if (wantsJson(req)) return data;
    const vm = statusVm(data);
    // The tool page partials expect a tool and toolkit; this is the public copy of the field/status tool.
    return reply.view('tools/field-status.ejs', { title: 'Status', vm, tool: { title: 'Status', slug: 'status' }, toolkit: { key: 'field', title: 'Jobs' }, project: null, query: {}, auth: null, publicPage: true }, { layout: 'layout-public.ejs' });
  });

  for (const [from, to] of [['/settings/features', '/field/settings?tab=features'], ['/whats-new', '/field/whats-new'], ['/help/mobile', '/field/mobile']]) {
    app.get(from, async (req, reply) => reply.redirect(to));
  }

  app.post('/account/workspace', async (req, reply) => {
    if (!req.auth || req.auth.kind !== 'session') return reply.code(401).send({ error: 'authentication_required' });
    try {
      const user = await switchWorkspace(req.auth.user.id, req.body?.workspace_id);
      setSessionCookie(reply, user, { mfa: !!req.auth.mfa }); // BQ-06: the switch keeps this session's second factor
      reply.clearCookie('rh_project', { path: '/' });
      return wantsJson(req) ? { workspace_id: user.workspace_id, role: user.role } : reply.redirect('/overview', 303);
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send({ error: e.message });
    }
  });
}
