// Referral pilot (ROS, Dec 26, 2026): the referral panel at
// /ros/settings/referrals — the ROS twin of the Classic /billing panel
// (src/routes/billing.js). Owner-only and flag-gated on REFERRALS
// (config.referrals): with the flag off the route 404s and nothing in either
// shell renders a referral surface. Read-only: credits are earned and applied
// by the provisioning conversion (src/referrals.js), never from this page.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { referralSummary } from '../referrals.js';

export function registerReferralRosRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.referrals) return reply.code(404).send({ error: 'not_found' });
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }

  app.get('/ros/settings/referrals', { preHandler: owner }, async (req, reply) => {
    const projectId = req.packScope.projectId;
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/billing', backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    const referral = await referralSummary(req.packScope.workspaceId);
    return reply.view('ros/page-settings-referrals.ejs', { ...shell, projectId, referral });
  });
}
