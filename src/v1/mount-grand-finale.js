// src/v1/mount-grand-finale.js — Single-call Fastify mounter for RankHub v1.0 Grand Finale Pack
// Mounts SaaS Onboarding, Ship-Dark Integration Hub, Domain Cutover Audit,
// iOS AASA Universal Links, and Owner Morning Brief.

import { saveOnboardingSession, buildOnboardingPlan } from '../saas/onboarding-engine.js';
import { buildIntegrationReadinessMatrix, evaluateAdapterPreflight, recordAdapterPreflight } from '../integrations/adapter-hub.js';
import { auditDomainCutover } from '../platform/domain-cutover.js';
import { buildIosBuild5ReleaseSpec } from '../ios/build5-release-kit.js';
import { buildOwnerMorningBrief, saveOwnerMorningBrief } from '../platform/owner-morning-brief.js';

export const V1_GRAND_FINALE_ROUTES = Object.freeze([
  'POST /api/saas/onboard',
  'GET /api/integrations/readiness',
  'POST /api/integrations/preflight',
  'POST /api/platform/domain-cutover/audit',
  // NOTE (wired in Dec 8): the pack's AASA route is intentionally NOT mounted — the app
  // already serves /.well-known/apple-app-site-association from src/routes/devices.js with
  // the real APNS team config; a second registration would crash boot and serve a worse body.
  'GET /api/ios/build5-spec',
  'POST /api/owner/morning-brief',
]);

function defaultScope(req) {
  return {
    workspaceId: Number(req.workspaceId ?? req.user?.workspace_id ?? req.session?.workspace_id ?? 0),
    projectId: Number(req.projectId ?? req.user?.project_id ?? req.session?.project_id ?? 0),
    userId: req.user?.id ? Number(req.user.id) : null,
    canViewMoney: Boolean(req.canViewMoney ?? req.user?.can_view_money ?? true),
  };
}

export function mountV1GrandFinale(app, { getScope = defaultScope, env = process.env } = {}) {
  if (!app || typeof app.get !== 'function' || typeof app.post !== 'function') {
    throw new TypeError('mountV1GrandFinale requires a Fastify-compatible app instance');
  }

  app.post('/api/saas/onboard', async (req, reply) => {
    const scope = getScope(req);
    const body = req.body || {};
    const plan = body.preview_only ? buildOnboardingPlan(body) : await saveOnboardingSession(scope, body);
    return reply.send({ ok: true, plan });
  });

  app.get('/api/integrations/readiness', async (_req, reply) => {
    return reply.send({ ok: true, adapters: buildIntegrationReadinessMatrix(env) });
  });

  app.post('/api/integrations/preflight', async (req, reply) => {
    const scope = getScope(req);
    const body = req.body || {};
    const result = evaluateAdapterPreflight(body.adapter_key, env, { complianceApproved: Boolean(body.compliance_approved) });
    if (body.persist) await recordAdapterPreflight(scope, result);
    return reply.send({ ok: true, result });
  });

  app.post('/api/platform/domain-cutover/audit', async (req, reply) => {
    const audit = auditDomainCutover(req.body || {});
    return reply.send({ ok: true, audit });
  });

  app.get('/api/ios/build5-spec', async (_req, reply) => {
    const spec = buildIosBuild5ReleaseSpec({ teamId: env.APPLE_TEAM_ID || 'TEAM_ID_PENDING' });
    return reply.send({ ok: true, spec });
  });

  app.post('/api/owner/morning-brief', async (req, reply) => {
    const scope = getScope(req);
    if (!scope.canViewMoney) return reply.code(403).send({ error: 'money.view permission required' });
    const brief = buildOwnerMorningBrief(req.body || {});
    if (req.body?.persist) await saveOwnerMorningBrief(scope, brief);
    return reply.send({ ok: true, brief });
  });

  return { mounted: V1_GRAND_FINALE_ROUTES };
}
