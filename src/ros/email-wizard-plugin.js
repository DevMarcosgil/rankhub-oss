// Connect Email wizard (ROS): the guided sender setup at /ros/settings/email-wizard. Owner-only, flag-gated
// (EMAIL_WIZARD), and a thin page over src/crm/email-wizard.js + email-oauth.js — the advanced SMTP / Mailgun
// form stays where it always was (/crm/email-delivery); this page links to it instead of rebuilding it.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { one } from '../db.js';
import { signSession } from '../auth.js';
import { wizardState, saveManaged, armOutbound, wizardTestSend } from '../crm/email-wizard.js';
import { checkSenderDns } from '../crm/email-out.js';
import { deleteProvider } from '../crm/email-providers.js';
import { oauthDialogUrl, oauthKind } from '../crm/email-oauth.js';

export function registerEmailWizardRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.emailWizardEnabled) return reply.code(404).send({ error: 'not_found' });
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/email-wizard?project=' + req.packScope.projectId;
  const ownerEmail = (req) => one('SELECT email FROM users WHERE id=? AND workspace_id=?', [req.packScope.userId, req.packScope.workspaceId]).then((u) => u?.email || '');

  async function page(req, reply, error = null) {
    const projectId = req.packScope.projectId;
    const view = await wizardState(req.packScope);
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/crm/email-settings?project=' + projectId, backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    const notice = req.query.connected ? `Connected: ${req.query.connected}` : (req.query.tested ? 'Test email sent — check your inbox' : null);
    return reply.view('ros/page-email-wizard.ejs', { ...shell, view, projectId, error: error || req.query.error || null, notice, ownerEmail: await ownerEmail(req) });
  }

  app.get('/ros/settings/email-wizard', { preHandler: owner }, async (req, reply) => {
    try { return await page(req, reply); } catch (err) { if (!err.crm) throw err; reply.code(err.statusCode); return page(req, reply, err.message); }
  });

  // Step 2 (OAuth paths): bounce the owner to the provider's sign-in with a signed, expiring state token.
  app.get('/ros/settings/email-wizard/connect/:kind', { preHandler: owner }, async (req, reply) => {
    const kind = oauthKind(req.params.kind);
    if (!kind) return reply.code(404).send({ error: 'not_found' });
    const state = signSession({ k: kind, w: req.packScope.workspaceId, pr: req.packScope.projectId, u: req.packScope.userId, exp: Date.now() + 10 * 60000 });
    try { return reply.redirect(oauthDialogUrl(kind, state)); }
    catch (err) { if (!err.crm) throw err; return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303); }
  });

  app.post('/ros/settings/email-wizard', { preHandler: owner }, async (req, reply) => {
    try {
      const action = String(req.body?.action || '');
      if (action === 'managed') await saveManaged(req.packScope, req.body);
      else if (action === 'dns') await checkSenderDns(req.packScope.workspaceId);
      else if (action === 'disconnect') await deleteProvider(req.packScope, { provider_id: req.body.provider_id, confirm: '1' });
      else if (action === 'arm') {
        if (!['1', 'true', 'on', true].includes(req.body.confirm)) return reply.redirect(base(req) + '&error=' + encodeURIComponent('Tick the box to turn email sending on'), 303);
        await armOutbound(req.packScope, req.body);
      } else if (action === 'test') {
        const r = await wizardTestSend(req.packScope, await ownerEmail(req));
        if (!r.sent) return reply.redirect(base(req) + '&error=' + encodeURIComponent(r.reason || 'The test email could not be sent'), 303);
        return reply.redirect(base(req) + '&tested=1', 303);
      } else return reply.code(400).send({ error: 'unknown_action' });
      return reply.redirect(base(req), 303);
    } catch (err) {
      if (!err.crm) throw err;
      reply.code(err.statusCode);
      if ([400, 409].includes(err.statusCode) && req.headers.accept?.includes('text/html')) return page(req, reply, err.message);
      return reply.send({ error: err.message });
    }
  });
}
