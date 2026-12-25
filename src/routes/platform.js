import { config } from '../config.js';
import { platformView, changeAppAccess, OVERRIDE_HOURS } from '../launch/platform-access.js';
import { wantsJson } from '../security.js';

const route = '/account/platform';
const admin = { config: { permission: 'admin' } };

function secure(run) {
  return async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
    try { return await run(req, reply); }
    catch (e) {
      if (!e.crm) throw e;
      return reply.code(e.statusCode).send(wantsJson(req) ? { error: e.message } : e.message);
    }
  };
}

// Existing Pack D route. A session with an explicit platform role is mandatory even for a read.
export const platformLookup = secure(async (req, reply) => {
  const result = await platformView(req.auth, { workspaceId: req.query.workspace_id, before: req.query.before });
  return reply.send(result);
});

export function mountPlatform(app) {
  if (!config.platformAdminUserIds.length) return;
  const render = async (req, reply, options) => {
    const model = await platformView(req.auth, options);
    return reply.page('account/platform.ejs', {
      title: 'Platform support', auth: req.auth, projects: [], project: null, embed: false,
      model, durations: OVERRIDE_HOURS,
    });
  };
  app.get(route, admin, secure((req, reply) => render(req, reply, {
    workspaceId: req.query.workspace_id, before: req.query.before,
  })));
  app.post('/account/platform/search', admin, secure((req, reply) => render(req, reply, { search: req.body?.search ?? '' })));
  app.post('/account/platform/access', admin, secure(async (req, reply) => {
    const id = await changeAppAccess(req.auth, req.body || {});
    return reply.redirect(route + '?workspace_id=' + id + '#app-' + req.body.app, 303);
  }));
}
