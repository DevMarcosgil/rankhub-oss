import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertWave635Enabled,
  buildOpenHouseSummary,
  computeUnweightedPpsfEstimate,
  buildBuyerPortalViewModel,
  buildWeeklySellerReport,
  buildSqueezePageSpec,
  computeReferralFee,
  evaluateLaunchPlaybook,
  checkAgentComplianceExpiries,
  summarizeDeskFees,
  summarizeRecruitingPipeline,
  trackSignOrLockboxCustody,
  calculateRemnantValue,
  computeSubHiddenCostScore,
  evaluateLienClock,
  computeWcAuditExposure,
  computeAdjustedEbitda,
  buildHyperlocalSeoPageDraft,
  buildGbpProofPulseDraft,
  tagReviewObjectionThemes,
  buildQrAttributionRecord,
  checkDarkExternalSeams,
} from '../src/clay/final-20-features-635.js';

const ENV_ON = { WAVE_635_ENABLED: '1' };

test('Wave 635 v2 fails closed when WAVE_635_ENABLED is off', () => {
  assert.throws(() => assertWave635Enabled({}), /wave_635_disabled/);
});

test('Lien clocks and Sub Hidden-Cost Scores require owner/statutory config (never invented defaults)', () => {
  const missingLien = evaluateLienClock('2026-10-01', null, '2026-12-07', ENV_ON);
  assert.equal(missingLien.deadline_date, null);
  assert.equal(missingLien.status, 'owner_config_required');

  const validLien = evaluateLienClock('2026-10-01', 75, '2026-12-07', ENV_ON);
  assert.equal(validLien.urgent, true);
  assert.equal(validLien.status, 'calculated');

  const missingWeights = computeSubHiddenCostScore({ supplier_id: 3, rework_cost_cents: 10000, delay_days: 2 }, ENV_ON);
  assert.equal(missingWeights.hidden_cost_index, null);
  assert.equal(missingWeights.status, 'owner_config_required');

  const validScore = computeSubHiddenCostScore(
    { supplier_id: 3, rework_cost_cents: 10000, delay_days: 2, daily_delay_cost_cents: 30000 },
    ENV_ON
  );
  assert.equal(validScore.hidden_cost_index, 70000);
});

test('All remaining 18 features execute cleanly with honest spec labels and dark seams', () => {
  assert.equal(buildOpenHouseSummary([{ name: 'Alex', has_agent: false }], ENV_ON).unrepresented_buyers, 1);

  const ppsf = computeUnweightedPpsfEstimate([{ sold_price_cents: 30000000, sqft: 1500 }], 2000, ENV_ON);
  assert.equal(ppsf.estimated_price_cents, 40000000);
  assert.equal(ppsf.is_adjusted_cma, false);

  assert.equal(buildBuyerPortalViewModel({ buyer_name: 'Sam', public_token: 'portal_123456' }, ENV_ON).token_hint, '123456');
  assert.equal(buildWeeklySellerReport({ address_line: '10 Oak', views: 250, showings: 6 }, ENV_ON).price_signal, 'strong_demand');
  assert.equal(buildSqueezePageSpec({ title: 'Lexington Homes', public_token: 'sq_abcdef' }, ENV_ON).spec_type, 'spec_only_no_route_yet');
  assert.equal(computeReferralFee({ gross_commission_cents: 1000000 }, ENV_ON).referral_fee_cents, null);
  assert.equal(evaluateLaunchPlaybook([{ completed: true }, { completed: false }], ENV_ON).ready_to_launch, false);
  assert.equal(checkAgentComplianceExpiries([{ kind: 'E&O', expires_on: '2026-12-20' }], '2026-12-07', ENV_ON)[0].status, 'expiring_soon');
  assert.equal(summarizeDeskFees([{ billed_cents: 50000, paid_cents: 20000 }], ENV_ON).balance_due_cents, 30000);
  assert.equal(summarizeRecruitingPipeline([{ stage: 'interview' }], ENV_ON).by_stage.interview, 1);
  assert.equal(trackSignOrLockboxCustody({ asset_tag: 'SIGN-12', property_id: 9 }, ENV_ON).custody_status, 'deployed');
  assert.equal(calculateRemnantValue([{ sku: 'TILE-1', qty_usable: 4, unit_cost_cents: null }], ENV_ON)[0].estimated_value_cents, null);
  assert.equal(computeWcAuditExposure([{ wages_cents: 10000000, rate_per_100_cents: 350 }], ENV_ON).estimated_premium_cents, 350000);
  assert.equal(computeAdjustedEbitda(15000000, [{ amount_cents: 2500000 }], ENV_ON).adjusted_ebitda_cents, 17500000);
  assert.equal(buildHyperlocalSeoPageDraft({ trade: 'Roofing', city: 'Richmond', state_code: 'KY', neighborhood: 'Downtown' }, ENV_ON).auto_publish_enabled, 0);
  assert.equal(buildGbpProofPulseDraft({ city: 'Lexington', service_name: 'Bath Remodel' }, ENV_ON).status, 'draft');
  assert.deepEqual(tagReviewObjectionThemes('Crew was on time and left the yard spotless.', ENV_ON).tags, ['speed_reliability', 'jobsite_cleanliness']);
  assert.equal(buildQrAttributionRecord({ campaign_name: 'Yard Sign', token: 'qr_998877' }, ENV_ON).spec_type, 'print_spec_only_no_qr_encoder');

  const seams = checkDarkExternalSeams(ENV_ON);
  assert.equal(seams.auto_campaign_send_enabled, false);
  assert.equal(seams.ach_payout_enabled, false);
  assert.equal(seams.external_ai_enabled, false);
  assert.equal(seams.noaa_hail_feed_enabled, false);
});
