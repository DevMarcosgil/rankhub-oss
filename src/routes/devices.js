// iPhone app routes (migration 262, src/devices.js). Browser session for /account/*, Bearer rhd_ for /api/v1/devices/*.
import { q, one } from '../db.js';
import * as devices from '../devices.js';
import { wantsJson, safeRedirect, consumeRateLimit } from '../security.js';
import { setSessionCookie, clearSessionCookie } from '../auth.js';
import { config } from '../config.js';
import * as del from '../account-delete.js';
import { NATIVE_HOME, isNative } from '../native.js';
import * as apnsCfg from '../integrations/apns-config.js';
import * as push from '../crm/push.js';

export default async function deviceRoutes(app) {
  const projectsOf = (req) => q('SELECT id, name, domain FROM projects WHERE workspace_id = ?', [req.auth.workspace.id]);
  app.get('/account/devices', async (req, reply) => {
    const projects = await projectsOf(req);
    return reply.page('settings/devices.ejs', { title: 'Devices', auth: req.auth, projects, project: projects[0] || null, embed: false,
      tokens: await devices.listDeviceTokens(req.auth.user.id), message: String(req.query.message || '').slice(0, 200),
      apns: apnsCfg.canManageApns(req.auth) ? ((await apnsCfg.apnsStatus()) || { teamId: '', keyId: '', bundleId: apnsCfg.DEFAULT_BUNDLE, hasKey: false }) : null });
  });
  app.post('/account/devices/issue', async (req, reply) => {
    if (req.auth?.kind !== 'session' || req.auth?.internal || req.auth?.impersonator || req.auth?.support) {
      return reply.code(403).send({ error: 'browser_session_required' });
    }
    const r = await devices.issueDeviceToken({ user: req.auth.user, workspaceId: req.auth.workspace.id, deviceName: req.body?.device_name, mfa: !!req.auth.mfa });
    return { id: r.id, token: r.token, expires_days: devices.DEVICE_DAYS };
  });
  app.post('/account/devices/:id/revoke', async (req, reply) => {
    const n = await devices.revokeDeviceToken(req.auth.user.id, req.params.id);
    return wantsJson(req) ? { revoked: n } : reply.redirect(`/account/devices?message=${n ? 'Device%20signed%20out.' : 'Nothing%20to%20sign%20out.'}`, 303);
  });
  app.post('/account/devices/apns', async (req, reply) => {
    if (req.auth?.internal || req.auth?.impersonator || req.auth?.support) return reply.code(403).send({ error: 'forbidden' });
    try { await apnsCfg.saveApnsConfig(req.auth, req.body || {}); }
    catch (e) { if (!e.apns) throw e; return wantsJson(req) ? reply.code(e.statusCode).send({ error: e.message }) : reply.redirect(`/account/devices?message=${encodeURIComponent(e.message)}#apns`, 303); }
    return wantsJson(req) ? { saved: true } : reply.redirect('/account/devices?message=App%20push%20key%20saved.#apns', 303);
  });
  app.get('/.well-known/apple-app-site-association', async (req, reply) => {
    const t = await apnsCfg.getTeamInfo();
    if (!t) return reply.code(404).send({ error: 'not_configured' });
    return reply.header('Content-Type', 'application/json').header('Cache-Control', 'public, max-age=3600').send(JSON.stringify(apnsCfg.aasaBody(t)));
  });
  const delGuard = (fn) => async (req, reply) => {
    try { return await fn(req, reply); }
    catch (e) { if (!e.deletion) throw e; reply.code(e.statusCode); return renderDelete(req, reply, e.message); }
  };
  async function renderDelete(req, reply, error = '') {
    const projects = await projectsOf(req);
    return reply.page('settings/delete-account.ejs', { title: 'Delete account', auth: req.auth, projects, project: projects[0] || null, embed: false, state: await del.deletionState(req.auth), error, message: String(req.query?.message || '').slice(0, 200) });
  }
  app.get('/account/delete', async (req, reply) => renderDelete(req, reply));
  app.post('/account/delete/workspace', delGuard(async (req, reply) => { await del.requestWorkspaceDeletion(req.auth, req.body || {}); return reply.redirect('/account/delete?message=Deletion%20scheduled.', 303); }));
  app.post('/account/delete/cancel', delGuard(async (req, reply) => { await del.cancelWorkspaceDeletion(req.auth); return reply.redirect('/account/delete?message=Deletion%20cancelled.', 303); }));
  app.post('/account/delete/login', delGuard(async (req, reply) => { await del.deleteOwnLogin(req.auth, req.body || {}); clearSessionCookie(reply); return reply.redirect('/login?deleted=1', 303); }));
  const me = (req) => ({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id });
  const pushGuard = (fn) => async (req, reply) => {
    try { return await fn(req, reply); } catch (e) { if (e.push) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
  };
  app.post('/api/v1/devices/push', pushGuard(async (req) => push.registerAppDevice(me(req), req.body || {}, { deviceTokenId: req.auth.kind === 'device' ? req.auth.deviceTokenId : null })));
  app.post('/api/v1/devices/push/remove', pushGuard(async (req) => push.removeAppDevice(me(req), { token: req.body?.token })));
  app.post('/api/v1/devices/session', async (req, reply) => {
    if (req.auth?.kind !== 'device') return reply.code(403).send({ error: 'device_token_required' });
    const raw = await devices.issueHandoff({ id: req.auth.deviceTokenId, workspace_id: req.auth.workspace.id, mfa: req.auth.mfa }, req.auth.user);
    const next = safeRedirect(String(req.body?.next || ''), NATIVE_HOME);
    return { url: `/devices/open/${raw}?next=${encodeURIComponent(next)}` };
  });
  app.get('/devices/open/:token', async (req, reply) => {
    if (!await consumeRateLimit(`device-open:${req.ip}`, { limit: 30, seconds: 900 })) {
      return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    }
    if (!isNative(req)) return reply.redirect('/login?expired=1'); // Ruling R14: never consumed outside the app (login CSRF)
    const hit = await devices.consumeHandoff(req.params.token);
    if (!hit) return reply.redirect('/login?expired=1');
    await q('UPDATE users SET last_login_at = NOW() WHERE id = ? AND workspace_id = ?', [hit.user.id, hit.user.workspace_id]);
    setSessionCookie(reply, hit.user, { mfa: hit.mfa });
    const curProj = Number(req.cookies?.rh_project) || 0;
    if (curProj > 0) {
      const owns = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [curProj, hit.user.workspace_id]);
      if (!owns) {
        const first = await one('SELECT id FROM projects WHERE workspace_id = ? ORDER BY id LIMIT 1', [hit.user.workspace_id]);
        const secure = config.env === 'production' && config.appUrl.startsWith('https:');
        if (first) reply.setCookie('rh_project', String(first.id), { path: '/', sameSite: 'lax', secure, maxAge: 86400 * 30 });
        else reply.setCookie('rh_project', '', { path: '/', sameSite: 'lax', secure, maxAge: 0 });
      }
    }
    return reply.redirect(safeRedirect(String(req.query.next || ''), NATIVE_HOME));
  });
}
