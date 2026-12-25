// Harness packaging (ROS): the plan & harness page at /ros/settings/plan. Owner-only, flag-gated
// (HARNESS_PACKAGING) — the subscription tiers from Appendix C of the harness spec: the catalog with the
// new labels, what this workspace's plan carries of the harness layer, and the transparency meter
// ("What your AI did", src/harness/activity.js). Read-only: changing plans stays with billing.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { one } from '../db.js';
import { planCatalog, entitlementsFor, HARNESS_FEATURE_LABELS } from '../harness/entitlements.js';
import { workspaceActivity } from '../harness/activity.js';

export function registerHarnessPackagingRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.harnessPackagingEnabled) return reply.code(404).send({ error: 'not_found' });
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }

  app.get('/ros/settings/plan', { preHandler: owner }, async (req, reply) => {
    const projectId = req.packScope.projectId;
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/settings/plan', backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    const ws = await one('SELECT plan FROM workspaces WHERE id = ?', [req.packScope.workspaceId]);
    const catalog = planCatalog().filter((p) => p.id !== 'internal');
    const current = catalog.find((p) => p.id === (ws?.plan || 'free')) || catalog[0];
    const activity = await workspaceActivity(req.packScope.workspaceId);
    return reply.view('ros/page-settings-plan.ejs', {
      ...shell, projectId, catalog, current,
      entitlements: entitlementsFor(ws?.plan),
      featureLabels: HARNESS_FEATURE_LABELS,
      activity,
    });
  });
}
