// W1.6 account routes: a person's own email signature (D-A1-121) and in-app feedback with a screenshot (D-A1-133).
// Logic lives in src/crm/account-w16.js. Feedback is stored in our own database only; nothing is sent anywhere.
import { wantsJson } from '../security.js';
import * as acct from '../crm/account-w16.js';
import * as auditLog from '../crm/audit-log.js';

const READ = { config: { permission: 'read' } };

export default async function settingsW16Routes(app) {
  const scopeOf = (req) => ({ workspaceId: req.auth.workspace.id, projectId: null, userId: req.auth.user.id });
  const session = (req, reply) => {
    if (req.auth.kind !== 'session' || req.auth.internal) { reply.code(403).send({ error: 'A signed-in browser session is required.' }); return false; }
    return true;
  };
  const fail = (reply, e) => { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); };

  // ---- signature ----
  app.get('/account/signature', READ, async (req, reply) => {
    if (!session(req, reply)) return reply;
    const sig = await acct.readSignature(scopeOf(req));
    if (wantsJson(req)) return { ...sig, modes: acct.SIGNATURE_MODES };
    return reply.redirect('/account/profile#signature', 303);
  });
  app.post('/account/signature', READ, async (req, reply) => {
    if (!session(req, reply)) return reply;
    try {
      const out = await acct.saveSignature(scopeOf(req), req.body || {});
      return wantsJson(req) ? out : reply.redirect('/account/profile?message=Signature%20saved', 303);
    } catch (e) { if (wantsJson(req)) return fail(reply, e); if (!e.crm) throw e; return reply.redirect(`/account/profile?error=${encodeURIComponent(e.message)}`, 303); }
  });

  // ---- feedback ----
  app.post('/feedback', { ...READ, bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    if (!session(req, reply)) return reply;
    try { return await acct.submitFeedback(scopeOf(req), req.body || {}, { userAgent: req.headers['user-agent'] || '' }); } catch (e) { return fail(reply, e); }
  });
  app.get('/feedback', READ, async (req, reply) => {
    if (!session(req, reply)) return reply;
    const items = await acct.listFeedback(scopeOf(req));
    if (wantsJson(req)) return { items };
    return reply.page('settings/feedback.ejs', { title: 'Feedback', auth: req.auth, projects: [], project: null, embed: false, page: { slug: 'feedback', title: 'Feedback' }, items, message: String(req.query.message || ''), error: String(req.query.error || '') });
  });
  app.get('/feedback/:id/screenshot', READ, async (req, reply) => {
    if (!session(req, reply)) return reply;
    try {
      const f = await acct.readFeedbackShot(scopeOf(req), req.params.id);
      return reply.header('Content-Type', f.type).header('Content-Disposition', 'inline').header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'").send(f.buffer);
    } catch (e) { return fail(reply, e); }
  });
  app.post('/feedback/:id/status', READ, async (req, reply) => {
    if (!session(req, reply)) return reply;
    try { const out = await acct.setFeedbackStatus(scopeOf(req), { id: req.params.id, status: req.body?.status }); return wantsJson(req) ? out : reply.redirect('/feedback', 303); } catch (e) { return fail(reply, e); }
  });

  // W1.6 D-A1-158: download an earlier audit log export. Owner and admin only (checked inside readExport), this workspace's files only.
  app.get('/crm/audit-log/exports/:id.csv', { config: { permission: 'admin' } }, async (req, reply) => {
    if (!session(req, reply)) return reply;
    try {
      const f = await auditLog.readExport(scopeOf(req), req.params.id);
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').header('Content-Disposition', `attachment; filename="${f.filename.replace(/[^\w.-]/g, '_')}"`).send(f.csv);
    } catch (e) { return fail(reply, e); }
  });
}
