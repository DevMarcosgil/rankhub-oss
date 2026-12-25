// test/v1-grand-finale.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildOnboardingPlan } from '../src/saas/onboarding-engine.js';
import { evaluateAdapterPreflight, buildIntegrationReadinessMatrix } from '../src/integrations/adapter-hub.js';
import { auditDomainCutover } from '../src/platform/domain-cutover.js';
import { buildAppleAppSiteAssociation, buildIosBuild5ReleaseSpec } from '../src/ios/build5-release-kit.js';
import { buildOwnerMorningBrief } from '../src/platform/owner-morning-brief.js';
import { mountV1GrandFinale, V1_GRAND_FINALE_ROUTES } from '../src/v1/mount-grand-finale.js';

test('SaaS onboarding: maps plan entitlements, Clay pack, and Ship Dark defaults', () => {
  const plan = buildOnboardingPlan({ companyName: 'Acme Roofing', planTier: 'enterprise', industryPack: 'solo_roofer' });
  assert.equal(plan.plan.max_branches, 50);
  assert.equal(plan.pack.clay_pack, 'roofer_starter');
  assert.equal(plan.ship_dark_defaults.outbound_send_enabled, false);
  assert.equal(plan.ship_dark_defaults.live_billing_enabled, false);
});

test('Integration Hub: ships dark by default and validates required env + compliance gates without leaking secrets', () => {
  const matrix = buildIntegrationReadinessMatrix({});
  assert.equal(matrix.length, 6);
  assert.ok(matrix.every((a) => a.mode === 'ship_dark' && a.live_enabled === false && a.ready_for_live === false));

  const ready = evaluateAdapterPreflight('stripe_payments', { STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }, { complianceApproved: true });
  assert.equal(ready.ready_for_live, true);
  assert.equal(ready.live_enabled, false);
});

test('Domain cutover: blocks frozen acmeroofing.example and audits verticalagent.app prerequisites', () => {
  assert.throws(() => auditDomainCutover({ sourceDomain: 'acmeroofing.example', targetDomain: 'verticalagent.app' }), /frozen/i);
  const res = auditDomainCutover({
    sourceDomain: 'ops.example.com',
    targetDomain: 'verticalagent.app',
    sslValid: true,
    oauthCallbacksUpdated: true,
    cookieDomainUpdated: true,
    iosAssociatedDomainsUpdated: true,
  });
  assert.equal(res.ready, true);
  assert.match(res.recommended_redirect, /verticalagent\.app/);
});

test('iOS Build 5+ Release Kit: builds valid AASA and Build 5 spec', () => {
  const aasa = buildAppleAppSiteAssociation({ teamId: 'ABC1234567' });
  assert.equal(aasa.applinks.details[0].appID, 'ABC1234567.pro.centraltree.rankhub');
  const spec = buildIosBuild5ReleaseSpec({ teamId: 'ABC1234567' });
  assert.equal(spec.build_number, 5);
  assert.ok(spec.associated_domains.includes('applinks:verticalagent.app'));
});

test('Owner Morning Brief: ranks urgent moves with one-tap draft actions and zero auto-send', () => {
  const brief = buildOwnerMorningBrief({
    overdueInvoicesCount: 3,
    overdueArCents: 450000,
    stalledJobsCount: 2,
    expiringVendorDocsCount: 1,
    expiringLeases30dCount: 1,
    unpricedFacilityCardsCount: 4,
    seoDriftRegressionsCount: 1,
    now: new Date('2026-12-08T14:00:00Z'),
  });
  assert.equal(brief.priority_count, 6);
  assert.equal(brief.top_moves.length, 5);
  assert.ok(brief.all_moves.every((m) => m.auto_send === false));
  assert.equal(brief.ship_dark_enforced, true);
});

test('V1 Grand Finale Mounter: registers its routes and enforces money.view on morning brief', async () => {
  const routes = new Map();
  const fakeApp = {
    get(p, h) { routes.set(`GET ${p}`, h); },
    post(p, h) { routes.set(`POST ${p}`, h); },
  };
  const out = mountV1GrandFinale(fakeApp, {
    getScope: (req) => ({ workspaceId: 1, projectId: 1, userId: 1, canViewMoney: req.allowMoney ?? true }),
    env: {},
  });
  assert.deepEqual(out.mounted, V1_GRAND_FINALE_ROUTES);

  let status = 200;
  let body = null;
  const reply = { code(c) { status = c; return this; }, send(p) { body = p; return p; } };

  await routes.get('POST /api/owner/morning-brief')({ allowMoney: false, body: {} }, reply);
  assert.equal(status, 403);

  // Wiring decision (Dec 8): the mounter deliberately does NOT register the AASA route —
  // the app already serves /.well-known/apple-app-site-association from
  // src/routes/devices.js with the real APNS team config, and a duplicate registration
  // crashes Fastify at boot. The kit's AASA builder is covered by the Release Kit test above.
  assert.equal(routes.has('GET /.well-known/apple-app-site-association'), false);
});
