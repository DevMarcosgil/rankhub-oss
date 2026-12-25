// test/next-wave-5pack.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCustomerConcentration,
  computeRecurringRevenueSummary,
  computeVendorComplianceScore,
  buildDiligencePacket,
} from '../src/books/diligence-room.js';
import { evaluatePackageMargin, buildGbbPresentationCards } from '../src/field/pricebook-gbb.js';
import { buildOwnerStatement, buildLeaseRenewalQueue } from '../src/pm/owner-statements.js';
import { buildScreeningDraft, SCREENING_LIVE_ENABLED } from '../src/pm/tenant-screening-adapter.js';
import { generateFacilityStarterPack } from '../src/clay/facility-starter-pack.js';
import { buildIosRuntimeBootstrap, resolveIosUploadCompression } from '../src/ios/build5-manifest.js';

test('Track 1 Diligence Room: computes concentration, ARR, vendor compliance, and readiness score', () => {
  const conc = computeCustomerConcentration([
    { customer_id: 1, customer_name: 'Alpha Co', paid_cents: 600000 },
    { customer_id: 2, customer_name: 'Beta Co', paid_cents: 400000 },
  ]);
  assert.equal(conc.top1_pct, 60);
  assert.equal(conc.concentration_risk, 'high');

  const rec = computeRecurringRevenueSummary([
    { status: 'active', cadence: 'monthly', amount_cents: 50000 },
    { status: 'active', cadence: 'annual', amount_cents: 120000 },
    { status: 'canceled', cadence: 'monthly', amount_cents: 99900 },
  ]);
  assert.equal(rec.active_contracts, 2);
  assert.equal(rec.mrr_cents, 60000);
  assert.equal(rec.arr_cents, 720000);

  const now = new Date('2026-12-08T00:00:00Z');
  const comp = computeVendorComplianceScore([
    { id: 1, name: 'Roof Supply', has_w9: true, coi_expires_at: '2027-06-01' },
    { id: 2, name: 'Sub Crew', has_w9: false, coi_expires_at: '2026-01-01' },
  ], { now });
  assert.equal(comp.compliance_pct, 50);
  assert.equal(comp.gaps.length, 1);

  const pkt = buildDiligencePacket({
    pnlYears: [{ year: 2025 }, { year: 2026 }],
    invoices: [
      { customer_id: 1, paid_cents: 100000 },
      { customer_id: 2, paid_cents: 100000 },
      { customer_id: 3, paid_cents: 100000 },
      { customer_id: 4, paid_cents: 100000 },
      { customer_id: 5, paid_cents: 100000 },
    ],
    contracts: [{ status: 'active', cadence: 'monthly', amount_cents: 25000 }],
    assets: [{ id: 1, name: 'F-250' }],
    vendors: [{ id: 1, name: 'Roof Supply', has_w9: true, coi_expires_at: '2027-06-01' }],
    sops: ['Intake', 'Safety', 'Closeout'],
    now,
  });
  assert.equal(pkt.readiness_score, 100);
  assert.equal(pkt.open_actions.length, 0);
});

test('Track 2 Pricebook GBB: enforces margin floor and never invents null prices', () => {
  const unpriced = evaluatePackageMargin({ items: [{ qty: 1, unit_cost_cents: null, unit_price_cents: null }] });
  assert.equal(unpriced.unpriced, true);
  assert.equal(unpriced.total_price_cents, null);

  const lowMargin = evaluatePackageMargin({
    items: [{ qty: 1, unit_cost_cents: 80000, unit_price_cents: 100000 }],
    targetMarginPct: 35,
  });
  assert.equal(lowMargin.gross_margin_pct, 20);
  assert.equal(lowMargin.below_floor, true);

  const cards = buildGbbPresentationCards([
    { group_key: 'roof', tier: 'best', title: 'Best', items: [{ qty: 1, unit_cost_cents: 90000, unit_price_cents: 180000 }] },
    { group_key: 'roof', tier: 'good', title: 'Good', items: [{ qty: 1, unit_cost_cents: 60000, unit_price_cents: 120000 }] },
    { group_key: 'roof', tier: 'better', title: 'Better', is_recommended: true, items: [{ qty: 1, unit_cost_cents: 75000, unit_price_cents: 150000 }] },
  ]);
  assert.deepEqual(cards.map((c) => c.tier), ['good', 'better', 'best']);
  assert.equal(cards[1].delta_from_good_cents, 30000);
  assert.equal(cards[2].delta_from_good_cents, 60000);
});

test('Track 3 PM Owner Statements & Ship-Dark Screening: exact cent reconciliation + zero live bureau dispatch', () => {
  const st = buildOwnerStatement({
    propertyId: 12,
    propertyName: 'Oak St Duplex',
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    openingBalanceCents: 50000,
    ledgerEntries: [
      { kind: 'rent', amount_cents: 200000 },
      { kind: 'repair', amount_cents: 30000 },
    ],
    managementFeePct: 10,
    reserveHoldCents: 50000,
    actualTrustBalanceCents: 50000, actualDrawCents: 150000,
  });
  assert.equal(st.management_fee_cents, 20000);
  assert.equal(st.owner_draw_cents, 150000);
  assert.equal(st.closing_balance_cents, 50000);
  assert.equal(st.trust_reconciled, true);
  const estimate=buildOwnerStatement({propertyId:12,periodStart:'2026-11-01',periodEnd:'2026-11-30',
    ledgerEntries:[{kind:'rent',amount_cents:12500}],managementFeePct:4.5,reserveHoldCents:500});
  assert.equal(estimate.management_fee_cents,563);
  assert.equal(estimate.suggested_draw_cents,11437);
  assert.equal(estimate.owner_draw_cents,0);
  assert.equal(estimate.closing_balance_cents,11937);
  assert.equal(estimate.trust_variance_cents,null);
  assert.equal(estimate.trust_reconciled,false);
  assert.throws(()=>buildScreeningDraft({contactId:44,applicantConsent:'false'}),/consent/);

  const queue = buildLeaseRenewalQueue([
    { id: 1, status: 'active', end_date: '2026-12-25', tenant_name: 'Sam' },
    { id: 2, status: 'active', end_date: '2027-08-01', tenant_name: 'Pat' },
  ], { windowDays: 90, now: new Date('2026-12-08T00:00:00Z') });
  assert.equal(queue.total_upcoming, 1);
  assert.equal(queue.items[0].bucket, '0_30_days');

  assert.equal(SCREENING_LIVE_ENABLED, false);
  const dark = buildScreeningDraft({ contactId: 44, applicantConsent: true });
  assert.equal(dark.live_dispatch, false);
  assert.equal(dark.status, 'draft_pending_provider');
  const noConsent = buildScreeningDraft({ contactId: 44, applicantConsent: false });
  assert.equal(noConsent.status, 'consent_required');
});

test('Track 4 Facility Starter Pack: brand-neutral SF1-SF7 with null prices and needs_bid routing', () => {
  const pack = generateFacilityStarterPack({
    preset: 'church_assembly',
    facilityName: 'River Valley Hall',
    strictCardOnlyNeedsBid: true,
  });
  assert.equal(pack.cards.length, 7);
  assert.ok(pack.cards.every((c) => c.unit_price_cents === null && c.due_month === null && c.routing_status === 'needs_bid'));
  assert.ok(pack.safety_library_slots.length >= 4);
});

test('Track 5 iOS Build 5+ Sync: wires ROS App Shelf, 55yo UX, JN-140 compression, and domain toggle', () => {
  const boot = buildIosRuntimeBootstrap({ qualityPreset: 'compact', useVerticalAgentDomain: true });
  assert.equal(boot.build_number, 5);
  assert.equal(boot.bundle_id, 'pro.centraltree.rankhub');
  assert.equal(boot.active_origin, 'https://verticalagent.app');
  assert.equal(boot.features.ros_app_shelf, true);
  assert.equal(boot.features.ux_55yo_fixes, true);
  assert.equal(boot.features.outbound_send_enabled, false);
  assert.equal(boot.upload_compression.max_dimension_px, 1280);
  assert.equal(resolveIosUploadCompression('unknown').preset, 'high');
});

import { mountNextWave5Pack, NEXT_WAVE_ROUTES } from '../src/next-wave/mount-5pack.js';

test('Mounter: registers all 7 Next-Wave routes and enforces money.view + Ship Dark defaults', async () => {
  const routes = new Map();
  const fakeApp = {
    get(path, handler) { routes.set(`GET ${path}`, handler); },
    post(path, handler) { routes.set(`POST ${path}`, handler); },
  };
  const res = mountNextWave5Pack(fakeApp, {
    getScope: (req) => ({ workspaceId: 1, projectId: 1, userId: 1, canViewMoney: req.allowMoney ?? true }),
  });
  assert.deepEqual(res.mounted, NEXT_WAVE_ROUTES);
  for (const r of NEXT_WAVE_ROUTES) assert.ok(routes.has(r), `missing route ${r}`);

  // Verify money.view gate blocks Diligence Room when false
  let status = 200;
  let payload = null;
  const reply = {
    code(c) { status = c; return this; },
    send(p) { payload = p; return p; },
  };
  await routes.get('POST /api/books/diligence/snapshot')({ allowMoney: false, body: {} }, reply);
  assert.equal(status, 403);

  // Verify iOS bootstrap route returns Build 5 with outbound_send_enabled=false
  status = 200;
  await routes.get('GET /api/ios/bootstrap')({ query: { quality_preset: 'compact', domain: 'verticalagent' } }, reply);
  assert.equal(status, 200);
  assert.equal(payload.bootstrap.build_number, 5);
  assert.equal(payload.bootstrap.features.outbound_send_enabled, false);
});
