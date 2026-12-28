// OAuth 2.0 provider routes + the developer / marketplace pages (GHL parity wave 2, lane 15; migration 306).
//
//   GET  /oauth/authorize                 consent screen (signed-in owner/admin, browser session only)
//   POST /oauth/authorize                 approve / deny (CSRF-protected form; every parameter is re-validated from scratch)
//   POST /oauth/token                     the app's server swaps a code or refresh token (client id + secret, no cookies, no CSRF)
//   POST /oauth/revoke                    RFC 7009
//   GET  /.well-known/oauth-authorization-server
//   GET  /marketplace                     apps this workspace can see
//   GET/POST /settings/developer...       register apps, rotate secrets, review queue (internal workspace owner), connected apps
import { wantsJson, consumeRateLimit } from '../security.js';
import { config } from '../config.js';
import * as oauth from '../oauth/provider.js';
import { AgencyError } from '../agency/util.js';

const ADMIN = { config: { permission: 'admin' } };
const noStore = (reply) => reply.header('Cache-Control', 'no-store').header('Pragma', 'no-cache');

export default async function oauthRoutes(app) {
  const isPerson = (req) => req.auth?.kind === 'session' && ['owner', 'admin'].includes(req.auth.user?.role);
  const errorPage = (reply, text, status = 400) => reply.code(status).view('oauth/error.ejs', { title: 'Cannot connect', text }, { layout: 'layout-public.ejs' });

  app.get('/.well-known/oauth-authorization-server', async (req, reply) => reply.header('Cache-Control', 'public, max-age=3600').send(oauth.metadata(config.appUrl)));
  // G-02 (MCP spec 2025-11-25): Protected Resource Metadata (RFC 9728) for the /mcp resource
  // server — the generic document and the path-specific one MCP clients construct from the
  // resource URL — plus the OIDC discovery view of the same authorization server.
  const prm = async (req, reply) => reply.header('Cache-Control', 'public, max-age=3600').send(oauth.protectedResourceMetadata(config.appUrl));
  app.get('/.well-known/oauth-protected-resource', prm);
  app.get('/.well-known/oauth-protected-resource/mcp', prm);
  app.get('/.well-known/openid-configuration', async (req, reply) => reply.header('Cache-Control', 'public, max-age=3600').send(oauth.openIdConfiguration(config.appUrl)));

  // G-02: Dynamic Client Registration (RFC 7591). A remote MCP client registers itself; the
  // response is the whole credential story (a secret is shown here once, never again, and a
  // public client gets none). Errors use the RFC 7591 error codes.
  app.post('/oauth/register', async (req, reply) => {
    noStore(reply);
    const ip = await consumeRateLimit(`oauth:register:${req.ip}`, { limit: 30, seconds: 60 });
    if (!ip) return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited', error_description: 'Slow down.' });
    try {
      const r = await oauth.registerClient(req.body || {});
      return reply.code(201).send(r);
    } catch (e) {
      if (!(e instanceof AgencyError)) throw e;
      return reply.code(e.status || 400).send({ error: e.code || 'invalid_client_metadata', error_description: e.message });
    }
  });

  // ------------------------------------------------------------------ authorize
  app.get('/oauth/authorize', async (req, reply) => {
    noStore(reply);
    if (!isPerson(req)) return errorPage(reply, 'Sign in to RankHub as an owner or admin of the workspace you want to connect, then try again.', 403);
    let v;
    try { v = await oauth.validateAuthorize(req.query || {}, req.auth.workspace); }
    catch (e) {
      if (!e.oauth) throw e;
      if (e.redirect) return reply.redirect(oauth.redirectWith(e.redirectUri, { error: e.code, error_description: e.message, ...(e.state ? { state: e.state } : {}) }), 303);
      return errorPage(reply, e.message);
    }
    return reply.page('oauth/consent.ejs', { title: `Connect ${v.app.name}`, auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'developer', title: 'Developer apps' }, v, params: { client_id: v.app.client_id, redirect_uri: v.redirectUri, state: v.state, scope: v.scopes.join(' '), code_challenge: v.codeChallenge, code_challenge_method: 'S256', response_type: 'code', ...(v.audience ? { resource: v.audience } : {}) } });
  });

  app.post('/oauth/authorize', async (req, reply) => {
    noStore(reply);
    if (!isPerson(req)) return errorPage(reply, 'Sign in as an owner or admin first.', 403);
    let v;
    try { v = await oauth.validateAuthorize(req.body || {}, req.auth.workspace); }
    catch (e) {
      if (!e.oauth) throw e;
      if (e.redirect) return reply.redirect(oauth.redirectWith(e.redirectUri, { error: e.code, error_description: e.message, ...(e.state ? { state: e.state } : {}) }), 303);
      return errorPage(reply, e.message);
    }
    if (String(req.body?.decision) !== 'allow') return reply.redirect(oauth.deny(v), 303);
    try { return reply.redirect(await oauth.approve(v, req.auth), 303); }
    catch (e) { if (!e.oauth) throw e; return reply.redirect(oauth.redirectWith(v.redirectUri, { error: e.code, ...(v.state ? { state: v.state } : {}) }), 303); }
  });

  // ------------------------------------------------------------------ token, revoke
  const clientGate = async (req, reply) => {
    noStore(reply);
    const ip = await consumeRateLimit(`oauth:ip:${req.ip}`, { limit: 120, seconds: 60 });
    const { clientId, secret } = oauth.clientCredentials(req);
    const per = await consumeRateLimit(`oauth:client:${clientId.slice(0, 40)}`, { limit: 300, seconds: 60 });
    if (!ip || !per) { reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited', error_description: 'Slow down.' }); return null; }
    const client = await oauth.authenticateClient(clientId, secret);
    if (!client) { reply.code(401).header('WWW-Authenticate', 'Basic realm="oauth"').send({ error: 'invalid_client', error_description: 'Client authentication failed.' }); return null; }
    return client;
  };
  app.post('/oauth/token', async (req, reply) => {
    const client = await clientGate(req, reply);
    if (!client) return reply;
    if (client.status !== 'active') return reply.code(400).send({ error: 'invalid_client', error_description: 'This app is not active.' });
    const r = await oauth.exchange(client, req.body || {});
    return reply.code(r.status).send(r.body);
  });
  app.post('/oauth/revoke', async (req, reply) => {
    const client = await clientGate(req, reply);
    if (!client) return reply;
    await oauth.revokeToken(client, req.body?.token);
    return reply.code(200).send({});
  });

  // ------------------------------------------------------------------ marketplace + developer pages
  const flash = (req) => ({ message: String(req.query.message || ''), error: String(req.query.error || '') });
  const bad = (req, reply, e, to = '/settings/developer') => {
    if (!(e instanceof AgencyError)) throw e;
    return wantsJson(req) ? reply.code(e.status).send({ error: e.code, message: e.message }) : reply.redirect(`${to}?${new URLSearchParams({ error: e.message })}`, 303);
  };
  async function developerPage(req, reply, extra = {}) {
    const ws = req.auth.workspace;
    const internalOwner = ws.plan === 'internal' && req.auth.user.role === 'owner';
    const data = { title: 'Developer apps', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'developer', title: 'Developer apps' }, ...flash(req), shown: extra, registeredApps: await oauth.listApps(ws.id), installs: await oauth.listInstalls(ws.id), pending: internalOwner ? await oauth.pendingReviews() : [], internalOwner, scopes: oauth.APP_SCOPES, appUrl: config.appUrl, caps: { apps: oauth.MAX_APPS_PER_WORKSPACE, privateInstalls: oauth.PRIVATE_INSTALL_CAP }, accessTtl: oauth.ACCESS_TTL_S, refreshDays: oauth.REFRESH_TTL_DAYS };
    if (wantsJson(req)) { const { auth, registeredApps: apps, ...rest } = data; return reply.send({ ...rest, apps }); }
    return reply.page('settings/developer.ejs', data);
  }
  const owner = (req) => { if (req.auth.kind !== 'session') throw new AgencyError(403, 'A signed-in browser session is required.', 'session_required'); };

  app.get('/settings/developer', ADMIN, async (req, reply) => developerPage(req, reply));
  app.post('/settings/developer/apps', ADMIN, async (req, reply) => {
    try {
      owner(req);
      const r = await oauth.createApp(req.auth.workspace.id, req.auth.user.id, req.body || {});
      return wantsJson(req) ? r : developerPage(req, reply, { created: r });
    } catch (e) { return bad(req, reply, e); }
  });
  app.post('/settings/developer/apps/:id', ADMIN, async (req, reply) => {
    try { owner(req); const r = await oauth.updateApp(req.auth.workspace.id, req.params.id, req.body || {}); return wantsJson(req) ? r : reply.redirect(`/settings/developer?${new URLSearchParams({ message: `Saved. Status: ${r.status}.` })}`, 303); } catch (e) { return bad(req, reply, e); }
  });
  app.post('/settings/developer/apps/:id/secret', ADMIN, async (req, reply) => {
    try { owner(req); const r = await oauth.rotateSecret(req.auth.workspace.id, req.params.id); return wantsJson(req) ? r : developerPage(req, reply, { rotated: r, appId: Number(req.params.id) }); } catch (e) { return bad(req, reply, e); }
  });
  app.post('/settings/developer/apps/:id/submit', ADMIN, async (req, reply) => {
    try { owner(req); await oauth.submitForReview(req.auth.workspace.id, req.params.id); return wantsJson(req) ? { ok: true } : reply.redirect(`/settings/developer?${new URLSearchParams({ message: 'Sent for review.' })}`, 303); } catch (e) { return bad(req, reply, e); }
  });
  app.post('/settings/developer/apps/:id/suspend', ADMIN, async (req, reply) => {
    try { owner(req); await oauth.setSuspended(req.auth.workspace.id, req.params.id, String(req.body?.suspend) === '1'); return wantsJson(req) ? { ok: true } : reply.redirect('/settings/developer', 303); } catch (e) { return bad(req, reply, e); }
  });
  app.post('/settings/developer/apps/:id/delete', ADMIN, async (req, reply) => {
    try { owner(req); await oauth.deleteApp(req.auth.workspace.id, req.params.id); return wantsJson(req) ? { ok: true } : reply.redirect(`/settings/developer?${new URLSearchParams({ message: 'App deleted; its tokens stopped working.' })}`, 303); } catch (e) { return bad(req, reply, e); }
  });
  app.post('/settings/developer/review/:id', ADMIN, async (req, reply) => {
    try {
      owner(req);
      if (req.auth.workspace.plan !== 'internal' || req.auth.user.role !== 'owner') throw new AgencyError(403, 'Only the platform operator reviews public apps.', 'forbidden');
      await oauth.reviewApp(req.params.id, req.auth.user.id, String(req.body?.decision) === 'approve');
      return wantsJson(req) ? { ok: true } : reply.redirect('/settings/developer?message=Decision+recorded.', 303);
    } catch (e) { return bad(req, reply, e); }
  });
  app.post('/settings/developer/installs/:appId/revoke', ADMIN, async (req, reply) => {
    try { owner(req); await oauth.revokeInstall(req.auth.workspace.id, req.params.appId); return wantsJson(req) ? { ok: true } : reply.redirect(`/settings/developer?${new URLSearchParams({ message: 'App disconnected; its tokens stopped working.' })}`, 303); } catch (e) { return bad(req, reply, e); }
  });

  app.get('/marketplace', ADMIN, async (req, reply) => {
    const ws = await (await import('../db.js')).one('SELECT id, parent_workspace_id FROM workspaces WHERE id = ?', [req.auth.workspace.id]);
    const marketplaceApps = await oauth.marketplace(ws);
    if (wantsJson(req)) return { apps: marketplaceApps.map(({ client_id, ...a }) => a) };
    return reply.page('settings/marketplace.ejs', { title: 'App marketplace', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'developer', title: 'Developer apps' }, marketplaceApps, ...flash(req) });
  });
}
