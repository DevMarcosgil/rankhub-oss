// Harness packaging, pure half (HARNESS_PACKAGING on): the plan catalog and the entitlement resolver.
// No database — PLANS, the catalog overlay and the resolver are data and pure functions.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_PACKAGING = '1';
const { PLANS } = await import('../src/plans.js');
const ent = await import('../src/harness/entitlements.js');
const { config } = await import('../src/config.js');

test('flag is on in this process', () => {
  assert.equal(config.harnessPackagingEnabled, true);
  assert.equal(ent.packagingEnabled(), true);
});

test('plan catalog: stable ids, brain added, prices in dollars and integer cents', () => {
  const catalog = ent.planCatalog();
  const byId = Object.fromEntries(catalog.map((p) => [p.id, p]));
  assert.deepEqual(catalog.map((p) => p.id), ['free', 'pro', 'agency', 'brain', 'selfhosted', 'hosted', 'internal']);
  assert.equal(byId.free.priceUsd, 0);
  assert.equal(byId.pro.priceUsd, 49);
  assert.equal(byId.agency.priceUsd, 149);
  assert.equal(byId.brain.priceUsd, 299);
  // The current tiers (Dec 22, 2026 open-source pivot): self-hosted free/open
  // source, hosted $37/mo (sold by the paid signup lane).
  assert.equal(byId.selfhosted.priceUsd, 0);
  assert.equal(byId.hosted.priceUsd, 37);
  for (const p of catalog) assert.equal(p.priceCents, p.priceUsd * 100, `${p.id} priceCents`);
  // Existing caps untouched; brain is a real plan in PLANS, not just a display row.
  assert.equal(PLANS.pro.projects, 5);
  assert.equal(PLANS.agency.projects, 25);
  assert.equal(PLANS.brain.priceUsd, 299);
  assert.deepEqual(PLANS.brain.apps, PLANS.agency.apps);
});

test('display labels: Tools / Harness / Harness + Brain while the flag is on', () => {
  assert.equal(ent.displayLabel('free'), 'Free');
  assert.equal(ent.displayLabel('pro'), 'Tools');
  assert.equal(ent.displayLabel('agency'), 'Harness');
  assert.equal(ent.displayLabel('brain'), 'Harness + Brain');
  // PLANS itself keeps the billing labels — the overlay is display-only.
  assert.equal(PLANS.pro.label, 'Pro');
  assert.equal(PLANS.agency.label, 'Agency');
});

test('entitlements: free and Tools get no harness features; Harness gets waves 1-3 + sops; Brain gets all', () => {
  assert.deepEqual(ent.harnessFeaturesFor('free'), []);
  assert.deepEqual(ent.harnessFeaturesFor('pro'), []);
  assert.deepEqual(ent.harnessFeaturesFor('agency'), ['brief', 'worklog', 'policy', 'sops']);
  assert.deepEqual(ent.harnessFeaturesFor('brain'), ['brief', 'worklog', 'policy', 'sops', 'brain']);
  assert.deepEqual(ent.harnessFeaturesFor('internal'), ['brief', 'worklog', 'policy', 'sops', 'brain']);
  assert.deepEqual(ent.harnessFeaturesFor('nonsense'), []);
  assert.equal(ent.hasHarnessFeature('agency', 'brain'), false);
  assert.equal(ent.hasHarnessFeature('brain', 'brain'), true);
  assert.equal(ent.hasHarnessFeature('internal', 'policy'), true);
  assert.equal(ent.hasHarnessFeature('agency', 'bogus'), false);
});

test('work-log retention is data: none, none, 90 days, ~7 years, ~7 years', () => {
  assert.equal(ent.worklogRetentionDays('free'), 0);
  assert.equal(ent.worklogRetentionDays('pro'), 0);
  assert.equal(ent.worklogRetentionDays('agency'), 90);
  assert.equal(ent.worklogRetentionDays('brain'), 2555);
  assert.equal(ent.worklogRetentionDays('internal'), 2555);
  assert.equal(ent.entitlementsFor({ plan: 'agency' }).worklogRetentionDays, 90);
  assert.equal(ent.entitlementsFor('brain').plan, 'brain');
  assert.equal(ent.entitlementsFor(null).plan, 'free');
});
