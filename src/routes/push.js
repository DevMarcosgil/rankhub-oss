// Push notifications on /account (migration 127, src/crm/push.js). Browser session only: /account/* refuses API keys
// (src/security.js), every POST needs the CSRF token (header X-CSRF-Token or _csrf field), and each call acts on the
// signed-in user's own devices only. JSON in and out for the page script (public/push-client.js); the device "Remove"
// button is a plain form that redirects back to /account#push.
import * as push from '../crm/push.js';
import { wantsJson } from '../security.js';

export default async function pushRoutes(app) {
  const me = (req) => ({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id });
  const guard = (fn) => async (req, reply) => {
    try { return await fn(req, reply); }
    catch (e) { if (e.push) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
  };
  app.get('/account/push/key', guard(async (req) => ({ publicKey: await push.publicKey() })));
  app.get('/account/push/devices', guard(async (req) => ({ devices: await push.listDevices(me(req)), quiet: await push.isQuiet(me(req)) })));
  app.post('/account/push/subscribe', guard(async (req) => push.subscribe(me(req), req.body || {})));
  app.post('/account/push/unsubscribe', guard(async (req) => push.unsubscribe(me(req), { endpoint: req.body?.endpoint, id: req.body?.id })));
  app.post('/account/push/quiet', guard(async (req, reply) => {
    const r = await push.setQuiet(me(req), req.body?.quiet);
    return wantsJson(req) ? r : reply.redirect('/account#push', 303);
  }));
  app.post('/account/push/test', guard(async (req) => push.sendTest(me(req))));
  app.post('/account/push/app-devices/:id/remove', guard(async (req, reply) => {
    const r = await push.removeAppDevice(me(req), { id: req.params.id });
    return wantsJson(req) ? r : reply.redirect('/account#push', 303);
  }));
  app.post('/account/push/devices/:id/remove', guard(async (req, reply) => {
    const r = await push.unsubscribe(me(req), { id: req.params.id });
    return wantsJson(req) ? r : reply.redirect('/account#push', 303);
  }));
}
