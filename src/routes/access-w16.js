// W1.6 account control routes: log in as another user, ownership transfer, support access, one team across workspaces.
// Logic and every refusal live in src/access-w16.js; the request-time checks in src/acting-as.js. Browser sessions only: the
// functions refuse a key, device token, in-process call, act-as session or support visit (guardSession).
import { q } from '../db.js';
import { wantsJson } from '../security.js';
import { config } from '../config.js';
import { COOKIE, signSession, setSessionCookie } from '../auth.js';
import * as aw from '../access-w16.js';
import { ACTING_MINUTES } from '../acting-as.js';
import { platformOperator } from '../launch/platform-access.js';
import { mountPlatform } from './platform.js';
import { mountPlatformAdmin } from './platform-admin.js';
import { mountBusinessAdmin } from './business-admin.js';

const ADMIN = { config: { permission: 'admin' } };
const READ = { config: { permission: 'read' } };

export default async function accessW16Routes(app) {
  mountPlatform(app);
  mountPlatformAdmin(app);
  mountBusinessAdmin(app);
  const ask = (req) => wantsJson(req) || req.query?.format === 'json';
  const go = (reply, path, kind, text) => reply.redirect(`${path}?${new URLSearchParams({ [kind]: text })}`, 303);
  // Runs fn; a CRM-style error answers JSON with its status or goes back to `path` with the message.
  const run = (path, fn) => async (req, reply) => {
    try {
      const out = await fn(req, reply);
      if (reply.sent) return reply;
      return ask(req) ? (out ?? { ok: true }) : go(reply, path, 'message', out?.message || 'Done.');
    } catch (e) {
      if (!e.crm) throw e;
      return ask(req) ? reply.code(e.statusCode || 400).send({ error: e.message }) : go(reply, path, 'error', e.message);
    }
  };

  // ------------------------------------------------------------------ log in as another user
  app.post('/acting-as/start', ADMIN, run('/settings/members', async (req, reply) => {
    const r = await aw.startActing(req.auth, req.body?.user_id);
    const exp = Date.now() + ACTING_MINUTES * 60 * 1000;
    const token = signSession({ uid: r.target.id, wid: r.target.workspace_id, sv: Number(r.target.session_version || 0), imp: { sid: r.sid, aid: r.actor.id, asv: Number(r.actor.session_version || 0), amfa: req.auth.mfa ? 1 : 0 }, exp });
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.isProd(), maxAge: ACTING_MINUTES * 60 });
    reply.clearCookie('rh_csrf', { path: '/' });
    if (ask(req)) return { acting_as: r.target.email, minutes: r.minutes, session_id: r.sid };
    return reply.redirect('/overview', 303);
  }));
  app.post('/acting-as/stop', READ, async (req, reply) => {
    try {
      const actor = await aw.stopActing(req.auth);
      setSessionCookie(reply, actor, { mfa: !!req.auth.impersonator.mfa });
      return ask(req) ? { stopped: true } : reply.redirect('/settings/members', 303);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  // ------------------------------------------------------------------ Settings > Security
  app.get('/settings/security', async (req, reply) => {
    try {
      const me = await q('SELECT role FROM users WHERE id=? AND workspace_id=?', [req.auth.user.id, req.auth.workspace.id]);
      const isOwner = me[0]?.role === 'owner';
      aw.guardSession(req.auth, 'open the security settings');
      const [people, acting, grants, supportLogins] = await Promise.all([
        q("SELECT id, email, name, role, email_verified_at, deactivated_at, COALESCE(home_workspace_id, workspace_id) AS home FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY email LIMIT 500", [req.auth.workspace.id]),
        aw.listActing(req.auth), aw.listSupportGrants(req.auth), aw.supportLogins(req.auth),
      ]);
      const data = { title: 'Security', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'security', title: 'Security' }, isOwner, people, acting, grants, supportLogins, showPlatform: platformOperator(req.auth), supportOn: aw.supportEnabled(),
        levels: aw.SUPPORT_LEVELS, maxHours: aw.SUPPORT_MAX_HOURS, defaultHours: aw.SUPPORT_DEFAULT_HOURS, actingMinutes: ACTING_MINUTES, message: String(req.query.message || ''), error: String(req.query.error || '') };
      if (ask(req)) { const { auth, ...rest } = data; return reply.send({ ...rest, people: people.map((p) => ({ id: Number(p.id), email: p.email, role: p.role })) }); }
      return reply.page('settings/security.ejs', data);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });
  app.post('/settings/security/transfer-ownership', ADMIN, run('/settings/security', async (req, reply) => {
    const r = await aw.transferOwnership(req.auth, { new_owner_id: req.body?.new_owner_id, password: req.body?.password });
    return { ...r, message: 'Ownership moved. You are now an admin.' };
  }));
  app.post('/settings/security/support/grant', ADMIN, run('/settings/security', async (req) => ({ ...(await aw.grantSupport(req.auth, req.body || {})), message: 'Support access granted.' })));
  app.post('/settings/security/support/:id/revoke', ADMIN, run('/settings/security', async (req) => ({ ...(await aw.revokeSupport(req.auth, req.params.id)), message: 'Support access revoked.' })));

  // The support login's own page: the workspaces whose owner let it in right now.
  app.get('/account/support-access', READ, async (req, reply) => {
    try {
      const grants = await aw.myOpenGrants(req.auth);
      if (ask(req)) return { grants };
      return reply.page('account/support-access.ejs', { title: 'Support access', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'support-access', title: 'Support access' }, grants, message: String(req.query.message || ''), error: String(req.query.error || '') });
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });
  app.post('/account/support-access/enter', READ, async (req, reply) => {
    try {
      const user = await aw.enterSupport(req.auth, req.body?.workspace_id);
      setSessionCookie(reply, user, { mfa: !!req.auth.mfa });
      reply.clearCookie('rh_project', { path: '/' });
      return ask(req) ? { workspace_id: Number(user.workspace_id), level: user.role } : reply.redirect('/overview', 303);
    } catch (e) { if (!e.crm) throw e; return ask(req) ? reply.code(e.statusCode || 400).send({ error: e.message }) : go(reply, '/account/support-access', 'error', e.message); }
  });

  // ------------------------------------------------------------------ one team across the owner's workspaces
  app.get('/settings/team-access', ADMIN, async (req, reply) => {
    try {
      const t = await aw.teamAcrossWorkspaces(req.auth);
      if (ask(req)) return t;
      return reply.page('settings/team-access.ejs', { title: 'Team across workspaces', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'team-access', title: 'Team across workspaces' }, t, message: String(req.query.message || ''), error: String(req.query.error || '') });
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });
  app.post('/settings/team-access/:userId', ADMIN, run('/settings/team-access', async (req) => {
    // A browser form posts one field per workspace, access_<workspace id>; an API caller may send { grants: { <id>: role } }.
    let grants = req.body?.grants;
    if (!grants) { grants = {}; for (const [k, v] of Object.entries(req.body || {})) { const m = /^access_(\d+)$/.exec(k); if (m && v !== '__keep') grants[m[1]] = v === 'none' ? '' : v; } }
    return { ...(await aw.setTeamAccess(req.auth, req.params.userId, grants)), message: 'Access saved.' };
  }));
}
