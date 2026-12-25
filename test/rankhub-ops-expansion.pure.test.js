import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { validateBrandCompliance, executeManifestFixes } from '../src/engines/seo-parity/wp-auto-executor.js';
import {
  normalizeUrlInspection,
  normalizeLocalCompetitors,
  buildOnboardingPlanFromHtml,
  aggregateSubfolderBacklinks,
} from '../src/engines/seo-parity/seo-extras-v2.js';
import {
  canCrewApproveWorkOrder,
  transitionWorkOrderOnOpen,
  isOpenWorkOrderForConcierge,
  resolveEstimatorReplay,
  normalizeConfirmationText,
  linkBookingToFieldJob,
  buildClientHubView,
  submitQuoteChangeRequest,
  evaluateQuoteReminder,
} from '../src/engines/field-parity/jobber-roofr-closeout.js';
import { levelSubBids, awardSubBidToFieldJob } from '../src/engines/bidding/planhub-bidding.js';
import {
  verifyShopifyOAuthHmac,
  normalizeLeadFormWebhook,
  extractWhatsAppAdAttribution,
  serializeMultiSelectIds,
  matchesMultiSelectFilter,
} from '../src/engines/ghl-parity/ghl-wave-receivers.js';

test('WP Auto-Executor enforces trades/realty rails and domain freeze', async () => {
  assert.equal(validateBrandCompliance('Licensed & Insured Roofer', { vertical: 'trades' }).ok, false);
  assert.equal(validateBrandCompliance('Insured · (555) 010-0100', { vertical: 'trades' }).ok, true);
  assert.equal(validateBrandCompliance('Listed by Keller Williams Commonwealth', { vertical: 'realty' }).ok, true);

  const manifest = {
    project: { domain: 'acmeroofing.example' },
    deploy_policy: { require_post_deploy_indexnow_ping: true },
    actions: [
      { action_id: 'ACT-001', category: 'technical_seo', gate_tier: 'auto_stage_pr', target_url: '/roof', fix_brief: 'Fix schema' },
      { action_id: 'ACT-002', category: 'analytics', gate_tier: 'requires_owner_approval', target_url: '/', fix_brief: 'Fix GA4' },
    ],
  };

  const frozenRun = await executeManifestFixes({ manifest, frozenDomains: ['acmeroofing.example'], approveLive: false });
  assert.equal(frozenRun.blocked.length, 1);
  assert.equal(frozenRun.skipped.length, 1);

  const unfrozenRun = await executeManifestFixes({ manifest, frozenDomains: [], approveLive: false });
  assert.equal(unfrozenRun.staged.length, 1);
  assert.equal(unfrozenRun.staged[0].wp_result.status, 'draft_staged');
});

test('SEO Extras v2: GSC inspection, local competitors, onboarding HTML, subfolder backlinks', () => {
  const insp = normalizeUrlInspection({ inspectionResult: { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed' } } });
  assert.equal(insp.is_indexed, true);

  const rivals = normalizeLocalCompetitors([
    { title: 'CRR', domain: 'acmeroofing.example', rating: { value: 5, votes_count: 100 } },
    { title: 'Rival Roof', domain: 'rival.com', rating: { value: 4.8, votes_count: 85 } },
  ], { excludeDomain: 'acmeroofing.example' });
  assert.equal(rivals.length, 1);
  assert.equal(rivals[0].domain, 'rival.com');

  const onboard = buildOnboardingPlanFromHtml('https://example.com', '<title>Lexington Commercial Roofing</title><h1>TPO Roof Repair</h1><h2>Emergency Leak Service</h2>');
  assert.ok(onboard.starter_keywords.includes('TPO Roof Repair'));

  const sub = aggregateSubfolderBacklinks([
    { target_url: 'https://example.com/services/tpo', source_domain: 'a.com', is_nofollow: false },
    { target_url: 'https://example.com/services/epdm', source_domain: 'b.com', is_nofollow: true },
  ]);
  assert.equal(sub[0].subfolder, '/services');
  assert.equal(sub[0].referring_domains, 2);
});

test('Roofr #654 Viewed allowlist, estimator replay idempotency, and Jobber booking/Client Hub/reminders', () => {
  const wo = transitionWorkOrderOnOpen({ id: 1, status: 'sent', viewed_at: null });
  assert.equal(wo.status, 'viewed');
  assert.equal(canCrewApproveWorkOrder(wo), true);
  assert.equal(isOpenWorkOrderForConcierge(wo), true);

  assert.equal(resolveEstimatorReplay({ payload_hash: 'abc', opportunity_id: 77 }, 'abc').status, 200);
  assert.equal(resolveEstimatorReplay({ payload_hash: 'abc', opportunity_id: 77 }, 'xyz').status, 409);
  assert.match(normalizeConfirmationText('You&#39;re booked!'), /You're booked!/);

  const link = linkBookingToFieldJob({ booking: { id: 10, contact_id: 5, start_at: '2026-12-07T09:00:00Z' } });
  assert.equal(link.ok, true);
  assert.equal(link.create_job_payload.retry_key, 'booking:10');

  const hub = buildClientHubView({ contactId: 5, requests: [{ contact_id: 5, id: 1 }], appointments: [{ contact_id: 5, id: 2 }] });
  assert.equal(hub.requests.length, 1);
  assert.equal(submitQuoteChangeRequest({ quote: { id: 3, status: 'viewed' }, message: 'Add gutter guards' }).ok, true);

  const due = evaluateQuoteReminder({ quote: { id: 3, status: 'sent', sent_at: '2026-12-01T00:00:00Z' }, now: '2026-12-05T00:00:00Z' });
  assert.equal(due.send, true);
  assert.equal(due.step_day, 3);
  const suppressed = evaluateQuoteReminder({ quote: { id: 3, status: 'sent', sent_at: '2026-12-01T00:00:00Z', client_replied_at: '2026-12-02T00:00:00Z' }, now: '2026-12-05T00:00:00Z' });
  assert.equal(suppressed.send, false);
});

test('PlanHub M1-M8 bid leveling & award + GHL HMAC/lead/WhatsApp/multi-select', () => {
  const leveled = levelSubBids([
    { id: 1, subcontractor_name: 'Sub A', base_amount_cents: 1000000, leveling_adjustments: [{ amount_cents: 50000 }] },
    { id: 2, subcontractor_name: 'Sub B', base_amount_cents: 1000000 },
    { id: 3, subcontractor_name: 'Sub C', base_amount_cents: 700000 },
  ]);
  assert.equal(leveled.lowBidder.subcontractor_name, 'Sub C');
  assert.equal(leveled.lowBidder.flag, 'low_outlier_check_scope');
  assert.equal(awardSubBidToFieldJob({ bidPackage: { id: 9, title: 'Bank Roof', trade: 'TPO' }, winningQuote: leveled.lowBidder }).ok, true);

  const secret = 'shh_secret';
  const hmac = createHmac('sha256', secret).update('code=123&shop=test.myshopify.com').digest('hex');
  assert.equal(verifyShopifyOAuthHmac({ code: '123', shop: 'test.myshopify.com', hmac }, secret), true);
  assert.equal(normalizeLeadFormWebhook('tiktok_lead', { lead_id: 'L1', fields: { email: 'A@B.com' } }).event, 'tiktok_form_submitted');
  assert.equal(extractWhatsAppAdAttribution({ referral: { source_type: 'ad', ctwa_clid: 'click1' } }).ctwa_clid, 'click1');
  const filter = serializeMultiSelectIds([3, 4, 9]);
  assert.equal(filter, '3|4|9');
  assert.equal(matchesMultiSelectFilter(filter, '4'), true);
  assert.equal(matchesMultiSelectFilter(filter, '7'), false);
});
