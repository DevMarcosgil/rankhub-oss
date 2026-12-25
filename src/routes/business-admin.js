// Business Console routes (two-console admin layer, Phase 3 home + Phase 4
// lifecycle). Mounted from src/routes/access-w16.js beside the platform
// console. Pages render through reply.page, so the same surface arrives in
// the Classic shell and the ROS app shell (dual-shell parity by construction).
import { wantsJson } from '../security.js';
import {
  adminHome, adminAudit, personRecord, businessReset, businessForceChange,
  businessSuspend, businessRestore, businessOffboard, businessRestoreDeleted,
  businessRevokeKey, businessRevokeAllKeys,
} from '../business-admin.js';

const ADMIN = { config: { permission: 'admin' } };

export function mountBusinessAdmin(app) {
  const ask = (req) => wantsJson(req) || req.query?.format === 'json';
  const guard = (fn) => async (req, reply) => {
    try { return await fn(req, reply); }
    catch (e) {
      if (!e.crm) throw e;
      return ask(req) ? reply.code(e.statusCode || 400).send({ error: e.message }) : reply.code(e.statusCode || 400).send(e.message);
    }
  };
  const pageLocals = (req, title, slug) => ({
    title, auth: req.auth, projects: [], project: null, embed: false,
    page: { slug, title }, message: String(req.query.message || ''), error: String(req.query.error || ''),
  });
  const renderPerson = async (req, reply, extra = {}) => {
    const record = await personRecord(req.auth, req.params.id);
    return reply.page('settings/admin-person.ejs', {
      ...pageLocals(req, 'Person', 'admin-person'), ...record, ...extra,
    });
  };
  // HTML actions land back on the person page with a flash; JSON callers get
  // the result (the reset credential travels in the JSON body, shown once).
  const act = (fn, okMessage) => guard(async (req, reply) => {
    try {
      const out = await fn(req.auth, req.params.id, req.body || {});
      if (ask(req)) return reply.send(out);
      if (out && out.credential) return renderPerson(req, reply, { credential: out.credential, expires_at: out.expires_at, notice: okMessage });
      return reply.redirect(`/settings/admin/people/${req.params.id}?message=${encodeURIComponent(okMessage)}`);
    } catch (e) {
      if (!e.crm) throw e;
      if (ask(req)) return reply.code(e.statusCode || 400).send({ error: e.message });
      return renderPerson(req, reply, { error: e.message });
    }
  });

  app.get('/settings/admin', ADMIN, guard(async (req, reply) => {
    const home = await adminHome(req.auth);
    if (ask(req)) return reply.send(home);
    return reply.page('settings/admin.ejs', { ...pageLocals(req, 'Admin home', 'admin-home'), home });
  }));

  app.get('/settings/admin/audit', ADMIN, guard(async (req, reply) => {
    const out = await adminAudit(req.auth);
    if (ask(req)) return reply.send(out);
    return reply.page('settings/admin-audit.ejs', { ...pageLocals(req, 'Security activity', 'admin-audit'), events: out.events });
  }));

  app.get('/settings/admin/people/:id', ADMIN, guard(async (req, reply) => {
    const record = await personRecord(req.auth, req.params.id);
    if (ask(req)) return reply.send(record);
    return reply.page('settings/admin-person.ejs', { ...pageLocals(req, 'Person', 'admin-person'), ...record });
  }));

  app.post('/settings/admin/people/:id/reset', ADMIN, act(
    (auth, id, b) => businessReset(auth, id, { password: b.password, confirmEmail: b.confirm_email }),
    'Password reset. Hand the one-time password over personally — it is shown once and expires in about an hour.'));
  app.post('/settings/admin/people/:id/force-change', ADMIN, act(
    (auth, id, b) => businessForceChange(auth, id, { password: b.password }),
    'They must choose a new password at their next sign-in.'));
  app.post('/settings/admin/people/:id/suspend', ADMIN, act(
    (auth, id, b) => businessSuspend(auth, id, { password: b.password }), 'Suspended.'));
  app.post('/settings/admin/people/:id/restore', ADMIN, act(
    (auth, id, b) => businessRestore(auth, id, { password: b.password }), 'Restored.'));
  app.post('/settings/admin/people/:id/offboard', ADMIN, act(
    (auth, id, b) => businessOffboard(auth, id, { password: b.password, confirmEmail: b.confirm_email }),
    'Offboarded. Restorable by the owner for 20 days.'));
  app.post('/settings/admin/people/:id/restore-deleted', ADMIN, act(
    (auth, id, b) => businessRestoreDeleted(auth, id, { password: b.password }), 'Restored from deletion.'));
  app.post('/settings/admin/people/:id/revoke-key', ADMIN, act(
    (auth, id, b) => businessRevokeKey(auth, id, { password: b.password, keyId: b.key_id }), 'Key revoked.'));
  app.post('/settings/admin/people/:id/revoke-keys', ADMIN, act(
    (auth, id, b) => businessRevokeAllKeys(auth, id, { password: b.password }), 'All keys revoked.'));
}
