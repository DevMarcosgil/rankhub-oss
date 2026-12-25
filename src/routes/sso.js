// W1.7 (D-A1-125, D-A1-126): sign in with Google and single sign-on (OpenID Connect). Logic and every refusal: src/sso.js.
//   GET /sso/google         start Sign in with Google (404 while SSO_GOOGLE_ENABLED is off)
//   GET /sso/start?email=   start single sign-on for the provider that owns the email's domain (404 while SSO_OIDC_ENABLED is off)
//   GET /sso/callback       the provider's redirect: checks the sign-in, then opens the session (or the two-factor step)
//   GET/POST /settings/sso  the owner's provider (Settings > Single sign-on); JSON with ?format=json, never shows the secret
import { config } from '../config.js';
import { wantsJson, safeRedirect } from '../security.js';
import { setSessionCookie, setPendingTwoFactor } from '../auth.js';
import * as sso from '../sso.js';

const ADMIN = { config: { permission: 'admin' } };

export default async function ssoRoutes(app) {
  const login = (reply, code, error, extra = {}) => { reply.code(code); return reply.view('public/login.ejs', { title: 'Sign in', error, next: '', ...extra }, { layout: 'layout-public.ejs' }); };
  const start = async (req, reply, kind) => {
    try {
      const out = await sso.begin({ kind, email: req.query.email, next: safeRedirect(req.query.next, '') });
      sso.setStateCookie(reply, out.cookie);
      return reply.redirect(out.url);
    } catch (e) {
      if (!e.sso) throw e;
      return login(reply, e.statusCode === 404 ? 404 : e.statusCode >= 500 ? 502 : 400, e.message, { sso: await sso.loginOptions() });
    }
  };
  app.get('/sso/google', async (req, reply) => start(req, reply, 'google'));
  app.get('/sso/start', async (req, reply) => start(req, reply, 'oidc'));

  app.get('/sso/callback', async (req, reply) => {
    const cookie = sso.readStateCookie(req);
    sso.clearStateCookie(reply);
    try {
      const done = await sso.complete({ query: req.query || {}, cookie });
      if (done.user.totp_enabled_at && !done.mfa) { // the provider did not ask for a second factor: keep RankHub's own
        setPendingTwoFactor(reply, done.user, done.next);
        return login(reply, 200, null, { twoFactor: true });
      }
      setSessionCookie(reply, done.user, { mfa: done.mfa });
      return reply.redirect(safeRedirect(done.next));
    } catch (e) {
      if (!e.sso) throw e;
      if (e.statusCode >= 500) req.log.error({ err: e }, 'sso sign-in failed');
      return login(reply, e.statusCode, e.message, { sso: await sso.loginOptions() });
    }
  });

  // ---------------------------------------------------------------- Settings > Single sign-on (owner)
  const view = async (req) => ({
    provider: await sso.readProvider(req.auth.workspace.id), redirectUri: sso.redirectUri(), serverOn: sso.oidcAvailable(), googleOn: sso.googleAvailable(),
  });
  app.get('/settings/sso', ADMIN, async (req, reply) => {
    const data = await view(req);
    if (wantsJson(req) || req.query?.format === 'json') return data;
    return reply.page('settings/sso.ejs', { title: 'Single sign-on', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'sso', title: 'Single sign-on' }, ...data, message: String(req.query.message || ''), error: String(req.query.error || '') });
  });
  const run = (fn) => async (req, reply) => {
    const json = wantsJson(req) || req.query?.format === 'json';
    try {
      const out = await fn(req);
      return json ? out : reply.redirect(`/settings/sso?${new URLSearchParams({ message: out.removed ? 'Single sign-on removed.' : 'Saved.' })}`, 303);
    } catch (e) {
      if (!e.sso) throw e;
      return json ? reply.code(e.statusCode).send({ error: e.message }) : reply.redirect(`/settings/sso?${new URLSearchParams({ error: e.message })}`, 303);
    }
  };
  app.post('/settings/sso', ADMIN, run(async (req) => ({ provider: await sso.saveProvider(req.auth, req.body || {}) })));
  app.post('/settings/sso/remove', ADMIN, run(async (req) => sso.removeProvider(req.auth)));
}
